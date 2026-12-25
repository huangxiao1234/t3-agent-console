# T3 Agent Console

**给「长期可直聊的独立线程」，补上 Subagent 才有的自动分活、上下文接力与完成回调。**

> 不另起聊天客户端 · 不 fork T3 Code · 零外部依赖 · 零数据库 · 零遥测 · [产品首页 ↗](https://wonghiu45.github.io/t3-agent-console/)

<p align="center">
  <img src="./site/demo.gif" alt="t3-agent-console 核心流程演示：老板派活 → 绕过老板直聊插话 → run_id 隔离 → 自动接力 → 终态回调" width="880" />
</p>

---

### 为什么用它？

日常用 AI 干活，往往卡在两个极端之间：
- **手动开多个顶层对话**：能长期保留、随时点进去直聊，但每次都要自己分活、搬运上下文、盯进度和回收结果，维护成本高；
- **只用 Subagent（子代理）**：自动派活和回调很省事，但用完即走、保留不了专员，下次想单独追问或改要求还得经过大 Agent。

**T3 Agent Console** 只做最薄的一层编排胶水，把两者拼到一起——保留 T3 原生顶层线程的自由度，同时补上自动交接、确定性 DAG 与完成回调（就算只有 2～3 个常驻专员也同样顺手）：

- **自动分活与回调，派完就能继续聊** — 直接说清分工、依赖与交付要求，Agent 自动起/复用独立线程并后台推进；**默认走官方 `t3` CLI**，无需 MCP Token 或前台保活，只在 `DONE` / `WAITING_APPROVAL` / `BLOCKED` 通知老板，不打扰注意力。
- **保留独立线程，随时绕过老板直聊** — 每个专员都是 T3 左侧可见的**独立顶层线程**。简单追问直接点进去找它聊，不用经过大 Agent；即使它正在干老板派的活，也可原生排队，严格按 `run_id` 精确认领回传，绝不串单。
- **纯 Node 确定性 DAG 编排** — 中间步骤流转由进程内状态机（`lib/dag-state.mjs`）推进，**编排流转本身不唤醒老板模型、不耗编排 Token**（仅老板规划与员工回合消耗 Token）；支持任意无环依赖、并发 fan-out / fan-in、独立重试预算、人工审批、产物强校验（`strict`）与级联重置。
- **知识隔离 / 共享，完全由你说了算** — 按员工或步骤配置 `knowledge_mode`（`auto` / `none` / `shared` / `scoped`）与 `knowledge_dirs`，同工种共享还是隔离精确可控；换架构师留验证员、单步临时换角色规范（`role_file`）都不污染注册表。
- **按第一性原理省 Token** — 续轮精简 Prompt（不再重复要求重读角色文件）、复用无重置线程防双倍注入、经验包总上限截断（`2800` 字）、Top-k 知识摘要 + 四行协议（≤200 字）；达到 `rotateAfterRuns` **自动归档旧线程并开新线程接棒**，打破长对话 $O(N^2)$ 膨胀，每次 `PASS` 自动记入 `log.jsonl` 成本账本。
- **极轻纯本地可控** — 只需 Node.js 18+，无构建、无 npm 依赖、无遥测；框架代码仓与你的工作区资产彻底分离（升级不冲突），并预留员工级 `environmentId`（MCP 通道可路由至 T3 链接的远端环境）。

| 对比维度 | 手动开多个对话 | Subagent（子代理） | **T3 Agent Console** |
| --- | --- | --- | --- |
| 长期保留 & 绕过老板直聊 | ✅ | ❌ 绑在父对话下 | **✅ T3 原生顶层线程** |
| 自动分活与上下文接力 | ❌ 全靠手动搬运 | ✅ | **✅ 自动建队 + 产物/经验传递** |
| 完成后自动回调 | ❌ 自己盯多个窗口 | ✅ | **✅ 终态/审批/阻塞自动通知** |
| 人机并发防串单 | 需自行避让 | 不适用 | **✅ 原生排队 + `run_id` 隔离** |
| 知识边界按岗位隔离 | 靠手工粘贴控制 | ❌ | **✅ `none` / `scoped` / `shared`** |
| 中间步骤流转成本 | 人工调度 | 视模型决定 | **纯 Node DAG（不唤醒老板）** |

> **30 秒上手**：Clone 本仓库 → 用 T3 Code 打开目录新建一个对话 → 直接把下面任意一段提示词发给它，剩下的交给 Agent。
> **想在任意仓库一句唤起？** 运行 `node scripts/install-skill.mjs`（支持 `--target agents|codex|gemini|all`）安装轻量入口 Skill（`skills/t3-agent-console/SKILL.md`）。
> （完整底层说明与手动启动方式见下文；也可配合可视化 Web 控制台查看 DAG、审批与预览产物。）

---

## 最简使用方式：Clone 工程 + 在工程内开一个对话

**使用这个框架不需要手动启动服务、手写角色文件或手改模板。** 只需要：

1. 把本工程 clone 到本地；
2. 在 T3 Code 中打开这个工程目录，在里面新建一个对话；
3. 直接用自然语言说出你要的团队、分工、流程和交付要求（例如下面的示例提示词）；
4. 对话里的 Agent 会读取本 README 和 `docs/architecture.md`，自动完成：
   - 设计/复用角色规范（工作区 `.agents/roles/`）与员工注册（`.agent-flow/employees.json`，真实 T3 Code 员工线程或本地模拟线程）；
   - 设计/复用 DAG 工作流模板（工作区 `.agents/templates/plans.json` 或内置模板），校验依赖、输入输出与验收标准；
   - 启动控制台服务（`t3` 模式默认走官方 `t3` CLI 独立员工线程，无需 MCP Token 或前台 `host-watch`；自动使用独立工作区目录，不修改框架 tracked 文件）；
   - 自动推进任务、处理重试/审批/父子线程 `parent_not_active` 自愈、记录员工经验与共享知识，并把任务链接、状态和产物路径交还给你。

你不需要提前知道 API、DAG、MCP Token、`AGENT_FLOW_WORKSPACE` 等技术细节；这些都由对话中的 Agent 处理。

### 示例提示词 1：内容团队（4 人串行流程 + 模拟执行）

这是另一个对话里实际使用过的提示词，可以直接照说：

```text
请你使用当前这个框架，给我创建一个团队，这个团队4个成员，其中一个内容管理，一个负责剪辑，一个负责文案，一个数据复盘，你作为他们的主管给他们派活。工作流程是，先剪辑，然后给文案，然后给内容管理，最后给数据复盘。请你模拟执行一次，我看看效果。
```

Agent 会自动创建这 4 个角色和 4 步串行 DAG（剪辑 → 文案 → 内容管理 → 数据复盘），把“主管”理解为编排者，按你的“模拟执行一次”选择本地演示模拟模式跑完并展示结果。

### 示例提示词 2：单员工真机调研（iOS SELinux 占用）

```text
用当前框架安排一个员工调研一下 iOS 上 SELinux 相关占用：核实 iOS/XNU 是否存在 SELinux、有没有相关进程/策略/sysctl，并调研 iOS 上相近的安全机制（Sandbox/Seatbelt、MACF、AMFI/代码签名）的可观测内存占用。要求在已解锁的 iPhone 14 Pro / iOS 16.5 上只读验证，输出报告和真机原始证据。
```

### 示例提示词 3：每个问题一个员工 + 真机验证（iOS 内存 4 问）

```text
用当前团队调研 4 个 iOS 内存问题：安全页表统计到哪了、swaptotal 看哪个统计值、swap 元数据如何统计、tmpfs 在哪里统计。每个问题安排一个员工，要求在设备上验证，最后汇总每个问题的直接结论和证据。
```

### 示例提示词 4：复用已有员工继续研究

```text
让之前分析 swaptotal 的员工继续分析：iOS 的 vm.swapusage 和 Linux 的 SwapTotal 是不是一个意思？我理解的 swaptotal 是评估能有多少内存可以被压缩或换出，那压缩大小怎么看、swap 元数据怎么统计、对标 Linux 又怎么统计？要求在设备上只读验证，并给出源码级对照。
```

### 示例提示词 5：10 专家分头研究 + 实验论证 + 充分研讨

```text
安排 10 个专家分头行动，研究并讨论为什么 iOS 内存占用这么小、应用为什么小、系统为什么小、内核驱动为什么小，并基于分析进行实验论证，要求充分研讨；可以复用之前研究过 iOS 的员工。每个问题要有人在真机上只读验证，最后给出综合报告和争议裁决。
```

### 说需求时可以补充的几个点（可选）

- **团队与复用**：“复用之前做 X 的员工”“安排 N 个专家/员工”“每个问题一个员工”“让这个员工继续之前的工作”；
- **流程与依赖**：“先做 A，再交给 B，最后 C”“A/B 并行，等两者完成后再评审”“模拟执行一次看看效果”；
- **交付与验证**：“要求在真机上验证”“只读、不写配置、不加压”“输出报告+原始数据”“先调研再给实验计划”“充分研讨/交叉评审”；
- **成果归属**：“研究资产归档到 research 仓库”“新增角色/模板不要改动 console 仓库”。

> 最小前置条件：本机有 T3 Code（已登录模型账号）以及 Node.js 18+。如果你只想先看效果、没有 T3 环境，直接说“用本地模拟模式执行一次”即可，Agent 会用 `mock` 桥模拟员工线程，不调用真实模型、不操作真机。

---

## 能力与设计要点

- **真实 T3 Code 集成**：通过 T3 Code 官方 MCP 端点调用 `t3_thread_launch` / `t3_thread_send` / `t3_thread_wait` / `t3_thread_read` / `t3_environment_read` / `t3_thread_list` 等工具。
- **零外部依赖**：Node.js 18+（仅标准库，含进程内 `lib/dag-state.mjs` 工作流引擎）+ 原生前端；无需 Python、数据库、构建工具或 npm install。
- **不 fork T3 Code**：作为独立 sidecar 控制台接入已安装的 T3 Code，升级 T3 Code 不冲突；也内置「本地演示模拟」模式，无需 T3 环境即可体验完整界面和工作流。
- **通用多员工协作**：支持 1..N 个员工、任意无环依赖 DAG、可复用线程注册表、每步独立重试预算、审批透传与 `BLOCKED` 熔断；**不同员工的 ready 步骤并行执行**（同一员工线程串行），fan-in 汇总自动等待全部依赖完成；步骤可用 `role_file`（或计划员工的 `role_file`）临时覆盖角色规范，**不修改注册表的员工默认角色**。
- **上下文治理与员工长期经验**：每步可选 `context_policy`（`auto` / `resume` / `fresh` / `checkpoint`）；员工经验沉淀到 `.agents/employees/<id>/`（`memory.md`/`task-index.md` 每次 PASS 自动生成，`playbook.md` 按需/经验卡/seed 生成），新任务自动注入压缩经验包 + 共享知识库 Top-k 摘要，避免把全部历史对话塞入上下文；任务 PASS 后自动记录经验并支持可选经验卡 inbox。
- **知识治理与证据纪律**：知识条目支持 `supersedes` / `superseded_by` / `erratum` / `updated_at`，自动检索与员工 memory 种子化默认过滤已取代条目、保留勘误警示；Prompt 默认注入证据与结论纪律（否定性结论必须写作用域/证据等级/已尝试入口与失败分类，不能以单次失败推断机制不存在）。
- **共享文件锁与启动预检**：`scripts/workspace-lock.mjs` 为并行步骤编辑同一共享报告提供跨进程锁；服务启动/健康检查/创建任务前检查工作区可写性，不可写时返回明确 503 错误。
- **输出质量与运行租约**：步骤可选 `output_policy: "strict"`（要求声明的输出为本次生成的非空普通文件，失败不写经验）；跨进程 `run-<taskId>.lease` 防止同一任务被两个控制台重复启动；步骤事件记录 `promptChars`/`employeeMemoryChars`/`knowledgeChars`/`checkpointChars`/`elapsedMs`；`employee-memory refresh` 可清理员工记忆中来自已取代知识的旧块并保留任务经验。
- **父线程生命周期自愈**：检测 T3 Code `parent_not_active` 不再将任务 `BLOCKED`，而是把派发步骤回退 `PENDING` / 等待步骤保持 `RUNNING`，写入 `parent-wait.json` 并按 `parentRetryMs`（默认 10s）自动重试；父线程恢复活跃后任务自动继续。`scripts/host-watch.mjs` 可在 T3 线程中前台托管长任务（可自动启动 console server 继承当前 MCP Token），保持父线程 run 活跃直到任务终态。

## 功能一览

| 模块 | 能力 |
| --- | --- |
| **协作总览 Dashboard** | 任务/运行/审批/阻塞/完成统计、进行中任务进度、模板快速入口、工作区与连接状态、一键初始化示例角色 |
| **任务列表** | 按状态筛选、进度条、运行/审批/阻塞标记、活动自动刷新 |
| **新建任务向导** | 内置 2 人 / 3 人 / 4 人并行模板；可视化编辑 N 个员工（employee_id、角色规范路径）与步骤（指令、输入/输出、验收标准、依赖多选、重试次数）；实时 DAG 预览与结构校验；可自动开始 |
| **任务详情** | 任务状态与指标卡、SVG 依赖图（点击定位步骤）、步骤卡片（回传摘要、验收标准、产物/输出可点击预览）、执行历史时间线、自动化日志、审批批准/拒绝、步骤重置（级联下游/清空重试）、开始/继续/停止自动推进 |
| **员工线程** | 查看注册表所有员工：角色、`role_file`、状态（未初始化/活跃/退役）、T3 线程链接、最近任务与最近使用时间；注册表格式校验；一键初始化示例角色与模板 |
| **连接设置** | 工作区目录、执行模式（T3 真实线程 / 本地演示模拟）、MCP Endpoint/Token、projectId/environmentId、等待超时；测试 T3 连接；Token 仅存本机 `.data/config.json`（0600）且不回显 |
| **真实集成** | 自动读取 `T3_ACP_MCP_ENDPOINT` / `T3_ACP_MCP_AUTHORIZATION`（或 `T3_MCP_TOKEN`）；从 T3 Code 环境启动即可零配置连接 |
| **演示模式** | `mock` 桥模拟可复用线程与四行回传，自动生成占位产物，不调用真实 T3 线程，适合离线体验/测试 |
| **上下文与经验** | 每步 `context_policy`：`auto`（同任务续跑 resume、新任务 fresh+经验）、`resume`、`fresh`、`checkpoint`；自动注入员工 playbook/memory/task-index 与 `knowledge/*` Top-k 摘要；PASS 后自动追加经验、支持 `.agents/employees/<id>/inbox/<task>--<step>.md` 经验卡；CLI `node scripts/employee-memory.mjs {list,show,search,preview,add,seed,knowledge}` |
| **父线程恢复 / 托管** | `parent_not_active` 自动暂停重试（不 BLOCKED）、`parent-wait.json` 可见、`GET /api/tasks/:id` 返回 `parent_wait`；`scripts/host-watch.mjs --task <id>` 在 T3 线程前台托管并保持上下文活跃；`AGENT_CONSOLE_PARENT_RETRY_MS` 可调重试间隔 |
| **知识/证据治理** | 自动过滤 `superseded_by` 旧知识条目、erratum 警示、更新日期优先；默认 Prompt 注入“否定性结论三要素 + 失败归因”；`scripts/workspace-lock.mjs` 共享文件锁；`step.role_file` 任务级角色覆盖不污染注册表 |
| **启动预检** | `/api/health` 返回 `workspaceWritable` / `workspaceWriteError`；启动日志警告不可写；任务创建前检查，不可写返回 503 并给出明确错误 |
| **只读预检与计划预览** | `GET /api/preflight` / `npm run preflight` 报告 Node、工作区可写性、角色、模板、注册表、知识库与连接来源/模式；`POST /api/plan/preview` / `npm run preflight -- --plan <plan.json> --request "..."` 列出每步 Top-k 知识来源与预计注入字符；新建任务页实时展示预估 |
| **增量事件与轮询优化** | `STATE.json` 每次保存递增 `state_version`；服务端按状态版本缓存 status/ready 与任务列表摘要；`GET /api/tasks/:id/events?offset=字节游标` 增量读取、截断自动 reset；前端按字节游标增量追加日志、终态降频到 8s、详情显示最近成功刷新时间 |
| **headless UI smoke** | `npm run smoke:ui` 启动临时 mock 服务用本机 Chrome/Chromium 无头渲染任务列表、任务详情日志与新建任务页（含注入预估）；无浏览器时默认跳过，`--require-browser` 强制要求 |

## 架构

```mermaid
flowchart LR
    U[浏览器 SPA<br/>public/] -->|REST /api| S[Node HTTP Server<br/>server.mjs]
    S -->|in-process| E[lib/dag-state.mjs<br/>DAG / STATE.json 引擎]
    S -->|Runner 自动推进| R[Task Runner<br/>ready → start → dispatch → wait → finish]
    R -->|MCP Streamable HTTP JSON-RPC| T[T3 Code MCP 端点<br/>127.0.0.1:3773/mcp]
    T -->|t3_thread_launch / send / wait / read| W[N 个可复用员工线程]
    W -->|写交接文件| F[工作区 .agent-flow/&lt;task_id&gt;/]
    E --> F
    R --> L[console-events.jsonl / STATE.json]
    S -->|MockBridge| M[本地演示模拟员工]
```

### 一次任务的执行过程

1. 在「新建任务」选模板或自定义员工/步骤/DAG，提交后控制台写入 `.agent-flow/<task_id>/plan.json` 并调用 `engine.init`（`lib/dag-state.mjs`）生成 `STATE.json`。
2. 自动推进器循环读取状态：检查 `WAITING_APPROVAL` / `BLOCKED` / `DONE`；取 `PENDING` 且依赖全部 `PASS`/`SKIPPED` 的 ready 步骤；调用 `engine.start`。
3. 解析目标员工线程：
   - 无记录 / `uninitialized` / 空 `threadId` / `retired` → 调用 `t3_thread_launch` 创建并登记到 `.agent-flow/employees.json`；
   - `active` → 调用 `t3_thread_send` 复用；新任务默认 `freshContext: true`（并注入员工长期经验包 + 知识库 Top-k 摘要），同任务后续步骤默认 `freshContext: false`；步骤可用 `context_policy` 覆盖为 `resume` / `fresh` / `checkpoint`（checkpoint 重置历史并注入框架压缩的任务状态摘要）。
4. 发送自包含 Prompt（角色规范、任务/步骤、输入、输出、验收标准、允许写入边界、失败摘要、压缩后的经验/知识/checkpoint、可选经验卡 inbox 路径），随后循环 `t3_thread_wait` 等待并用 `t3_thread_read` 读取最终 assistant 消息。
5. 解析严格四行协议 `STATUS / ARTIFACT / SUMMARY / NEXT_ACTION`，校验声明的输出文件存在；调用 `engine.finish` 记录 `PASS` / `FAIL` / `SKIPPED`：
   - `FAIL` 预算内自动 `retry_count += 1` 并回到 `PENDING`，同一线程带失败摘要重试；耗尽 → `BLOCKED`；
   - 员工 `BLOCKED` → 标记 `WAITING_APPROVAL`，界面出现审批卡片；批准后优先由 Runner 在原员工租约内发送恢复指令并继续等待，拒绝则 `BLOCKED`。
   - 每次派发生成唯一 `dispatch_id` 并写入 `STATE.json` 与任务目录 `dispatch-<step>.json`；恢复 `RUNNING` 步骤前核对派发记录、员工线程与 `last_task_id`。若暂停期间该员工线程已被其他任务使用或派发状态无法确认，任务明确 `BLOCKED` 要求核对，不会把别的任务回传记成本步骤结果。
6. 全部步骤完成 → `DONE`；每一步与每次回传都写入历史与 `console-events.jsonl`，界面实时刷新。每个步骤 `PASS` 后 Runner 自动把摘要/产物写入该员工 `.agents/employees/<id>/{memory,task-index}.md`（若员工在 inbox 写了经验卡则吸收进 `playbook.md` 并归档；模拟执行的记录带 `[mock]` 标记，真实模式注入经验时自动排除）。

### 上下文治理与员工长期经验（控制 token 的关键）

- 新任务默认使用 `fresh + experience`：不携带旧对话全历史，而是注入：
  - `role_file` 角色规范（稳定前缀）；
  - `.agents/employees/<employee_id>/` 的经验包（playbook 方法/踩坑、memory 长期事实、task-index 最近任务索引，带字符上限与尾部保留）；
  - `knowledge/*/entries/` 按任务关键词检索出的 Top-k 摘要（不是整库 `INDEX.md`）；
  - 本步骤输入/输出/验收标准。
- 同一任务内续跑默认 `resume` 保留线程上下文；长串行链可把步骤设为 `"context_policy": "checkpoint"`，用框架自动生成的压缩 checkpoint 重置线程历史但保留前序步骤摘要/产物路径。
- 员工可选在结束前写入 `.agents/employees/<id>/inbox/<task_id>--<step_id>.md`（小标题：`## 新事实`/`## 新方法或命令`/`## 踩坑或反例`/`## 可复用产物`），Runner 会在 PASS 后将其归档并追加到 playbook/memory；即使不写也会自动记录摘要和产物路径。
- 历史知识种子化：`node scripts/employee-memory.mjs seed` 可从共享知识库为现有员工生成初始经验包；`show`/`search`/`preview` 用于查看与调试注入内容。该 CLI 的工作区解析优先级为 `--workspace <dir>` > `AGENT_FLOW_WORKSPACE` > `AGENT_CONSOLE_WORKSPACE`（兼容）> 当前目录。
- 知识条目元数据可带 `superseded_by` / `erratum` / `updated_at`：框架 Top-k 检索和员工经验种子化默认**跳过 `superseded_by` 非空的旧条目**，带 `erratum` 的有效条目保留并显示警示；需要回看旧条目时显式传 `includeSuperseded: true`（CLI/库层）。已存在的员工经验包可运行 `node scripts/employee-memory.mjs refresh [--dry-run]` 清理旧知识块（保留任务经验、生成 `.bak` 备份）。
- 并行步骤若必须修改同一共享报告/文件，用 `node scripts/workspace-lock.mjs run --workspace <工作区根> --path <相对路径> -- <命令>` 包裹写入，锁位于 `.agent-flow/.locks/file-*.lock`，跨进程串行且自动释放。
- 首次使用/排障可先运行只读预检：`node scripts/preflight.mjs --json`（或 `npm run preflight`），支持 `--workspace <dir>`；检查工作区可写性、Node、角色/模板/注册表/知识库和 T3 连接来源，失败退出码 1，不创建任务/不修改工作区。
- 计划预览（只读）：`node scripts/preflight.mjs --plan plan.json --request "需求" --json` 输出每步选中的知识条目 id、知识/经验字符数与预计 prompt 字符数；等价 API 为 `POST /api/plan/preview`，控制台新建任务页右侧也会显示“预计注入”。

### 长任务父线程自愈与托管

T3 Code 的 MCP Token 绑定启动控制台的父线程 run；父线程回合结束后调用 `t3_thread_launch/send` 会返回 `parent_not_active`。现在 Runner 的处理方式：

1. **派发时遇到 `parent_not_active`**：不置任务 `BLOCKED`，而是把步骤通过 `engine.reset` 回退 `PENDING`，写 `.agent-flow/<task>/parent-wait.json`（含 step/employee/attempts/since），事件日志告警；Runner 保持运行并按 `parentRetryMs`（配置项/环境变量 `AGENT_CONSOLE_PARENT_RETRY_MS`，默认 10000ms）自动重试派发。父线程重新活跃后（例如在父线程发一条新消息）自动恢复，无需手动重置。
2. **等待/读取/审批续发时遇到 `parent_not_active`**：步骤保持 `RUNNING`，暂停计时并自动重试 `wait/read` 或待发送的审批恢复指令，不丢失已开始的员工线程；父线程恢复后继续读取回传并正常 `finish`，审批续发不增加步骤尝试次数。
3. **长驻上下文托管**：在 T3 线程中前台运行 `node scripts/host-watch.mjs --task <taskId>`（或 `--all-running`）：
   - 若控制台未启动，会用当前 T3 线程环境变量（含 MCP Endpoint/Token）自动后台启动 `server.mjs`；
   - 前台轮询并打印任务状态，直到任务 `DONE/BLOCKED/WAITING_APPROVAL`（或 `--max-minutes` 超时）；
   - 脚本运行期间当前 T3 线程 turn 保持活跃，MCP Token 持续有效，从源头避免长任务期间 `parent_not_active`；
   - 即使脚本/回合结束，Runner 的自动暂停重试仍能兜底恢复。

更详细的设计说明见 [docs/architecture.md](docs/architecture.md)。

### 内置资产 vs 工作区自定义资产（解耦）

Console 仓库只维护基础框架和默认资产；用户/研究团队新增的角色、模板、知识和员工经验留在**工作区**，不修改仓库 tracked 文件，后续升级 console 不会与用户资产冲突：

| 资产 | 位置 | 归属 |
| --- | --- | --- |
| 基础角色 7 个（analyst/backend-dev/designer/frontend-dev/implementer/reviewer/tester） | 仓库 `assets/roles/` | console 仓库（bootstrap 复制到工作区 `.agents/roles/`） |
| 内置模板 3 个（two-step / three-step / four-parallel） | 仓库 `templates/plans.json` | console 仓库 |
| 自定义角色（项目/团队角色规范） | 工作区 `.agents/roles/` | 用户/研究仓库 |
| 自定义模板（项目/团队自定义 DAG） | 工作区 `.agents/templates/plans.json` | 用户/研究仓库 |
| 共享知识库 | 工作区 `knowledge/` | 用户/研究仓库 |
| 员工经验包 | 工作区 `.agents/employees/<id>/` | 工作区运行时/可备份到研究仓库 |
| 任务状态与产物 | 工作区 `.agent-flow/<task_id>/` | 运行时 |

`GET /api/templates` 会合并仓库内置模板与工作区 `.agents/templates/plans.json`（同名自定义模板覆盖内置），角色列表合并内置与 `.agents/roles/`。工作区还承载 `.agents/employees/`（员工经验包）、`.agents/scripts/`（自定义脚本，如共享知识工具）和 `.agent-flow/`（任务运行时）；这些目录在 console 仓库中已被 `.gitignore` 忽略。

**推荐部署方式：console 代码仓与用户工作区分离。** 例如：

```bash
# console 代码目录
cd /path/to/t3-agent-console
AGENT_FLOW_WORKSPACE=/path/to/t3-agent-workspace node server.mjs
```

仓库更新、git 操作只发生在 console 代码目录；任务状态、员工注册表、自定义角色/模板、共享知识、员工经验包都在独立工作区目录，并通过 `AGENT_FLOW_WORKSPACE`（或设置页 `workspaceRoot`/.data/config.json）切换。多控制台实例共享同一工作区时，引擎状态、员工注册表和员工线程派发使用跨进程锁（`lib/fs-lock.mjs`，`.agent-flow/.locks/`）串行化，避免互相覆盖。

## 进阶：手动启动控制台与运维（可选）

> 正常使用只需要上面的“Clone + 开一个对话”，以下内容是给需要自己启停服务、调 API、排查问题或二次开发的用户参考。

### 前置条件

- **T3 Code**（真实模式需要；版本验证过 `0.1.17`，MCP 端点默认 `http://127.0.0.1:3773/mcp`）
- **Node.js 18+**（当前验证 24.10；无需 Python）
- 一个作为工作区的项目目录（任意目录；控制台会在其中创建 `.agent-flow/` 与 `.agents/roles/`）

### 方式 A：从 T3 Code 环境启动（真实线程，推荐）

在 T3 Code 的线程终端里执行（进程会继承 `T3_ACP_MCP_ENDPOINT` 与 `T3_ACP_MCP_AUTHORIZATION`，无需手填 Token）：

```bash
# 获取本仓库（或 clone 你的 Gitee 仓库）
git clone https://gitee.com/wonghiu/t3-agent-console.git
cd t3-agent-console

# 指定要协作的工作区（默认是当前目录）；启动控制台
AGENT_FLOW_WORKSPACE=/path/to/your/project node server.mjs
```

打开 <http://127.0.0.1:4173>：

1. 右上/侧边栏显示 **T3 Code 已连接**（显示 server 版本）。
2. 进入「连接设置」→ 确认工作区路径 → 点击「初始化示例角色、模板与注册表」。
3. 进入「新建任务」→ 选一个模板（如 `4 人：分析 → 并行前后端 → 评审`）→ 填写需求 → 创建并自动推进。
4. 在任务详情页查看 DAG、步骤回传、产物预览、日志，审批/重置/继续自动推进。

> 如果控制台不是从 T3 Code 环境启动的，在「连接设置」里填写 MCP Endpoint 与 Token 并点击「测试 T3 连接」即可。
> Token 可通过 T3 Code 线程环境变量 `T3_ACP_MCP_AUTHORIZATION` 获取（格式为 `Bearer ...`，界面可只填 Token 部分）。

### 方式 B：本地演示模拟（无需 T3 Code）

```bash
AGENT_CONSOLE_MODE=mock AGENT_FLOW_WORKSPACE=/tmp/agent-console-demo node server.mjs
```

打开 <http://127.0.0.1:4173>，在「新建任务」使用任意模板即可体验完整流程：模拟员工会在几百毫秒内返回 `PASS`、写入占位交接文件并复用模拟线程。界面顶部会明确标注「演示模式 · 本地模拟」，不会调用真实 T3 Code。

### 方式 C：官方 `t3` CLI / Workflow 通道（独立员工线程，无需父线程保活）

当本机已安装官方 `t3` 命令时，可以不依赖父线程 MCP Token 或前台 `host-watch`：

```bash
# 官方 CLI 通道：创建/复用独立顶层员工线程，按 run_id 精准读取回传，可选完成后通知老板线程
AGENT_CONSOLE_MODE=t3 \
AGENT_CONSOLE_T3_TRANSPORT=cli \
AGENT_CONSOLE_BOSS_THREAD_ID=<老板线程ID> \
AGENT_FLOW_WORKSPACE=/path/to/your/project \
node server.mjs

# 可选 Workflow 通道：先安装工作流并在目标 T3 服务中启用 Workflows
node scripts/install-workflow.mjs
AGENT_CONSOLE_MODE=t3 AGENT_CONSOLE_T3_TRANSPORT=workflow node server.mjs
```

配套命令行入口：

```bash
# 老板线程非阻塞派活（提交后立刻返回 taskId）
node scripts/dispatch.mjs submit --plan plan.json --request "任务需求" --json
node scripts/dispatch.mjs status --task <taskId> --json
node scripts/dispatch.mjs approve --task <taskId> --decision approved --note "继续"

# 将已有 T3 线程绑定/管理为长期员工
node scripts/employee.mjs list --workspace /path/to/your/project --json
node scripts/employee.mjs bind --id designer --thread <threadId> --role "设计师" --role-file .agents/roles/designer.md
node scripts/employee.mjs retire --id designer
```

> 说明：官方 `t3 thread send` 忙碌时原生排队、不支持 `interrupt` 与 `freshContext`，因此 `cli`/`workflow` 通道会保留员工原会话历史并按 `run_id` / `workflow_run_id` 严格隔离回传（避免用户直接进员工线程沟通时串单）。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `4173` | HTTP 服务端口 |
| `HOST` | `127.0.0.1` | 监听地址；设为 `0.0.0.0` 可供局域网访问（注意 Token 安全） |
| `AGENT_FLOW_WORKSPACE` | 当前工作目录 | 被协作的工作区；界面设置可覆盖并持久化到 `.data/config.json` |
| `AGENT_CONSOLE_DATA` | `<console>/.data` | 控制台配置目录（`config.json`，0600） |
| `AGENT_CONSOLE_MODE` | `t3` | `t3` 真实线程 / `mock` 本地演示（界面可切换） |
| `AGENT_CONSOLE_T3_TRANSPORT` | `cli` | `t3` 模式通道：`cli`（默认，官方 `t3 thread` 独立线程，无需 Token）/ `workflow`（官方 `t3 workflow`）/ `mcp`（兼容旧父线程） |
| `AGENT_CONSOLE_T3_BASE_DIR` | 无 | 可选：显式指定 T3 数据目录（等价于 `T3CODE_HOME`） |
| `AGENT_CONSOLE_T3_PROVIDER` / `AGENT_CONSOLE_T3_MODEL` | 无 | 可选：目标项目无默认模型时传给 `cli`/`workflow` 通道 |
| `AGENT_CONSOLE_WORKFLOW_NAME` | `agent-console-step` | 可选：`workflow` 通道使用的官方工作流名称 |
| `AGENT_CONSOLE_BOSS_THREAD_ID` | 无 | 可选：`cli`/`workflow` 通道在任务 `DONE`/`WAITING_APPROVAL`/`BLOCKED` 时自动通知该老板线程（去重） |
| `T3_ACP_MCP_ENDPOINT` / `T3_MCP_ENDPOINT` | `http://127.0.0.1:3773/mcp` | T3 Code MCP 端点（仅 `mcp` 通道） |
| `T3_ACP_MCP_AUTHORIZATION` / `T3_MCP_TOKEN` | 无 | MCP 认证（仅 `mcp` 通道；支持 `Bearer ...` 或裸 Token） |
| `AGENT_CONSOLE_STEP_TIMEOUT_MS` | `600000` | 单步等待员工线程完成超时（毫秒） |
| `AGENT_CONSOLE_PARENT_RETRY_MS` | `10000` | `parent_not_active` 后自动重试间隔（毫秒，最小 100） |

> 优先级：界面保存的配置（Endpoint/Token）> 环境变量 > 默认值。Token 不会通过 API 回显给前端。

## 页面与操作指南

### 新建任务

- **模板**：`2 人：实现 + 评审`、`3 人：设计 → 实现 → 测试`、`4 人：分析 → 并行前后端 → 评审`、`空白计划`。
- **员工**：每个员工包含 `employee_id`、显示名、`role_file`（角色规范路径，相对工作区根目录）。新增/修改员工会影响步骤的「执行员工」下拉框。
- **步骤**：`id`、标题、执行员工、`depends_on` 多选、`max_retries`、`instructions`、`inputs`、`outputs`、`acceptance`。输出路径支持 `<task_id>` 占位符，创建任务时由服务端替换为实际任务 ID。
- **实时预览**：右侧显示 DAG 图与校验结果；客户端与服务端（`lib/dag-state.mjs`）双重校验 ID、依赖存在性、环、未声明员工等。
- **创建后立即自动推进**：勾选后控制台立刻启动 Runner；若真实模式未配置 Token，会创建任务但跳过自动启动并给出提示。

### 任务详情

- **DAG 图**：按最长依赖路径分列，箭头显示依赖方向；节点颜色对应状态。点击节点定位到步骤卡片。
- **步骤卡片**：查看指令、输入、期望输出、验收标准、最近回传摘要、已登记产物；点击产物名通过安全文件接口预览（限制在工作区内，最大 256KB，二进制不展开）。
- **重置步骤**：弹窗可选「同时重置所有下游步骤」和「将根步骤 retry_count 归零」；可用于处理 `BLOCKED` 或上游返工。
- **审批卡片**：任务 `WAITING_APPROVAL` 时显示拒绝/批准与备注输入框；批准会调用 `engine.resolveApproval`（`lib/dag-state.mjs`）并持久化待续发动作，由 Runner 核对员工租约后向原线程发送恢复指令（`freshContext: false`）再继续推进；父线程暂不可用时保留待发送状态并自动重试，不会停在无人推进的 `RUNNING`。拒绝会将运行中的步骤与任务置为 `BLOCKED`。
- **开始/继续自动推进**：`RUNNING` 且无自动推进任务时可用；如果上次被停止或控制台重启导致某步骤仍为 `RUNNING`，再次开始会附着到该员工线程等待并读取回传，而不是重复 `start`。
- **停止自动推进**：设置取消标志，当前等待周期（最多约 5 秒）结束后暂停，不中断正在执行的员工线程；状态保留，可稍后继续。
- **执行历史与自动化日志**：结构化 `history`（PASS/FAIL/BLOCKED/RESET/SKIP）与实时 `console-events.jsonl` 日志。

### 员工线程

- 展示运行期注册表 `.agent-flow/employees.json` 中所有 `employee_id`：状态、角色规范、线程链接、最近任务/时间。
- 首次任务自动创建真实或模拟线程；后续任务和同任务后续步骤复用同一线程；只有缺失/`retired`/线程不可用才会重建。
- 表格中的线程链接来自 `t3_thread_launch` 返回的 Markdown 链接（`t3-thread://...`），在桌面 T3 Code 中可直接打开对应线程。

### 连接设置

- **工作区**：任意目录；保存时自动创建（如不存在）。「初始化示例角色」会把 `assets/roles/` 复制到 `<workspace>/.agents/roles/`，并补齐 `.agent-flow/templates/`、`.agent-flow/.gitignore`、`.agent-flow/employees.json`（不覆盖已有文件）。
- **测试 T3 连接**：调用 `/api/t3/test`，显示 environmentId、currentThreadId、projectId、serverVersion、机器标签。
- **Token 安全**：仅保存在服务端 `.data/config.json`（POSIX 0600；Windows 遵循用户目录 ACL，已加入 `.gitignore`）；API 只返回是否已配置及来源；输入框留空保持原 Token，勾选清除可回退到环境变量。

## API 摘要

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 服务健康、运行中的任务、公开配置 |
| `GET/PUT` | `/api/config` | 读取/更新工作区、模式、MCP 连接、超时（Token 不回显） |
| `POST` | `/api/t3/test` | 测试 T3 Code MCP 连接 |
| `GET` | `/api/templates` | 内置计划模板与示例角色列表 |
| `GET` | `/api/employees` | 读取并校验员工线程注册表 |
| `POST` | `/api/employees/bind` | `{employeeId, threadId, role, roleFile, link, force}` 将已有线程绑定为固定员工（已有活跃线程需 `force: true`） |
| `POST` | `/api/employees/retire` | `{employeeId}` 将员工标记为 `retired` |
| `POST` | `/api/workspace/bootstrap` | 初始化示例角色、模板、`.gitignore`、注册表（可传 `workspaceRoot`） |
| `GET/POST` | `/api/tasks` | 任务摘要列表 / 创建任务（可 `autoRun`） |
| `GET` | `/api/tasks/:id` | 任务详情：`task`、完整 `state`、`ready`、`events`、`running` |
| `POST` | `/api/tasks/:id/run` | 启动/继续自动推进（复用已存在线程或附着到 RUNNING 步骤） |
| `POST` | `/api/tasks/:id/stop` | 请求停止自动推进 |
| `POST` | `/api/tasks/:id/approve` | `{decision:"approved"|"rejected", note}` 处理审批 |
| `POST` | `/api/tasks/:id/reset` | `{step, resetDependents, resetRetries}` 重置步骤 |
| `PUT` | `/api/tasks/:id/plan` | 替换计划（`plan --replace`）：定义/策略变化的步骤及其下游失效重跑，仅 `max_retries` 变化时保留进度 |
| `GET` | `/api/file?path=...` | 只读预览工作区内文件（限制路径穿越，最大 256KB） |

## 目录结构

```text
t3-agent-console/
├── server.mjs                 # Node HTTP 服务 + REST API + 静态站点
├── lib/
│   ├── config.mjs             # 配置、环境变量回退、Token 脱敏
│   ├── workspace.mjs          # 工作区/状态/注册表/事件工具与 bootstrap
│   ├── dag-state.mjs          # 纯 Node 进程内 DAG 状态机与计划校验引擎
│   ├── engine.mjs             # 引擎封装与跨进程锁（调用 lib/dag-state.mjs）
│   ├── t3-mcp-client.mjs      # 最小 MCP Streamable HTTP 客户端（JSON-RPC + SSE）
│   ├── t3-bridge.mjs          # T3 Code 线程工具封装、Prompt 构造、四行协议解析
│   ├── mock-bridge.mjs        # 本地演示模拟线程
│   └── runner.mjs             # 自动推进器：ready → start → 派发/复用 → wait/read → finish
├── engine/
│   ├── step.schema.json       # 步骤字段与上下文策略契约
│   └── templates/             # STATE / EMPLOYEES / PLAN / HANDOFF 模板
├── assets/roles/              # 示例角色规范（analyst / designer / implementer / backend-dev / frontend-dev / tester / reviewer）
├── templates/plans.json       # 内置 2/3/4 员工模板
├── public/                    # 原生 SPA（index.html / styles.css / app.js）
├── tests/                     # Node 单元/集成/契约/E2E 测试
├── docs/architecture.md       # 详细架构、时序、状态与扩展说明
├── package.json
└── LICENSE
```

## 测试与上库门禁

**每次改动上库前必须通过 `npm run verify`（= `npm run check && npm test`）。** 完整测试分层、CI 矩阵、合并前检查清单见 [docs/testing.md](docs/testing.md)。

```bash
npm run verify    # 上库前必跑：自动语法检查 + 全部 Node 测试（含 mock E2E/CLI/文档与 CLI JSON 契约）
npm run check     # 自动遍历全仓库 JS/MJS 与 site/*.html 内联脚本语法检查
npm test          # Node 全量测试（单元/API/CLI/文档契约/独立进程 README mock E2E）
npm run test:docs # 基础资产/无定制内容/README/API/CLI/CI 契约
npm run test:cli  # employee-memory CLI 工作区解析与 host-watch 命令测试
npm run test:e2e  # 独立进程 + 外部工作区的内容团队 4 步 mock E2E

# 真实 T3 冒烟（默认跳过；需在 T3 Code 线程终端运行，会创建真实员工线程并消耗模型调用）
AGENT_CONSOLE_LIVE_T3=1 npm run smoke:t3

# 官方 CLI / Workflow 隔离实机冒烟（默认跳过；会启动临时隔离 T3 服务）
AGENT_CONSOLE_LIVE_T3_CLI=1 AGENT_CONSOLE_T3_PROVIDER=<provider> AGENT_CONSOLE_T3_MODEL=<model> npm run smoke:cli
```

CI（`.github/workflows/test.yml`）在 `pull_request`、`push main`、`workflow_dispatch` 上运行：static job（自动语法检查 + 文档契约 + CLI 测试）+ Node 18/20/24 测试矩阵（含独立进程 mock E2E）；任一失败不应合并/上库。真实 T3 线程与真机能力属于需人工/受控环境 smoke 的 `[BOUND]` 验证项，见 `docs/testing.md` 的发布检查清单。

验证覆盖：

- **Node 测试**：纯 Node DAG 引擎（`lib/dag-state.mjs`）、环检测、重试耗尽、同员工并发限制、`plan --replace`、reset 级联、审批、SKIP/BLOCK、注册表校验；mock 模式下 4 员工 fan-out/fan-in 完整任务、产物落盘与预览、同线程跨任务复用、重置并重跑；3 步线性模板；员工 `BLOCKED` → 审批批准恢复 / 拒绝阻塞；无效任务 ID、非法 DAG、路径穿越防护；MCP 客户端 / T3 Bridge / `t3 v0.1.17` CLI JSON 契约（golden fixtures）；配置优先级与 Token 不回显；MockBridge。
- **真实联调**：在 T3 Code `0.1.17` 环境中通过 `POST /api/t3/test` 验证 MCP 连接，并用真实模式完成过一个只写交接文件的冒烟任务（`t3_thread_launch` → 员工线程回传 PASS → `STATE.json` 为 `DONE`）。

## 安全与边界

- **本机工具**：控制台默认监听 `127.0.0.1`，无内置用户系统；如需暴露到网络请放在反向代理/认证之后。
- **Token**：仅保存于 `.data/config.json`（0600）或从环境变量读取，不返回浏览器、不写入日志。
- **文件预览**：仅允许读取工作区根目录内的文件，路径穿越返回 403；最多读取 256KB；二进制文件只提示类型。
- **运行期数据**：工作区的 `.agent-flow/employees.json`、`.agent-flow/<task_id>/` 由 `.agent-flow/.gitignore` 忽略；不要把任务日志/密钥提交到 Git。
- **T3 Code 线程上下文**：MCP Token 通常对应当前 T3 Code 线程上下文，因此控制台会以该上下文创建 `delegatedFrom` 子线程；从目标项目的 T3 Code 线程启动控制台可获得正确项目上下文。
- **子线程工作目录**：T3 Code 新线程可能拥有独立工作目录；Runner 在 Prompt 中传入绝对工作区路径，子线程若遇沙箱限制按平台提示授权（与 t3-agent-flow 的约定一致）。
- **未修改 T3 Code 源码**：本工程选择通过官方 MCP 接口集成而非 fork T3 Code，降低升级成本；如果希望把控制台嵌入 T3 Code 桌面 UI，可将 `public/` 的视图和 `/api` 客户端移植为 T3 Code 内部插件/面板。
- **不替代真实验证**：控制台负责编排与审批；员工步骤的实际质量仍取决于角色规范与验收标准。演示模拟模式的 PASS 不代表真实工作结果。

## License

[MIT](LICENSE)
