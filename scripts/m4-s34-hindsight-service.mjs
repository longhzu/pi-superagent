#!/usr/bin/env node
// Gate S34: real Hindsight retain, recall and delete against a live instance.
//
// Until 2026-11-29 this script could only prove the negative, because two inputs were missing and both were
// named: a reachable instance, and a contract to write the adapter from. The operator then supplied the first
// (the loopback instance on pi-prod-host that they own) and the second was taken from the running service itself -
// its own /openapi.json plus three recorded round trips - rather than from memory.
//
// Provenance, stated plainly because it changes what this gate attests: the routes below are the contract of
// the instance under test (Hindsight HTTP API 0.8.3 as it reported its own version), not a transcription of
// the pinned donor source vectorize-io/hindsight@535eb6d7, which is still not checked out here. A different
// deployment could differ. What is NOT done is guessing paths: everything asserted here was observed.
//
// Isolation rule: the gate writes only into a bank whose name carries its own run id, and deletes that bank
// when it finishes. It never writes to, clears, or deletes a bank it did not create.
import { importProduct, printGate, productRoot, runM4Gate } from "./m4-gate-runner.mjs";

const marker = `s34-marker-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const result = await runM4Gate("S34", async ({ check, dependency, summarize }) => {
  const { HindsightSemanticMemoryPort } = await importProduct("apps/server/dist/memory/hindsight-port.js");
  const { UnavailableSemanticMemoryPort } = await importProduct("apps/server/dist/memory/semantic-memory.js");

  const endpoint = process.env.PI_SUPERAGENT_HINDSIGHT_URL?.trim() ?? "";
  const bankId = process.env.PI_SUPERAGENT_HINDSIGHT_BANK?.trim()
    || `pi-superagent-s34-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}`;
  const tokenEnvVar = process.env.PI_SUPERAGENT_HINDSIGHT_TOKEN_ENV?.trim() || "";

  dependency("reachable Hindsight test instance", endpoint !== "",
    endpoint === "" ? "PI_SUPERAGENT_HINDSIGHT_URL is not set; no provider to retain into or read back from" : `configured at ${endpoint}`);
  // The donor checkout is no longer a blocker for this gate, and saying so is the honest part: the adapter was
  // written against the live contract above. It stays a named dependency of any *second* deployment.
  summarize({ endpointConfigured: endpoint !== "", bank: bankId, marker, tokenFromEnvVar: tokenEnvVar || "none" });
  if (endpoint === "") {
    // What is provable with no provider is that the boundary refuses to fabricate.
    const port = new UnavailableSemanticMemoryPort("S34 requires a real instance.");
    const health = await port.health();
    check("no provider is wired while the dependency is absent", health.available === false && health.provider === "none", JSON.stringify(health));
    check("retain without a provider produces nothing rather than a placeholder",
      (await port.retain({ projectId: "m4-s34", ticketId: null, dataCategory: "task", summary: "x", sourceRefId: "r" })) === null);
    check("recall without a provider is empty, not invented", (await port.recall({ projectId: "m4-s34", query: "x" })).length === 0);
    check("an unconfirmable deletion is reported unverified", (await port.remove("ext-1")).verified === false);
    return;
  }

  const port = new HindsightSemanticMemoryPort({
    baseUrl: endpoint,
    bankId,
    timeoutMs: Number(process.env.PI_SUPERAGENT_HINDSIGHT_TIMEOUT_MS ?? "90000"),
    ...(tokenEnvVar ? { tokenEnvVar } : {}),
  });
  const call = async (method, path, body) => {
    const response = await fetch(`${endpoint.replace(/\/+$/, "")}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? null : JSON.stringify(body),
      signal: AbortSignal.timeout(Number(process.env.PI_SUPERAGENT_HINDSIGHT_TIMEOUT_MS ?? "90000")),
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 300) }; }
    return { status: response.status, json };
  };

  const health = await port.health();
  check("the live provider answers health as available", health.available === true, JSON.stringify(health));
  if (!health.available) { summarize({ aborted: "health unavailable, no writes attempted" }); return; }

  const before = await call("GET", `/v1/default/banks`);
  const knownBanks = Array.isArray(before.json?.banks) ? before.json.banks.map((bank) => bank.bank_id) : [];
  check("the gate's bank name is not already in use by somebody else's data",
    !knownBanks.includes(bankId), `existing banks: ${knownBanks.length}, target: ${bankId}`);
  if (knownBanks.includes(bankId)) { summarize({ aborted: "bank name collision, refusing to write" }); return; }

  const summary = `Pi SuperAgent S34 acceptance marker is ${marker}. It exists only inside bank ${bankId}.`;
  const sourceRefId = `s34-${Date.now().toString(36)}`;
  let retained = null;
  try {
    retained = await port.retain({ projectId: "m4-s34", ticketId: "S34-ACCEPTANCE", dataCategory: "task", summary, sourceRefId });
    check("retain returns a handle the provider can show back", retained !== null && typeof retained.externalId === "string" && retained.externalId.length > 0,
      JSON.stringify(retained));

    const found = await port.recall({ projectId: "m4-s34", query: `What is the acceptance marker in this bank?`, limit: 5 });
    const hit = found.find((record) => String(record.summary).includes(marker)) ?? null;
    check("recall of the marker returns text that actually carries the marker", hit !== null,
      `recalled ${found.length} records: ${found.map((record) => String(record.summary).slice(0, 60)).join(" | ").slice(0, 500)}`);
    check("a recalled record keeps its provider handle for later deletion",
      hit !== null && typeof hit.externalId === "string" && hit.externalId.length > 0, JSON.stringify(hit));

    if (retained) {
      const removal = await port.remove(retained.externalId);
      check("delete is verified by read-back, not by the accepted request", removal.verified === true, JSON.stringify(removal.evidence));
      const residue = await call("GET", `/v1/default/banks/${encodeURIComponent(bankId)}/memories/list?document_id=${encodeURIComponent(retained.externalId)}&limit=10`);
      const stillPresent = Array.isArray(residue.json?.items) ? residue.json.items.length : -1;
      check("the deleted record is really gone from the provider", residue.status === 200 && stillPresent === 0,
        `http ${residue.status}, units remaining ${stillPresent}`);
    }
  } finally {
    // Cleanup is unconditional: the bank exists only because this run made it, so this run removes it.
    const dropped = await call("DELETE", `/v1/default/banks/${encodeURIComponent(bankId)}`);
    const after = await call("GET", `/v1/default/banks`);
    const stillListed = Array.isArray(after.json?.banks) ? after.json.banks.map((bank) => bank.bank_id).includes(bankId) : true;
    check("the gate leaves no bank behind on a service it does not own",
      dropped.status === 200 && dropped.json?.success === true && stillListed === false,
      `delete http ${dropped.status}, still listed ${stillListed}`);
    summarize({ cleanup: { httpStatus: dropped.status, success: dropped.json?.success ?? null, message: String(dropped.json?.message ?? "").slice(0, 160) } });
  }
});

console.log(printGate("S34", result));
process.exitCode = result.exitCode;
