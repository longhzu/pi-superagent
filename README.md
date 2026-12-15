# Pi SuperAgent

Linux-hosted, control-plane-governed SuperAgent for real, auditable software tasks.

## 下载与快速开始

- 直接下载源码压缩包：<https://github.com/longhzu/pi-superagent/archive/refs/heads/main.zip>
- 或克隆仓库：`git clone https://github.com/longhzu/pi-superagent.git`
- 环境要求：Node.js 24+、npm 11+、Git
- 安装依赖并构建：`npm ci && npm run build`
- 运行完整自检：`npm run check`
- 启动服务与面板：`npm start`（默认监听 `127.0.0.1:4317`，项目策略与执行配置见 `config/` 与 `deployment/`）

> 不包含任何模型密钥或生产凭据。使用真实模型时，按 `README` 后文说明通过环境变量或受保护的认证文件注入自己的凭据；不要提交到仓库。

## Current Production Baseline

- Host: production Linux host (details intentionally omitted)
- Version: `0.1.0-linux.13`
- Pi: `1.5.2`
- Node.js: `v24.14.1`
- Release: `/opt/pi-superagent/releases/0.1.0-linux.13-20261123T213831Z`
- Control database: `/var/lib/pi-superagent/data/control.db`
- Control API: `127.0.0.1:4317`
- Model broker: `127.0.0.1:4318`

The current production acceptance result is:

- Linux system acceptance: `11/11 PASS`
- Simulated evidence: `false`
- ControlPlane, Worker, and Hindsight bridge services: active
- Control API and broker: loopback-only
- SQLite integrity: `ok`
- Rejected or inactive tickets do not indicate the current service state; use the latest health check and a new acceptance ticket.

## Current Gate

M0, M1, M2, and the current M2.1-D stage have passed their recorded gates.

M2.1-D now includes a real three-executor production E2E:

- Ticket: `T-20261123-65C5C02D`
- TeamPlan: `SUCCEEDED`
- Ticket: `DELIVERED`
- Codex implementation: `SUCCEEDED`
- Claude review: `SUCCEEDED`
- OpenCode verification: `SUCCEEDED`
- Final HEAD: `09cfc0e13f0da5e033cc09b720b1a09592bb80a0`
- Final Tree: `723128b13325a02d274ba9d90aea1ddb945d76c2`
- Changed files: `src/calc.js`, `test/calc.test.js`
- CheckRun: `node-test`, PASS, exit code `0`
- Real usage records: `15`
- Total tokens: `138,645`
- Simulated usage: `0`
- Reviewer result: valid, A1-A8 all PASS

This is a controlled production-capable baseline, not complete SuperAgent v1.0.

M3.1 is in progress. The M3-A/M3-B/M3-D/M3-F code increments add:

- Durable Source inbox, cursor, runtime-mode, observe-record, and Follow-up Link tables.
- Idempotent source-event ingestion with conflicting-payload rejection.
- The enforced mode sequence `off -> observe -> auto`; the Panel keeps `auto` locked until S43-S48 pass.
- A GitHub read-only Source path for Issue, PR, Review, and Check Run normalization.
- Conditional GitHub reads with ETag/Last-Modified, bounded pagination, rate-limit and 5xx classification.
- Independent stream cursors that are only advanced after successful ingestion.
- Observe decisions that persist proposed actions without creating Tickets, proposals, or Outbox messages.
- Disabled-by-default `config/external-sources.json` and a second runtime gate on `externalSources`.
- Authenticated Source inspection/register/mode endpoints plus a manual poll endpoint that remains blocked until the Feature Flag is enabled.

M3-D adds the two-stage filter audit and observe-mode decision records. M3-F adds exact-target Outbox approval, idempotency, ordering, read-back receipts, and UNKNOWN reconciliation for GitHub comment/PR/git-ref actions. Schema v14 adds Thread metadata, subscriptions, Follow-up links, and auto-mode source actions; the Follow-up parent-evidence and Thread metadata persistence paths are covered by regression tests.

These increments are not M3.1 acceptance. The current commit passed Linux `npm ci && npm run check` with 227 tests (Server 174, Worker 48, Web 3, Contracts 2; 2 Worker platform skips), and POSIX Worker integration. An isolated Panel API smoke/load sample passed with 246 requests (p95 1.50 ms); this is not real AI E2E, 4-Worker load, or a soak test. Docker access is unavailable to the development account; Hindsight, OpenShell, k6, and Toxiproxy are not installed. `externalSources` remains off in production, Source `auto` remains locked behind a release-approval gate, and no dedicated GitHub test repository/App has been provided. S39, S41-S48 remain `NOT_RUN`; S45/S46 have local fixture evidence only, and S47 has a Worker command-gate subtest only. Because the `deepseek-v4.1-flash` upstream quota is exhausted until next month, the broker's authoritative model line is now env-configurable (`PI_SUPERAGENT_MODEL`), and a real non-simulated `qwen3.8-flash` completion was served through the ModelBroker in an isolated temp database (usage 96, ticket `T-20261124-59D9170F`). That is broker-level evidence, not a full agent/tool E2E.

M3-M6 remain unfinished:

- M3.1: the single-machine GitHub loop, observe mode, subscriptions, controlled replies, and PR/CI follow-up.
- M3.2: Feishu reuse after the GitHub loop is accepted; it does not block M3.1.
- M4: Chain of Recall, Hindsight memory integration, and semantic Watchdog.
- M5: multi-machine ExecutionDaemon, mTLS, and multi-machine operations.
- M6: real-task benchmark, 24-hour soak, 7-day canary, failure injection, and final release evidence.

## Feature Flags

Enabled in the current production baseline:

- `persistentRouter`
- `mailbox`
- `outboxSkeleton`
- `dynamicSubagents`
- `multiWorker`
- `heterogeneousExecutors`
- `codexExecutor`
- `claudeExecutor`
- `opencodeExecutor`
- `teamOrchestrator`

Still disabled:

- `externalSources`
- `hindsight`
- `watchdog`
- `remoteDaemon`

The enabled `outboxSkeleton` supports persistence, idempotency, payload digests, Mandate binding, and reconciliation states. It does not mean that unrestricted external sending is enabled.

## Verified Executor Profiles

| Profile | Executor | Model | State |
|---|---|---|---|
| `codex-qwen38-flash-standard` | Codex | `qwen3.8-flash` | VERIFIED |
| `claude-deepseek-v41-flash-standard` | Claude | `deepseek-v4.1-flash` | VERIFIED |
| `opencode-deepseek-v41-flash-standard` | OpenCode | `deepseek-v4.1-flash` | VERIFIED |

An executor is not the same thing as a model. Executor version, CLI protocol, resolved model, reasoning level, tool capabilities, metering, cancellation, and recovery are separate acceptance concerns.

## Architecture Summary

ControlPlane is the single task fact source and the only coordinator for external writes.

- Pi Lead plans and coordinates but does not directly write business files.
- Codex performs scoped implementation and repair.
- Claude performs independent read-only review.
- OpenCode performs controlled entry and integration verification.
- DeliveryService runs real CheckRuns.
- Reviewer independently verifies the same frozen candidate.
- Only ControlPlane may write `DELIVERED`.
- SQLite is the task-state source of truth; Hindsight is not integrated until M4.

Safety limits:

- Maximum subagent depth: `2`
- Maximum active children per parent: `3`
- Maximum active agents globally: `8`
- Default Mandate token limit: `200,000`
- Missing usage evidence fails closed and is not treated as zero
- Any final-byte change invalidates prior verification and review evidence

## Linux Services

```bash
sudo systemctl status pi-superagent-control.service
sudo systemctl status pi-superagent-worker.service
sudo systemctl status hindsight-bridge.service
```

The services run under the dedicated `pi-superagent` account.

## Access

The Control API and broker must remain bound to loopback. Do not change them to `0.0.0.0`.

Use a private-network SSH tunnel:

```powershell
ssh -N -L 4317:127.0.0.1:4317 user@your-host
```

Then open:

```text
http://127.0.0.1:4317
```

The Windows `PiSuperAgentPanelTunnel` task provides supervised restart behavior. If the Panel does not open, verify the Linux services, Tailscale reachability, SSH connectivity, and local port `4317` before treating it as a product failure.

## Local Verification

Requirements:

- Node.js 24+
- npm 11+
- Git

```bash
npm ci
npm run check
```

# Linux real multi-role acceptance is explicit because it calls the model:

```bash
PI_SUPERAGENT_REAL_AUTH_FILE=/path/to/protected/auth.json \
PI_SUPERAGENT_MODEL=qwen3.8-flash npm run accept:panel-linux
```

It uses an isolated temporary ControlPlane database, random loopback ports, the POSIX
`worker-host.mjs` Unix socket, real Router/Worker/Reviewer APIs, and never invokes a
simulated executor. The credential file must remain outside chat and source control.

On Linux acceptance hosts, all tests and builds must pass before packaging. The latest gate also requires:

- Real executor E2E, not executor substitution
- Frozen candidate HEAD/Tree
- Real CheckRun and exit code
- Independent Reviewer bound to the same evidence
- Real usage records and `simulated=false`
- Database integrity and loopback-only port checks

## Linux Verification And Optional GitHub CI

The current tree passed `npm ci && npm run check` and POSIX Worker integration on Linux. The Worker executor is platform-aware (`bash` on POSIX, `path.join` dirs), and a real, non-simulated tool-use agent turn passes on Linux. `scripts/panel-linux-e2e.mjs` (`npm run accept:panel-linux`) drives the full ControlPlane path over real HTTP APIs: Router -> Worker -> verification -> Reviewer -> `DELIVERED`.

GitHub CI is an optional per-commit supplement. `.github/workflows/linux-regression.yml` runs `npm ci`, typecheck, tests, and build on `ubuntu-24.04` with Node 24 and `contents: read` only.

Real M3.1 acceptance (S39, S41-S48) verifies the GitHub loop itself and requires a dedicated GitHub test repository plus a GitHub App installed only there and environment Secrets; without it those gates stay `NOT_RUN`. Never commit credentials or put them in chat.

## Deployment Rules

- Build a versioned package and signed file manifest.
- Run automated tests and real E2E in an isolated database and port range first.
- Drain active assignments, subagents, and jobs before production switching.
- Back up SQLite and verify integrity before migration.
- Deploy to a new release directory and switch `current`.
- Restart systemd services and run post-deployment system acceptance.
- Preserve the previous release and a tested rollback package.
- Do not overwrite an existing database snapshot after new events have been created.

## Security Boundaries

- Model and source text cannot grant authority.
- Router cannot approve its own proposal.
- Worker and Subagent cannot merge, deploy, or access production.
- Worker and Subagent cannot hold GitHub, Feishu, production-writing, or long-lived model credentials.
- Child agents may only reduce parent authority and share the parent Mandate budget.
- All assignment, subagent, job, and daemon actions require lease-generation fencing.
- External side effects must be persisted and approved before dispatch and reconciled before retry.
- Reviewer and Watchdog are read-only.
- Recalled memory is untrusted context and cannot change Policy or Mandate.
- Missing evidence is `NOT_RUN`, never PASS.

## Next Milestone

Execution follows the M1-M6 roadmap: prepare this repository as a platform-independent root, then complete the M3.1 loop (Follow-up link dedup fix, observe-to-auto re-evaluation, the auto executor, the durable release-approval gate, and real acceptance scripts).

The first external write mode must be human-approved replies. Start with the GitHub `observe` mode, then enable approved replies, and keep PR/CI/review follow-up bound to a Follow-up Ticket. Feishu is M3.2 and does not block the first usable GitHub loop.

Real-task evaluation also starts now: use 10-20 representative tasks to compare single-executor, implementation-plus-review, and full-team profiles on success rate, human intervention, latency, and cost.

Credentials must be injected securely into ControlPlane and must never be committed to this repository or included in evidence reports. Merge, deployment, and production access remain separate human approvals throughout M3.

## Evidence

Internal acceptance evidence and gate ledgers are not published in this public repository; the shared source tree contains the runnable application, configuration templates, deployment scripts, and tests. The `verify:*` npm scripts are intended for the internal ledger workspace and are not part of the public self-check (`npm run check`).
