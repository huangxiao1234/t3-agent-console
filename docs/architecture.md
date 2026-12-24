# 架构与实现说明

本文档说明 T3 Agent Console 的内部结构、与 T3 Code 的集成方式、自动推进状态机、安全边界与已知限制，适合二次开发与排障。

## 1. 为什么是独立控制台而不是直接改 T3 Code 源码

T3 Code 是开源桌面应用（`pingdotgg/t3code`，当前机器安装版本 `0.1.17`），其 Agent 会话已经内置了操作线程的 MCP 工具：

- `t3_thread_launch` / `t3_thread_send` / `t3_thread_wait` / `t3_thread_read` / `t3_thread_interrupt`
- `t3_thread_list` / `t3_environment_read` / `t3_project_list` 等

同时，T3 Code 会把本地 MCP 端点与 Bearer Token 注入到线程环境（`T3_ACP_MCP_ENDPOINT` / `T3_ACP_MCP_AUTHORIZATION`）。因此在中控台侧实现一个 MCP 客户端，就能以**官方接口**驱动真实的 T3 Code 线程：

- 与已安装 T3 Code 解耦，不依赖未公开的 Electron IPC 或内部源码，T3 升级不易破坏；
- 新工程、新仓库可独立发布与迭代；
- 仍然复用 T3 Code 的线程能力、模型配置、权限模式、线程 UI 与链接。

如果未来需要把控制台嵌入 T3 Code 桌面应用，只需把 `public/` 的界面与 `server.mjs` 的 `/api` 逻辑移植为 T3 Code 内部路由/面板；`lib/t3-bridge.mjs` 中的工具语义可直接复用。

## 2. 组件图

```mermaid
flowchart TB
    subgraph Browser["浏览器 SPA (public/)"]
        UI[总览 / 任务 / 新建向导 / 员工 / 设置]
        DAG[SVG DAG 渲染与轮询]
        FILE[产物预览 Modal]
    end

    subgraph Node["Node HTTP 服务 (server.mjs)"]
        API[REST API 路由]
        CFG[config.mjs<br/>环境变量回退 + .data/config.json]
        WS[workspace.mjs<br/>工作区/注册表/事件]
        ENG[engine.mjs<br/>spawn Python CLI]
        RUN[runner.mjs<br/>自动推进循环]
        BR[T3Bridge / MockBridge]
        MCP[T3McpClient<br/>JSON-RPC over Streamable HTTP]
    end

    subgraph Python["内置工作流引擎"]
        PY[engine/agent_flow.py<br/>STATE.json / DAG / retry / approval]
    end

    subgraph T3["T3 Code 运行时"]
        EP[MCP 端点<br/>127.0.0.1:3773/mcp]
        TH[N 个可复用线程]
    end

    UI --> API
    DAG --> API
    FILE --> API
    API --> CFG
    API --> WS
    API --> ENG
    API --> RUN
    RUN --> ENG
    RUN --> BR
    BR --> MCP
    MCP --> EP
    EP --> TH
    TH -->|写 outputs / 回传四行| WS
    ENG --> PY
    PY --> WS
```

### 2.1 模块职责

| 文件 | 职责 |
| --- | --- |
| `server.mjs` | HTTP 服务、静态文件、REST API、请求校验、错误映射；可 `createConsoleServer()` 供测试注入配置/桥 |
| `lib/config.mjs` | 读取/保存 `.data/config.json`（0600）、环境变量回退、Token 脱敏视图 |
| `lib/workspace.mjs` | 任务/注册表路径与原子写入、`bootstrapWorkspace`、事件日志 `console-events.jsonl`、安全路径解析 |
| `lib/engine.mjs` | 以工作区为 cwd 调用 `python3 engine/agent_flow.py ... --json`，封装 init/plan/ready/start/finish/reset/block/approval/validate |
| `lib/t3-mcp-client.mjs` | MCP 初始化（`initialize` + `notifications/initialized`）、`mcp-session-id`、JSON/SSE 响应解析、`tools/call`、会话过期重试 |
| `lib/t3-bridge.mjs` | T3 线程操作封装、`buildStepPrompt`（含经验包/知识 Top-k/checkpoint/经验卡 inbox 注入）、`parseProtocol` 四行协议解析、最新 assistant 消息提取 |
| `lib/employee-memory.mjs` | 员工长期经验包（`.agents/employees/<id>/`：`memory.md`/`task-index.md` PASS 后自动生成，`playbook.md` 按需由 inbox 方法/踩坑或 seed 生成）：读/尾部截断/注入、记录、inbox 经验卡解析归档、从共享知识库种子化、`refresh` 清理已取代知识块并保留任务经验 |
| `lib/knowledge-context.mjs` | 共享知识库条目解析（含 `supersedes`/`superseded_by`/`erratum`/`updated_at`）、关键词 Top-k 检索与摘要注入；默认过滤已取代条目，erratum 带警示 |
| `lib/context-policy.mjs` | 步骤上下文策略解析：`auto` / `resume` / `fresh` / `checkpoint`，决定 `freshContext` 与注入内容 |
| `lib/fs-lock.mjs` | 跨进程文件锁（原子 mkdir + owner pid/host + 陈旧锁回收）：任务引擎命令、员工注册表、员工线程派发租约、共享文件锁、任务运行租约（`run-<taskId>.lease`，防止同任务多进程重复执行）；锁目录 `<workspace>/.agent-flow/.locks/` |
| `scripts/workspace-lock.mjs` | 共享文件写锁 CLI：`run --workspace <dir> --path <rel> -- <command...>`，用于并行步骤安全写同一共享报告/文件 |
| `lib/preflight.mjs` | 只读首次使用预检 + 计划注入预估（Python/Node、工作区可写性、角色/模板/注册表/知识库、连接来源/模式；每步知识来源与预计字符） |
| `scripts/preflight.mjs` | 预检/计划预览 CLI（`--workspace`、`--plan`、`--request`、`--json`），只读不创建任务 |
| `scripts/ui-smoke.mjs` | 可选 headless Chrome/Chromium UI smoke：临时 mock 服务 + 任务列表、详情日志、新建任务页渲染断言，CI 强制要求浏览器 |
| `scripts/host-watch.mjs` | 长任务托管：在 T3 线程前台运行以保持父线程 run 活跃；可自动后台启动 console server（继承 MCP 环境）并轮询任务进度直到终态/超时 |
| `lib/mock-bridge.mjs` | 演示模式：模拟可复用线程、等待延迟、四行 PASS 回传 |
| `lib/runner.mjs` | 自动推进状态机：并发派发不同员工的 ready 步骤（同员工串行），引擎/注册表写互斥，上下文策略/经验包/知识注入、wait/read、产物校验（含 `output_policy: strict` 本次生成/非空/普通文件检查）、finish/审批/阻塞、PASS 后经验归档、步骤级注入字符/耗时指标事件、跨进程运行租约 |
| `engine/agent_flow.py` | 来自 `t3-agent-flow` 的通用确定性引擎，见其 CLI 文档 |
| `lib/templates.mjs` | 模板/角色清单解耦加载：仓库内置 `templates/plans.json` + 工作区 `.agents/templates/plans.json` 合并；角色列表合并仓库 `assets/roles/` 与工作区 `.agents/roles/` |
| `public/app.js` | 原生 SPA：hash 路由、轮询、模板/计划构建器、DAG、任务详情、审批、重置、设置 |
| `assets/roles/*.md` | 内置示例角色规范，bootstrap 复制到工作区 `.agents/roles/`（不覆盖工作区已有自定义角色） |
| `templates/plans.json` | 仅内置模板（two-step / three-step / four-parallel）；用户模板放工作区 `.agents/templates/plans.json` |

## 3. T3 Code MCP 集成细节

### 3.1 连接发现与认证

`effectiveConnection(config)` 的优先级：

1. 界面保存的 `t3Endpoint` / `t3Token`（`.data/config.json`）；
2. 环境变量 `T3_ACP_MCP_ENDPOINT` / `T3_MCP_ENDPOINT`；
3. 环境变量 `T3_ACP_MCP_AUTHORIZATION`（推荐，自带 `Bearer`）或 `T3_MCP_TOKEN`（自动补 `Bearer`）；
4. 默认端点 `http://127.0.0.1:3773/mcp`（无默认 Token）。

API 与页面只返回 `configured / tokenSource / tokenHint`，绝不回显 Token；`.data/config.json` 以 `0600` 写入并被 `.gitignore` 忽略。

### 3.2 MCP 会话

`T3McpClient` 实现最小 MCP Streamable HTTP 客户端：

- `POST` JSON-RPC 2.0 到端点，请求 `Accept: application/json, text/event-stream`；
- `initialize` 返回的响应头 `mcp-session-id` 会保存并在后续请求带 `Mcp-Session-Id`；
- 发送 `notifications/initialized`（202 空响应）；
- `tools/call` 返回 `result.content[].text`，尝试 `JSON.parse`，失败则当纯文本；
- `result.isError=true` 转为异常；
- 支持 `text/event-stream` 响应的 `data:` 行解析；
- 会话失效（HTTP 400/404 或错误含 session）自动重新 `initialize` 并重试一次。

### 3.3 线程工具语义

| 控制台操作 | T3 MCP 工具 | 关键参数 |
| --- | --- | --- |
| 连接上下文 | `t3_environment_read` + `t3_thread_list` | 取 `environmentId`、`currentThreadId`、`projectId`、当前线程标题 |
| 首次创建员工线程 | `t3_thread_launch` | `title`、`message`、`projectId`、`environmentId`、`delegatedFrom`（当前控制台所在线程） |
| 复用员工线程 | `t3_thread_send` | `threadId`（注册表既有）、`message`、`mode:"auto"`、`freshContext` |
| 等待完成 | `t3_thread_wait` | `threadId`、`timeoutMs`（单次最多 45000，Runner 用 5000ms 分片提高停止响应） |
| 读取回传 | `t3_thread_read` | `threadId`、`limit:100`、`maxCharsPerItem:8000`，取最新 `assistant_message` |

### 3.4 四行回传解析

`parseProtocol(text)` 容忍代码块围栏、列表前缀、中英文冒号，从最后几行提取：

```text
STATUS: PASS | FAIL | BLOCKED
ARTIFACT: <path or NONE>
SUMMARY: <summary>
NEXT_ACTION: <next>
```

`STATUS` 必须是 `PASS/FAIL/BLOCKED` 之一且 `SUMMARY` 非空，否则 Runner 视为解析失败并按 `FAIL` 记录（`failure_class=EMPLOYEE_FAIL`），由引擎触发重试或阻塞。

## 4. 自动推进器（Runner）状态机

```mermaid
sequenceDiagram
    autonumber
    participant UI as 浏览器
    participant S as Node Server
    participant R as Runner
    participant E as agent_flow.py
    participant T as T3 Code MCP
    participant W as 员工线程
    participant FS as 工作区 .agent-flow/

    UI->>S: POST /api/tasks (plan, autoRun)
    S->>E: init --plan
    E->>FS: STATE.json (RUNNING)
    S->>R: start(taskId)
    loop 直到 DONE / BLOCKED / WAITING_APPROVAL / 停止
        R->>FS: 读取 STATE.json
        alt 存在 RUNNING 步骤（恢复场景）
            R->>T: t3_thread_wait(threadId)
        else 取 ready 步骤
            R->>E: ready --json
            R->>E: start --step
            alt 注册表无 active 线程
                R->>T: t3_thread_launch(title, prompt)
                T-->>W: 创建线程
                R->>FS: employees.json 写入 active + threadId/link
            else 已有 active 线程
                R->>T: t3_thread_send(threadId, prompt, freshContext)
                R->>FS: employees.json 更新 last_used_at/last_task_id
            end
        end
        R->>T: 循环 t3_thread_wait(5s 分片，总超时 waitTimeoutMs)
        T-->>R: status=completed
        R->>T: t3_thread_read
        T-->>R: 最新 assistant_message
        R->>R: parseProtocol + 校验 outputs 文件存在
        alt 回传 BLOCKED
            R->>E: request-approval --step --reason
            E->>FS: WAITING_APPROVAL + approval.pending
            R-->>UI: 轮询显示审批卡片
        else PASS / FAIL
            R->>E: finish --step --result ... --artifact ...
            E->>FS: 更新步骤状态 / retry_count / history
        end
    end
    R-->>UI: 轮询更新状态、DAG、步骤与日志
```

### 4.1 线程复用规则

- 目标员工条目不存在 / `status != active` / 无 `threadId`（回退旧字段 `thread_id`）→ `t3_thread_launch`，写入 `role`、`role_file`、`threadId`、`link`、`status:"active"`、`created_at`、`last_used_at`、`last_task_id`。
- 角色规范解析优先级：`step.role_file` > 计划中员工的 `role_file` > 注册表 `entry.role_file`（默认角色）。因此任务可临时指定/覆盖角色规范而不修改 `employees.json` 中员工默认角色；新建员工时用首个任务的解析结果作为默认 `role_file`。
- 条目 `active`：默认 `freshContext = entry.last_task_id !== taskId`，但可被步骤 `context_policy` 覆盖：
  - 跨任务（新任务第一次使用该员工）→ `auto` 解析为 `fresh`：`freshContext=true`，重置对话历史，但注入员工长期经验包（playbook/memory/task-index）+ 共享知识库 Top-k 摘要 + 可选经验卡 inbox 路径；
  - 同任务后续步骤 / 重试 / 审批恢复 → `auto` 解析为 `resume`（`freshContext=false`）保留任务上下文；
  - `context_policy: "fresh"` 强制重置并注入经验/知识；`"resume"` 强制保留线程历史；`"checkpoint"` 重置并注入框架从 `STATE.json` 压缩生成的 task checkpoint（前序 PASS 摘要 + 当前输入输出），避免长串行链上下文累积。
- 上下文注入均有字符上限：playbook/memory/task-index 取尾部（最新）片段，知识库取 Top-k 摘要（默认 3 条、总量限长），并提示 agent 优先读摘要/必要文件，避免把大报告或原始输出整文件塞入上下文。
- Runner 不因为 `t3_thread_wait` 超时或回传格式错误重建线程；只有 `t3_thread_send` 明确抛错且当前流程按异常阻塞后，由用户修复/重试。
- 同一任务内，**不同员工的 ready 步骤可并行派发**：Runner 每轮取出全部 ready 步骤，按 employee 去重（同一员工线程仍串行，引擎 `start` 也会拒绝同员工并发），并发执行 `launch/send → wait/read → finish` 的等待与回传流程；不同员工线程同时处于运行中，fan-in 步骤会等其全部依赖 PASS 后才就绪。
- 并发安全：Runner 用每任务互斥队列串行化所有 Python 引擎状态写操作（`ready/start/finish/reset/block/request-approval`），用全局注册表锁串行化 `employees.json` 的读-改-写，避免多 worker 同时写导致丢更新。
- 派发归属：每次 `start` 生成唯一 `dispatch_id` 写入 `STATE.json` 的步骤记录与 `<taskDir>/dispatch-<step>.json`（含线程、尝试次数、消息基线位置）；`finish` 携带 `dispatch_id`，过期或错配的回传被引擎拒绝。步骤尝试后、发送前落盘 `sending`，发送成功改为 `sent`；暂停后恢复 `RUNNING` 步骤时核对派发记录、线程与员工 `last_task_id`，任何不确定都会阻塞并要求人工核对，而不是接受线程最新 assistant 消息。
- 失败/审批语义：任一员工返回 `BLOCKED` 时不再派发新步骤，等在途步骤完成并记账后统一进入 `WAITING_APPROVAL`；任一 worker 抛错或等待超时会停止派发、尽力置任务 `BLOCKED` 并退出（在途步骤按停止语义保留原状态，可稍后恢复）。

### 4.2 步骤派发失败

`engine.start` 成功后若 `t3_thread_launch` / `t3_thread_send` 抛错：Runner 记录错误、尽力 `engine.reset --step` 回退 `PENDING`，并抛出异常；外层循环捕获后将任务 `BLOCKED`，记录 `last_error`。用户在界面修复配置后可通过「重置步骤」+「开始/继续」恢复。

### 4.3 停止与恢复

- `POST /api/tasks/:id/stop` 只设置取消标记；`awaitAndFinish` 在下一个 5 秒等待分片返回后抛出取消，Runner 退出但**不改变步骤状态**（仍为 `RUNNING`），也不打断员工线程。
- 再次 `POST /api/tasks/:id/run`：Runner 看到 `RUNNING` 步骤时不会重复 `start`；先核对 `dispatch_id` 对应记录、线程与员工最近任务归属，确认仍属于本任务后复用注册表中的线程继续 `wait`/`read`，完成后正常 `finish`。若暂停期间员工线程已被其他任务复用、线程更换或派发状态无法确认，任务明确 `BLOCKED` 并要求人工核对。
- 浏览器刷新/控制台重启同理：任务状态与线程注册表都在磁盘上，重启控制台后可直接继续；历史遗留、缺少派发记录的 `RUNNING` 步骤会先被拦下核对，不会直接采用线程最新回传。

### 4.4 超时与阻塞

- `waitTimeoutMs`（默认 600000ms，设置页可配）：等待员工完成超时后调用 `engine.block --step --reason`，步骤与任务 `BLOCKED`。
- 员工返回 `BLOCKED`：Runner 不直接 `finish BLOCKED`，而是调用 `request-approval` 暂停（`WAITING_APPROVAL`），保留步骤 `RUNNING` 等待人工决策：
  - 批准：服务端只持久化决策与 `<taskDir>/approval-resume.json` 待发送动作并唤醒 Runner；Runner 在员工租约内核对归属后发送恢复指令（`freshContext:false`），再附着到 `RUNNING` 步骤继续等待。发送成功标记 `sent`，`parent_not_active` 保留 `pending` 自动重试，发送中无法确认则阻塞要求核对；不会增加步骤尝试次数；
  - 拒绝：`resolve-approval rejected` → 引擎将关联的 `RUNNING` 步骤标记 `BLOCKED`，任务 `BLOCKED`。
- `FAIL`：`finish --result FAIL` 由引擎管理 `retry_count/max_retries`；预算内步骤回到 `PENDING`，下一轮 Runner 复用同一线程并附带上一次失败摘要重试；耗尽 → `BLOCKED`。

### 4.5 重置与父线程生命周期自愈

界面「重置步骤」调用 `/api/tasks/:id/reset`：

- `resetDependents=true`：递归重置所有下游步骤为 `PENDING`（使旧 `PASS` 失效，等待重新执行）；
- `resetRetries=true`：仅根步骤 `retry_count` 归零；
- 重置事件写入 `history`（`result:"RESET"`），任务恢复 `RUNNING`；若步骤此前为 `BLOCKED`，需要重置并归零重试次数后再运行。

**父线程 `parent_not_active` 自愈**：

- 识别：`lib/t3-bridge.mjs::isParentInactiveError` 检测错误消息中的 `parent_not_active` / `no longer owns an active thread run`。
- 派发阶段失败（`t3_thread_launch` / `t3_thread_send`）：Runner 用 `engine.reset` 将步骤回退 `PENDING`，写 `<taskDir>/parent-wait.json`（任务详情 API 返回 `parent_wait`），**不调用 `engine.block`**；runLoop 进入 `parentPaused` 状态，等待 `parentRetryMs`（配置/`AGENT_CONSOLE_PARENT_RETRY_MS`，默认 10000ms）后重新派发。重试失败只更新 attempts/日志（节流），不阻塞任务；成功后删除 sidecar 并记录“父线程上下文已恢复”。
- 等待/读取阶段失败（`t3_thread_wait` / `t3_thread_read`）：步骤保持 `RUNNING`，`awaitAndFinish` 暂停等待并自动重试，等待超时 `deadline` 会按暂停时长顺延；期间保持员工线程租约，父线程恢复后继续读取/完成步骤。
- 审批续发遇到 `parent_not_active`：`approval-resume.json` 保持 `pending` 并写 `parent-wait.json`（`stage:"approval"`），runLoop 按 `parentRetryMs` 重试；成功后标记 `sent` 再继续等待回传，不会重复发送已确认送达的恢复指令。
- 注意：T3 Code 没有独立于线程 run 的持久 Provider Token；Runner 只能在父线程重新拥有 active run 后自动恢复，因此提供 `scripts/host-watch.mjs` 作为长驻上下文托管方案（在 T3 线程中前台运行，自动后台拉起 console server 并保持该线程 turn 活跃直到任务终态；也可 `--all-running` / `--max-minutes`）。

### 4.6 计划替换与前端字段

- `agent_flow.py plan --replace` 比较步骤的可执行语义（标题、员工、依赖、指令、输入输出、验收标准、`context_policy`）。语义变化的步骤重建为 `PENDING`，沿新图计算其全部后继并级联失效，独立分支保留进度；`plan_history` 记录 changed/invalidated/preserved/budget_updated 列表与原因，`history` 追加 `RESET` 记录。
- 仅 `max_retries` 变化视为预算调整：只更新该字段，不重置已完成步骤，也不级联下游。
- 前端新建任务草稿保留模板中的 `context_policy` 与省略的 `max_retries`；表单提供策略选择，`max_retries` 留空表示继承任务默认，提交时省略该字段，显式 `0` 会原样保留。
- 模拟模式写入员工经验时带 `[mock]` 标记；真实模式注入经验包时过滤这些条目，避免演示占位结论进入真实上下文（文件仍保留供演示查看）。

## 5. 前端实现

- 无框架、无构建：`public/index.html` + `styles.css` + `app.js`（ES Module）。
- Hash 路由：`#/dashboard`、`#/tasks`、`#/task/<id>`、`#/new`、`#/employees`、`#/settings`。
- 轮询：列表/总览/员工页 2.5s，任务详情页 1.5s；当焦点位于 `#view` 内输入框时跳过重绘，避免覆盖用户正在输入的审批备注/表单；审批备注草稿保存在内存 `state.noteDrafts`。
- DAG 渲染：`buildDagHtml` 按依赖最长路径分层为列，`drawDagEdges` 用 SVG 贝塞尔曲线连接父节点到子节点；窗口 resize 重绘。
- 新建向导：内部草稿模型为 `{employees: [...], steps: [...]}`，提交时转换为 `agent_flow.py` 计划 JSON；客户端 `validateDraft` 与服务端（`normalize_plan` + 环检测）双重校验。
- `public/app.js` 中所有用户输入/文件内容通过 `esc()` 转义后再插入 HTML。

## 6. 安全模型

- 服务默认只监听 `127.0.0.1`，没有账号体系；如需远程访问请使用 SSH 隧道/反向代理与认证。
- Token 不回显；`.data/` 被 `.gitignore` 忽略；配置文件权限 `0600`。
- 文件预览 `resolveInsideWorkspace` 用 `path.resolve` + 前缀校验阻止 `../` 与工作区外绝对路径；最多读取 256KB。
- 任务 ID 严格按 `[A-Za-z0-9][A-Za-z0-9_.-]*` 校验，避免路径穿越；计划文件写入任务目录内。
- 所有对工作区状态文件的变更都经 `engine/agent_flow.py` 执行，前端不直接写 `STATE.json`。
- 控制台不自动执行本地 shell 命令（唯一子进程是 `python3 engine/agent_flow.py ...`），真实工作由 T3 Code 员工线程完成。

## 7. 已知限制与扩展方向

- **并发步骤**：Runner 已支持不同员工并行派发 ready 步骤，同一员工线程保持串行；引擎状态写与注册表写由 Runner 侧互斥串行化。高并发下需注意 T3 Code 线程配额/模型速率，以及外部资源（如真机）需在 DAG 中用依赖链或队列显式串行化。
- **上下文治理**：已支持 `context_policy`、员工经验包（playbook/memory/task-index）、共享知识 Top-k 注入与 PASS 后自动经验归档；仍缺 token/成本计量、自动上下文压缩阈值、跨任务检索排序调优与经验冲突自动裁决。`.agents/employees/` 为工作区运行时生成目录（已加入 `.gitignore`），跨机/归档需单独备份。
- **推荐代码仓与工作区分离**：把 `AGENT_FLOW_WORKSPACE` / 设置页 `workspaceRoot` 指向独立用户工作区目录（不要指向 console 代码仓本身）。console 仓库只跟踪框架代码、内置角色/模板；任务运行目录 `.agent-flow/`、自定义角色 `.agents/roles/`、自定义模板 `.agents/templates/plans.json`、共享知识 `knowledge/`、员工经验 `.agents/employees/`、自定义脚本 `.agents/scripts/` 全部在工作区目录中，仓库更新/git 操作不会污染用户资产。
- **跨进程并发（同一工作区多实例/多对话）**：`lib/fs-lock.mjs` 提供基于原子 mkdir 的文件锁，锁位于 `<workspace>/.agent-flow/.locks/`：
  - `task-<id>.lock`：`lib/engine.mjs` 每次调用 `agent_flow.py` 都持有，保证跨进程引擎状态写串行；
  - `registry.lock`：Runner 读-改-写 `employees.json` 时持有；
  - `employee-<id>.lock`：Runner 派发/等待某员工步骤期间持有，保证同一 T3 员工线程同一时刻只处理一个 turn（跨进程租约）；
  - 锁带唯一的 `owner-<uuid>.json`（pid/host），兼容读取旧版 `owner.json`，同机死进程锁会被自动回收；远程主机锁按过期时间回收。
  说明：不同工作区目录之间天然隔离；同一工作区内的多个对话仍共享员工/知识/任务目录，建议不同项目/对话使用不同工作区目录（这是当前的 namespace 边界），同工作区并发由上述锁防覆盖但不会隔离资产可见性。
- **同机多进程**共享工作区时，每个任务由 `run-<taskId>.lease` 选定执行者。列表和详情结合租约判断运行状态，只有启动它的进程能停止它，其他进程返回 HTTP 409。锁目录在写入唯一标识后原子发布，持有者定期更新文件时间，释放时只删除本代文件及空目录。升级前应结束旧版本进程，避免旧版递归删锁。跨主机网络分区和共享盘语义未验证。
- **工作区可写性预检**：`lib/workspace.mjs::checkWorkspaceWritable` 在启动日志、`GET /api/health`（`workspaceWritable`/`workspaceWriteError`）和 `POST /api/tasks`（不可写返回 503）检查工作区/`.agent-flow` 可写性；避免服务启动后创建任务才暴露 EPERM/EACCES。`GET /api/preflight` 使用只读模式，不创建 `.agent-flow` 或探针文件。
- **状态版本/缓存/增量事件**：Python 引擎每次 `save_state` 递增 `state_version`，`status` 输出同时返回 `state_version`/`updated_at`；`taskDetail` 按工作区+任务+`state_version`+`updated_at`+`plan_version`+STATE stat 缓存 `engine.status`，列表按 STATE mtime/size 缓存摘要；`console-events.jsonl` 支持字节游标增量读取（仅消费完整行，截断自动 reset），前端按游标追加事件、终态降频轮询并在详情页显示最近刷新时间。
- **首次使用预检/计划预览**：`scripts/preflight.mjs` 与 `/api/preflight` 只读汇总环境/工作区/角色/模板/注册表/知识库/连接；`/api/plan/preview` 与新建任务页显示每步知识来源和预计注入字符；`host-watch` 启动时核对 server 工作区与 `--workspace` 一致，并区分任务 404 与连接/读取失败。
- **MCP 上下文**：Token 绑定当前 T3 Code 线程上下文（`currentThreadId`/`projectId` 自动发现）；如果从非 T3 环境启动，需要在设置里填写 Token 与可选 projectId/environmentId。父线程回合结束时 `parent_not_active` 由 Runner 自动暂停重试恢复（`parent-wait.json`），长任务建议配合 `scripts/host-watch.mjs` 保持父线程 run 活跃；T3 Code 暂无独立于线程 run 的持久 Provider Token。
- **浏览器自动化 UI 未做 E2E 截图测试**：前端逻辑以语法检查 + API 集成测试 + 真实浏览器手工路径为主；后续可加 Playwright E2E。
- **并发步骤**：Runner 已支持不同员工并行派发 ready 步骤，同一员工线程保持串行；引擎状态写与注册表写由 Runner 侧互斥串行化。高并发下需注意 T3 Code 线程配额/模型速率，以及外部资源（如真机）需在 DAG 中用依赖链或队列显式串行化。
- **资产解耦（基础框架 vs 用户使用新增）**：仓库只保留框架代码 + 7 个基础角色 + 3 个内置模板；用户自定义角色（`.agents/roles/`）、模板（`.agents/templates/plans.json`）、共享知识（`knowledge/`）、员工经验（`.agents/employees/`）、运行任务（`.agent-flow/`）以及研究专用脚本/测试均位于工作区并被 `.gitignore` 忽略。`GET /api/templates` 由 `lib/templates.mjs` 合并内置与工作区自定义模板；`bootstrapWorkspace` 只补齐缺失的基础角色，不覆盖用户角色。后续升级 console 只需更新框架文件，不会与用户新增资产冲突；研究资产单独提交到私有研究仓。
- **内嵌 T3 面板**：若需要原生 T3 Code 侧边栏集成，可将 `public/` 视图接入 T3 前端并直接调用 `t3_thread_*` 工具，保留本仓库服务端作为独立控制台方案。

## 执行边界与故障恢复

| 组件 | 负责的决策 | 回归检查 |
| --- | --- | --- |
| [步骤契约](../engine/step.schema.json) 与 [Python 引擎](../engine/agent_flow.py) | 字段、策略枚举与默认值由契约定义。Python 校验图和路径，替换计划时比较规范化工作字段，重置变化步骤及后继。单独调整重试预算保留进度 | `tests/test_agent_flow.py` |
| [调度器](../lib/scheduler.mjs) 与 [执行器](../lib/runner.mjs) | 调度器控制就绪集合、并发和暂停。执行器处理派发、恢复及回传。运行租约覆盖整个调度循环 | `tests/run-lease.test.mjs` |
| [员工注册表](../lib/employee-registry.mjs) 与 [上下文构建](../lib/context-builder.mjs) | 步骤角色只影响本次派发。预览和执行共用记忆、知识和检查点选择。新计划预览缺少实际线程及已完成步骤，auto 按 fresh 估算 | `tests/role-override.test.mjs`、`tests/preflight-api.test.mjs` |
| [产物检查](../lib/output-validator.mjs) | strict 在派发前记录声明输出的设备、文件标识、大小和时间，随派发记录持久化。未变化则拒绝 PASS。旧派发或临时报告的额外产物只能按存在性、类型、大小和时间检查。文件元数据无法证明作者 | `tests/output-policy.test.mjs` |
| [任务查询](../lib/task-queries.mjs) | 只缓存同一状态版本的就绪结果。读到版本变化时重读一次，持续变化时提示刷新 | `tests/preflight-api.test.mjs` |
| [日志读取](../lib/event-store.mjs) 与 [前端游标](../public/task-events.js) | 首屏反向找最近 250 条完整事件。随后传 offset 和 fileId，按 64 KiB 分块读取，替换文件或游标超出文件时重置。同文件原地改写并增长到原游标以上无法可靠识别 | `tests/incremental-events.test.mjs` |

独立部署 Python CLI 时需同时复制同目录的 `step.schema.json`。Node 也从该文件读取上下文策略。没有新增 npm 或 pip 依赖。

### 对照的开源项目

- [LangGraph](https://github.com/langchain-ai/langgraph) 支持持久化执行和人工介入。这里把用于恢复的产物快照保存在对应的派发记录里。下一步可用故障注入测试逐个覆盖派发、回传和状态落盘之间的进程退出。
- [CrewAI](https://github.com/crewAIInc/crewAI) 将自主协作的 Crews 和事件驱动的 Flows 分开。这里保留确定性的 DAG 调度，让员工线程负责具体步骤，产物验收交给独立模块。
- [Microsoft Agent Framework](https://github.com/microsoft/agent-framework) 的图工作流支持检查点、流式事件和人工参与。这里把状态查询与事件消费分离，恢复依赖状态和派发记录。日志可以轮转，不能单靠日志重放外部调用。
