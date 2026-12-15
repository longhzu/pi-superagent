import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

interface Session {
  actor: string;
  csrf: string;
  expiresAt: number;
}

export class PanelAuth {
  private readonly bootstrapSecret: string;
  private readonly sessions = new Map<string, Session>();
  private readonly failures = new Map<string, { count: number; resetAt: number }>();
  constructor(secretPath: string, readonly actor: string) {
    mkdirSync(dirname(secretPath), { recursive: true });
    try {
      this.bootstrapSecret = readFileSync(secretPath, "utf8").trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.bootstrapSecret = randomBytes(32).toString("base64url");
      writeFileSync(secretPath, `${this.bootstrapSecret}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    }
    if (this.bootstrapSecret.length < 32) throw new Error("Panel bootstrap secret is too short.");
  }

  login(secret: string, ip: string): { token: string; csrf: string; actor: string } | null {
    const now = Date.now();
    const failure = this.failures.get(ip);
    if (failure && failure.resetAt > now && failure.count >= 10) return null;
    const expected = Buffer.from(this.bootstrapSecret);
    const actual = Buffer.from(secret);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      this.failures.set(ip, { count: (failure?.count ?? 0) + 1, resetAt: now + 60_000 });
      return null;
    }
    this.failures.delete(ip);
    const token = randomBytes(32).toString("base64url");
    const csrf = randomBytes(32).toString("base64url");
    this.sessions.set(this.key(token), { actor: this.actor, csrf, expiresAt: now + 8 * 60 * 60 * 1000 });
    return { token, csrf, actor: this.actor };
  }

  verifySecret(secret: string, ip: string): boolean {
    const now = Date.now();
    const failure = this.failures.get(ip);
    if (failure && failure.resetAt > now && failure.count >= 10) return false;
    const expected = Buffer.from(this.bootstrapSecret);
    const actual = Buffer.from(secret);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      this.failures.set(ip, { count: (failure?.count ?? 0) + 1, resetAt: now + 60_000 });
      return false;
    }
    this.failures.delete(ip);
    return true;
  }

  session(request: FastifyRequest): { actor: string; csrf: string } | null {
    const token = this.cookies(request)["pi_superagent_session"];
    if (!token) return null;
    const key = this.key(token);
    const session = this.sessions.get(key);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(key);
      return null;
    }
    return { actor: session.actor, csrf: session.csrf };
  }

  logout(request: FastifyRequest): void {
    const token = this.cookies(request)["pi_superagent_session"];
    if (token) this.sessions.delete(this.key(token));
  }

  private key(token: string): string { return createHash("sha256").update(token).digest("hex"); }
  private cookies(request: FastifyRequest): Record<string, string> {
    const result: Record<string, string> = {};
    for (const part of (request.headers.cookie ?? "").split(";")) {
      const index = part.indexOf("=");
      if (index <= 0) continue;
      try { result[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim()); }
      catch { /* Ignore malformed cookies; authentication remains fail-closed. */ }
    }
    return result;
  }
}

export interface AuthOptions {
  auth: PanelAuth;
  host: "127.0.0.1";
  port: number;
}

export function registerAuth(app: FastifyInstance, options: AuthOptions): void {
  const expectedHost = `${options.host}:${options.port}`;
  const expectedOrigin = `http://${expectedHost}`;
  const checkTransport = (request: FastifyRequest, reply: FastifyReply): FastifyReply | undefined => {
    if (request.headers.host !== expectedHost || request.headers.origin !== expectedOrigin) {
      return reply.code(403).send({ error: "origin_or_host_rejected", message: "Strict loopback Origin and Host are required." });
    }
    if (request.headers["sec-fetch-site"] && request.headers["sec-fetch-site"] !== "same-origin") {
      return reply.code(403).send({ error: "cross_site_rejected" });
    }
    return undefined;
  };

  app.post("/api/auth/login", async (request, reply) => {
    if (checkTransport(request, reply)) return;
    const body = request.body as { secret?: unknown };
    if (typeof body.secret !== "string" || body.secret.length > 512) {
      return reply.code(400).send({ error: "invalid_login" });
    }
    const session = options.auth.login(body.secret, request.ip);
    if (!session) return reply.code(401).send({ error: "invalid_login", message: "Authentication failed." });
    reply.header("set-cookie", `pi_superagent_session=${encodeURIComponent(session.token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800`);
    return { actor: session.actor, csrf: session.csrf };
  });

  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/api/")) return;
    if (request.url === "/api/health" || request.url === "/api/auth/login") return;
    const session = options.auth.session(request);
    if (!session) return reply.code(401).send({ error: "authentication_required", message: "Administrator session required." });
    request.superAgentSession = session;
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      if (checkTransport(request, reply)) return;
      const csrf = request.headers["x-csrf-token"];
      const expected = Buffer.from(session.csrf);
      const actual = Buffer.from(typeof csrf === "string" ? csrf : "");
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        return reply.code(403).send({ error: "csrf_rejected", message: "A valid CSRF token is required." });
      }
    }
  });

  app.get("/api/auth/session", async (request) => request.superAgentSession);
  app.post("/api/auth/logout", async (request, reply) => {
    options.auth.logout(request);
    reply.header("set-cookie", "pi_superagent_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
    return { ok: true };
  });
}

declare module "fastify" {
  interface FastifyRequest {
    superAgentSession: { actor: string; csrf: string };
  }
}
