/**
 * In-process GitHub REST fixture for the M3.1 acceptance scripts.
 *
 * Only the transport is faked: GitHubClient and GitHubOutboxDispatcher run
 * unmodified against it, so a rehearsal exercises the same code paths as a real
 * acceptance run. A rehearsal is never evidence that a gate passed.
 */
import { createHash } from "node:crypto";

export interface FixtureUser {
  id: number;
  login: string;
}

export interface FixtureIssue {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: string;
  html_url: string;
  created_at: string;
  updated_at: string;
  user: FixtureUser | null;
  pull_request?: { url: string };
}

export interface FixturePullRequest {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: string;
  draft: boolean;
  merged_at: string | null;
  html_url: string;
  created_at: string;
  updated_at: string;
  user: FixtureUser | null;
  head: { sha: string; ref: string };
  base: { sha: string; ref: string };
}

export interface FixtureReview {
  id: number;
  state: string;
  body: string | null;
  html_url: string;
  submitted_at: string | null;
  commit_id: string | null;
  user: FixtureUser | null;
}

export interface FixtureCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  head_sha: string;
  html_url: string | null;
  started_at: string | null;
  completed_at: string | null;
}

export interface FixtureComment {
  id: number;
  body: string | null;
  html_url: string;
  issue_url: string;
  created_at: string;
}

export interface FixtureGitRef {
  ref: string;
  object: { sha: string } | null;
}

export interface FixtureFault {
  method?: "GET" | "POST" | "PATCH";
  pathIncludes: string;
  /** Status returned instead of the normal result. */
  status?: number;
  /** Throw before any response, which models a transport failure. */
  transportFailure?: boolean;
  /** When true the request still mutates remote state before the failure response. */
  appliesWrite?: boolean;
  headers?: Record<string, string>;
  times?: number;
}

interface ConsumableFault extends FixtureFault {
  remaining: number;
}

export interface FixtureRequestLog {
  method: string;
  path: string;
  query: Record<string, string>;
  conditional: boolean;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex").slice(0, 24);
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(status === 304 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function latestIso(values: string[], fallback: string): string {
  let best = Number.NaN;
  let bestValue = "";
  for (const value of values) {
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed)) continue;
    if (!Number.isFinite(best) || parsed > best) {
      best = parsed;
      bestValue = value;
    }
  }
  return bestValue || fallback;
}

export class GitHubApiFixture {
  readonly repository: string;
  readonly token: string;
  readonly requests: FixtureRequestLog[] = [];
  readonly deliveredComments: FixtureComment[] = [];
  readonly createdPullRequests: FixturePullRequest[] = [];

  private readonly now: () => Date;
  private readonly issues: FixtureIssue[] = [];
  private readonly pullRequests: FixturePullRequest[] = [];
  private readonly reviews = new Map<number, FixtureReview[]>();
  private readonly checkRuns = new Map<string, FixtureCheckRun[]>();
  private readonly refs = new Map<string, string>();
  private readonly faults: ConsumableFault[] = [];
  private nextCommentId = 9_000;
  private writeCount = 0;

  constructor(options: { repository: string; token?: string; now?: () => Date }) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repository)) {
      throw new Error("Fixture repository must use owner/name format.");
    }
    this.repository = options.repository;
    this.token = options.token ?? "fixture-token-not-a-real-credential";
    this.now = options.now ?? (() => new Date());
  }

  get writes(): number {
    return this.writeCount;
  }

  get apiBaseUrl(): string {
    return "https://github-fixture.invalid";
  }

  /** Bound transport handed to GitHubClient and GitHubOutboxDispatcher. */
  fetch: typeof fetch = async (input, init) => {
    const url = input instanceof URL ? input : new URL(input.toString());
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const segments = url.pathname.split("/").filter((part) => part.length > 0);
    const query = Object.fromEntries(url.searchParams.entries());
    this.requests.push({
      method,
      path: url.pathname,
      query,
      conditional: headers.get("if-none-match") !== null,
    });
    if (headers.get("authorization") !== `Bearer ${this.token}`) {
      return jsonResponse(401, { message: "Bad credentials" });
    }
    const fault = this.takeFault(method, url.pathname);
    if (fault?.transportFailure) {
      throw new TypeError("Fixture transport failure before any response was received.");
    }
    if (fault?.status !== undefined && fault.appliesWrite !== true) {
      return this.faultResponse(fault);
    }
    const result = this.route(method, segments, query, init, headers.get("if-none-match"));
    return fault?.status !== undefined ? this.faultResponse(fault) : result;
  };

  addIssue(input: {
    number: number;
    title: string;
    body?: string | null;
    state?: string;
    updatedAt: string;
    createdAt?: string;
    actor?: FixtureUser | null;
  }): FixtureIssue {
    const issue: FixtureIssue = {
      id: 1_000 + input.number,
      number: input.number,
      title: input.title,
      body: input.body ?? null,
      state: input.state ?? "open",
      html_url: `https://github.example/${this.repository}/issues/${input.number}`,
      created_at: input.createdAt ?? input.updatedAt,
      updated_at: input.updatedAt,
      user: input.actor ?? { id: 7_001, login: "fixture-actor" },
    };
    this.issues.push(issue);
    return issue;
  }

  addPullRequest(input: {
    number: number;
    title: string;
    body?: string | null;
    state?: string;
    headSha: string;
    headRef: string;
    baseSha?: string;
    baseRef?: string;
    updatedAt: string;
    createdAt?: string;
    draft?: boolean;
    actor?: FixtureUser | null;
  }): FixturePullRequest {
    const pull: FixturePullRequest = {
      id: 500 + input.number,
      number: input.number,
      title: input.title,
      body: input.body ?? null,
      state: input.state ?? "open",
      draft: input.draft === true,
      merged_at: null,
      html_url: `https://github.example/${this.repository}/pull/${input.number}`,
      created_at: input.createdAt ?? input.updatedAt,
      updated_at: input.updatedAt,
      user: input.actor ?? { id: 7_002, login: "fixture-author" },
      head: { sha: input.headSha, ref: input.headRef },
      base: { sha: input.baseSha ?? "b".repeat(40), ref: input.baseRef ?? "main" },
    };
    this.pullRequests.push(pull);
    this.refs.set(`refs/heads/${input.headRef}`, input.headSha);
    return pull;
  }

  addReview(pullRequestNumber: number, input: {
    id: number;
    state: string;
    body?: string | null;
    commitId?: string | null;
    submittedAt?: string | null;
    actor?: FixtureUser | null;
  }): FixtureReview {
    const review: FixtureReview = {
      id: input.id,
      state: input.state,
      body: input.body ?? null,
      html_url: `https://github.example/${this.repository}/pull/${pullRequestNumber}#discussion_${input.id}`,
      submitted_at: input.submittedAt ?? null,
      commit_id: input.commitId ?? null,
      user: input.actor ?? { id: 7_003, login: "fixture-reviewer" },
    };
    const existing = this.reviews.get(pullRequestNumber) ?? [];
    existing.push(review);
    this.reviews.set(pullRequestNumber, existing);
    return review;
  }

  addCheckRun(input: {
    id: number;
    headSha: string;
    name?: string;
    status?: string;
    conclusion?: string | null;
    startedAt?: string | null;
    completedAt?: string | null;
  }): FixtureCheckRun {
    const checkRun: FixtureCheckRun = {
      id: input.id,
      name: input.name ?? "ci",
      status: input.status ?? "completed",
      conclusion: input.conclusion ?? "success",
      head_sha: input.headSha,
      html_url: `https://github.example/${this.repository}/actions/runs/${input.id}`,
      started_at: input.startedAt ?? null,
      completed_at: input.completedAt ?? null,
    };
    const existing = this.checkRuns.get(input.headSha) ?? [];
    existing.push(checkRun);
    this.checkRuns.set(input.headSha, existing);
    return checkRun;
  }

  setRef(fullRef: string, sha: string): void {
    this.refs.set(fullRef, sha);
  }

  readRef(fullRef: string): string | null {
    return this.refs.get(fullRef) ?? null;
  }

  commentsFor(number: number): FixtureComment[] {
    return this.deliveredComments.filter((comment) => comment.issue_url.endsWith(`/issues/${number}`));
  }

  fault(fault: FixtureFault): void {
    this.faults.push({ ...fault, remaining: fault.times ?? 1 });
  }

  resetRequests(): void {
    this.requests.length = 0;
  }

  private faultResponse(fault: ConsumableFault): Response {
    const status = fault.status ?? 502;
    return new Response(JSON.stringify({ message: "Fixture injected failure" }), {
      status,
      headers: { "content-type": "application/json", ...(fault.headers ?? {}) },
    });
  }

  private takeFault(method: string, pathname: string): ConsumableFault | null {
    for (let index = 0; index < this.faults.length; index += 1) {
      const fault = this.faults[index]!;
      if (fault.method !== undefined && fault.method !== method) continue;
      if (!pathname.includes(fault.pathIncludes)) continue;
      fault.remaining -= 1;
      if (fault.remaining <= 0) this.faults.splice(index, 1);
      return fault;
    }
    return null;
  }

  private route(
    method: string,
    segments: string[],
    query: Record<string, string>,
    init: RequestInit | undefined,
    ifNoneMatch: string | null,
  ): Response {
    if (segments[0] !== "repos" || `${segments[1]}/${segments[2]}` !== this.repository) {
      return jsonResponse(404, { message: "Fixture repository not found" });
    }
    const collection = segments[3] ?? "";
    const tail = segments.slice(4).map(decodeURIComponent);

    if (method === "GET" && collection === "issues" && tail.length === 0) {
      // The Issues API returns Issues and Pull Requests; Pull Requests carry a marker.
      const combined: Array<FixtureIssue | FixturePullRequest> = [
        ...this.issues,
        ...this.pullRequests.map((pull) => ({ ...pull, pull_request: { url: pull.html_url } })),
      ];
      const sorted = combined.sort((left, right) => Date.parse(right.updated_at) - Date.parse(left.updated_at));
      const since = query.since ? Date.parse(query.since) : Number.NaN;
      const filtered = Number.isFinite(since)
        ? sorted.filter((item) => Date.parse(item.updated_at) >= since)
        : sorted;
      return this.list(filtered, ifNoneMatch, "issues");
    }
    if (method === "GET" && collection === "issues" && tail[0] === "comments" && tail.length === 2) {
      const comment = this.deliveredComments.find((item) => String(item.id) === tail[1]);
      return comment
        ? jsonResponse(201, comment)
        : jsonResponse(404, { message: "No such comment" });
    }
    if (method === "GET" && collection === "issues" && tail.length === 2 && tail[1] === "comments") {
      return this.list(this.commentsFor(Number(tail[0])), ifNoneMatch, `comments:${tail[0]}`);
    }
    if (method === "POST" && collection === "issues" && tail.length === 2 && tail[1] === "comments") {
      const payload = this.body(init);
      if (typeof payload.body !== "string") return jsonResponse(422, { message: "body is required" });
      const comment: FixtureComment = {
        id: this.nextCommentId,
        body: payload.body,
        html_url: `https://github.example/${this.repository}/issues/${tail[0]}#issuecomment-${this.nextCommentId}`,
        issue_url: `https://github.example/${this.repository}/issues/${tail[0]}`,
        created_at: this.now().toISOString(),
      };
      this.nextCommentId += 1;
      this.deliveredComments.push(comment);
      this.writeCount += 1;
      return jsonResponse(201, comment);
    }
    if (method === "GET" && collection === "pulls" && tail.length === 0) {
      const visible = [...this.pullRequests, ...this.createdPullRequests]
        .sort((left, right) => Date.parse(right.updated_at) - Date.parse(left.updated_at));
      return this.list(visible, ifNoneMatch, "pulls");
    }
    if (method === "GET" && collection === "pulls" && tail.length === 1) {
      const pull = [...this.pullRequests, ...this.createdPullRequests].find((item) => item.number === Number(tail[0]));
      return pull ? jsonResponse(200, pull) : jsonResponse(404, { message: "No such Pull Request" });
    }
    if (method === "GET" && collection === "pulls" && tail.length === 2 && tail[1] === "reviews") {
      return this.list(this.reviews.get(Number(tail[0])) ?? [], ifNoneMatch, `reviews:${tail[0]}`);
    }
    if (method === "POST" && collection === "pulls" && tail.length === 0) {
      const payload = this.body(init);
      if (typeof payload.title !== "string" || typeof payload.head !== "string" || typeof payload.base !== "string") {
        return jsonResponse(422, { message: "title, head and base are required" });
      }
      const headRef = payload.head.includes(":") ? payload.head.split(":")[1]! : payload.head;
      const number = Math.max(0, ...this.allPulls().map((item) => item.number)) + 1;
      const pull: FixturePullRequest = {
        id: 500 + number,
        number,
        title: payload.title,
        body: typeof payload.body === "string" ? payload.body : null,
        state: "open",
        draft: payload.draft === true,
        merged_at: null,
        html_url: `https://github.example/${this.repository}/pull/${number}`,
        created_at: this.now().toISOString(),
        updated_at: this.now().toISOString(),
        user: { id: 7_004, login: "fixture-actor" },
        head: { sha: this.refs.get(`refs/heads/${headRef}`) ?? "c".repeat(40), ref: headRef },
        base: { sha: "b".repeat(40), ref: payload.base.includes(":") ? payload.base.split(":")[1]! : payload.base },
      };
      this.createdPullRequests.push(pull);
      this.writeCount += 1;
      return jsonResponse(201, pull);
    }
    if (method === "GET" && collection === "commits" && tail.length === 2 && tail[1] === "check-runs") {
      const runs = this.checkRuns.get(tail[0]!) ?? [];
      // The Checks API wraps results in an object, unlike the collection streams.
      return this.list(runs, ifNoneMatch, `checks:${tail[0]}`, { total_count: runs.length, check_runs: runs });
    }
    if (method === "GET" && collection === "git" && tail[0] === "ref" && tail.length >= 3) {
      const refName = `refs/${tail.slice(1).join("/")}`;
      const sha = this.refs.get(refName);
      if (!sha) return jsonResponse(404, { message: "No such ref" });
      const result: FixtureGitRef = { ref: refName, object: { sha } };
      return jsonResponse(200, result);
    }
    if (method === "POST" && collection === "git" && tail.length === 1 && tail[0] === "refs") {
      const payload = this.body(init);
      if (typeof payload.ref !== "string" || typeof payload.sha !== "string") {
        return jsonResponse(422, { message: "ref and sha are required" });
      }
      if (this.refs.has(payload.ref)) return jsonResponse(422, { message: "Ref already exists" });
      this.refs.set(payload.ref, payload.sha);
      this.writeCount += 1;
      const result: FixtureGitRef = { ref: payload.ref, object: { sha: payload.sha } };
      return jsonResponse(201, result);
    }
    if (method === "PATCH" && collection === "git" && tail[0] === "refs" && tail.length >= 2) {
      const refName = `refs/${tail.slice(1).join("/")}`;
      const payload = this.body(init);
      if (typeof payload.sha !== "string") return jsonResponse(422, { message: "sha is required" });
      if (!this.refs.has(refName)) return jsonResponse(404, { message: "No such ref" });
      this.refs.set(refName, payload.sha);
      this.writeCount += 1;
      const result: FixtureGitRef = { ref: refName, object: { sha: payload.sha } };
      return jsonResponse(200, result);
    }
    return jsonResponse(404, { message: `Unhandled fixture route ${method} ${segments.join("/")}` });
  }

  private allPulls(): FixturePullRequest[] {
    return [...this.pullRequests, ...this.createdPullRequests];
  }

  private body(init: RequestInit | undefined): Record<string, unknown> {
    if (typeof init?.body !== "string") return {};
    try {
      return JSON.parse(init.body) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  private list(
    items: unknown[],
    ifNoneMatch: string | null,
    label: string,
    wrapped?: Record<string, unknown>,
  ): Response {
    const etag = `"fx-${label}-${digest(wrapped ?? items)}"`;
    const timestamps = items.flatMap((item) => {
      const record = item as Record<string, unknown>;
      return [record.updated_at, record.created_at, record.completed_at, record.submitted_at]
        .filter((value): value is string => typeof value === "string");
    });
    const lastModified = new Date(latestIso(timestamps, this.now().toISOString())).toUTCString();
    const headers = {
      etag,
      "last-modified": lastModified,
      "x-ratelimit-remaining": "4200",
    };
    if (ifNoneMatch === etag) return new Response(null, { status: 304, headers });
    return jsonResponse(200, wrapped ?? items, headers);
  }
}
