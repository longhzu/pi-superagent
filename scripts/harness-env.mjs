#!/usr/bin/env node
// One guard for the acceptance drivers' run-directory variables.
//
// The defect this exists for (CARD-DRIVER-ENV-SILENT-TYPO): every M2/M6 driver reads its own variable name,
// with no shared prefix check. Passing PI_SUPERAGENT_S24_RND_DIR instead of ..._RUN_DIR is not an error - the
// name is simply absent, the driver falls back to its default, and the failure surfaces hundreds of lines later
// as `PI_SUPERAGENT_WORKER_PIPE must be a bounded absolute local Unix socket path` from config.ts, because the
// fallback path is over the 100-byte bound. Measured twice: two acceptance runs died that way with no hint that
// the cause was a mistyped name.
//
// The guard turns that into an up-front message naming the variable it saw, the one it wanted, and the path
// length that would have resulted.
import assert from "node:assert/strict";
import path from "node:path";

/** Unix socket paths are capped at 100 bytes including the NUL; the app's own bound is the same. */
export const SOCKET_PATH_BUDGET_BYTES = 100;

/**
 * How much of that budget a run directory may use. The socket is never at the run directory itself - drivers
 * put it under a subdirectory with a name - so the guard reserves headroom instead of checking one guessed
 * filename. 68 leaves 32 bytes for the deepest socket name any driver here uses today.
 */
export const RUN_DIR_HEADROOM_BYTES = SOCKET_PATH_BUDGET_BYTES - 32;

/**
 * Fail loudly on a near-miss variable name. `allowed` is the exact list this driver reads.
 *
 * Two rules, because one is too blunt in both directions. A near-miss spelling while the driver's own variable
 * is *absent* is the accident this card was raised from: the typo is silently ignored, the fallback default is
 * used, and the run dies hundreds of lines later on a socket-path bound. That aborts. A near-miss while the
 * driver's own variable *is* set is usually a leftover export from another gate in the same shell, so it is
 * reported on stderr and the run continues - aborting there would burn a paid real-model run over a nuisance.
 *
 * The first draft matched names containing RUN, which missed the very typo that caused this card: RND_DIR has
 * no RUN in it. Matching is by edit distance to the real names instead, with a loose suffix test as a second
 * trigger for names no distance threshold would catch.
 */
export function assertRunVariables(env, allowed, label) {
  const allowedSet = new Set(allowed);
  const near = (name) => closest(name, allowedSet);
  const isRunShaped = (name) => /_R[NU]{1,2}N[_-]?[DI]{1,3}(R|D)?(_?D[IR]*[TR]*)?$/i.test(name);
  const candidates = Object.keys(env).filter((name) =>
    !allowedSet.has(name) && env[name] !== undefined && env[name] !== "" && (near(name) !== null || isRunShaped(name)));
  if (candidates.length === 0) return;
  const missingOwn = allowed.some((name) => env[name] === undefined || env[name] === "");
  const described = candidates.map((name) => {
    const suggestion = near(name);
    return `${name}${suggestion ? ` (did you mean ${suggestion}?)` : ""}=${env[name]}`;
  });
  if (missingOwn) {
    throw new Error(
      `${label}: refusing to start. This driver reads ${allowed.join(" or ")}, none of which is set, while `
      + `${described.join(", ")} ${described.length > 1 ? "are" : "is"} set. A mistyped run variable is otherwise `
      + "silent: the fallback default is used and the run dies later on a socket-path bound far from the cause.",
    );
  }
  process.stderr.write(`harness-env note (${label}): set but unused here: ${described.join(", ")}\n`);
}

function closest(name, candidates) {
  let best = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const distance = editDistance(name.toUpperCase(), candidate.toUpperCase());
    if (distance < bestDistance) { bestDistance = distance; best = candidate; }
  }
  return bestDistance <= 3 ? best : null;
}

function editDistance(a, b) {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

/**
 * Resolve a run directory and check the consequence that used to arrive far from its cause: the worker socket
 * lives inside it, so the joined path has to fit the Unix socket bound. Checked here, at the point where the
 * operator typed it, rather than in config.ts after the plane has half-started.
 */
export function runDirectory(options) {
  const { env, variable, fallback, label, checkSocketBudget = true } = options;
  assertRunVariables(env, [variable, ...("companions" in options ? options.companions : [])], label);
  const raw = env[variable];
  const resolved = path.resolve(raw === undefined || raw === "" ? fallback() : raw);
  if (raw !== undefined && raw !== "" && !path.isAbsolute(raw)) {
    throw new Error(`${label}: ${variable} must be an absolute path, got ${raw}. A relative run directory moves with the working directory and has made two runs share one socket.`);
  }
  if (checkSocketBudget) {
    const used = Buffer.byteLength(resolved, "utf8");
    if (used > RUN_DIR_HEADROOM_BYTES) {
      throw new Error(
        `${label}: ${variable}=${resolved} is ${used} bytes, which leaves no room for the worker pipe inside it `
        + `under the ${SOCKET_PATH_BUDGET_BYTES}-byte Unix socket bound. `
        + `Keep the run directory at or under ${RUN_DIR_HEADROOM_BYTES} bytes (for example /tmp/psa-<gate>).`,
      );
    }
  }
  return resolved;
}

/** The self-test, so the guard itself has a regression that `npm run check` runs. */
export function selfTest() {
  const cases = [];
  const expectThrow = (name, fn, fragment) => {
    try {
      fn();
      cases.push(`${name}: EXPECTED a failure and got none`);
    } catch (error) {
      if (!String(error.message).includes(fragment)) {
        cases.push(`${name}: failed for the wrong reason: ${String(error.message).slice(0, 160)}`);
      }
    }
  };
  const expectOk = (name, fn) => {
    try { fn(); } catch (error) { cases.push(`${name}: unexpected failure: ${String(error.message).slice(0, 160)}`); }
  };

  // The original defect: one character off (RND for RUN), and the run used to proceed on a fallback. The first
  // draft of this guard keyed on the substring RUN and therefore missed its own reason for existing; this case
  // is the one that proves the guard catches the spelling that actually happened.
  expectThrow("typo is named", () => assertRunVariables(
    { PI_SUPERAGENT_S24_RND_DIR: "/tmp/x" }, ["PI_SUPERAGENT_S24_RUN_DIR"], "s24",
  ), "refusing to start");
  expectThrow("a dropped underscore is named", () => assertRunVariables(
    { PI_SUPERAGENT_S24_RUNDIR: "/tmp/x" }, ["PI_SUPERAGENT_S24_RUN_DIR"], "s24",
  ), "did you mean PI_SUPERAGENT_S24_RUN_DIR");
  expectThrow("typo suggestion is offered", () => assertRunVariables(
    { PI_SUPERAGENT_M2_RUNDIR: "/tmp/x" }, ["PI_SUPERAGENT_M2_RUN_DIR"], "e2e",
  ), "did you mean PI_SUPERAGENT_M2_RUN_DIR");
  expectOk("an exact match is accepted", () => assertRunVariables(
    { PI_SUPERAGENT_M2_RUN_DIR: "/tmp/x", PI_SUPERAGENT_M2_RUN_ID: "r1" },
    ["PI_SUPERAGENT_M2_RUN_DIR", "PI_SUPERAGENT_M2_RUN_ID"], "e2e",
  ));
  expectOk("an unrelated variable is ignored", () => assertRunVariables(
    { PATH: "/usr/bin", PI_SUPERAGENT_MODEL: "qwen3.8-flash" }, ["PI_SUPERAGENT_M2_RUN_DIR"], "e2e",
  ));
  expectOk("an empty near-miss is not treated as set", () => assertRunVariables(
    { PI_SUPERAGENT_S24_RND_DIR: "" }, ["PI_SUPERAGENT_S24_RUN_DIR"], "s24",
  ));
  // A leftover from another gate, with this driver's own variable correctly set, must not abort a paid run.
  expectOk("a leftover near-miss alongside a correct name continues", () => assertRunVariables(
    { PI_SUPERAGENT_S24_RUN_DIR: "/tmp/a", PI_SUPERAGENT_S22_RUN_DIR: "/tmp/b" },
    ["PI_SUPERAGENT_S24_RUN_DIR"], "s24",
  ));

  // The consequence that used to arrive late: a socket path over the bound. Built from the platform root so the
  // byte count behaves the same on Windows, where a leading slash resolves onto the current drive.
  const tooLong = path.resolve(process.cwd(), "x".repeat(RUN_DIR_HEADROOM_BYTES + 40));
  expectThrow("over-long run directory is refused up front", () => runDirectory({
    env: { PI_SUPERAGENT_S24_RUN_DIR: tooLong },
    variable: "PI_SUPERAGENT_S24_RUN_DIR",
    fallback: () => path.resolve(path.sep + "tmp", "fallback"),
    label: "s24",
  }), "which leaves no room for the worker pipe");
  expectThrow("a relative run directory is refused", () => runDirectory({
    env: { PI_SUPERAGENT_S24_RUN_DIR: "relative/dir" },
    variable: "PI_SUPERAGENT_S24_RUN_DIR",
    fallback: () => path.resolve(path.sep + "tmp", "fallback"),
    label: "s24",
  }), "must be an absolute path");
  expectThrow("budget headroom is real, not decorative", () => runDirectory({
    env: { PI_SUPERAGENT_S24_RUN_DIR: tooLong },
    variable: "PI_SUPERAGENT_S24_RUN_DIR",
    fallback: () => path.resolve(path.sep + "tmp", "fallback"),
    label: "s24",
  }), "which leaves no room for the worker pipe");
  expectOk("a documented short directory passes", () => runDirectory({
    env: { PI_SUPERAGENT_S24_RUN_DIR: path.resolve(path.sep + "tmp", "psa-s24") },
    variable: "PI_SUPERAGENT_S24_RUN_DIR",
    fallback: () => path.resolve(path.sep + "tmp", "fallback"),
    label: "s24",
  }));
  assert.equal(
    runDirectory({
      env: {}, variable: "PI_SUPERAGENT_S24_RUN_DIR", fallback: () => path.resolve(path.sep + "tmp", "psa-s24"), label: "s24",
    }),
    path.resolve(path.sep + "tmp", "psa-s24"),
    "an unset variable must still resolve to the documented fallback",
  );
  assert.equal(editDistance("PI_SUPERAGENT_M2_RUNDIR", "PI_SUPERAGENT_M2_RUN_DIR"), 1,
    "the misspelling that caused this card must be one edit from the real name");

  if (cases.length > 0) {
    for (const problem of cases) console.error(`HARNESS_ENV_FAIL: ${problem}`);
    console.error(`harness-env self-test: ${cases.length} problem(s)`);
    process.exitCode = 1;
  } else {
    console.log("harness-env self-test: 12 cases, guard bites on a mistyped name, a relative path and an over-long run directory");
    console.log("HARNESS_ENV=PASS");
  }
}

if (process.argv[1] && path.basename(process.argv[1]) === "harness-env.mjs" && process.argv.includes("--self-test")) {
  selfTest();
}
