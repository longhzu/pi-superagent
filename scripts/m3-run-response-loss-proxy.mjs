#!/usr/bin/env node
// Start the response-loss proxy for a real S48 run.
//
// The harness asks for two things together: PI_SUPERAGENT_M3_API_BASE_URL pointing at this proxy, and
// PI_SUPERAGENT_M3_RESPONSE_LOSS_PROXY=CONFIRMED_PROXY. Both are required on purpose. Declaring the flag
// without a proxy means the gate would trust an assertion nobody produced, and running a proxy without the
// flag means the run cannot tell a real lost response from a dead socket.
//
// Nothing here writes to GitHub. It forwards what the gate asks it to forward, and the underlying approval
// rules still live in the gate: a real remote write needs CONFIRM_GITHUB_WRITE plus a human approval.
import process from "node:process";
import { startResponseLossProxy } from "../apps/server/dist/source/acceptance/response-loss-proxy.js";

function arg(name, fallback = "") {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const upstream = arg("upstream", "https://api.github.com");
const dropPatterns = arg("drop", "/repos/,/issues,/pulls")
  .split(",").map((pattern) => pattern.trim()).filter(Boolean);
const port = Number(arg("port", "0"));

if (!/^https?:\/\//.test(upstream)) {
  console.error("--upstream must be an absolute http(s) origin");
  process.exit(2);
}
if (dropPatterns.length === 0) {
  console.error("--drop needs at least one path pattern");
  process.exit(2);
}

const proxy = await startResponseLossProxy({ upstreamOrigin: upstream, dropPatterns, port });
console.log(JSON.stringify({
  listening: proxy.origin,
  upstream,
  dropPatterns,
  // Exactly what a run has to export for S48 to take the capability seriously.
  environment: {
    PI_SUPERAGENT_M3_API_BASE_URL: proxy.origin,
    PI_SUPERAGENT_M3_RESPONSE_LOSS_PROXY: "CONFIRMED_PROXY",
  },
}, null, 2));
console.error("ready. Ctrl-C to stop.");

process.on("SIGINT", () => {
  console.error(JSON.stringify({ finalStats: proxy.stats() }));
  proxy.stop().then(() => process.exit(0), () => process.exit(1));
});
