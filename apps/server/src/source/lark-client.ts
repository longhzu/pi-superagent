// Feishu (Lark) Open API reader/writer used by the M3.2 Source.
//
// Shapes follow the pinned donor dsh-superagent-prototype@8c32a9dc (src/sources/feishu-read.ts,
// feishu-trigger.ts): message ids `om_...`, chat ids `oc_...`, open ids `ou_...`, app ids `cli_...`,
// thread ids `ot_`/`omt_...`, and the rule that a page claiming more data without an advancing
// page_token is an error rather than a silently truncated history. No SDK is imported: the runtime
// stays dependency-free exactly like the GitHub Source, and the donor's CLI transport is replaced by
// fetch so the ControlPlane owns the credential, the timeout and the origin pin.
export const LARK_MESSAGE_ID = /^om_[A-Za-z0-9_-]{1,64}$/;
export const LARK_CHAT_ID = /^oc_[A-Za-z0-9_-]{1,64}$/;
export const LARK_THREAD_ID = /^omt?_[A-Za-z0-9_-]{1,64}$/;
export const LARK_OPEN_ID = /^ou_[A-Za-z0-9_-]{1,64}$/;
export const LARK_APP_ID = /^cli_[A-Za-z0-9_-]{1,64}$/;

export type LarkErrorKind = "rate_limit" | "transient" | "authentication" | "access" | "protocol";

export class LarkHttpError extends Error {
  constructor(
    readonly kind: LarkErrorKind,
    message: string,
    readonly status: number | null,
    readonly code: number | null,
    readonly retryAt: string | null,
  ) {
    super(message);
    this.name = "LarkHttpError";
  }
}

export interface LarkSender {
  id: string;
  name?: string;
  sender_type: string;
  open_bot_id?: string;
}

export interface LarkMention {
  key: string;
  name?: string;
  id?: string;
}

export interface LarkMessage {
  message_id: string;
  chat_id: string;
  msg_type: string;
  create_time: string;
  update_time?: string;
  deleted?: boolean;
  root_id?: string;
  parent_id?: string;
  thread_id?: string;
  sender: LarkSender;
  body?: { content?: string };
  mentions?: LarkMention[];
}

export interface LarkPage<T> {
  items: T[];
  hasMore: boolean;
  pageToken: string | null;
}

export interface LarkListOptions {
  startTimeSeconds?: string | null;
  endTimeSeconds?: string | null;
  sortOrder?: "ByCreateTimeAsc" | "ByCreateTimeDesc";
  pageSize?: number;
  pageToken?: string | null;
}

export interface LarkTransport {
  listChatMessages(chatId: string, options?: LarkListOptions): Promise<LarkPage<LarkMessage>>;
  listThreadMessages(threadId: string, options?: LarkListOptions): Promise<LarkPage<LarkMessage>>;
  getMessage(messageId: string): Promise<LarkMessage | null>;
  replyMessage(messageId: string, content: string, uuid: string): Promise<string>;
  sendToChat(chatId: string, content: string, uuid: string): Promise<string>;
}

export interface LarkClientOptions {
  appId: string;
  appSecret: string;
  apiBaseUrl?: string;
  timeoutMs?: number;
  userAgent?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

// Documented Feishu/Lark tenant error codes. Anything unclassified stays "protocol" so a cursor never
// advances on a response the ControlPlane does not understand.
const AUTHENTICATION_CODES = new Set([99991661, 99991663, 99991665, 99991666]);
const ACCESS_CODES = new Set([99991668, 99991672, 230001, 230002, 230003, 230004, 234001]);
const RATE_LIMIT_CODES = new Set([94020, 94021, 11232]);

export class LarkClient implements LarkTransport {
  private readonly apiBaseUrl: URL;
  private readonly baseOrigin: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private token: { value: string; expiresAt: number } | null = null;
  private tokenFlight: Promise<string> | null = null;

  constructor(private readonly options: LarkClientOptions) {
    if (!LARK_APP_ID.test(options.appId)) throw new Error("Feishu Source appId must be a cli_ App ID.");
    if (!options.appSecret.trim()) throw new Error("Feishu Source appSecret is not configured.");
    this.apiBaseUrl = new URL(options.apiBaseUrl ?? "https://open.feishu.cn");
    this.baseOrigin = this.apiBaseUrl.origin;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.now = options.now ?? (() => new Date());
  }

  async listChatMessages(chatId: string, listOptions: LarkListOptions = {}): Promise<LarkPage<LarkMessage>> {
    requireId(LARK_CHAT_ID, chatId, "Feishu chat id is malformed.");
    const query: Record<string, string> = {
      container_id_type: "chat",
      container_id: chatId,
      sort: listOptions.sortOrder ?? "ByCreateTimeAsc",
      page_size: String(listOptions.pageSize ?? 50),
    };
    if (listOptions.startTimeSeconds) query.start_time = listOptions.startTimeSeconds;
    if (listOptions.endTimeSeconds) query.end_time = listOptions.endTimeSeconds;
    if (listOptions.pageToken) query.page_token = listOptions.pageToken;
    const data = await this.requestJson<{ items?: unknown[]; has_more?: boolean; page_token?: string | null }>(
      "GET",
      "/open-apis/im/v1/messages",
      { query },
    );
    return toPage(data, `chat ${chatId}`, listOptions.pageToken ?? null);
  }

  async listThreadMessages(threadId: string, listOptions: LarkListOptions = {}): Promise<LarkPage<LarkMessage>> {
    requireId(LARK_THREAD_ID, threadId, "Feishu thread id is malformed.");
    const query: Record<string, string> = {
      sort: listOptions.sortOrder ?? "ByCreateTimeAsc",
      page_size: String(listOptions.pageSize ?? 50),
    };
    if (listOptions.pageToken) query.page_token = listOptions.pageToken;
    const data = await this.requestJson<{ items?: unknown[]; has_more?: boolean; page_token?: string | null }>(
      "GET",
      `/open-apis/im/v1/threads/${encodeURIComponent(threadId)}/messages`,
      { query },
    );
    return toPage(data, `thread ${threadId}`, listOptions.pageToken ?? null);
  }

  async getMessage(messageId: string): Promise<LarkMessage | null> {
    const items = await this.getMessages([messageId]);
    return items.find((item) => item.message_id === messageId) ?? null;
  }

  async getMessages(messageIds: string[]): Promise<LarkMessage[]> {
    const items = messageIds.filter((id) => LARK_MESSAGE_ID.test(id));
    if (items.length === 0) return [];
    const data = await this.requestJson<{ messages?: unknown[] }>(
      "GET",
      "/open-apis/im/v1/messages/mget",
      { query: { message_ids: items.join(",") } },
    );
    return (Array.isArray(data.messages) ? data.messages : []).flatMap((item) => (isMessage(item) ? [item] : []));
  }

  async replyMessage(messageId: string, content: string, uuid: string): Promise<string> {
    requireId(LARK_MESSAGE_ID, messageId, "Feishu reply target id is malformed.");
    const data = await this.requestJson<{ message_id?: string }>(
      "POST",
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
      { body: { content, msg_type: "text", uuid }, query: { user_id_type: "open_id" } },
    );
    return requireMessageId(data.message_id);
  }

  async sendToChat(chatId: string, content: string, uuid: string): Promise<string> {
    requireId(LARK_CHAT_ID, chatId, "Feishu chat target id is malformed.");
    const data = await this.requestJson<{ message_id?: string }>(
      "POST",
      "/open-apis/im/v1/messages",
      { body: { receive_id: chatId, content, msg_type: "text", uuid }, query: { receive_id_type: "chat_id" } },
    );
    return requireMessageId(data.message_id);
  }

  /** Fetches a tenant access token at most once per expiry window, even under concurrent callers. */
  private async tenantToken(): Promise<string> {
    const nowMs = this.now().getTime();
    if (this.token && this.token.expiresAt > nowMs + 60_000) return this.token.value;
    if (this.tokenFlight) return this.tokenFlight;
    this.tokenFlight = (async () => {
      try {
        const response = await this.raw("POST", "/open-apis/auth/v3/tenant_access_token/internal", {
          body: { app_id: this.options.appId, app_secret: this.options.appSecret },
        });
        const payload = await readJsonBody(response);
        const code = typeof payload.code === "number" ? payload.code : null;
        if (response.status !== 200 || code !== 0) {
          throw new LarkHttpError(
            classify(response.status, code),
            `Feishu rejected the Source application credentials (HTTP ${response.status}, code ${code ?? "none"}).`,
            response.status,
            code,
            null,
          );
        }
        const token = typeof payload.tenant_access_token === "string" ? payload.tenant_access_token : "";
        const expire = Number(payload.expire ?? 0);
        if (!token || !Number.isFinite(expire) || expire <= 0) {
          throw new LarkHttpError("protocol", "Feishu returned a tenant token without a usable expiry.", response.status, code, null);
        }
        this.token = { value: token, expiresAt: nowMs + expire * 1_000 };
        return token;
      } finally {
        // A rejected attempt must not stay parked, or every later caller inherits the failure.
        this.tokenFlight = null;
      }
    })();
    return this.tokenFlight;
  }

  private async requestJson<T>(
    method: "GET" | "POST",
    path: string,
    input: { query?: Record<string, string>; body?: Record<string, unknown> } = {},
  ): Promise<T> {
    const token = await this.tenantToken();
    const response = await this.raw(method, path, {
      ...(input.query ? { query: input.query } : {}),
      ...(input.body ? { body: input.body } : {}),
      token,
    });
    const payload = await readJsonBody(response);
    const code = typeof payload.code === "number" ? payload.code : null;
    if (!response.ok || code !== 0) {
      const kind = classify(response.status, code);
      throw new LarkHttpError(
        kind,
        `Feishu ${method} ${path} failed (HTTP ${response.status}, code ${code ?? "none"}).`,
        response.status,
        code,
        kind === "rate_limit" || kind === "transient" ? retryAtFrom(response, this.now) : null,
      );
    }
    return (payload.data ?? {}) as T;
  }

  private async raw(
    method: "GET" | "POST",
    path: string,
    input: { query?: Record<string, string>; body?: Record<string, unknown>; token?: string },
  ): Promise<Response> {
    const url = new URL(path, this.apiBaseUrl);
    if (url.origin !== this.baseOrigin) {
      throw new LarkHttpError("protocol", "Feishu request attempted to leave the configured API origin.", null, null, null);
    }
    for (const [key, value] of Object.entries(input.query ?? {})) url.searchParams.set(key, value);
    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": this.options.userAgent ?? "pi-superagent-feishu-source",
    };
    if (input.token) headers.authorization = `Bearer ${input.token}`;
    let body: string | undefined;
    if (input.body !== undefined) {
      headers["content-type"] = "application/json; charset=utf-8";
      body = JSON.stringify(input.body);
    }
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new LarkHttpError("transient", `Feishu request failed before a response: ${message}`, null, null, null);
    }
    return response;
  }
}

function requireId(pattern: RegExp, value: string, message: string): void {
  if (!pattern.test(value)) throw new LarkHttpError("protocol", message, null, null, null);
}

function toPage(data: { items?: unknown[]; has_more?: boolean; page_token?: string | null }, scope: string, previousToken: string | null): LarkPage<LarkMessage> {
  const items = (Array.isArray(data.items) ? data.items : []).flatMap((item) => (isMessage(item) ? [item] : []));
  const hasMore = data.has_more === true;
  const token = typeof data.page_token === "string" && data.page_token !== "" ? data.page_token : null;
  // Donor rule: a claim of more data without an advancing token means the history is incomplete, and an
  // incomplete history must never be mistaken for a complete poll.
  if (hasMore && (!token || token === previousToken)) {
    throw new LarkHttpError("protocol", `Feishu pagination for ${scope} did not advance; the returned history is incomplete.`, null, null, null);
  }
  return { items, hasMore, pageToken: hasMore ? token : null };
}

function isMessage(value: unknown): value is LarkMessage {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const sender = record.sender as Record<string, unknown> | undefined;
  return typeof record.message_id === "string"
    && LARK_MESSAGE_ID.test(record.message_id)
    && typeof record.chat_id === "string"
    && LARK_CHAT_ID.test(record.chat_id)
    && typeof record.msg_type === "string"
    && typeof record.create_time === "string"
    && typeof sender === "object"
    && sender !== null
    && typeof sender.id === "string";
}

async function readJsonBody(response: Response): Promise<Record<string, unknown>> {
  try {
    return await response.json() as Record<string, unknown>;
  } catch {
    throw new LarkHttpError("protocol", "Feishu Source received a non-JSON body.", response.status, null, null);
  }
}

function classify(status: number, code: number | null): LarkErrorKind {
  if (code !== null && RATE_LIMIT_CODES.has(code)) return "rate_limit";
  if (status === 429) return "rate_limit";
  if (code !== null && AUTHENTICATION_CODES.has(code)) return "authentication";
  if (status === 401) return "authentication";
  if (code !== null && ACCESS_CODES.has(code)) return "access";
  if (status === 403) return "access";
  if (status >= 500) return "transient";
  return "protocol";
}

function retryAtFrom(response: Response, now: () => Date): string | null {
  const value = response.headers.get("retry-after");
  if (!value) return null;
  if (/^\d+$/.test(value)) return new Date(now().getTime() + Number(value) * 1_000).toISOString();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function requireMessageId(value: unknown): string {
  if (typeof value !== "string" || !LARK_MESSAGE_ID.test(value)) {
    throw new LarkHttpError("protocol", "Feishu accepted a write without returning a message id.", null, null, null);
  }
  return value;
}
