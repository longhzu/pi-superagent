import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type {
  AgentMode,
  AgentNode,
  BackgroundJob,
  ModelRole,
  SystemUsageRecord,
  TeamPlan,
  TeamPlanSubmission,
  UsageRecord,
} from "@superagent/contracts";
import { inspectUsage, toUsageRecord, type UsageDiagnostics } from "../domain/usage.js";
import { estimateRequestTokens, reservedOutputAllowance, resolveUpstreamModel, TOKEN_ESTIMATION, tokenEstimationProfile, tokenRefusalReason } from "../domain/policy.js";
import { ASSISTANT_BUDGET_CATEGORY } from "../store/store.js";
import type { Store } from "../store/store.js";
import { SseUsageObserver, type SseUsageDiagnostics } from "./sse-usage.js";

interface Lease {
  budgetScope: "task" | "system";
  ticketId: string | null;
  systemCategory: string | null;
  mandateId: string | null;
  assignmentId: string | null;
  agentNodeId: string | null;
  leaseGeneration: number | null;
  role: ModelRole;
  expiresAt: number;
  attempt: number;
}

export interface BrokerOptions {
  store: Store;
  authFile: string;
  auditFile: string;
  host?: "127.0.0.1";
  port?: number;
  upstreamUrl?: string;
  upstreamKeyForTest?: string;
  upstreamTimeoutMs?: number;
  simulated?: boolean;
  agentRuntime?: AgentRuntime;
  teamRuntime?: TeamRuntime;
}

export interface AgentRuntime {
  delegate(input: {
    parentAgentId: string;
    goal: string;
    mode: AgentMode;
    executor?: AgentNode["executor"];
    profileId?: string;
    teamPlanId?: string;
    teamStepId?: string;
  }): Promise<AgentNode>;
  statusFor(callerAgentId: string, agentNodeId: string): Promise<AgentNode>;
  cancel(callerAgentId: string, reason: string): Promise<{ agentNodeIds: string[] }>;
  startJob(input: { agentNodeId: string; commandId: string; timeoutMs: number }): Promise<BackgroundJob>;
  jobStatusFor(callerAgentId: string, jobId: string): Promise<BackgroundJob>;
  stopOwnedJob(callerAgentId: string, jobId: string): Promise<BackgroundJob>;
}

export interface TeamRuntime {
  submitPlan(callerAgentId: string, input: TeamPlanSubmission): Promise<TeamPlan>;
  statusFor(callerAgentId: string, planId?: string): Promise<TeamPlan | null>;
  requestRevision(input: {
    callerAgentId: string;
    planId: string;
    targetStepKey: string;
    sourceStepKey: string;
    reason: string;
  }): Promise<TeamPlan>;
  requestFinalization(callerAgentId: string, planId: string): Promise<TeamPlan>;
}

interface ActiveUpstreamRequest {
  controller: AbortController;
  timer: NodeJS.Timeout;
  timedOut: boolean;
  stopped: boolean;
}

export class ModelBroker {
  private readonly leases = new Map<string, Lease>();
  private readonly activeRequests = new Map<string, ActiveUpstreamRequest>();
  private readonly activeHandlers = new Set<Promise<void>>();
  private server: Server | null = null;
  private readonly upstreamUrl: string;
  private readonly upstreamKey: string;
  private readonly upstreamTimeoutMs: number;
  private readonly simulated: boolean;
  constructor(private readonly options: BrokerOptions) {
    this.upstreamUrl = options.upstreamUrl ?? "https://news.caopi.de/v1/chat/completions";
    if (options.upstreamKeyForTest) this.upstreamKey = options.upstreamKeyForTest;
    else {
      const auth = JSON.parse(readFileSync(options.authFile, "utf8")) as { caopi?: { type?: string; key?: string } };
      if (auth.caopi?.type !== "api_key" || !auth.caopi.key) {
        throw new Error("Administrator-only caopi credential is unavailable.");
      }
      this.upstreamKey = auth.caopi.key;
    }
    const upstreamTimeoutMs = options.upstreamTimeoutMs ?? 180_000;
    if (!Number.isInteger(upstreamTimeoutMs) || upstreamTimeoutMs <= 0) {
      throw new Error("upstreamTimeoutMs must be a positive integer.");
    }
    this.upstreamTimeoutMs = upstreamTimeoutMs;
    this.simulated = options.simulated ?? false;
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.server = createServer((request, response) => {
      const operation = this.handle(request, response).catch(() => {
        if (!response.destroyed) response.destroy();
      });
      this.activeHandlers.add(operation);
      void operation.then(() => { this.activeHandlers.delete(operation); });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.options.port ?? 4318, this.options.host ?? "127.0.0.1", () => resolve());
    });
  }

  setAgentRuntime(runtime: AgentRuntime): void {
    this.options.agentRuntime = runtime;
  }

  setTeamRuntime(runtime: TeamRuntime): void {
    this.options.teamRuntime = runtime;
  }

  async stop(): Promise<void> {
    this.leases.clear();
    for (const request of this.activeRequests.values()) {
      request.stopped = true;
      clearTimeout(request.timer);
      request.controller.abort();
    }
    const server = this.server;
    this.server = null;
    if (server) {
      server.closeAllConnections();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      await this.bounded(closed, 2_000);
    }
    await this.bounded(Promise.allSettled([...this.activeHandlers]), 2_000);
  }

  get port(): number {
    const address = this.server?.address();
    if (!address || typeof address === "string") throw new Error("Model broker is not listening.");
    return address.port;
  }

  issueToken(input: {
    ticketId: string; mandateId: string | null; assignmentId: string | null;
    agentNodeId?: string | null;
    leaseGeneration?: number | null; role: ModelRole; ttlMs?: number;
  }): { token: string; expiresAt: string } {
    const token = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + Math.min(input.ttlMs ?? 30 * 60_000, 30 * 60_000);
    this.leases.set(this.key(token), {
      budgetScope: "task", ticketId: input.ticketId, systemCategory: null,
      mandateId: input.mandateId, assignmentId: input.assignmentId,
      agentNodeId: input.agentNodeId ?? null,
      role: input.role, leaseGeneration: input.leaseGeneration ?? null, expiresAt, attempt: 0,
    });
    return { token, expiresAt: new Date(expiresAt).toISOString() };
  }

  issueSystemToken(input: { category: string; role?: ModelRole; ttlMs?: number }): { token: string; expiresAt: string } {
    if (!input.category.trim()) throw new Error("System budget category is required.");
    const token = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + Math.min(input.ttlMs ?? 10 * 60_000, 30 * 60_000);
    this.leases.set(this.key(token), {
      budgetScope: "system", ticketId: null, systemCategory: input.category,
      mandateId: null, assignmentId: null, role: input.role ?? "Router",
      agentNodeId: null,
      leaseGeneration: null, expiresAt, attempt: 0,
    });
    return { token, expiresAt: new Date(expiresAt).toISOString() };
  }

  revokeTicket(ticketId: string): void {
    for (const [key, lease] of this.leases) if (lease.budgetScope === "task" && lease.ticketId === ticketId) this.leases.delete(key);
  }

  revokeAgent(agentNodeId: string): void {
    for (const [key, lease] of this.leases) {
      if (lease.budgetScope === "task" && lease.agentNodeId === agentNodeId) this.leases.delete(key);
    }
  }

  private key(token: string): string { return createHash("sha256").update(token).digest("hex"); }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const allowedPaths = new Set([
      "/v1/chat/completions", "/fence", "/v1/agents/delegate", "/v1/agents/status",
      "/v1/agents/cancel", "/v1/jobs/start", "/v1/jobs/status", "/v1/jobs/stop",
      "/v1/team/plan/submit", "/v1/team/status", "/v1/team/revision",
      "/v1/team/finalization",
    ]);
    if (request.method !== "POST" || !allowedPaths.has(request.url ?? "")) {
      this.json(response, 404, { error: "not_allowed" });
      return;
    }
    const authorization = request.headers.authorization ?? "";
    const lease = authorization.startsWith("Bearer ") ? this.leases.get(this.key(authorization.slice(7))) : undefined;
    if (!lease || lease.expiresAt <= Date.now()) {
      this.json(response, 401, { error: "invalid_or_expired_broker_token" });
      return;
    }
    try {
      if (lease.budgetScope === "task" && lease.agentNodeId) {
        this.options.store.assertAgentLease(
          lease.ticketId!,
          lease.agentNodeId,
          lease.assignmentId,
          lease.leaseGeneration,
        );
      }
    } catch (error) {
      this.json(response, 409, { error: "budget_fence_closed", message: error instanceof Error ? error.message : "Fence closed." });
      return;
    }
    if (request.url === "/fence") {
      try {
        this.assertFence(lease);
        this.json(response, 200, { allowed: true, expiresAt: new Date(lease.expiresAt).toISOString() });
      } catch (error) {
        this.json(response, 409, { error: "budget_fence_closed", message: error instanceof Error ? error.message : "Fence closed." });
      }
      return;
    }
    try {
      const readOnlyAgentStatus = request.url === "/v1/agents/status"
        || request.url === "/v1/jobs/status"
        || request.url === "/v1/team/status";
      if (readOnlyAgentStatus && lease.budgetScope === "task" && lease.role === "Worker" && lease.agentNodeId) {
        this.options.store.assertTaskLease(
          lease.ticketId!, lease.role, lease.mandateId, lease.assignmentId, lease.leaseGeneration,
          ["RUNNING", "WAITING_USER"],
        );
      } else {
        this.assertFence(lease);
      }
    } catch (error) {
      this.json(response, 409, { error: "budget_fence_closed", message: error instanceof Error ? error.message : "Fence closed." });
      return;
    }
    if (request.url !== "/v1/chat/completions") {
      await this.handleAgentTool(request, response, lease);
      return;
    }
    const requestId = randomUUID();
    const attempt = ++lease.attempt;
    let reservationId: string | null = null;
    let upstreamStatus = 0;
    let usage: unknown = null;
    let upstreamRequestId: string | null = null;
    let upstreamErrorCode: string | null = null;
    let upstreamErrorType: string | null = null;
    let upstreamErrorParam: string | null = null;
    let shouldSettle = false;
    let clientDisconnected = false;
    let completed = false;
    let activeRequest: ActiveUpstreamRequest | null = null;
    let failureCode: string | null = null;
    let streamDiagnostics: SseUsageDiagnostics | null = null;
    let usageDiagnostics: UsageDiagnostics | null = null;
    let modelSource: "contract" | "project_default" = "project_default";
    let modelUsed: string | null = null;
    // Declared outside the try because the audit line is written in the finally: a request refused at
    // reservation must still record what it was asked for and against which calibration, or the record of a
    // refusal is indistinguishable from the absence of a request.
    let reservationEstimate: number | null = null;
    let estimationProfile: ReturnType<typeof tokenEstimationProfile> | null = null;
    let reservationRefusal: string | null = null;
    // The output side of the reservation, and what the stream actually delivered against it. Both live outside
    // the try because the audit line is written in the finally and a capped call still has to be reported.
    let outputAllowance: number | null = null;
    let outputCap: { triggered: boolean; reason: string; charactersObserved: number; tokensReported: number | null } | null = null;
    response.on("close", () => { if (!completed) clientDisconnected = true; });
    try {
      const body = await this.readBody(request);
      const payload = JSON.parse(body) as Record<string, unknown>;
      // Authoritative model selection. A task-scoped lease sends the model its own contract binds, so a
      // recorded contract can never claim one model while the wire carries another. System-scoped leases
      // have no contract yet and fall back to the deployment override, then the deterministic default.
      const bound = lease.budgetScope === "task" && lease.ticketId
        ? this.boundModel(lease.ticketId)
        : { binding: null, source: "project_default" as const };
      const resolved = resolveUpstreamModel(bound.binding, process.env);
      payload.model = resolved.name;
      modelUsed = resolved.name;
      modelSource = bound.source;
      payload.stream = true;
      payload.stream_options = { ...(payload.stream_options as Record<string, unknown> ?? {}), include_usage: true };
      // Calibrated per model, with the source of the calibration recorded next to the figure. The old line
      // divided the character count by three, which was not a measurement of anything: the sealed M2 run
      // showed calls landing at 5.06-5.22 times their reservation, the exact ratio of the measured
      // 1.7521 tokens-per-character to the assumed 0.3333.
      const requestedMaxTokens = Number.isFinite(Number(payload.max_tokens)) && Number(payload.max_tokens) > 0
        ? Math.floor(Number(payload.max_tokens))
        : null;
      reservationEstimate = estimateRequestTokens({
        bodyCharacters: body.length,
        requestedMaxTokens,
        model: resolved.name,
        role: lease.role,
        systemCategory: lease.systemCategory,
      });
      estimationProfile = tokenEstimationProfile(resolved.name);
      try {
        reservationId = lease.budgetScope === "system"
          ? this.options.store.reserveSystemUsage({ category: lease.systemCategory!, amount: reservationEstimate })
          : this.options.store.reserveUsage({ ticketId: lease.ticketId!, mandateId: lease.mandateId, role: lease.role, amount: reservationEstimate });
      } catch (error) {
        failureCode = lease.budgetScope === "task" ? "token_reservation_exhausted" : "system_budget_exhausted";
        // Naming the failure is enough here, because the enclosing finally writes the audit record. A second
        // write in this branch duplicated it - which is what a two-line audit file turned out to mean.
        // What the record has to keep distinguishable is "refused before the upstream" (status 0, failureCode
        // set, no usage) from "sent and answered", so a broker that blocks everything cannot read as idle.
        upstreamErrorCode = failureCode;
        reservationRefusal = error instanceof Error ? error.message : String(error);
        if (lease.budgetScope === "task") {
          this.options.store.closeActiveBudgetSegments(lease.ticketId!, "token_reservation_exhausted");
          // The reason comes from the fence that refused, not from a sentence written here. The sealed run was
          // refused by a 30,000 token Reviewer ceiling while the 200,000 token Mandate still had room, and the
          // old text told the reader the Mandate was the wall. If the message ever stops carrying a reason, the
          // fallback says that plainly instead of asserting a cause.
          const reason = tokenRefusalReason(reservationRefusal);
          this.options.store.updateTask(lease.ticketId!, {
            state: "BUDGET_EXHAUSTED",
            failureReason: reason === "ROLE_CEILING"
              ? `Token reservation would exceed the approved ${lease.role} role ceiling.`
              : reason === "TOKEN_CEILING"
                ? "Token reservation would exceed the approved Mandate."
                : `Token reservation refused (${reservationRefusal.split(" ")[1] ?? "reason not reported"}).`,
          });
          this.json(response, 429, { error: "token_budget_exhausted" });
        } else {
          this.json(response, 429, { error: "system_budget_exhausted" });
        }
        return;
      }
      const controller = new AbortController();
      // Option B of CARD-MAXTOKENS-OUTPUT-UNDERRESERVED: the broker, not the upstream, decides how much output
      // a call may produce. The forwarded request is clamped to exactly the allowance the reservation priced,
      // so an upstream that honours max_tokens cannot exceed what was reserved, and the stream is cut short
      // below when it does not (the measured case: a call asking 300 settled 1,218 output tokens of reasoning).
      // Same role and category, same authority: the reservation above prices exactly what this line permits.
      outputAllowance = reservedOutputAllowance(requestedMaxTokens, TOKEN_ESTIMATION, lease.role, lease.systemCategory);
      payload.max_tokens = outputAllowance;
      const state: ActiveUpstreamRequest = {
        controller,
        timer: setTimeout(() => {
          state.timedOut = true;
          controller.abort();
        }, this.upstreamTimeoutMs),
        timedOut: false,
        stopped: false,
      };
      state.timer.unref();
      activeRequest = state;
      this.activeRequests.set(requestId, state);
      const upstream = await fetch(this.upstreamUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${this.upstreamKey}`, "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      upstreamStatus = upstream.status;
      upstreamRequestId = upstream.headers.get("x-request-id");
      if (!clientDisconnected && !response.destroyed) {
        response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "text/event-stream", "cache-control": "no-store" });
      }
      if (!upstream.ok || !upstream.body) {
        const body = Buffer.from(await upstream.arrayBuffer());
        try {
          const parsed = JSON.parse(body.toString("utf8")) as { error?: Record<string, unknown> };
          const error = parsed.error;
          if (error && typeof error === "object") {
            if (typeof error.code === "string" || typeof error.code === "number") upstreamErrorCode = String(error.code).slice(0, 200);
            if (typeof error.type === "string") upstreamErrorType = error.type.slice(0, 200);
            if (typeof error.param === "string") upstreamErrorParam = error.param.slice(0, 200);
          }
        } catch { /* Non-JSON upstream errors remain opaque. */ }
        if (!clientDisconnected && !response.destroyed) response.end(body);
        completed = true;
        return;
      }
      shouldSettle = true;
      const observer = new SseUsageObserver();
      // A character backstop, deliberately loose. Measured output on qwen3.8-flash is about 2.54 characters
      // per token, so cutting at 4 chars/token cannot truncate a legitimate completion of the reserved size
      // while still ending a stream that has run far past it. Where the provider does send an exact usage
      // frame mid-stream, that number wins and the bound is precise rather than heuristic.
      const characterBackstop = Math.ceil(outputAllowance * 4);
      for await (const chunk of upstream.body) {
        if (!clientDisconnected && !response.destroyed) response.write(Buffer.from(chunk));
        observer.push(Buffer.from(chunk));
        const reported = observer.outputTokensReported;
        const characters = observer.outputCharacterCount;
        if ((reported !== null && reported > outputAllowance) || characters > characterBackstop) {
          outputCap = {
            triggered: true,
            reason: reported !== null && reported > outputAllowance ? "reported_output_tokens" : "character_backstop",
            charactersObserved: characters,
            tokensReported: reported,
          };
          break;
        }
      }
      observer.finish();
      usage = observer.usage;
      streamDiagnostics = observer.diagnostics();
      if (outputCap?.triggered) {
        // The client sees a normal end-of-turn with a length stop reason rather than a half-open stream, so a
        // capped call cannot be mistaken for a transport failure by whoever is reading the ticket.
        if (!clientDisconnected && !response.destroyed) {
          response.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}\n\n');
          response.write("data: [DONE]\n\n");
        }
        controller.abort();
        if (lease.budgetScope === "task" && lease.ticketId) {
          try {
            this.options.store.appendEvent(lease.ticketId, {
              type: "budget_output_capped",
              message: `Broker capped output after ${outputCap.charactersObserved} characters (allowance ${outputAllowance} tokens, trigger ${outputCap.reason}).`,
            });
          } catch { /* A terminal ticket must not turn a real cap into a request failure. */ }
        }
      }
      if (!clientDisconnected && !response.destroyed) response.end();
      completed = true;
    } catch {
      failureCode = activeRequest?.stopped
        ? "broker_stopped"
        : activeRequest?.timedOut
        ? "upstream_timeout"
        : "upstream_request_failed";
      upstreamErrorCode = failureCode;
      const status = failureCode === "upstream_timeout" ? 504 : failureCode === "broker_stopped" ? 503 : 502;
      if (!response.headersSent && !response.destroyed) this.json(response, status, { error: failureCode });
      else if (!response.destroyed) response.destroy();
    } finally {
      if (activeRequest) {
        clearTimeout(activeRequest.timer);
        this.activeRequests.delete(requestId);
      }
      const inspection = inspectUsage(shouldSettle ? usage : null);
      const normalized = inspection.usage;
      usageDiagnostics = shouldSettle ? inspection.diagnostics : null;
      if (reservationId) {
        if (shouldSettle) {
          if (lease.budgetScope === "system") {
            const record: Omit<SystemUsageRecord, "id"> | null = normalized ? {
              category: lease.systemCategory!, requestId, attempt,
              input: normalized.input, output: normalized.output, cacheRead: normalized.cacheRead,
              cacheWrite: normalized.cacheWrite, total: normalized.total,
              simulated: this.simulated, createdAt: new Date().toISOString(),
            } : null;
            // When the Broker is the one that ended the stream, say so in the fault. The upstream does not
            // send a usage event until the final chunk, so a capped stream can never report usage, and the
            // generic wording blamed the upstream for a decision this process made. No token figure is
            // invented here: only what was observed is recorded.
            // The store trips the budget fault when a system call settles with no usage. The assistant's own
            // calls are the exception (project owner ruling of 2026-12-13, proposal section 3.6): a capped or
            // silent assistant answer is the assistant's failure to report, not evidence that accounting is
            // broken, so its reservation is released and persistentRouter must be left alone.
            const assistantCall = lease.systemCategory === ASSISTANT_BUDGET_CATEGORY;
            const missingUsageReason = !assistantCall && record === null && outputCap?.triggered
              ? `System coordination call was capped by this Broker before any usage event arrived `
                + `(cap reason ${outputCap.reason}, ${outputCap.charactersObserved} characters observed against `
                + `${outputAllowance} output tokens, usage rejection ${usageDiagnostics?.rejectionReason ?? "unknown"}); `
                + `this fuse also disabled persistentRouter.`
              : undefined;
            this.options.store.settleSystemUsageReservation(reservationId, record, assistantCall
              ? { suppressBudgetFault: true }
              : (missingUsageReason ? { missingUsageReason } : {}));
            if (record === null && outputCap?.triggered) {
              // CARD-BROKER-CAP-STRANDES-SYSTEM-USAGE, made visible rather than priced: the upstream did this
              // work and we cannot say how much it cost, so the ledger records what was observed and says the
              // token figure is absent instead of estimating one.
              this.options.store.recordUncapturedCall({
                role: lease.role,
                category: lease.systemCategory,
                ticketId: lease.ticketId,
                requestId,
                outputAllowance,
                charactersObserved: outputCap.charactersObserved,
                capReason: outputCap.reason,
                usageRejection: usageDiagnostics?.rejectionReason ?? null,
              });
            }
          } else {
            const record: UsageRecord | null = normalized ? toUsageRecord({
              role: lease.role, ticketId: lease.ticketId!, mandateId: lease.mandateId, assignmentId: lease.assignmentId,
              agentNodeId: lease.agentNodeId,
              requestId, attempt, usage: normalized, simulated: this.simulated,
            }) : null;
            this.options.store.settleUsageReservation(reservationId, record);
            if (record === null && outputCap?.triggered) {
              this.options.store.recordUncapturedCall({
                role: lease.role,
                category: null,
                ticketId: lease.ticketId,
                requestId,
                outputAllowance,
                charactersObserved: outputCap.charactersObserved,
                capReason: outputCap.reason,
                usageRejection: usageDiagnostics?.rejectionReason ?? null,
              });
            }
          }
        } else if (lease.budgetScope === "system") this.options.store.releaseSystemUsageReservation(reservationId);
        else this.options.store.releaseUsageReservation(reservationId);
      }
      appendFileSync(this.options.auditFile, `${JSON.stringify({
        requestId, attempt, role: lease.role, budgetScope: lease.budgetScope, ticketId: lease.ticketId,
        systemCategory: lease.systemCategory, mandateId: lease.mandateId,
        agentNodeId: lease.agentNodeId,
        model: modelUsed,
        modelSource,
        // What was reserved before the call, and why that number is what it is. A figure without its source
        // is how the old /3 assumption survived for as long as it did.
        reservationEstimate,
        estimationTokensPerCharacter: estimationProfile?.tokensPerCharacter ?? null,
        estimationCalibrated: estimationProfile?.calibrated ?? null,
        estimationProvenance: estimationProfile?.provenance ?? null,
        // Non-null only when the request was refused before anything was sent, so the broker's own reason
        // sits next to the refusal instead of having to be reconstructed from the ticket state.
        reservationRefusal,
        // Reported as spend minus reservation, so a reader can see the size of the gap the reservation
        // failed to cover. It is a measurement, never a cap: the spend is already booked by then.
        overshootTokens: normalized?.total != null && reservationEstimate !== null
          ? Math.max(0, normalized.total - reservationEstimate)
          : null,
        // The output bound this call was forwarded with, and whether the broker had to cut the stream to hold
        // it. Without these two fields an overshoot looks like a mystery; with them it is a recorded enforcement.
        outputAllowance,
        outputCap,
        status: upstreamStatus, upstreamRequestId, upstreamErrorCode, upstreamErrorType, upstreamErrorParam,
        failureCode,
        usage: normalized, usageDiagnostics, completed, simulated: this.simulated,
        stream: streamDiagnostics,
        at: new Date().toISOString(),
      })}\n`, { encoding: "utf8", mode: 0o600 });
    }
  }

  /**
   * Reads the model the ticket's own contract binds. A missing ticket, contract or model is not an error
   * here: it degrades to the deployment default, and the audit row records which path was taken.
   */
  private boundModel(ticketId: string): { binding: { provider: string; name: string } | null; source: "contract" | "project_default" } {
    try {
      const contract = this.options.store.getTask(ticketId).contract;
      if (contract?.model?.name) return { binding: contract.model, source: "contract" };
    } catch {
      // Unknown or already-purged ticket: the caller falls back to the deployment default.
    }
    return { binding: null, source: "project_default" };
  }

  private async bounded(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async handleAgentTool(request: IncomingMessage, response: ServerResponse, lease: Lease): Promise<void> {
    const runtime = this.options.agentRuntime;
    const teamRuntime = this.options.teamRuntime;
    const isTeamPath = (request.url ?? "").startsWith("/v1/team/");
    if ((isTeamPath ? !teamRuntime : !runtime) ||
        lease.budgetScope !== "task" || lease.role !== "Worker" || !lease.agentNodeId) {
      this.json(response, 403, { error: "agent_tool_not_available" });
      return;
    }
    try {
      const body = JSON.parse(await this.readBody(request)) as Record<string, unknown>;
      switch (request.url) {
        case "/v1/agents/delegate": {
          const goal = typeof body.goal === "string" ? body.goal.trim() : "";
          const mode = body.mode;
          if (!goal || goal.length > 4000 || (mode !== "read_only" && mode !== "write")) {
            throw new Error("Delegation requires goal and mode=read_only|write.");
          }
          this.json(response, 200, { agent: await runtime!.delegate({ parentAgentId: lease.agentNodeId, goal, mode }) });
          return;
        }
        case "/v1/agents/status": {
          if (typeof body.agentNodeId !== "string") throw new Error("agentNodeId is required.");
          this.json(response, 200, { agent: await runtime!.statusFor(lease.agentNodeId, body.agentNodeId) });
          return;
        }
        case "/v1/agents/cancel": {
          const reason = typeof body.reason === "string" && body.reason.trim()
            ? body.reason.trim().slice(0, 2000)
            : "Cancelled by parent agent.";
          this.json(response, 200, await runtime!.cancel(lease.agentNodeId, reason));
          return;
        }
        case "/v1/jobs/start": {
          const commandId = typeof body.commandId === "string" ? body.commandId : "";
          const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : 60_000;
          if (!commandId) throw new Error("commandId is required.");
          this.json(response, 200, { job: await runtime!.startJob({ agentNodeId: lease.agentNodeId, commandId, timeoutMs }) });
          return;
        }
        case "/v1/jobs/status": {
          if (typeof body.jobId !== "string") throw new Error("jobId is required.");
          this.json(response, 200, { job: await runtime!.jobStatusFor(lease.agentNodeId, body.jobId) });
          return;
        }
        case "/v1/jobs/stop": {
          if (typeof body.jobId !== "string") throw new Error("jobId is required.");
          this.json(response, 200, { job: await runtime!.stopOwnedJob(lease.agentNodeId, body.jobId) });
          return;
        }
        case "/v1/team/plan/submit": {
          this.json(response, 200, { plan: await teamRuntime!.submitPlan(lease.agentNodeId, body as unknown as TeamPlanSubmission) });
          return;
        }
        case "/v1/team/status": {
          const planId = typeof body.planId === "string" ? body.planId : undefined;
          this.json(response, 200, { plan: await teamRuntime!.statusFor(lease.agentNodeId, planId) });
          return;
        }
        case "/v1/team/revision": {
          const planId = typeof body.planId === "string" ? body.planId : "";
          const targetStepKey = typeof body.targetStepKey === "string" ? body.targetStepKey : "";
          const sourceStepKey = typeof body.sourceStepKey === "string" ? body.sourceStepKey : "";
          const reason = typeof body.reason === "string" ? body.reason : "";
          if (!planId || !targetStepKey || !sourceStepKey || !reason.trim()) {
            throw new Error("Team revision requires planId, targetStepKey, sourceStepKey and reason.");
          }
          this.json(response, 200, {
            plan: await teamRuntime!.requestRevision({
              callerAgentId: lease.agentNodeId,
              planId,
              targetStepKey,
              sourceStepKey,
              reason,
            }),
          });
          return;
        }
        case "/v1/team/finalization": {
          const planId = typeof body.planId === "string" ? body.planId : "";
          if (!planId) throw new Error("Team finalization requires planId.");
          this.json(response, 200, {
            plan: await teamRuntime!.requestFinalization(lease.agentNodeId, planId),
          });
          return;
        }
        default:
          this.json(response, 404, { error: "not_allowed" });
      }
    } catch (error) {
      this.json(response, 409, {
        error: "agent_tool_rejected",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private assertFence(lease: Lease): void {
    if (lease.budgetScope === "system") {
      this.options.store.assertSystemBudgetFence(lease.systemCategory!);
      return;
    }
    this.options.store.assertBudgetFence(lease.ticketId!, lease.role, lease.mandateId, lease.assignmentId, lease.leaseGeneration);
  }

  private async readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const buffer = Buffer.from(chunk);
      size += buffer.length;
      if (size > 2 * 1024 * 1024) throw new Error("Request body too large.");
      chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  private json(response: ServerResponse, status: number, value: unknown): void {
    const body = JSON.stringify(value);
    response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body), "cache-control": "no-store" });
    response.end(body);
  }
}
