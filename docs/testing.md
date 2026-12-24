# 测试策略与上库门禁

本文档把 20261224 独立验证员（`console-verifier`）的验证过程固化为测试分层与合并/上库门禁。原则：**任何改动必须通过 `npm run verify`，CI 全绿后才允许上库；真实 T3 线程与真机能力是受控环境验证项，不能用 mock 结果冒充。**

## 1. 测试分层

`npm run test:node` 同时运行最多两个测试文件。多个集成测试会各自启动控制台和 Python 子进程，限制文件并发可以减少资源争用。单个 DAG 内的并行派发、十员工屏障和原有超时断言保持不变。

| 层级 | 测试内容 | 命令/文件 | 何时跑 |
| --- | --- | --- | --- |
| L0 静态/资产/文档契约 | 自动发现全仓 JS/MJS `node --check` + Python compile；3 内置模板 / 7 基础角色；tracked 文件无 `.agent-flow/.agents/.data/knowledge`；代码/资产无定制化关键词；README 快速开始与 API/CLI/CI 契约 | `npm run check`、`npm run test:docs`（`tests/docs-contract.test.mjs`） | pre-commit、CI static job、每次上库 |
| L1 单元/集成 | DAG/重试/审批/并发、协议解析、模板/角色合并、context_policy、经验包/inbox/seed、知识 Top-k、缺产物 FAIL/路径越界、文件锁 | `npm test`（Node `tests/*.test.mjs` + Python `tests/test_agent_flow.py`） | 每次改动/CI 矩阵 |
| L2 API 集成 | mock 模式 N 员工 DAG、并行/同员工串行、BLOCKED 审批、重置、错误校验、路径穿越、Token 脱敏 | `tests/console.test.mjs`、`tests/t3-bridge.test.mjs` 等 | 每次改动/CI |
| L3 README mock E2E | 独立进程 `server.mjs` + 外部临时 workspace/data + 内容团队 4 角色/4 步串行自定义模板 → DONE、产物、员工注册、线程复用、经验包、clone 仓不污染 | `npm run test:e2e`（`tests/e2e-readme-mock.test.mjs`） | 每次改动/CI |
| L4 CLI 子进程 | `employee-memory.mjs` 的 `--workspace`/`AGENT_FLOW_WORKSPACE`/`AGENT_CONSOLE_WORKSPACE`/cwd 四入口一致、show/preview/knowledge；`host-watch --help` | `npm run test:cli`（`tests/cli.test.mjs`） | 每次改动/CI static job |
| L5 并发与父线程自愈 | 跨进程文件锁串行/陈旧锁回收；`parent_not_active` launch/wait/read 自动暂停重试、deadline 顺延、sidecar 清理 | `tests/fs-lock.test.mjs`、`tests/parent-recovery.test.mjs` | 每次改动/CI |
| L6 受控真实 T3 smoke | `/api/t3/test` 连接、真实单步 handoff、跨任务线程复用、暂停后跨任务复用阻塞恢复、计划替换级联、审批续发；**会创建真实员工线程并消耗模型调用** | `AGENT_CONSOLE_LIVE_T3=1 npm run smoke:t3`（需在 T3 Code 线程环境运行，继承 `T3_ACP_MCP_ENDPOINT`/`T3_ACP_MCP_AUTHORIZATION`；默认跳过） | 发布前/改动 MCP/行生命周期时 |
| L7 真机只读验证 | 在研究/真机环境按角色规范只读采集，归档原始证据；不进入 console 单测/普通 PR 门禁 | 研究任务/独立 lab | 按项目/发布需要 |

## 2. 当前测试文件与覆盖

- `tests/console.test.mjs`：mock API 集成、并行/串行、审批、模板/角色合并、10 并行+串行链。
- `tests/t3-bridge.test.mjs`：MCP 客户端/桥、协议解析、Prompt 构造、鉴权错误。
- `tests/employee-memory.test.mjs`：经验包/知识 Top-k/上下文策略/runner 注入归档、`superseded_by` 过滤与 erratum/updated_at。
- `tests/fs-lock.test.mjs`：文件锁串行/错误释放/死进程与过期锁回收。
- `tests/parent-recovery.test.mjs`：`parent_not_active` launch/wait/read 自愈、host-watch help。
- `tests/dispatch-safety.test.mjs`：派发 ID/回传归属；暂停后员工被其他任务复用、旧版无派发记录、同任务正常恢复。
- `tests/approval-recovery.test.mjs`：审批续发 `parent_not_active` 重试、审批与员工线程归属冲突拒绝。
- `tests/plan-replace.test.mjs`：计划替换级联失效、独立分支保留、完全相同计划保留进度。
- `tests/frontend-draft.test.mjs`：前端模板往返保留 `context_policy` 与省略的 `max_retries`。
- `tests/runner-race.test.mjs`：ready 陈旧空结果竞态重查。
- `tests/runner-output.test.mjs`：计划 outputs 必须工作区内相对路径；缺产物 FAIL/BLOCKED；越界 artifact 拒绝。
- `tests/role-override.test.mjs`：`step.role_file` / plan `role_file` 覆盖优先级，注册表默认角色不被修改，缺失角色明确失败。
- `tests/preflight.test.mjs`：工作区可写性检查、`/api/health` 可写状态、不可写工作区创建任务返回 503。
- `tests/workspace-lock.test.mjs`：共享文件锁 CLI 跨进程串行、退出码传播、锁清理。
- `tests/output-policy.test.mjs`：`output_policy: strict` 新鲜非空校验、旧文件/空文件拒绝且不写经验、非法策略拒绝、注入字符/耗时事件指标。
- `tests/run-lease.test.mjs`：跨进程运行租约阻止重复 runner、故障 PID 陈旧租约回收、完成后释放。
- `tests/employee-memory.test.mjs` 另含：`refresh` 清理 superseded 知识块、保留任务经验、dry-run 与 `.bak` 备份。
- `tests/incremental-events.test.mjs`：字节游标增量读取、分页 hasMore、追加只取新事件、未完成行保留、文件截断 reset。
- `tests/preflight-api.test.mjs`：只读预检报告、计划注入预估（知识来源/字符数/不创建运行时目录）、服务端 `/api/preflight`、`/api/plan/preview`、`?includeEvents=0` 与增量事件 endpoint。
- `npm run smoke:ui`：可选 headless Chrome/Chromium UI smoke（临时 mock 服务 + 任务列表、详情日志、新建任务页“预计注入”和输出策略控件断言）；本地无浏览器默认跳过，CI static job 使用 --require-browser。
- `tests/cli.test.mjs`：employee-memory CLI 四入口与知识检索；host-watch help。
- `tests/e2e-readme-mock.test.mjs`：独立进程 README 内容团队 4 步 mock E2E + 线程复用 + 经验包 + repo 不污染。
- `tests/docs-contract.test.mjs`：资产清单/无定制/README/API/CLI/CI 契约。
- `tests/test_agent_flow.py`：引擎 DAG/重试/审批/reset/SKIP/context_policy/计划替换级联失效/派发 ID 校验/注册表校验/输出路径校验。

## 3. CI 与本地门禁

- 本地：`npm run verify`（`npm run check && npm test`）必须通过后再提交/推送；涉及 `public/` 时另做浏览器冒烟；涉及 MCP/父线程时尽量复跑 `tests/parent-recovery.test.mjs`。
- CI（`.github/workflows/test.yml`）：
  - 触发：`pull_request`、`push main`、`workflow_dispatch`；`concurrency` 取消旧运行；
  - job `static`（Node 24 / Python 3.11）：`npm run check` + `npm run test:docs` + `npm run test:cli`；
  - job `test`：Node 18/20/24 × Python 3.9/3.11 矩阵运行 `npm test`（含独立进程 mock E2E）。
- 分支保护建议：GitHub/Gitee `main` 要求 CI 全绿、禁止跳过；如平台不支持保护，则以 `npm run verify` + CI 结果作为人工合并前置条件。

## 4. 合并/上库前检查清单

- [ ] `npm run verify` 本地通过，输出无 fail；
- [ ] CI static + 测试矩阵全绿；
- [ ] 改动若涉及 `lib/runner.mjs`/`t3-bridge.mjs`/`fs-lock.mjs`/`engine/agent_flow.py`：对应单元/集成/E2E 已同步更新并通过；
- [ ] 若改 `scripts/*.mjs` 参数/环境变量：`tests/cli.test.mjs` 与 README/docs 同步；
- [ ] 若改模板/角色/工作区解耦：`tests/docs-contract.test.mjs` 资产清单与无定制扫描通过；
- [ ] 若改 MCP/父线程/托管：`tests/parent-recovery.test.mjs` 通过，发布前按可用的真实 T3 smoke 验收；固定脚本为 `AGENT_CONSOLE_LIVE_T3=1 npm run smoke:t3`（可用 `AGENT_CONSOLE_SMOKE_REPORT=...`/`--report <path>` 保存脱敏结果，`--keep` 保留临时工作区）
- [ ] 若改前端 `public/**`：语法检查通过，并按需手工/后续 Playwright 验证新建向导、任务详情、审批、文件预览；
- [ ] 确认 tracked 文件未混入 `.agent-flow/.agents/knowledge/.data` 或研究/项目定制资产；
- [ ] 发布/打 tag 前在全新临时目录 clone 运行 `npm run verify` 并按 README 快速开始做一次 mock/真实对话验收（真实 T3/真机项标 `[BOUND]` 或留证据）。

## 5. 验证边界

- mock E2E 不能替代真实 T3 线程/模型质量、浏览器 UI 真实交互、真机实验与用户验收；这些项需对应受控环境/人工 smoke。
- 当前 CI 不运行真实 T3 或真机；它们属于发布前受控检查，结果需脱敏记录。

### 派发进程异常退出

运行 `node --test tests/dispatch-safety.test.mjs`。测试使用临时工作区和 Mock 线程，子进程在创建线程尚未返回或已经进入等待时直接退出。父进程接管工作区并检查以下约束。

- 已写入 `sending` 且送达结果未知时，任务进入 BLOCKED。先核对外部线程是否已执行，再决定是否重置，避免重复产生副作用。
- 已确认送达且员工、派发 ID、任务、尝试次数及线程归属一致时，恢复原尝试并等待回传。
- 旧派发或旧审批即使尝试次数相同，也不能触发线程读写。缺少派发 ID 的旧运行记录需人工核对。
- 收到明确的 `parent_not_active` 拒绝时允许重试。普通审批发送异常标记为 `unconfirmed`，由人工确认。
