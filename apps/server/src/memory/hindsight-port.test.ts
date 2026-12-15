import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { HindsightSemanticMemoryPort } from "./hindsight-port.js";

/**
 * The response bodies below are the ones the live service actually returned during the 2026-11-29 probe,
 * trimmed to the fields this port reads. They are fixtures, so the assertions test the port's judgement -
 * they do not, and must not, stand in for the real round trip the gate itself performs.
 */
// `body` and `headers` are declared as possibly-undefined rather than optional: under
// exactOptionalPropertyTypes an absent property and an explicit undefined are different types, and the
// stub builds records with `undefined` for requests that carry no payload.
type StubCall = { method: string; path: string; body: Record<string, unknown> | undefined; headers: Record<string, string> };

function stubRoute(handler: (call: StubCall) => { status: number; json: unknown }): { fetchImpl: typeof fetch; calls: StubCall[] } {
  const calls: StubCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const record: StubCall = {
      method: String(init?.method ?? "GET"),
      path: url.replace(/^https?:\/\/[^/]+/, ""),
      body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    calls.push(record);
    const outcome = handler(record);
    return new Response(JSON.stringify(outcome.json), { status: outcome.status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const retainInput = {
  projectId: "m4-s34", ticketId: "T-1", dataCategory: "task" as const,
  summary: "S34 probe marker is hindsight-s34-marker-7c1d.", sourceRefId: "ref-1",
};

function port(fetchImpl: typeof fetch, options?: { tokenEnvVar?: string }) {
  return new HindsightSemanticMemoryPort({ baseUrl: "http://127.0.0.1:8888/", bankId: "pi-s34-test", fetchImpl, ...options });
}

describe("HindsightSemanticMemoryPort", () => {
  it("reports available only on the health shape the service really returns", async () => {
    const healthy = stubRoute(({ path }) => path === "/health"
      ? { status: 200, json: { status: "healthy", database: "connected" } }
      : { status: 404, json: { detail: "Not Found" } });
    const health = await port(healthy.fetchImpl).health();
    assert.equal(health.provider, "hindsight");
    assert.equal(health.available, true);
    assert.equal(health.reason, null);

    const degraded = stubRoute(() => ({ status: 200, json: { status: "healthy" } }));
    const second = await port(degraded.fetchImpl).health();
    assert.equal(second.available, false, "a health body without a connected database is not a usable provider");
    assert.match(String(second.reason), /database=unknown/);

    const unreachable = (async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:8888"); }) as unknown as typeof fetch;
    const third = await port(unreachable).health();
    assert.equal(third.available, false);
    assert.match(String(third.reason), /ECONNREFUSED/);
  });

  it("confirms a retain by reading the unit back, because the write response carries no id", async () => {
    const documentId = "pi-superagent-m4-s34-ref-1";
    const { fetchImpl, calls } = stubRoute(({ method, path }) => {
      if (method === "POST" && path.endsWith("/memories")) return { status: 200, json: { success: true, bank_id: "pi-s34-test", items_count: 1, async: false, usage: { total_tokens: 3828 } } };
      if (method === "GET" && path.includes("/memories/list")) {
        return { status: 200, json: { items: [{ id: "5b1285a9-8d21-4db3-b00a-06fd5e99caf4", text: "The Pi SuperAgent S34 acceptance marker string is \"hindsight-s34-marker-7c1d\".", document_id: documentId, fact_type: "world" }], total: 1, limit: 20, offset: 0 } };
      }
      return { status: 405, json: { detail: "Method Not Allowed" } };
    });
    const record = await port(fetchImpl).retain(retainInput);
    assert.ok(record);
    assert.equal(record.externalId, documentId, "the handle must be the document id, which is what remove() can actually delete");
    assert.equal(record.summary, retainInput.summary);
    assert.equal(record.sourceRefId, "ref-1");

    const write = calls.find((call) => call.method === "POST");
    const writtenItems = (write?.body?.items ?? []) as Array<Record<string, unknown>>;
    assert.equal(writtenItems[0]?.document_id, documentId);
    assert.equal(writtenItems.length, 1, "exactly one unit per retain, so one document maps to one record");
    assert.equal(write?.body?.async, false, "async writes would return before the unit exists and could not be confirmed");
  });

  it("returns null instead of inventing a retain the provider cannot show", async () => {
    const acceptedButInvisible = stubRoute(({ method }) => method === "POST"
      ? { status: 200, json: { success: true, items_count: 1 } }
      : { status: 200, json: { items: [], total: 0, limit: 20, offset: 0 } });
    assert.equal(await port(acceptedButInvisible.fetchImpl).retain(retainInput), null);

    const refused = stubRoute(() => ({ status: 500, json: { detail: "extraction failed" } }));
    assert.equal(await port(refused.fetchImpl).retain(retainInput), null);

    const noSummary = stubRoute(() => ({ status: 200, json: { success: true } }));
    assert.equal(await port(noSummary.fetchImpl).retain({ ...retainInput, summary: "   " }), null);
    assert.equal(noSummary.calls.length, 0, "an empty summary must not reach the provider at all");
  });

  it("maps recall onto real result fields, scopes it by project tag, and never passes the limit", async () => {
    const results = Array.from({ length: 7 }, (_, index) => ({
      id: `unit-${index}`, text: `recalled text ${index}`, document_id: `doc-${index}`, score: 1 - index / 10,
    }));
    const scoped = stubRoute(() => ({ status: 200, json: { results } }));
    const records = await port(scoped.fetchImpl).recall({ projectId: "m4-s34", query: "marker", limit: 3 });
    assert.equal(records.length, 3);
    assert.deepEqual(records.map((record) => record.externalId), ["doc-0", "doc-1", "doc-2"]);
    assert.equal(records[0]?.summary, "recalled text 0");
    assert.equal(records[0]?.sourceRefId, "unit-0", "the provider unit id stays reachable as the source reference");
    const recallBody = scoped.calls.find((call) => call.path.endsWith("/memories/recall"))?.body;
    assert.deepEqual(recallBody?.tags, ["m4-s34"], "a project conversation must ask for that project's tag only");
    assert.equal(recallBody?.tags_match, "all");
    assert.equal(recallBody?.budget, "low");

    // A result whose own tags contradict the requested scope is dropped even if the service returned it.
    const leaky = stubRoute(() => ({ status: 200, json: { results: [
      { id: "u1", text: "other project's note", document_id: "doc-x", tags: ["other-project"] },
      { id: "u2", text: "this project's note", document_id: "doc-y", tags: ["m4-s34"] },
    ] } }));
    const filtered = await port(leaky.fetchImpl).recall({ projectId: "m4-s34", query: "marker" });
    assert.deepEqual(filtered.map((record) => record.externalId), ["doc-y"]);

    // The administrator's global view asks without a tag filter.
    const global = stubRoute(() => ({ status: 200, json: { results } }));
    await port(global.fetchImpl).recall({ projectId: "", query: "marker", limit: 1 });
    const globalBody = global.calls.find((call) => call.path.endsWith("/memories/recall"))?.body;
    assert.equal(Object.hasOwn(globalBody ?? {}, "tags"), false);
    assert.equal(Object.hasOwn(globalBody ?? {}, "tags_match"), false);

    const blank = stubRoute(() => ({ status: 200, json: { results: [{ id: "x", text: "   " }, { text: "no id at all" }] } }));
    assert.deepEqual(await port(blank.fetchImpl).recall({ projectId: "m4-s34", query: "anything" }), [], "entries with no text or no handle are dropped, not padded");

    const failing = (async () => { throw new Error("socket hang up"); }) as unknown as typeof fetch;
    assert.deepEqual(await port(failing).recall({ projectId: "m4-s34", query: "anything" }), []);
  });

  it("marks a deletion verified only after reading the record back as absent", async () => {
    const gone = stubRoute(({ method, path }) => {
      if (method === "DELETE" && path.includes("/documents/")) return { status: 200, json: { success: true, document_id: "doc-1", memory_units_deleted: 1 } };
      if (method === "GET" && path.includes("/memories/list")) return { status: 200, json: { items: [], total: 0, limit: 20, offset: 0 } };
      return { status: 405, json: { detail: "Method Not Allowed" } };
    });
    const verified = await port(gone.fetchImpl).remove("doc-1");
    assert.equal(verified.verified, true);
    assert.equal(verified.evidence.memoryUnitsDeleted, 1);
    assert.equal(verified.evidence.unitsRemainingAfterReadBack, 0);

    // The provider reports success but the read shows the units are still there: that is unverified, whatever
    // the HTTP status said. This is the assertion the whole port exists for.
    const stillThere = stubRoute(({ method, path }) => method === "DELETE"
      ? { status: 200, json: { success: true, memory_units_deleted: 1 } }
      : { status: 200, json: { items: [{ id: "u", text: "still here", document_id: "doc-1" }], total: 1 } });
    const unverified = await port(stillThere.fetchImpl).remove("doc-1");
    assert.equal(unverified.verified, false);
    assert.equal(unverified.evidence.unitsRemainingAfterReadBack, 1);

    // Observed live: the service has no per-memory delete. It must not be used, and its absence must not be
    // reported as a verified deletion.
    const notFound = stubRoute(({ method, path }) => method === "DELETE" && path.includes("/memories/")
      ? { status: 405, json: { detail: "Method Not Allowed" } }
      : { status: 200, json: { items: [{ id: "u", document_id: "doc-9" }], total: 1 } });
    const rejected = await port(notFound.fetchImpl).remove("doc-9");
    assert.equal(rejected.verified, false);
    assert.ok(!notFound.calls.some((call) => call.method === "DELETE" && /\/memories\/[^/]+$/.test(call.path)), "the port must not call the route that answers 405");
  });

  it("sends a bearer token when the operator names one, and never writes its value anywhere", async () => {
    const secret = "unit-test-token-value-never-logged";
    process.env.PI_SUPERAGENT_TEST_HINDSIGHT_TOKEN = secret;
    try {
      const capture = stubRoute(({ path }) => path.includes("/documents/")
        ? { status: 200, json: { success: true, memory_units_deleted: 1 } }
        : { status: 200, json: { items: [], total: 0 } });
      const result = await port(capture.fetchImpl, { tokenEnvVar: "PI_SUPERAGENT_TEST_HINDSIGHT_TOKEN" }).remove("doc-1");
      assert.equal(result.verified, true);
      assert.equal(capture.calls[0]?.headers?.authorization, `Bearer ${secret}`);
      assert.ok(!JSON.stringify(result).includes(secret), "a credential must never reach a persisted result");
    } finally {
      delete process.env.PI_SUPERAGENT_TEST_HINDSIGHT_TOKEN;
    }
  });

  it("writes the role into the tags and context, and takes the document id from the role-prefixed source reference", async () => {
    const { fetchImpl, calls } = stubRoute(({ method }) => method === "POST"
      ? { status: 200, json: { success: true } }
      : { status: 200, json: { items: [{ id: "unit-1", document_id: "pi-superagent-m4-s34-assistant-plan-1" }], total: 1 } });
    const record = await port(fetchImpl).retain({ ...retainInput, role: "assistant", sourceRefId: "assistant-plan-1" });
    assert.equal(record?.externalId, "pi-superagent-m4-s34-assistant-plan-1");
    const item = ((calls.find((call) => call.method === "POST")?.body?.items ?? []) as Array<Record<string, unknown>>)[0]!;
    assert.equal(item.context, "m4-s34/assistant/task/T-1");
    assert.deepEqual(item.tags, ["m4-s34", "task", "assistant"]);
    assert.equal(item.document_id, "pi-superagent-m4-s34-assistant-plan-1", "the role-prefixed source reference reaches the document id");
  });

  it("creates the bank only when the service does not list it and never touches other banks", async () => {
    const missing = stubRoute(({ method, path }) => {
      if (method === "GET" && path === "/v1/default/banks") return { status: 200, json: { banks: [{ bank_id: "pi-superagent" }] } };
      if (method === "PUT" && path === `/v1/default/banks/${encodeURIComponent("pi-superagent-shared")}`) return { status: 200, json: { bank_id: "pi-superagent-shared" } };
      return { status: 404, json: { detail: "Not Found" } };
    });
    const created = await new HindsightSemanticMemoryPort({
      baseUrl: "http://127.0.0.1:8888", bankId: "pi-superagent-shared", fetchImpl: missing.fetchImpl,
    }).ensureBank();
    assert.deepEqual(created, { created: true });
    assert.ok(missing.calls.some((call) => call.method === "PUT" && call.path === `/v1/default/banks/${encodeURIComponent("pi-superagent-shared")}`));

    const present = stubRoute(({ method, path }) => {
      if (method === "GET" && path === "/v1/default/banks") return { status: 200, json: { banks: [{ bank_id: "pi-superagent-shared" }] } };
      return { status: 500, json: { detail: "must not create an existing bank" } };
    });
    const existing = await new HindsightSemanticMemoryPort({
      baseUrl: "http://127.0.0.1:8888", bankId: "pi-superagent-shared", fetchImpl: present.fetchImpl,
    }).ensureBank();
    assert.deepEqual(existing, { created: false });
    assert.equal(present.calls.filter((call) => call.method === "PUT").length, 0);

    const failing = stubRoute(() => ({ status: 503, json: { detail: "unavailable" } }));
    await assert.rejects(() => new HindsightSemanticMemoryPort({
      baseUrl: "http://127.0.0.1:8888", bankId: "pi-superagent-shared", fetchImpl: failing.fetchImpl,
    }).ensureBank(), /HTTP 503/);
  });
});
