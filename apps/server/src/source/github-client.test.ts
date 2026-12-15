import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { GitHubClient, GitHubHttpError, parseNextLink } from "./github-client.js";

describe("GitHub source HTTP client", () => {
  it("sends a least-privilege conditional request without exposing the token in the URL", async () => {
    const captured: Array<{ url: URL; headers: Headers }> = [];
    const client = new GitHubClient({
      token: "test-token",
      fetchImpl: async (input, init) => {
        captured.push({ url: new URL(String(input)), headers: new Headers(init?.headers) });
        return new Response(JSON.stringify([{ id: 1 }]), {
          status: 200,
          headers: {
            "content-type": "application/json",
            etag: "\"etag-1\"",
            "last-modified": "Mon, 24 Nov 2026 08:00:00 GMT",
            link: "<https://api.github.com/repositories/1/issues?page=2>; rel=\"next\", <https://api.github.com/repositories/1/issues?page=3>; rel=\"last\"",
            "x-ratelimit-remaining": "42",
            "x-ratelimit-reset": "1790000000",
          },
        });
      },
    });
    const response = await client.getPage<Array<{ id: number }>>({
      pathOrUrl: "/repos/test-org/test-repo/issues?state=all",
      conditional: { etag: "\"old\"", lastModified: "Sun, 23 Nov 2026 08:00:00 GMT" },
    });

    assert.equal(captured.length, 1);
    const request = captured[0]!;
    assert.equal(request.url.searchParams.get("state"), "all");
    assert.equal(request.headers.get("authorization"), "Bearer test-token");
    assert.equal(request.headers.get("if-none-match"), "\"old\"");
    assert.equal(request.headers.get("if-modified-since"), "Sun, 23 Nov 2026 08:00:00 GMT");
    assert.equal(request.url.href.includes("test-token"), false);
    assert.equal(response.etag, "\"etag-1\"");
    assert.equal(response.nextUrl, "https://api.github.com/repositories/1/issues?page=2");
    assert.equal(response.rateLimitRemaining, 42);
  });

  it("turns a primary rate limit into a retryable source error", async () => {
    const client = new GitHubClient({
      token: "test-token",
      fetchImpl: async () => new Response("{\"message\":\"rate limited\"}", {
        status: 403,
        headers: {
          "content-type": "application/json",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": "1790000000",
        },
      }),
    });

    await assert.rejects(
      () => client.getPage({ pathOrUrl: "/repos/test-org/test-repo/issues" }),
      (error: unknown) => {
        assert.ok(error instanceof GitHubHttpError);
        assert.equal(error.kind, "rate_limit");
        assert.equal(error.retryAt, new Date(1_790_000_000 * 1000).toISOString());
        return true;
      },
    );
  });

  it("keeps transient server failures distinguishable from access failures", async () => {
    const transient = new GitHubClient({
      token: "test-token",
      fetchImpl: async () => new Response("unavailable", { status: 503, headers: { "retry-after": "30" } }),
    });
    const denied = new GitHubClient({
      token: "test-token",
      fetchImpl: async () => new Response("not found", { status: 404 }),
    });

    await assert.rejects(() => transient.getPage({ pathOrUrl: "/repos/test-org/test-repo/issues" }),
      (error: unknown) => error instanceof GitHubHttpError && error.kind === "transient");
    await assert.rejects(() => denied.getPage({ pathOrUrl: "/repos/test-org/test-repo/issues" }),
      (error: unknown) => error instanceof GitHubHttpError && error.kind === "access");
  });

  it("rejects pagination that leaves the configured GitHub API origin", async () => {
    const client = new GitHubClient({
      token: "test-token",
      fetchImpl: async () => new Response("not used"),
    });

    await assert.rejects(
      () => client.getPage({ pathOrUrl: "https://attacker.invalid/steal" }),
      (error: unknown) => error instanceof GitHubHttpError && /leave the configured API origin/.test(error.message),
    );
  });
});

describe("GitHub Link parsing", () => {
  it("extracts only the next relation", () => {
    const header = [
      "<https://api.github.com/repositories/1/issues?page=2>; rel=\"next\"",
      "<https://api.github.com/repositories/1/issues?page=5>; rel=\"last\"",
    ].join(", ");
    assert.equal(parseNextLink(header), "https://api.github.com/repositories/1/issues?page=2");
    assert.equal(parseNextLink(null), null);
  });
});

describe("GitHub client credential sources", () => {
  it("asks the provider for a current token on every request", async () => {
    const authorization: string[] = [];
    let issued = 0;
    const client = new GitHubClient({
      getToken: async () => { issued += 1; return "minted-" + issued; },
      fetchImpl: async (_input, init) => {
        authorization.push(String(new Headers(init?.headers).get("authorization")));
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      },
    });

    await client.getPage({ pathOrUrl: "/repos/o/r/issues" });
    await client.getPage({ pathOrUrl: "/repos/o/r/pulls" });

    assert.deepEqual(authorization, ["Bearer minted-1", "Bearer minted-2"]);
  });

  // A static string plus a provider is not resolved by precedence. Picking the static one silently is
  // exactly the failure being repaired: an hour-old credential that still looks configured.
  it("refuses both credential sources at once, rather than choosing a stale one", () => {
    assert.throws(
      () => new GitHubClient({ token: "static", getToken: async () => "fresh" }),
      /exactly one of token or getToken/,
    );
    assert.throws(() => new GitHubClient({}), /exactly one of token or getToken/);
    assert.throws(() => new GitHubClient({ token: "   " }), /exactly one of token or getToken/);
  });
});
