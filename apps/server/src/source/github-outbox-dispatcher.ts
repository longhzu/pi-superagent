import { createHash } from "node:crypto";
import {
  type OutboxMessage,
  type OutboxTarget,
} from "@superagent/contracts";
import { z } from "zod";
import type { Store } from "../store/store.js";
import {
  githubSourcesOf,
  type ExternalSourcesConfig,
  type GitHubSourceConfig,
} from "./external-source-config.js";

const commentPayloadSchema = z.object({
  body: z.string().min(1).max(65_536),
}).strict();

const pullRequestPayloadSchema = z.object({
  title: z.string().min(1).max(256),
  head: z.string().min(1).max(250),
  base: z.string().min(1).max(250),
  body: z.string().max(65_536).optional(),
  draft: z.boolean().optional(),
}).strict();

const gitRefPayloadSchema = z.object({
  ref: z.string().regex(/^refs\/(heads|tags)\/[A-Za-z0-9._/-]{1,400}$/),
  sha: z.string().regex(/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/),
  expectedSha: z.union([
    z.string().regex(/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/),
    z.null(),
  ]),
}).strict();

export type GitHubOutboxDispatchStatus =
  | "SUCCEEDED"
  | "FAILED"
  | "UNKNOWN"
  | "ALREADY_SETTLED";

export interface GitHubOutboxDispatchResult {
  status: GitHubOutboxDispatchStatus;
  message: OutboxMessage;
  reason?: string;
}

interface PreparedActionBase {
  config: GitHubSourceConfig;
  token: string;
  message: OutboxMessage;
  target: OutboxTarget;
}

type PreparedAction =
  | (PreparedActionBase & {
    kind: "github_issue_comment";
    payload: z.infer<typeof commentPayloadSchema>;
  })
  | (PreparedActionBase & {
    kind: "github_pull_request";
    payload: z.infer<typeof pullRequestPayloadSchema>;
  })
  | (PreparedActionBase & {
    kind: "github_git_ref";
    payload: z.infer<typeof gitRefPayloadSchema>;
  });

interface HttpResult {
  status: number;
  headers: Headers;
  data: unknown;
}

interface GitHubComment {
  id: number;
  body: string | null;
  html_url: string;
  issue_url?: string;
  created_at?: string;
}

interface GitHubPullRequest {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  created_at?: string;
  draft?: boolean;
  state: string;
  head: { ref: string; sha: string };
  base: { ref: string; sha: string };
}

interface GitHubRef {
  ref: string;
  object?: { sha?: string };
}

class DispatchFailure extends Error {
  constructor(
    message: string,
    readonly safeToFail: boolean,
  ) {
    super(message);
    this.name = "DispatchFailure";
  }
}

export class GitHubOutboxDispatcher {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly timeoutMs: number;

  constructor(
    private readonly store: Store,
    private readonly externalSources: ExternalSourcesConfig,
    private readonly env: NodeJS.ProcessEnv = process.env,
    options: {
      fetchImpl?: typeof fetch;
      now?: () => Date;
      timeoutMs?: number;
    } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  async dispatch(id: string): Promise<GitHubOutboxDispatchResult> {
    const initial = this.store.getOutboxMessage(id);
    if (initial.state === "SUCCEEDED" || initial.state === "FAILED" || initial.state === "CANCELLED") {
      return { status: "ALREADY_SETTLED", message: initial };
    }
    if (initial.state === "UNKNOWN") {
      return this.reconcile(id);
    }
    if (initial.state === "DISPATCHED") {
      const reason = "ControlPlane recovered a DISPATCHED action without a settled receipt; checking GitHub before any retry.";
      const unknown = this.store.markOutboxUnknown(initial.id, reason);
      try {
        const action = this.prepare(initial);
        return await this.reconcileUnknown(unknown, action, reason);
      } catch (error) {
        return {
          status: "UNKNOWN",
          message: unknown,
          reason: this.safeError(error, ""),
        };
      }
    }

    const action = this.prepare(initial);
    const approvalHash = initial.approvalHash;
    if (!approvalHash) throw new Error("Outbox dispatch requires an exact approval.");
    const dispatched = this.store.beginOutboxDispatch(id, approvalHash);

    try {
      const receipt = await this.send(action);
      return {
        status: "SUCCEEDED",
        message: this.store.completeOutboxMessage(dispatched.id, receipt),
      };
    } catch (error) {
      const reason = this.safeError(error, action.token);
      if (error instanceof DispatchFailure && error.safeToFail) {
        return {
          status: "FAILED",
          message: this.store.failOutboxMessage(dispatched.id, reason),
          reason,
        };
      }

      let message: OutboxMessage;
      try {
        message = this.store.markOutboxUnknown(dispatched.id, reason);
      } catch (stateError) {
        const stateReason = `Dispatch outcome is ambiguous and state persistence failed: ${this.safeError(stateError, action.token)}`;
        throw new Error(stateReason);
      }
      return this.reconcileUnknown(message, action, reason);
    }
  }

  async reconcile(id: string): Promise<GitHubOutboxDispatchResult> {
    const message = this.store.getOutboxMessage(id);
    if (message.state !== "UNKNOWN") {
      return {
        status: message.state === "SUCCEEDED" || message.state === "FAILED" || message.state === "CANCELLED"
          ? "ALREADY_SETTLED"
          : "UNKNOWN",
        message,
        ...(message.state === "SUCCEEDED" || message.state === "FAILED" || message.state === "CANCELLED"
          ? {}
          : { reason: "Only an UNKNOWN Outbox message can be reconciled against GitHub." }),
      };
    }
    const action = this.prepare(message);
    return this.reconcileUnknown(message, action);
  }

  private prepare(message: OutboxMessage): PreparedAction {
    if (!this.externalSources.enabled) {
      throw new Error("External Sources are disabled; GitHub Outbox dispatch is unavailable.");
    }
    if (!this.store.getFeatureFlags().externalSources) {
      throw new Error("External Sources Feature Flag is disabled.");
    }
    if (message.target.sourceKind !== "github") {
      throw new Error("This dispatcher only accepts GitHub Outbox targets.");
    }
    const config = githubSourcesOf(this.externalSources).find((source) =>
      source.instanceId === message.target.sourceInstanceId);
    if (!config || config.repository !== message.target.sourceInstanceId) {
      throw new Error("The Outbox target is not a configured GitHub Source.");
    }
    const token = this.env[config.tokenEnv];
    if (!token) {
      throw new Error(`GitHub Outbox credential ${config.tokenEnv} is not configured.`);
    }
    const base = { config, token, message, target: message.target };

    if (message.target.kind === "github_issue_comment") {
      if (message.actionKind !== "github.comment.create") {
        throw new Error("GitHub comment target requires actionKind github.comment.create.");
      }
      if (message.target.locator !== message.target.externalThreadKey) {
        throw new Error("GitHub comment target must match the subscribed external Thread.");
      }
      return { ...base, kind: "github_issue_comment", payload: commentPayloadSchema.parse(message.payload) };
    }
    if (message.target.kind === "github_pull_request") {
      if (message.actionKind !== "github.pull_request.create") {
        throw new Error("GitHub Pull Request target requires actionKind github.pull_request.create.");
      }
      return { ...base, kind: "github_pull_request", payload: pullRequestPayloadSchema.parse(message.payload) };
    }
    if (message.target.kind === "github_git_ref") {
      if (message.actionKind !== "github.git_ref.push") {
        throw new Error("GitHub Git Ref target requires actionKind github.git_ref.push.");
      }
      const payload = gitRefPayloadSchema.parse(message.payload);
      if (message.target.locator !== `git_ref:${payload.ref}`) {
        throw new Error("GitHub Git Ref target locator does not match the approved ref.");
      }
      return { ...base, kind: "github_git_ref", payload };
    }
    throw new Error("Legacy Outbox actions cannot use the GitHub dispatcher.");
  }

  private async send(action: PreparedAction): Promise<Record<string, unknown>> {
    if (action.kind === "github_issue_comment") return this.sendComment(action);
    if (action.kind === "github_pull_request") return this.sendPullRequest(action);
    return this.sendGitRef(action);
  }

  private async sendComment(
    action: Extract<PreparedAction, { kind: "github_issue_comment" }>,
  ): Promise<Record<string, unknown>> {
    const number = githubLocatorNumber(action.target.locator);
    const response = await this.http(action, `/repos/${action.config.repository}/issues/${number}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: action.payload.body }),
    });
    this.requireSuccessfulWrite(response, "GitHub rejected the approved comment.");
    const comment = parseComment(response.data);
    if (!comment) throw new DispatchFailure("GitHub accepted the comment but returned no verifiable comment ID.", false);

    const verified = await this.http(
      action,
      `/repos/${action.config.repository}/issues/comments/${comment.id}`,
      { method: "GET" },
    );
    if (!verified || verified.status < 200 || verified.status >= 300) {
      throw new DispatchFailure("Comment was submitted but its GitHub receipt could not be read.", false);
    }
    const verifiedComment = parseComment(verified.data);
    if (!verifiedComment || verifiedComment.body !== action.payload.body) {
      throw new DispatchFailure("GitHub comment receipt does not match the exact approved body.", false);
    }
    if (verifiedComment.issue_url && !verifiedComment.issue_url.endsWith(`/issues/${number}`)) {
      throw new DispatchFailure("GitHub comment receipt points to a different Issue or Pull Request.", false);
    }
    return this.receipt(action, `comment:${verifiedComment.id}`, {
      remoteUrl: verifiedComment.html_url,
      bodyDigest: sha256(action.payload.body),
    });
  }

  private async sendPullRequest(
    action: Extract<PreparedAction, { kind: "github_pull_request" }>,
  ): Promise<Record<string, unknown>> {
    const response = await this.http(action, `/repos/${action.config.repository}/pulls`, {
      method: "POST",
      body: JSON.stringify({
        title: action.payload.title,
        head: action.payload.head,
        base: action.payload.base,
        ...(action.payload.body === undefined ? {} : { body: action.payload.body }),
        ...(action.payload.draft === undefined ? {} : { draft: action.payload.draft }),
      }),
    });
    this.requireSuccessfulWrite(response, "GitHub rejected the approved Pull Request.");
    const created = parsePullRequest(response.data);
    if (!created) throw new DispatchFailure("GitHub accepted the Pull Request but returned no verifiable number.", false);

    const verified = await this.http(
      action,
      `/repos/${action.config.repository}/pulls/${created.number}`,
      { method: "GET" },
    );
    if (verified.status < 200 || verified.status >= 300) {
      throw new DispatchFailure("Pull Request was submitted but its GitHub receipt could not be read.", false);
    }
    const pull = parsePullRequest(verified.data);
    if (!pull || !matchesPullRequest(pull, action.payload)) {
      throw new DispatchFailure("GitHub Pull Request receipt does not match the exact approved payload.", false);
    }
    return this.receipt(action, `pull_request:${pull.number}`, {
      remoteUrl: pull.html_url,
      headSha: pull.head.sha,
      state: pull.state,
    });
  }

  private async sendGitRef(
    action: Extract<PreparedAction, { kind: "github_git_ref" }>,
  ): Promise<Record<string, unknown>> {
    const existing = await this.readGitRef(action, action.payload.ref);
    if (existing) {
      if (existing.object?.sha?.toLowerCase() !== action.payload.expectedSha?.toLowerCase()) {
        throw new DispatchFailure("Remote Git Ref no longer matches the approved expected SHA.", true);
      }
      const updated = await this.http(action, `/repos/${action.config.repository}/git/refs/${gitRefApiPath(action.payload.ref)}`, {
        method: "PATCH",
        body: JSON.stringify({ sha: action.payload.sha, force: false }),
      });
      this.requireSuccessfulWrite(updated, "GitHub rejected the approved Git Ref update.");
    } else {
      if (action.payload.expectedSha !== null) {
        throw new DispatchFailure("Approved expected Git Ref does not exist; refusing to create it.", true);
      }
      const created = await this.http(action, `/repos/${action.config.repository}/git/refs`, {
        method: "POST",
        body: JSON.stringify({ ref: action.payload.ref, sha: action.payload.sha }),
      });
      this.requireSuccessfulWrite(created, "GitHub rejected the approved Git Ref creation.");
    }

    const verified = await this.readGitRef(action, action.payload.ref);
    if (!verified || verified.object?.sha?.toLowerCase() !== action.payload.sha.toLowerCase()) {
      throw new DispatchFailure("GitHub Git Ref receipt does not point to the approved commit SHA.", false);
    }
    return this.receipt(action, `git_ref:${action.payload.ref}`, {
      remoteSha: verified.object?.sha ?? null,
    });
  }

  private async reconcileUnknown(
    message: OutboxMessage,
    action: PreparedAction,
    priorReason?: string,
  ): Promise<GitHubOutboxDispatchResult> {
    try {
      const reconciled = await this.findRemoteReceipt(action);
      if (reconciled) {
        return {
          status: "SUCCEEDED",
          message: this.store.reconcileOutboxMessage({
            id: message.id,
            found: true,
            receipt: reconciled,
          }),
        };
      }
      const reason = priorReason
        ? `${priorReason}; no unique matching GitHub action was found. Manual review required.`
        : "No unique matching GitHub action was found. Manual review required.";
      return {
        status: "UNKNOWN",
        message: this.store.reconcileOutboxMessage({
          id: message.id,
          found: null,
          reason,
        }),
        reason,
      };
    } catch (error) {
      const reason = `GitHub reconciliation failed: ${this.safeError(error, action.token)}`;
      return {
        status: "UNKNOWN",
        message: this.store.reconcileOutboxMessage({
          id: message.id,
          found: null,
          reason,
        }),
        reason,
      };
    }
  }

  private async findRemoteReceipt(action: PreparedAction): Promise<Record<string, unknown> | null> {
    if (action.kind === "github_issue_comment") {
      const number = githubLocatorNumber(action.target.locator);
      const matches: GitHubComment[] = [];
      const lowerBound = reconciliationLowerBound(action.message);
      for (let page = 1; page <= 10; page += 1) {
        const result = await this.http(
          action,
          `/repos/${action.config.repository}/issues/${number}/comments?per_page=100&page=${page}`,
          { method: "GET" },
        );
        if (result.status < 200 || result.status >= 300 || !Array.isArray(result.data)) {
          throw new DispatchFailure("GitHub comments could not be queried for reconciliation.", false);
        }
        const comments = result.data.map(parseComment).filter((item): item is GitHubComment => item !== null);
        matches.push(...comments.filter((comment) =>
          comment.body === action.payload.body &&
          timestampInWindow(comment.created_at, lowerBound, this.now().getTime())));
        if (comments.length < 100) break;
      }
      if (matches.length !== 1) return null;
      const match = matches[0]!;
      return this.receipt(action, `comment:${match.id}`, {
        remoteUrl: match.html_url,
        bodyDigest: sha256(action.payload.body),
      });
    }

    if (action.kind === "github_pull_request") {
      const query = new URLSearchParams({
        state: "all",
        head: action.payload.head,
        base: action.payload.base,
        per_page: "100",
      });
      const result = await this.http(
        action,
        `/repos/${action.config.repository}/pulls?${query.toString()}`,
        { method: "GET" },
      );
      if (result.status < 200 || result.status >= 300 || !Array.isArray(result.data)) {
        throw new DispatchFailure("GitHub Pull Requests could not be queried for reconciliation.", false);
      }
      const matches = result.data
        .map(parsePullRequest)
        .filter((item): item is GitHubPullRequest => item !== null)
        .filter((pull) => matchesPullRequest(pull, action.payload))
        .filter((pull) => timestampInWindow(
          pull.created_at,
          reconciliationLowerBound(action.message),
          this.now().getTime(),
        ));
      if (matches.length !== 1) return null;
      const pull = matches[0]!;
      return this.receipt(action, `pull_request:${pull.number}`, {
        remoteUrl: pull.html_url,
        headSha: pull.head.sha,
        state: pull.state,
      });
    }

    const ref = await this.readGitRef(action, action.payload.ref);
    if (!ref || ref.object?.sha?.toLowerCase() !== action.payload.sha.toLowerCase()) return null;
    return this.receipt(action, `git_ref:${action.payload.ref}`, {
      remoteSha: ref.object?.sha ?? null,
    });
  }

  private receipt(
    action: PreparedAction,
    externalId: string,
    extra: Record<string, unknown>,
  ): Record<string, unknown> {
    return {
      externalId,
      actionKind: action.message.actionKind,
      payloadDigest: action.message.payloadDigest,
      targetDigest: action.message.targetDigest,
      reconciliationKey: action.message.reconciliationKey,
      verifiedAt: this.now().toISOString(),
      ...extra,
    };
  }

  private async readGitRef(
    action: Extract<PreparedAction, { kind: "github_git_ref" }>,
    ref: string,
  ): Promise<GitHubRef | null> {
    const response = await this.http(
      action,
      `/repos/${action.config.repository}/git/ref/${gitRefApiPath(ref)}`,
      { method: "GET" },
    );
    if (response.status === 404) return null;
    if (response.status < 200 || response.status >= 300) {
      throw new DispatchFailure(`GitHub Git Ref could not be read (HTTP ${response.status}).`, true);
    }
    const parsed = parseGitRef(response.data);
    if (!parsed) throw new DispatchFailure("GitHub returned an invalid Git Ref receipt.", false);
    return parsed;
  }

  private requireSuccessfulWrite(response: HttpResult, message: string): void {
    if (response.status >= 200 && response.status < 300) return;
    const safe = ![
      408, 409, 425, 429,
    ].includes(response.status) && response.status >= 400 && response.status < 500;
    throw new DispatchFailure(`${message} HTTP ${response.status}.`, safe);
  }

  private async http(
    action: PreparedAction,
    pathOrUrl: string,
    input: { method: "GET" | "POST" | "PATCH"; body?: string },
  ): Promise<HttpResult> {
    const base = new URL(action.config.apiBaseUrl);
    const url = new URL(pathOrUrl, base);
    if (url.origin !== base.origin) {
      throw new DispatchFailure("GitHub request attempted to leave the configured API origin.", true);
    }
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${action.token}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "pi-superagent-github-outbox",
    };
    if (input.body !== undefined) headers["content-type"] = "application/json";

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: input.method,
        headers,
        redirect: "error",
        ...(input.body === undefined ? {} : { body: input.body }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new DispatchFailure(
        `GitHub request outcome is unknown after transport failure: ${error instanceof Error ? error.message : String(error)}`,
        false,
      );
    }

    const text = await response.text().catch(() => "");
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text) as unknown;
      } catch {
        data = null;
      }
    }
    return { status: response.status, headers: response.headers, data };
  }

  private safeError(error: unknown, token: string): string {
    const raw = error instanceof Error ? error.message : String(error);
    return (token ? raw.replaceAll(token, "[REDACTED]") : raw)
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
      .slice(0, 2000);
  }
}

function githubLocatorNumber(locator: string): number {
  const match = /^(?:issue|pull_request):([1-9]\d*)$/.exec(locator);
  if (!match) throw new Error("GitHub comment target locator is invalid.");
  const value = Number(match[1]);
  if (!Number.isSafeInteger(value)) throw new Error("GitHub target number is outside the safe integer range.");
  return value;
}

function gitRefApiPath(ref: string): string {
  return ref.replace(/^refs\//, "").split("/").map(encodeURIComponent).join("/");
}

function matchesPullRequest(
  pull: GitHubPullRequest,
  payload: z.infer<typeof pullRequestPayloadSchema>,
): boolean {
  return pull.title === payload.title &&
    (pull.body ?? "") === (payload.body ?? "") &&
    pull.head.ref === payload.head.replace(/^[^:]+:/, "") &&
    pull.base.ref === payload.base.replace(/^[^:]+:/, "") &&
    (payload.draft === undefined || Boolean(pull.draft) === payload.draft);
}

function parseComment(value: unknown): GitHubComment | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== "number" ||
    !Number.isSafeInteger(record.id) ||
    (record.body !== null && typeof record.body !== "string") ||
    typeof record.html_url !== "string"
  ) return null;
  return {
    id: record.id,
    body: record.body as string | null,
    html_url: record.html_url,
    ...(typeof record.issue_url === "string" ? { issue_url: record.issue_url } : {}),
    ...(typeof record.created_at === "string" ? { created_at: record.created_at } : {}),
  };
}

function parsePullRequest(value: unknown): GitHubPullRequest | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const head = parseNamedSha(record.head);
  const base = parseNamedSha(record.base);
  if (
    typeof record.number !== "number" ||
    !Number.isSafeInteger(record.number) ||
    typeof record.title !== "string" ||
    (record.body !== null && record.body !== undefined && typeof record.body !== "string") ||
    typeof record.html_url !== "string" ||
    typeof record.state !== "string" ||
    !head ||
    !base
  ) return null;
  return {
    number: record.number,
    title: record.title,
    body: typeof record.body === "string" ? record.body : null,
    html_url: record.html_url,
    ...(typeof record.created_at === "string" ? { created_at: record.created_at } : {}),
    ...(typeof record.draft === "boolean" ? { draft: record.draft } : {}),
    state: record.state,
    head,
    base,
  };
}

function parseNamedSha(value: unknown): { ref: string; sha: string } | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  return typeof record.ref === "string" && typeof record.sha === "string"
    ? { ref: record.ref, sha: record.sha }
    : null;
}

function parseGitRef(value: unknown): GitHubRef | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.ref !== "string") return null;
  const object = typeof record.object === "object" && record.object !== null
    ? record.object as Record<string, unknown>
    : null;
  return {
    ref: record.ref,
    ...(typeof object?.sha === "string" ? { object: { sha: object.sha } } : {}),
  };
}

function reconciliationLowerBound(message: OutboxMessage): number {
  const approvedAt = message.approvedAt ? Date.parse(message.approvedAt) : Number.NaN;
  const createdAt = Date.parse(message.createdAt);
  const reference = Number.isFinite(approvedAt) ? approvedAt : createdAt;
  return reference - 60_000;
}

function timestampInWindow(value: string | undefined, lowerBound: number, upperBound: number): boolean {
  if (!value) return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) &&
    timestamp >= lowerBound &&
    timestamp <= upperBound + 60_000;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
