# Third-party notices

Fixed donor inventory: `docs/donors/PI-SUPERAGENT-GITHUB-DONORS-2026-11-24.yaml`.

Every donor is pinned to one immutable commit. The pinned value is the audit
baseline: any later upstream change requires a new commit record here plus an
adoption note in `docs/donors/adoptions/`.

| Donor | Pinned commit | License | Adoption boundary |
|---|---|---|---|
| `earendil-works/pi` | `8209929fb553e7a8c91dc0894569f9ec43dd201f` | MIT | Agent loop/reference. Existing ControlPlane remains the task source of truth. |
| `deepseek-ai/dsh-superagent-prototype` | `8c32a9dc5d72c033816c6a8110b37f40cf94fba4` | MIT | Selective module/test reference. Its Gateway/agent core is not adopted. |
| `openclaw/openclaw` | `b8d72ac2cd49247b10135ca8049b23601067f8a0` | MIT | Selective port/test reference. No second Gateway or agent core is introduced. |
| `ai-openshell/openshell` | `152c59d3178039e3fbb4a5595f9fff7216a6be92` | Apache-2.0 | Sandbox/service spike only. Sandbox JWT is not machine mTLS. |
| `ai-openshell/sdk-typescript` | `b2aac2c6ec10a98e8c505f4d7e24b15dec87f28d` | Apache-2.0 | Dependency spike only. |
| `vectorize-io/hindsight` | `535eb6d708c95b531162b08a959f162fe891b3bc` | MIT | Independent service behind MemoryPort; ACL and Chain of Recall stay local. |
| `OpenHands/software-agent-sdk` | `0988e976491ff733bc09e976b36a271b0c511530` | MIT | Selective watchdog/lease reference; `NeverConfirm` is forbidden. |
| `OpenHands/benchmarks` | `60b3548cea8b41276ac0d44ea36a01b82936bbe4` | MIT | ACP spike and benchmark adapter only. |
| `SWE-bench/SWE-bench` | `02e7a74ffd0b707aab73d203fe87bdc7c76afc8e` | MIT | Dataset/evaluator only; it does not replace the executor. |
| `larksuite/node-sdk` | `4f69725bfb011a793ea58cd9f2d0af680f9c8f5e` | MIT | Feishu dependency only. The archived `larksuite/oapi-sdk-nodejs` stays unused. |
| `grafana/k6` | `6d021433ff6b5de0ff78dfa44dc9f332a0f13087` | AGPL-3.0 | External test binary only; never linked into product code. |
| `Shopify/toxiproxy` | `49299d8838525126e09c85ebe0ba89940a3261e5` | MIT | External fault-injection tool only. |
