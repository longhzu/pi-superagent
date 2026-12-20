# P0-005 结果（runId: p0-005）

## 改动
- 新增 `apps/server/src/assistant/work-item-period.ts`：`computePeriodBounds`（today/week/lastWeek/month/custom，Asia/Shanghai 固定偏移 +8，周一起始，[fromUtc,toUtc) 左闭右开，本地日期标签）与 `isInPeriod`。不用机器时区。
- 新增 `apps/server/src/assistant/work-item-period.test.ts`：8 个边界向量。

## 验证（含一次失败修复）
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首次测试 | 1 | FAIL：闰年用例期望值写错（3月1日上海 00:00 = 2月29日 16:00 UTC）；修正测试期望，代码未变 |
| 重跑 `npm.cmd run test --workspace @superagent/server -- src/assistant/work-item-period.test.ts` | 0 | PASS（8 通过） |
| `npm.cmd run typecheck --workspace @superagent/server` | 0 | PASS |

覆盖：UTC 15:59:59.999/16:00:00.000 分日、周一起始、周日归本周、跨月、闰年（2028-02-29）、custom 含首尾、非法 custom 拒绝。

证据：p0-005.log

结论：P0-005 DONE。
