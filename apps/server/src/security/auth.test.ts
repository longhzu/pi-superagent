import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { describe, it } from "vitest";
import { PanelAuth, registerAuth } from "./auth.js";

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "superagent-auth-"));
  const secretPath = join(directory, "bootstrap.secret");
  const auth = new PanelAuth(secretPath, "Administrator");
  const app = Fastify({ trustProxy: false });
  registerAuth(app, { auth, host: "127.0.0.1", port: 4317 });
  app.get("/api/tasks", async () => ({ tasks: [] }));
  app.post("/api/tasks", async (request) => ({ actor: request.superAgentSession.actor }));
  return { app, secretPath };
}

async function login(app: ReturnType<typeof Fastify>, secret: string) {
  return app.inject({ method: "POST", url: "/api/auth/login", headers: { host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317", "content-type": "application/json" }, body: JSON.stringify({ secret }) });
}

describe("Administrator panel authentication", () => {
  it("rejects anonymous and forged user headers", async () => {
    const { app } = await fixture();
    const response = await app.inject({ method: "GET", url: "/api/tasks", headers: { "x-workbench-user": "Administrator" } });
    assert.equal(response.statusCode, 401);
    await app.close();
  });
  it("enforces strict origin, host and CSRF for writes", async () => {
    const { app, secretPath } = await fixture();
    const { readFileSync } = await import("node:fs");
    const loginResponse = await login(app, readFileSync(secretPath, "utf8").trim());
    assert.equal(loginResponse.statusCode, 200);
    const cookie = loginResponse.headers["set-cookie"]?.split(";", 1)[0]!;
    const { csrf } = loginResponse.json();
    const base = { host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317", cookie, "content-type": "application/json" };
    const missingCsrf = await app.inject({ method: "POST", url: "/api/tasks", headers: base, body: "{}" });
    assert.equal(missingCsrf.statusCode, 403);
    const wrongOrigin = await app.inject({ method: "POST", url: "/api/tasks", headers: { ...base, origin: "http://evil.invalid", "x-csrf-token": csrf }, body: "{}" });
    assert.equal(wrongOrigin.statusCode, 403);
    const valid = await app.inject({ method: "POST", url: "/api/tasks", headers: { ...base, "x-csrf-token": csrf }, body: "{}" });
    assert.equal(valid.statusCode, 200);
    assert.equal(valid.json().actor, "Administrator");
    await app.close();
  });
});
