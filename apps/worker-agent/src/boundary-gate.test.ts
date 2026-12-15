import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";
import { boundaryDisposition } from "./boundary-gate.js";

describe("Boundary Gate UI fail-closed behavior", () => {
  afterEach(() => {
    vi.resetModules();
    delete process.env.PI_SUPERAGENT_BROKER_TOKEN;
    delete process.env.PI_SUPERAGENT_BROKER_PORT;
  });

  it("allows only deterministic decisions without UI", () => {
    assert.equal(boundaryDisposition({ action: "allow", reason: "safe", inputDigest: "a".repeat(64) }, false), "allow");
    assert.equal(boundaryDisposition({ action: "confirm", reason: "ui", inputDigest: "a".repeat(64) }, undefined), "block");
    assert.equal(boundaryDisposition({ action: "confirm", reason: "ui", inputDigest: "a".repeat(64) }, false), "block");
    assert.equal(boundaryDisposition({ action: "confirm", reason: "ui", inputDigest: "a".repeat(64) }, true), "confirm");
    assert.equal(boundaryDisposition({ action: "block", reason: "deny", inputDigest: "a".repeat(64) }, true), "block");
  });

  it("removes ephemeral broker credentials from the descendant environment", async () => {
    vi.resetModules();
    process.env.PI_SUPERAGENT_BROKER_TOKEN = "a".repeat(43);
    process.env.PI_SUPERAGENT_BROKER_PORT = "4318";
    await import("./boundary-gate.js");
    assert.equal(process.env.PI_SUPERAGENT_BROKER_TOKEN, undefined);
    assert.equal(process.env.PI_SUPERAGENT_BROKER_PORT, undefined);
  });
});
