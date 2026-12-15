// Shared plumbing for the M6 gate drivers.
//
// M4 and M5 evidence live in their own directories so a reader can tell which batch produced which artifact.
// Reusing the M4 default would file M6 output under m4-acceptance, which is precisely the mislabelling this
// project has already had to correct once.
import path from "node:path";
import process from "node:process";
import { productRoot } from "./m4-gate-runner.mjs";

export function m6EvidenceDir() {
  return process.env.PI_SUPERAGENT_M6_EVIDENCE_DIR
    ?? path.join(productRoot(), "verification", "reports", "evidence", "m6-local");
}

/**
 * Says what an external-tool dependency actually did. The first version claimed "configured but not found"
 * whenever the variable was set, so a run with the tool present still printed a not-found reason next to a
 * `met` status. Three states, one sentence each.
 */
export function externalToolReason(variable, configured, exists, unsetHint) {
  if (configured === "") return `${variable} is unset; ${unsetHint}`;
  if (!exists) return `${variable} is set to ${configured}, which does not exist on this host`;
  return `present at ${configured}`;
}
