// The S48 fault must be the real one: the remote applied the write, the caller never found out. A proxy that
// also drops responses for writes the upstream rejected would let a lost write be manufactured out of thin
// air, which is the opposite of what the gate is for.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startResponseLossProxy } from "./response-loss-proxy.js";

const applied: string[] = [];
let upstreamPort = 0;
let upstreamClosed = false;

beforeAll(async () => {
  const upstream = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const path = request.url ?? "";
      if (path.includes("/repos/o/r/issues") && request.method === "POST") {
        const wantFail = path.includes("fail");
        if (!wantFail) applied.push(path);
        response.writeHead(wantFail ? 422 : 201, { "content-type": "application/json" });
        response.end(JSON.stringify(wantFail ? { message: "validation failed" } : { number: 77, html_url: `https://example.test/i/77` }));
        return;
      }
      if (request.method === "GET" && path.includes("/repos/o/r/issues/77")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ number: 77, state: "open" }));
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ message: "unmapped" }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  upstreamPort = (upstream.address() as AddressInfo).port;
  (globalThis as Record<string, unknown>).__upstream = upstream;
  upstream.on("close", () => { upstreamClosed = true; });
});

afterAll(async () => {
  const upstream = (globalThis as Record<string, unknown>).__upstream as ReturnType<typeof createServer>;
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

describe("response loss proxy", () => {
  it("lets the caller lose the response while the upstream really applied the write", async () => {
    const proxy = await startResponseLossProxy({
      upstreamOrigin: `http://127.0.0.1:${upstreamPort}`,
      dropPatterns: ["/repos/o/r/issues"],
    });
    let clientSaw: string;
    try {
      const answer = await fetch(`${proxy.origin}/repos/o/r/issues`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "loss probe" }),
      });
      clientSaw = `responded ${answer.status}`;
    } catch (error) {
      clientSaw = `failed:${String(error instanceof Error ? error.message : error).slice(0, 60)}`;
    }
    const stats = proxy.stats();
    // The whole point of the scenario, asserted rather than narrated.
    expect(clientSaw.startsWith("failed:")).toBe(true);
    expect(applied).toContain("/repos/o/r/issues");
    expect(stats.appliedThenDropped).toBe(1);
    expect(stats.forwardedFailures).toBe(0);
    await proxy.stop();
  });

  it("does not invent a lost write when the upstream refused it", async () => {
    const proxy = await startResponseLossProxy({
      upstreamOrigin: `http://127.0.0.1:${upstreamPort}`,
      dropPatterns: ["/repos/o/r/issues"],
    });
    const answer = await fetch(`${proxy.origin}/repos/o/r/issues?fail=1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "rejected" }),
    });
    const stats = proxy.stats();
    expect(answer.status).toBe(422);
    expect(stats.appliedThenDropped).toBe(0);
    expect(stats.forwardedFailures).toBe(1);
    await proxy.stop();
  });

  it("leaves reads alone, so a receipt query stays a receipt query", async () => {
    const proxy = await startResponseLossProxy({
      upstreamOrigin: `http://127.0.0.1:${upstreamPort}`,
      dropPatterns: ["/repos/o/r/issues"],
    });
    const answer = await fetch(`${proxy.origin}/repos/o/r/issues/77`);
    const body = await answer.json() as { number?: number };
    expect(answer.status).toBe(200);
    expect(body.number).toBe(77);
    expect(proxy.stats().appliedThenDropped).toBe(0);
    await proxy.stop();
  });

  it("reports its own counters over a control route the harness can read", async () => {
    const proxy = await startResponseLossProxy({
      upstreamOrigin: `http://127.0.0.1:${upstreamPort}`,
      dropPatterns: ["/never/matches"],
    });
    const answer = await fetch(`${proxy.origin}/__proxy/stats`);
    const payload = await answer.json() as Record<string, unknown>;
    expect(answer.status).toBe(200);
    expect(Object.keys(payload).sort().join(",")).toContain("appliedThenDropped");
    expect(upstreamClosed).toBe(false);
    await proxy.stop();
  });
});
