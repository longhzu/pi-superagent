export interface GitHubConditionalHeaders {
  etag?: string;
  lastModified?: string;
}

export interface GitHubPage<T> {
  status: 200 | 304;
  data: T | null;
  etag: string | null;
  lastModified: string | null;
  nextUrl: string | null;
  rateLimitRemaining: number | null;
  rateLimitResetAt: string | null;
}

export interface GitHubPageRequest {
  pathOrUrl: string;
  conditional?: GitHubConditionalHeaders;
}

export interface GitHubReader {
  getPage<T>(input: GitHubPageRequest): Promise<GitHubPage<T>>;
}

export class GitHubHttpError extends Error {
  constructor(
    readonly kind: "rate_limit" | "transient" | "authentication" | "access" | "protocol",
    message: string,
    readonly status: number | null,
    readonly retryAt: string | null,
  ) {
    super(message);
    this.name = "GitHubHttpError";
  }
}

export interface GitHubClientOptions {
  /** A static token, or a provider that returns a current one. Exactly one of the two. */
  token?: string;
  /**
   * Used by a long-running plane whose credential is a GitHub App installation token that expires: the
   * provider re-mints before expiry instead of the client holding a string that goes stale an hour later.
   */
  getToken?: () => Promise<string>;
  apiBaseUrl?: string;
  userAgent?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class GitHubClient implements GitHubReader {
  private readonly apiBaseUrl: URL;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly staticToken: string | null;
  private readonly tokenProvider: (() => Promise<string>) | null;

  constructor(private readonly options: GitHubClientOptions) {
    const hasToken = typeof options.token === "string" && options.token.trim() !== "";
    const hasProvider = typeof options.getToken === "function";
    // Both, or neither, is a configuration error rather than a precedence rule: silently preferring one
    // would let a stale static token win over a live provider, which is the failure being fixed.
    if (hasToken === hasProvider) {
      throw new Error("GitHub client needs exactly one of token or getToken, and the token must not be blank.");
    }
    this.staticToken = hasToken ? (options.token as string).trim() : null;
    this.tokenProvider = hasProvider ? (options.getToken as () => Promise<string>) : null;
    this.apiBaseUrl = new URL(options.apiBaseUrl ?? "https://api.github.com");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  async getPage<T>(input: GitHubPageRequest): Promise<GitHubPage<T>> {
    const url = new URL(input.pathOrUrl, this.apiBaseUrl);
    if (url.origin !== this.apiBaseUrl.origin) {
      throw new GitHubHttpError("protocol", "GitHub pagination attempted to leave the configured API origin.", null, null);
    }
    const token = this.tokenProvider ? await this.tokenProvider() : this.staticToken;
    if (!token) throw new GitHubHttpError("protocol", "GitHub client has no usable credential.", null, null);
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": this.options.userAgent ?? "pi-superagent-github-source",
    };
    if (input.conditional?.etag) headers["if-none-match"] = input.conditional.etag;
    if (input.conditional?.lastModified) headers["if-modified-since"] = input.conditional.lastModified;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new GitHubHttpError("transient", `GitHub request failed before a response: ${message}`, null, null);
    }

    const rateLimitRemaining = parseIntegerHeader(response.headers.get("x-ratelimit-remaining"));
    const rateLimitReset = parseIntegerHeader(response.headers.get("x-ratelimit-reset"));
    const rateLimitResetAt = rateLimitReset === null ? null : new Date(rateLimitReset * 1000).toISOString();
    if (response.status === 304) {
      return {
        status: 304,
        data: null,
        etag: response.headers.get("etag"),
        lastModified: response.headers.get("last-modified"),
        nextUrl: null,
        rateLimitRemaining,
        rateLimitResetAt,
      };
    }

    if (!response.ok) {
      const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
      if (response.status === 401) {
        throw new GitHubHttpError("authentication", "GitHub rejected the configured Source credential.", 401, null);
      }
      if (response.status === 429 || (response.status === 403 && (rateLimitRemaining === 0 || retryAfter !== null))) {
        throw new GitHubHttpError(
          "rate_limit",
          "GitHub Source is rate limited; the previous cursor will be retained.",
          response.status,
          retryAfter ?? rateLimitResetAt,
        );
      }
      if (response.status === 403 || response.status === 404) {
        throw new GitHubHttpError(
          "access",
          `GitHub Source cannot access the configured repository (HTTP ${response.status}).`,
          response.status,
          null,
        );
      }
      if (response.status >= 500) {
        throw new GitHubHttpError(
          "transient",
          `GitHub Source received HTTP ${response.status}; the previous cursor will be retained.`,
          response.status,
          retryAfter,
        );
      }
      throw new GitHubHttpError("protocol", `GitHub Source received unexpected HTTP ${response.status}.`, response.status, null);
    }

    let data: T;
    try {
      data = await response.json() as T;
    } catch {
      throw new GitHubHttpError("protocol", "GitHub Source received invalid JSON.", response.status, null);
    }
    return {
      status: 200,
      data,
      etag: response.headers.get("etag"),
      lastModified: response.headers.get("last-modified"),
      nextUrl: parseNextLink(response.headers.get("link")),
      rateLimitRemaining,
      rateLimitResetAt,
    };
  }
}

function parseIntegerHeader(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseRetryAfter(value: string | null): string | null {
  if (!value) return null;
  if (/^\d+$/.test(value)) return new Date(Date.now() + Number(value) * 1000).toISOString();
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

export function parseNextLink(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const match = /^\s*<([^>]+)>\s*;\s*rel="?next"?\s*$/i.exec(part.trim());
    if (match?.[1]) return match[1];
  }
  return null;
}
