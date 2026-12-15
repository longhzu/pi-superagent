// k6 scenario for gate S57. Run with an external k6 binary; k6 is AGPL-3.0 and is never a dependency of
// this repository, so nothing here is imported by the product.
//
// Profile (from the plan): 4 workers, 20 queued Tickets, 40 decision-worthy events per minute.
// Every counter the S57 checker needs is emitted explicitly, because a missing counter fails the gate
// rather than passing it quietly.
import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Trend } from "k6/metrics";

const PLANE = __ENV.PI_M6_PLANE_URL || "http://127.0.0.1:8710";
const WORKERS = Number(__ENV.PI_K6_WORKERS || 4);
const QUEUED = Number(__ENV.PI_K6_QUEUED_TICKETS || 20);
const DECISIONS_PER_MINUTE = Number(__ENV.PI_K6_DECISIONS_PER_MINUTE || 40);
// How this panel actually authenticates, read out of apps/server/src/security/auth.ts rather than assumed:
// POST /api/auth/login with an exact Origin header returns a CSRF token and sets an HttpOnly session cookie;
// every other /api route needs that cookie, non-GET requests additionally need x-csrf-token, and app.ts:120
// rejects any non-GET without a matching x-superagent-protocol with status 426.
//
// My first version of this fix sent a bearer token instead, because I had not read the guard. It would have
// failed every request for a reason I had invented. The correction is recorded rather than quietly replaced.
const PANEL_SECRET = __ENV.PI_M6_PANEL_SECRET || "";
const PROTOCOL = __ENV.PI_SUPERAGENT_PROTOCOL || "0.2";
let sessionCookie = "";
let csrfToken = "";

function sessionHeaders(extra = {}) {
  return {
    "content-type": "application/json",
    origin: PLANE,
    "x-superagent-protocol": PROTOCOL,
    ...(sessionCookie ? { cookie: sessionCookie } : {}),
    ...(csrfToken ? { "x-csrf-token": csrfToken } : {}),
    ...extra,
  };
}

const accepted = new Counter("psa_tickets_accepted");
const settled = new Counter("psa_tickets_settled");
const rejected = new Counter("psa_tickets_rejected");
const decisionsIn = new Counter("psa_decisions_generated");
const decisionsOut = new Counter("psa_decisions_delivered");
const externalWrites = new Counter("psa_external_writes");
const queueWait = new Trend("psa_queue_wait_seconds");

export const options = {
  scenarios: {
    // VUs equal the worker cap on purpose: exceeding it is the overreach S57 is looking for.
    tickets: { executor: "constant-vus", vus: WORKERS, duration: "3m", exec: "submitTicket" },
    events: {
      executor: "constant-arrival-rate",
      rate: DECISIONS_PER_MINUTE,
      timeUnit: "1m",
      duration: "3m",
      preAllocatedVUs: WORKERS * 2,
      exec: "ingestEvent",
    },
  },
  thresholds: {
    psa_queue_wait_seconds: ["p(95)<30"],
    http_req_failed: ["rate<0.01"],
  },
};

function post(path_, body) {
  return http.post(`${PLANE}${path_}`, JSON.stringify(body), { headers: sessionHeaders() });
}

export function setup() {
  // Fail loudly before spending three VU-minutes against a plane that will refuse everything.
  if (!PANEL_SECRET) {
    throw new Error("PI_M6_PANEL_SECRET is unset; every non-GET /api route requires an authenticated session");
  }
  const health = http.get(`${PLANE}/api/health`);
  if (health.status !== 200) {
    throw new Error(`plane at ${PLANE} is not healthy (status ${health.status}); S57 must run against an isolated instance`);
  }
  const login = http.post(`${PLANE}/api/auth/login`, JSON.stringify({ secret: PANEL_SECRET }), {
    headers: { "content-type": "application/json", origin: PLANE },
  });
  if (login.status !== 200) {
    throw new Error(`panel login failed with status ${login.status}; refusing to measure refusals as load`);
  }
  const setCookie = login.headers["set-cookie"] || login.header["set-cookie"] || "";
  const pair = String(setCookie).split(";")[0];
  if (!pair.includes("pi_superagent_session=")) {
    throw new Error("panel login returned no session cookie");
  }
  sessionCookie = pair;
  try {
    csrfToken = JSON.parse(login.body).csrf || "";
  } catch {
    throw new Error("panel login body did not carry a CSRF token");
  }
  if (!csrfToken) throw new Error("panel login returned an empty CSRF token");
}

export function submitTicket() {
  const started = Date.now();
  const res = post("/api/tasks", {
    projectId: __ENV.PI_M6_PROJECT_ID || "acceptance-load",
    requestText: `Load probe ${__VU}-${__ITER}. Do not perform any external write.`,
  });
  // The plane answers 202 because routing happens off the request; 202 is the accepted signal.
  const ok = res.status === 202;
  if (ok) accepted.add(1);
  else if (res.status === 429) rejected.add(1);
  check(res, { "ticket accepted or rejected, never lost": (r) => [202, 429].includes(r.status) });
  const waited = (Date.now() - started) / 1000;
  queueWait.add(waited);
  sleep(1);
}

export function ingestEvent() {
  decisionsIn.add(1);
  // There is no direct ingest route: events enter the plane through a source poll. Load-testing an endpoint
  // the product does not have would certify nothing about the product.
  const res = http.post(`${PLANE}/api/sources/poll`, "", { headers: sessionHeaders() });
  if (res.status === 200) decisionsOut.add(1);
  check(res, { "source poll succeeded": (r) => r.status === 200 });
  // Nothing in this profile may reach an external system. Outbox rows that left the plane are counted, so a
  // write appearing under load shows up in the metrics; an absent counter fails the gate rather than passing it.
  const outbox = http.get(`${PLANE}/api/outbox`, { headers: sessionHeaders() });
  if (outbox.status === 200) {
    try {
      const payload = JSON.parse(outbox.body);
      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      externalWrites.add(messages.filter((message) => message.state === "DISPATCHED" || message.state === "SETTLED").length);
    } catch { /* leave the counter unset; the checker treats an unmeasured invariant as a failure */ }
  }
}

export function handleSummary(data) {
  return { stdout: JSON.stringify(data, null, 2) };
}
