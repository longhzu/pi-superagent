import type {
  SemanticMemoryDeleteResult,
  SemanticMemoryHealth,
  SemanticMemoryRecord,
  SemanticMemoryRetainInput,
} from "@superagent/contracts";
import type { SemanticMemoryPort } from "./semantic-memory.js";

/**
 * A real Hindsight provider, written against the running service rather than against memory.
 *
 * Every route, request shape and response field below was read off the instance the operator pointed the
 * gate at: its `/openapi.json` (Hindsight HTTP API 0.8.3) plus three live round trips that recorded the
 * actual bodies. Two facts from that probe shaped this class and are worth stating because they are not
 * obvious from the route list:
 *
 * - `POST /memories` does not return the ids it created, so a retained record cannot be confirmed from the
 *   write response. This port therefore reads the unit back through `GET /memories/list?document_id=...`
 *   and returns null when that read comes up empty. A retain nobody can point at is not a retain.
 * - `DELETE /memories/{memory_id}` answers 405: the service has no per-memory delete. What it does have is
 *   `DELETE /documents/{document_id}`, which reports the number of memory units it removed with that
 *   document. So one record equals one document here, and `remove()` only reports verified after reading
 *   the document back as absent - an accepted request is not proof, which is the rule the port already
 *   states.
 */
export interface HindsightPortOptions {
  baseUrl: string;
  bankId: string;
  timeoutMs?: number;
  /** Name of the environment variable holding a bearer token. The value is never read into a log or result. */
  tokenEnvVar?: string;
  fetchImpl?: typeof fetch;
  now?: () => string;
}

type Json = Record<string, unknown>;

export class HindsightSemanticMemoryPort implements SemanticMemoryPort {
  readonly provider = "hindsight";
  private readonly base: string;
  private readonly bank: string;
  private readonly timeoutMs: number;
  private readonly doFetch: typeof fetch;
  private readonly now: () => string;

  constructor(private readonly options: HindsightPortOptions) {
    this.base = options.baseUrl.replace(/\/+$/, "");
    this.bank = encodeURIComponent(options.bankId);
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.doFetch = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    const name = this.options.tokenEnvVar;
    const token = name ? process.env[name] : undefined;
    if (token) headers.authorization = `Bearer ${token}`;
    return headers;
  }

  private async request(method: string, path: string, body?: Json): Promise<{ status: number; json: Json | null; error: string | null }> {
    try {
      const response = await this.doFetch(`${this.base}${path}`, {
        method,
        headers: this.headers(),
        body: body === undefined ? null : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await response.text();
      let json: Json | null = null;
      try { json = text ? (JSON.parse(text) as Json) : null; } catch { json = { raw: text.slice(0, 400) }; }
      return { status: response.status, json, error: null };
    } catch (error) {
      return { status: 0, json: null, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async health(): Promise<SemanticMemoryHealth> {
    const { status, json, error } = await this.request("GET", "/health");
    if (error) return { provider: this.provider, available: false, reason: `health probe failed: ${error}`.slice(0, 400), observedAt: this.now() };
    const state = typeof json?.status === "string" ? json.status : null;
    const database = typeof json?.database === "string" ? json.database : null;
    const available = status === 200 && state === "healthy" && database === "connected";
    return {
      provider: this.provider,
      available,
      reason: available ? null : `HTTP ${status} status=${state ?? "unknown"} database=${database ?? "unknown"}`,
      observedAt: this.now(),
    };
  }

  /**
   * Creates this port's bank when the service does not list it yet. Existing banks are never modified or
   * cleared; a bank that already exists is reported and left untouched. The shared bank is created this
   * way before its first write so a fresh installation can start without a manual provisioning step.
   */
  async ensureBank(): Promise<{ created: boolean }> {
    const listed = await this.request("GET", "/v1/default/banks");
    if (listed.error) throw new Error(`Hindsight bank list failed: ${listed.error}`);
    if (listed.status !== 200) throw new Error(`Hindsight bank list answered HTTP ${listed.status}.`);
    const banks = Array.isArray(listed.json?.banks) ? listed.json.banks : [];
    const exists = banks.some((bank) => typeof bank === "object" && bank !== null && (bank as Json).bank_id === this.options.bankId);
    if (exists) return { created: false };
    const created = await this.request("PUT", `/v1/default/banks/${this.bank}`, {
      name: "Pi SuperAgent Shared",
      mission: "Shared project memory for the Pi SuperAgent assistant and its executors: remember delivered tasks, dispatch plans and verified decisions per project so future work can cite them. Never store credentials, prompts or customer secrets.",
    });
    if (created.error) throw new Error(`Hindsight bank create failed: ${created.error}`);
    if (created.status < 200 || created.status >= 300) throw new Error(`Hindsight bank create answered HTTP ${created.status}.`);
    return { created: true };
  }

  /** One record, one document: the document id is the handle remove() later deletes by. */
  private documentIdFor(input: SemanticMemoryRetainInput): string {
    return `pi-superagent-${input.projectId}-${input.sourceRefId}`.slice(0, 180);
  }

  private async unitsFor(documentId: string): Promise<Json[]> {
    const { json } = await this.request("GET", `/v1/default/banks/${this.bank}/memories/list?document_id=${encodeURIComponent(documentId)}&limit=20`);
    const items = Array.isArray(json?.items) ? json.items : [];
    return items.filter((item): item is Json => typeof item === "object" && item !== null);
  }

  async retain(input: SemanticMemoryRetainInput): Promise<SemanticMemoryRecord | null> {
    if (!input.summary.trim()) return null;
    const documentId = this.documentIdFor(input);
    const written = await this.request("POST", `/v1/default/banks/${this.bank}/memories`, {
      async: false,
      items: [{
        content: input.summary,
        context: `${input.projectId}/${input.role ? `${input.role}/` : ""}${input.dataCategory}${input.ticketId ? `/${input.ticketId}` : ""}`,
        document_id: documentId,
        tags: input.role ? [input.projectId, input.dataCategory, input.role] : [input.projectId, input.dataCategory],
      }],
    });
    if (written.error || written.status !== 200 || written.json?.success !== true) return null;
    // The write response carries no ids, so confirmation is a read, not the HTTP 200.
    const units = await this.unitsFor(documentId);
    if (units.length === 0) return null;
    return { externalId: documentId, projectId: input.projectId, summary: input.summary, sourceRefId: input.sourceRefId, score: null };
  }

  /**
   * Project-scoped recall. Retained units carry the project id as a tag; recall asks the service for
   * that tag only (tags_match=all) and additionally drops any answer whose tags contradict the scope,
   * because a cross-project answer in a project conversation is a leak, not a ranking quirk. An empty
   * project id is the administrator's global view and sends no tag filter.
   */
  async recall(scope: { projectId: string; query: string; limit?: number }): Promise<SemanticMemoryRecord[]> {
    const limit = Math.max(1, Math.min(scope.limit ?? 5, 25));
    const projectId = scope.projectId.trim();
    const { json, error } = await this.request("POST", `/v1/default/banks/${this.bank}/memories/recall`, {
      query: scope.query,
      max_tokens: Math.min(512 * limit, 8192),
      budget: "low",
      ...(projectId ? { tags: [projectId], tags_match: "all" } : {}),
    });
    if (error || json === null) return [];
    const results = Array.isArray(json.results) ? json.results : [];
    const records: SemanticMemoryRecord[] = [];
    for (const item of results) {
      if (typeof item !== "object" || item === null) continue;
      const entry = item as Json;
      const text = typeof entry.text === "string" ? entry.text : "";
      if (!text.trim()) continue;
      if (projectId && Array.isArray(entry.tags) && !entry.tags.includes(projectId)) continue;
      const externalId = typeof entry.document_id === "string" ? entry.document_id : String(entry.id ?? "");
      if (!externalId) continue;
      const score = typeof entry.score === "number" ? entry.score : null;
      records.push({ externalId, projectId: scope.projectId, summary: text, sourceRefId: typeof entry.id === "string" ? entry.id : null, score });
      if (records.length >= limit) break;
    }
    return records;
  }

  async remove(externalId: string): Promise<SemanticMemoryDeleteResult> {
    const requestedAt = this.now();
    const deleted = await this.request("DELETE", `/v1/default/banks/${this.bank}/documents/${encodeURIComponent(externalId)}`);
    const remaining = await this.unitsFor(externalId);
    const reported = typeof deleted.json?.memory_units_deleted === "number" ? deleted.json.memory_units_deleted : null;
    const verified = deleted.error === null && deleted.status === 200 && deleted.json?.success === true && remaining.length === 0;
    return {
      requestedId: externalId,
      verified,
      evidence: {
        httpStatus: deleted.status,
        transportError: deleted.error,
        success: deleted.json?.success ?? null,
        memoryUnitsDeleted: reported,
        unitsRemainingAfterReadBack: remaining.length,
        provider: this.provider,
        observedAt: this.now(),
      },
      requestedAt,
    };
  }
}
