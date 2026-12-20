#!/usr/bin/env node
// Read-only production bridge for the installed desktop Pi assistant.
// It runs on the Pi SuperAgent host, reads the bootstrap secret locally, and never
// prints the secret, session cookie, or CSRF token.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_API = "http://127.0.0.1:4317";
const DEFAULT_SECRET = "/var/lib/pi-superagent/control/panel/bootstrap.secret";
const DEFAULT_DB = "/var/lib/pi-superagent/data/control.db";

function loopbackApi(value = process.env.PI_SUPERAGENT_LOOPBACK_URL || DEFAULT_API) {
  const url = new URL(value);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.port !== "4317") {
    throw new Error("The production bridge only accepts the local Pi SuperAgent API.");
  }
  return url.origin;
}

function serviceState(unit) {
  try {
    const raw = execFileSync(
      "systemctl",
      ["show", unit, "--property=ActiveState,SubState,MainPID"],
      { encoding: "utf8", timeout: 5000, windowsHide: true },
    );
    const fields = Object.fromEntries(
      raw.trim().split(/\r?\n/).filter(Boolean).map((line) => {
        const index = line.indexOf("=");
        return index > 0 ? [line.slice(0, index), line.slice(index + 1)] : [line, ""];
      }),
    );
    return {
      activeState: fields.ActiveState || "unknown",
      subState: fields.SubState || "unknown",
      mainPid: /^\d+$/.test(fields.MainPID || "") ? Number(fields.MainPID) : null,
    };
  } catch {
    return { activeState: "unavailable", subState: "unavailable", mainPid: null };
  }
}

function databaseState(dbPath = process.env.PI_SUPERAGENT_PROD_DB_PATH || DEFAULT_DB) {
  if (!existsSync(dbPath)) return { reachable: false, reason: "database_missing" };
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const scalar = (sql) => Object.values(db.prepare(sql).get())[0];
    const checkRows = db.prepare("PRAGMA quick_check").all();
    return {
      reachable: true,
      quickCheck: checkRows.map((row) => String(Object.values(row)[0])),
      migration: Number(scalar("SELECT COALESCE(MAX(version),0) FROM schema_migrations")),
      tables: Number(scalar("SELECT COUNT(*) FROM sqlite_master WHERE type='table'")),
      tasks: Number(scalar("SELECT COUNT(*) FROM tasks")),
      workItems: Number(scalar("SELECT COUNT(*) FROM work_items")),
    };
  } catch (error) {
    return {
      reachable: false,
      reason: error instanceof Error ? error.message : "database_unavailable",
    };
  } finally {
    try { db?.close(); } catch { /* best effort */ }
  }
}

async function responseJson(response, label) {
  let body;
  try { body = await response.json(); }
  catch { throw new Error(`${label} returned invalid JSON`); }
  if (!response.ok) {
    const code = typeof body?.error === "string" ? body.error : body?.error?.code;
    throw new Error(`${label} failed (${response.status}${code ? ` ${code}` : ""})`);
  }
  return body;
}

async function withProductionApi(fn, options = {}) {
  const origin = loopbackApi(options.apiOrigin);
  const secretPath = options.secretPath || DEFAULT_SECRET;
  const secret = readFileSync(secretPath, "utf8").trim();
  if (secret.length < 32) throw new Error("Production bootstrap secret is invalid.");

  const loginResponse = await fetch(`${origin}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ secret }),
    signal: AbortSignal.timeout(10_000),
  });
  const login = await responseJson(loginResponse, "Production login");
  const cookie = loginResponse.headers.get("set-cookie")?.split(";", 1)[0];
  if (!cookie || typeof login.csrf !== "string") {
    throw new Error("Production login did not return an administrator session.");
  }

  const get = async (pathname, label) => {
    const response = await fetch(`${origin}${pathname}`, {
      headers: { cookie },
      signal: AbortSignal.timeout(15_000),
    });
    return responseJson(response, label);
  };

  try {
    return await fn({ get });
  } finally {
    try {
      await fetch(`${origin}/api/auth/logout`, {
        method: "POST",
        headers: { cookie, origin, "x-csrf-token": login.csrf },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // The read already completed. A missed logout expires with the in-memory session.
    }
  }
}

function truncate(value, max = 240) {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function compactTask(task) {
  return {
    id: task.id,
    projectId: task.projectId,
    state: task.state,
    request: truncate(task.requestText),
    updatedAt: task.updatedAt,
  };
}

function summarizeOverview(overview) {
  const terminal = new Set(["DELIVERED", "FAILED", "CANCELLED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED"]);
  const tasks = Array.isArray(overview?.tasks) ? overview.tasks : [];
  const byState = {};
  for (const task of tasks) byState[task.state] = (byState[task.state] || 0) + 1;
  const routerStatus = overview?.router?.status ?? null;
  return {
    tasks: {
      total: tasks.length,
      byState,
      active: tasks.filter((task) => !terminal.has(task.state)).slice(0, 20).map(compactTask),
    },
    pendingActions: Array.isArray(overview?.pendingActions) ? overview.pendingActions.length : 0,
    worker: {
      configuredSlots: overview?.limits?.maxWorkers ?? null,
      activeAgents: overview?.agents?.active ?? null,
      totalAgents: overview?.agents?.total ?? null,
      activeJobs: overview?.jobs?.active ?? null,
    },
    router: {
      queued: overview?.router?.queued ?? null,
      processing: overview?.router?.processing ?? null,
      draining: overview?.router?.draining ?? null,
      lastTick: routerStatus ? {
        ran: Boolean(routerStatus.ran),
        claimed: routerStatus.claimed,
        processed: routerStatus.processed,
        failed: routerStatus.failed,
        blocked: routerStatus.blocked,
      } : null,
      budgetFault: overview?.router?.budgetFault ?? null,
    },
    assistantHomeV2: Boolean(overview?.assistantHomeV2),
    features: {
      assistant: Boolean(overview?.features?.assistant),
      persistentRouter: Boolean(overview?.features?.persistentRouter),
    },
  };
}

function summarizeFocus(focus) {
  if (!focus) return null;
  return {
    id: focus.id,
    title: focus.title,
    projectId: focus.projectId,
    state: focus.state,
    phase: focus.phase,
    done: focus.done,
    total: focus.total,
    runningCount: focus.runningCount,
    lastFact: focus.lastFact,
    factAt: focus.factAt,
    currentAction: focus.currentAction,
    nextAction: focus.nextAction,
    nextActor: focus.nextActor,
    blockers: focus.blockers,
    pendingDecisionCount: focus.pendingDecisionCount,
    note: focus.note ?? null,
  };
}

export async function collectProductionStatus(options = {}) {
  const health = await responseJson(
    await fetch(`${loopbackApi(options.apiOrigin)}/api/health`, {
      signal: AbortSignal.timeout(10_000),
    }),
    "Production health",
  );
  const api = await withProductionApi(async ({ get }) => {
    const overview = await get("/api/overview", "Production overview");
    let home = null;
    let homeError = null;
    try { home = await get("/api/assistant/home?period=today", "Production assistant home"); }
    catch (error) { homeError = error instanceof Error ? error.message : "assistant_home_unavailable"; }
    return { overview, home, homeError };
  }, options);

  return {
    capturedAt: new Date().toISOString(),
    host: os.hostname(),
    connection: "ok",
    api: {
      status: health.status,
      protocolVersion: health.protocolVersion,
      schemaVersion: health.schemaVersion,
      time: health.time,
    },
    services: {
      control: serviceState("pi-superagent-control"),
      worker: serviceState("pi-superagent-worker"),
    },
    database: databaseState(options.dbPath),
    summary: summarizeOverview(api.overview),
    assistantHome: {
      available: api.home !== null,
      error: api.homeError,
      coverage: api.home?.coverage ?? null,
      asOf: api.home?.asOf ?? null,
      counts: api.home?.counts ?? null,
      focus: summarizeFocus(api.home?.focus),
      decisions: Array.isArray(api.home?.decisions) ? api.home.decisions.slice(0, 20) : [],
      changes: Array.isArray(api.home?.changes) ? api.home.changes.slice(0, 20) : [],
    },
  };
}

export async function collectProductionTasks(options = {}) {
  const result = await withProductionApi(
    ({ get }) => get("/api/tasks", "Production tasks"),
    options,
  );
  const tasks = Array.isArray(result?.tasks) ? result.tasks : [];
  return {
    capturedAt: new Date().toISOString(),
    total: tasks.length,
    tasks: tasks.slice(0, 50).map(compactTask),
  };
}

async function main() {
  const action = process.argv[2] || "status";
  let result;
  if (action === "status") result = await collectProductionStatus();
  else if (action === "tasks") result = await collectProductionTasks();
  else throw new Error("Unsupported read-only action.");
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(new URL(import.meta.url)) === realpathSync(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : "Production bridge failed.";
    process.stderr.write(`Pi SuperAgent production bridge: ${message}\n`);
    process.exitCode = 1;
  });
}
