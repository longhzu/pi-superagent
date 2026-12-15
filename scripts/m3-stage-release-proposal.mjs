// Stage a source-auto release proposal for the operator to authorise in the Panel.
// Evidence is real artifacts only; each entry says what it actually proves.
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const evidenceDir = process.argv[2];
const sources = JSON.parse(readFileSync(process.argv[3], "utf8"));
mkdirSync(evidenceDir, { recursive: true });

const gates = ["S43", "S44", "S45", "S46", "S47", "S48"];
const rows = sources.map((item) => {
  const bytes = readFileSync(item.from);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const name = `${item.gate}-${digest.slice(0, 12)}.json`;
  copyFileSync(item.from, path.join(evidenceDir, name));
  return { gateId: item.gate, evidencePath: name, sha256: digest, what: item.what };
});

const byGate = {};
for (const row of rows) (byGate[row.gateId] ??= []).push(row);
const evidence = gates.map((gate) => {
  const found = byGate[gate];
  if (found?.length) return found[0];
  throw new Error(`no evidence staged for ${gate}; refusing to write a proposal that claims a gate it cannot show`);
});

const proposalId = "m3-source-auto-20261130";
const payload = {
  id: `release-${proposalId}`,
  scope: "source-auto:github:example-org/superagent-test-repo",
  requiredGateIds: gates,
  evidence,
};
const note = [
  "批准含义：允许 github 来源在验收实例上走 auto 路径（建单、提案、排队）。这不是任何门禁的 PASS。",
  "每份证据的性质逐条列出：real-observe = 对真实仓库的真实只读运行；rehearsal = 本地 fixture 彩排，只证明机制形状。",
  "S43-S48 的真实外部写在批准之前不会发生；批准后仍逐条走 prepare -> 真人面板批准 -> resume，脚本永不自我批准。",
].join(" ");

writeFileSync(path.join(evidenceDir, `release-proposal-${proposalId}.json`), JSON.stringify({
  proposalId, note, evidenceMeaning: evidence.map((item) => ({ gateId: item.gateId, what: item.what })), payload,
}, null, 2), { encoding: "utf8", mode: 0o600 });
console.log(`staged release-proposal-${proposalId}.json with ${evidence.length} evidence rows`);
console.log(evidence.map((item) => `  ${item.gateId} ${item.evidencePath} ${item.sha256.slice(0, 16)}…`).join("\n"));
