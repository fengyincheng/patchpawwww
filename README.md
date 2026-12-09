# PatchPaw

自托管的 GitHub App / GitLab 代码协作 Agent 平台：由 **SCM 事件调度与可靠收发链路**、**编码 Agent Harness 与分层记忆**、**Web 控制面与 Trace Studio 观测平台** 三部分组成。在 Pull Request / Merge Request 评论中即可触发只读审查、CI 诊断修复、冲突分析与审批写回，同时在单进程 Web 控制台统一治理仓库、模型、Prompt、Skill、Workflow 自动化与全链路执行观测。

[部署与使用教程](docs/QUICKSTART.md) · [English](README.en.md) · [Docker 部署](docs/DOCKER.md) · [GitLab 接入](docs/GITLAB.md) · [运维说明](docs/OPERATIONS.md) · [安全边界](docs/SECURITY-MODEL.md) · [贡献指南](CONTRIBUTING.md)

---

## 核心组成

1. **SCM 事件调度与可靠收发链路**：统一接入 GitHub App 与 GitLab Webhook，完成验签、HTTP 202 落盘、远端身份核验、四级白名单与 11 层自动化护栏；通过 PR 维度读写锁（并发只读 / 独占写回 + 写者防饥饿）与 Outbox 持久化队列保证同 PR 保序与幂等回写。
2. **编码 Agent Harness 与分层记忆**：任务启动即冻结带 SHA-256 的不可变 `CommandSnapshot`，在隔离的 Git linked worktree 中以受控预算驱动 Mastra Coding Agent，由 Harness 独占 commit、新鲜度校验与非强制推送权限；借助 PostgreSQL + `pgvector` 维护 `repo / pr / user` 三作用域记忆与异步 Outbox 沉淀。
3. **Web 控制面与 Trace Studio 观测平台**：单进程 Fastify 托管 React 19 SPA 与受 Cookie / 同源保护的管理 API，集中管理多模型 Provider、公共/仓库两级 Prompt 与 Skill、Workflow 规则、分层权限与长期记忆；内置双视图 DAG 三区联动的 Trace Studio，并提供纯本地只读 CLI 实时跟随与原子灾备迁移工具。

---

## 系统概览

### 服务与依赖：单进程控制面、子进程隔离与存储拓扑

HTTP 入口、管理 API、前端静态托管与常驻调度协程均收敛在单一 Fastify 进程中，不依赖独立前端服务器或外部消息队列；重型 Agent 推理与 Git 操作则通过独立 `detached` 子进程（`scripts/run-pr.ts`）隔离执行，避免单次任务波动拖垮控制面。所有强一致状态统一写入 PostgreSQL（31 张表 + `pgvector`），而共享 Git 裸库、按 run 隔离的工作区与 Trace 产物保存在本地 `PATCHPAW_HOME` 目录。

```mermaid
%%{init: {'theme': 'default'}}%%
flowchart TD
    GH["GitHub App<br/>PR 事件 Webhook"]
    GL["GitLab 实例<br/>MR Note Webhook"]
    UI["Web 控制台<br/>配置 · 权限 · Trace"]

    Fastify["Fastify 单进程<br/>验签 · 管理 API · SPA"]
    Wake["本地唤醒通道<br/>Unix Socket · 命名管道"]
    MemW["MemoryOutboxWorker<br/>异步摘要与向量化"]

    Sched["CommunicationScheduler<br/>Deadline 单循环泵"]
    Disp["PR 并发派发器<br/>读写锁与队列领取"]

    WRead["只读 Worker 子进程<br/>独立进程并发只读"]
    WWrite["独占 Worker 子进程<br/>单 PR 串行写回"]

    PG[("PostgreSQL · pgvector<br/>31 张表 · 队列 · 记忆")]
    Home[("PATCHPAW_HOME<br/>裸库 · Worktree · Trace")]

    GH --> Fastify
    GL --> Fastify
    UI --> Fastify

    Fastify --> Wake
    Fastify --> MemW
    Fastify --> PG
    Fastify --> Home

    Wake --> Sched
    Sched --> Disp
    Sched --> PG

    Disp --> WRead
    Disp --> WWrite
    MemW --> PG

    WRead --> PG
    WRead --> Home
    WWrite --> PG
    WWrite --> Home
```

双平台 Webhook 入口（`POST /github/webhook` 与 `POST /gitlab/webhook/:connectionId`）落盘后通过 Unix Socket（Windows 下为命名管道）即时唤醒 `CommunicationScheduler`，由派发器拉起短生命周期 PR Worker 进程；同进程常驻的 `MemoryOutboxWorker` 则异步消费 PostgreSQL 中的 `memory_jobs`。PostgreSQL 的 31 张表划分为控制面（17 表）、通信/Outbox/自动化（5 表）、分层记忆（5 表）与访问控制（4 表），与本地 `PATCHPAW_HOME` 形成清晰的元数据与大产物边界。

### 一次 PR 评论 / Webhook 如何执行

所有外部 Webhook 在进入业务逻辑前必须先通过签名校验并持久化落盘，随即返回 HTTP `202`，不把远端 SCM API 的瞬时延迟或抖动耦合到入站响应中。随后调度器将流量分流为两条路径：人工评论走远端身份核验与分层白名单，自动化事件走规则展开与 11 层护栏，最终统一汇入 PR 维度读写锁与持久化 Outbox 发件链路。

```mermaid
%%{init: {'theme': 'default'}}%%
flowchart TD
    Hook["Webhook 验签入口<br/>HMAC · Standard 验签"]
    Persist["HTTP 202 落盘<br/>入站评论 · 自动化事件"]

    Verify["远端身份核验<br/>回查 PR · 评论一致性"]
    Authz["分层白名单判定<br/>blocked · lv0 · lv1 · lv2"]

    Expand["规则展开器<br/>匹配启用的 Workflow"]
    Guard["11 层自动化护栏<br/>草稿 · 防循环 · 冷却"]

    Lock["PR 维度读写锁<br/>并发读 · 写者防饥饿"]
    Entry["入口收敛与执行<br/>零重跑恢复 · 任务派发"]

    Outbox["Outbox 持久化队列<br/>Marker 幂等 · 30s 租约"]
    Final["两阶段状态终结<br/>PR 保序回写与确认"]

    PG[("PG 通信队列<br/>inbound · auto · outbox")]
    State[("PR 状态与锁<br/>pr-{n}.json · 锁目录")]

    Hook --> Persist
    Persist -->|"评论"| Verify
    Persist -->|"事件"| Expand
    Verify --> Authz
    Expand --> Guard
    Authz --> Lock
    Guard --> Lock
    Lock --> Entry
    Entry --> Outbox
    Outbox --> Final
    Entry --> State
    Outbox --> PG
    Final --> PG
    Final --> State
```

GitHub 入口校验 `x-hub-signature-256`（HMAC-SHA256），GitLab 入口支持 Standard Webhooks（`whsec_` + 300s 防重放）与 `x-gitlab-token` 双模式；人工评论经远端回查后按 `仓库级 > 全局级 > 陌生人策略` 解析出 `blocked / lv0 / lv1 / lv2` 权限，而自动化触发器会依次校验 PR 实时状态、草稿/Bot/标签过滤、作者权限、禁 Fork 写回、防自循环（允许 `/conflict` 合并后交接给 `ci_failed`，阻断 `/ci -> /ci` 死循环）、去重键、单 PR 次数上限与冷却窗口。领取执行时，Per-PR 原子目录锁支持多个只读 Worker 并发 fan-out，并在写者排队时通过 `waiter-exclusive` 阻塞新读者防止饥饿；所有回复均先入队 `outbound_delivery`，按 PR 严格保序、持 30s 租约发送，并通过隐藏 `marker` 远端查重防重复刷屏，崩溃恢复阶段严格遵守零模型重跑原则。

### Agent Harness：一次编码任务如何执行与安全收口

Harness 是模型与真实代码库之间的执行护栏。任务启动前，调度层先将本次运行涉及的模型、Prompt、Skill、权限与输出预算冻结为不可变 `CommandSnapshot`（附 `snapshot_sha256` 校验与硬链接落盘，仅记录 `credential_ref` 绝不落明文密钥），确保控制台的后续修改不会中途污染正在运行的任务。

```mermaid
%%{init: {'theme': 'default'}}%%
flowchart TD
    Snap["不可变快照冻结<br/>SHA-256 · 凭证引用"]
    Render["指令与相位裁剪<br/>Prompt · Skill · Plan"]
    Route["多模型传输层<br/>5 大 Provider · 预算"]

    Loop["Mastra Agent 循环<br/>maxSteps 80 · 45 分钟"]
    ReadOnly["只读与命令拦截<br/>禁 git push · 沙箱开关"]
    Issue["渐进 Issue 工具<br/>按需激活 · 软能力降级"]
    Conv["步数收敛控制<br/>剩余 10 · 3 步提醒"]

    Permit["WritebackPermit<br/>禁 Fork · 两次新鲜度"]
    Settle["Harness 安全收口<br/>Commit · 非强推 · 回读"]

    Art[("快照与 Trace<br/>snapshot · trace · 证据")]
    MemDB[("PG 会话记忆<br/>pr_threads · messages")]
    GitRem[("Worktree 与远端<br/>本地提交 · SCM 分支")]

    Snap --> Render
    Render --> Route
    Route --> Loop

    Loop --> ReadOnly
    Loop --> Issue
    Loop --> Conv

    ReadOnly --> Permit
    Issue --> Permit
    Conv --> Permit

    Permit --> Settle

    Snap --> Art
    Settle --> Art
    Settle --> MemDB
    Settle --> GitRem
```

进入运行期后，Harness 按 `permissionPhase`（`normal / planning / approved_write`）裁剪指令片段，并通过统一 OpenAI-Compatible 传输层路由至 Zhipu、DeepSeek、OpenRouter、Kimi 或 Qwen（按 `OutputBudget` 默认 `60,000` tokens 约束上限，瞬时故障仅在单次 HTTP 层经 `retryProvider` 退避重试最多 3 次，不重放外层工具循环）。在 `maxSteps = 80`、45 分钟预算的 Mastra 工具循环内，只读任务会关闭 Sandbox 并将文件系统锁死为只读，`beforeToolCall` 拦截 `/stop` 与一切 `git push`，Issue 管理通过 `activate_issue_tools` 渐进式按需解锁，剩余 10 步与 3 步时注入收敛指令并在耗尽预算时进入 `final_answer` 兜底。代码写回必须持有私有 Symbol 品牌的 `WritebackPermit`（无条件拒绝 Fork PR 写回），经两次远端新鲜度检查后，由 Harness 执行本地 `commit` 兜底、短期凭证非强制 `git push` 及 SCM API 回读确认。

### 多作用域分层记忆：读写路径与异步沉淀

PatchPaw 将记忆按 `repo`（跨 PR 共享的仓库规范与沉淀事实）、`pr`（按 `generation` 与 `commit_seq` 版本化的单 PR 会话轨迹）和 `user`（用户级偏好）三个作用域分层隔离，并以 `manual > explicit_declaration > auto_extracted` 三级权威防覆盖（低权威写入在数据库行锁 `FOR UPDATE` 下被直接拒绝），确保人工维护的仓库规范始终高于自动提取结果。

```mermaid
%%{init: {'theme': 'default'}}%%
flowchart TD
    Req["任务入站上下文<br/>repo · pr · actor 作用域"]

    Hybrid["pgvector 混合检索<br/>向量 0.55 · 词 0.30 · 时效"]
    Hist["PR 历史快照<br/>summaryThroughSeq 后"]

    Env["上下文信封拼装<br/>摘要 · Top-8 长期记忆"]
    Proj["工具结果三级折叠<br/>跨 run · 滚窗 2 步 · 落库"]
    Commit["会话原子提交<br/>generation 校验 · 写任务"]

    Worker["MemoryOutboxWorker<br/>SKIP LOCKED · 60s 租约"]
    Comp["会话摘要压缩<br/>compact_pr_thread"]
    Expl["显式声明沉淀<br/>仅 lv2 · 仓库规范"]
    PostM["合并后事实提炼<br/>auto_extracted 沉淀"]

    Threads[("pr_threads & messages<br/>PR 级版本化会话轨迹")]
    Items[("memory_items<br/>repo · pr · user · 向量")]
    Jobs[("memory_jobs<br/>异步 Outbox 作业表")]

    Req --> Hybrid
    Req --> Hist
    Hybrid --> Env
    Hist --> Env
    Env --> Proj
    Proj --> Commit

    Commit --> Threads
    Commit --> Jobs
    Commit --> Worker

    Worker --> Comp
    Worker --> Expl
    Worker --> PostM

    Comp --> Threads
    Expl --> Items
    PostM --> Items
    Worker --> Jobs
```

读路径上，`buildContextEnvelope` 并行拉取 PR 滚动摘要之后的增量消息与跨三作用域的 Top-8 长期记忆：长期记忆默认采用 1536 维 `pgvector` 混合打分（`0.55` 余弦相似度 + `0.30` 关键词交集 + `0.15` 时间衰减 + 权威加权），在未配置或调用 Embedding 失败时自动降级为 `0.65` 关键词 + `0.35` 时效排序。运行期间，`ToolResultProjector` 对超过 4KB 的工具输出实施三级折叠（跨 run 历史全折叠、`prepareStep` 滚窗保留最近 2 步以稳定 Prefix Cache、落库前全量投影），避免大日志撑爆上下文与数据库。写路径仅在 `session.close()` 且完成有效轮次后校验 `generation` 原子提交并同事务写入 `memory_jobs`，由 `MemoryOutboxWorker` 以 `FOR UPDATE SKIP LOCKED` 异步完成长会话摘要压缩、`lv2` 显式声明沉淀与 PR 合并后事实提炼，与主响应链路完全解耦。

### Git 共享裸库、Worktree 隔离与 `/stop` · `/close` 生命周期

每个受管仓库在本地仅维护一份持久共享 bare 对象库（`repos/{repo}.git`），不同 PR 及同一 PR 下的并发只读任务各自检出独立的 detached linked worktree（`workspaces/{run-id}`），避免重复克隆并彻底隔离文件与构建产物。

```mermaid
%%{init: {'theme': 'default'}}%%
flowchart TD
    RLock["仓级元数据短锁<br/>locks/repos/{repo}.lock"]
    Fetch["精确拉取与刷新<br/>gc.auto=0 · 强刷 baseRef"]
    WTAdd["创建独立 Worktree<br/>--detach 精确 headSha"]

    WTRead["并发只读工作区<br/>无仓锁 · 多 Worker 并行"]
    WTWrite["独占写回工作区<br/>无仓锁 · 单 PR 写与验证"]

    StopW["/stop 协作中断<br/>250ms 轮询 · 广播中止"]
    Retain["保留现场与基线<br/>paused.json · 恢复校验"]

    CloseG["/close 活跃门禁<br/>CloseJournal · 审计评论"]
    Purge["边界校验与回收<br/>顺序清理 · Tombstone"]

    Bare[("共享 Bare 仓库<br/>repos/{repo}.git · 永不删")]
    Ephem[("PR 级可回收资产<br/>worktree · runs · memory")]

    RLock --> Fetch
    Fetch --> WTAdd
    Fetch --> Bare

    WTAdd --> WTRead
    WTAdd --> WTWrite

    WTRead --> StopW
    WTWrite --> StopW
    WTWrite --> CloseG

    StopW --> Retain
    CloseG --> Purge

    Retain --> Ephem
    Purge --> Ephem
```

仓库级锁 `withRepoLock` 刻意存放在 `locks/repos/` 下，仅在 `ensureRepo`、`fetchPRState`（禁用 `gc.auto=0`、精确拉取 `headSha` 并强制刷新目标分支 tip）以及 worktree 创建/移除等短元数据操作期间持有，漫长的模型推理与测试全程无仓锁并发执行。遇到 `/stop` 时，Worker 通过 250ms 轮询与 PR 级 `active_stop` 广播实现软中断，将现场与新鲜度基线保留至 `pr-{n}.json.paused.json`，恢复前强制校验远端 head/base、本地 HEAD 与 Git 对象完整性，任一漂移即标记 `stale` 拒绝盲目复用。执行 `/close` 时，若仍有活跃 Worker 会确定性拒绝；通过门禁后先写入 `CloseJournal` 并发布 `close_start` 审计评论，再经 `isDisposableViewspace` 路径白名单校验，按固定顺序可断点续跑地回收审批计划、linked worktree、PR 记忆、run 目录、快照与收件箱并写入 `closed_through_comment_id` 高水位 tombstone——全程不关闭远端 PR，也绝不触碰共享 bare 仓库及其他 PR。

### Agent Trace 观测全链路与 Web 控制面

PatchPaw 的可观测性与管理控制面共享同一套零外部 SCM 调用的本地只读管线。Harness 运行期将每次阶段切换、模型思考、工具调用、验证证据与发布结果经脱敏与有界截断后原子写入本地 `runs/{runId}/`，供 Web 端 Trace Studio 与宿主机 CLI 实时消费；控制面与运维工具则围绕 PostgreSQL 与本地归档提供乐观并发治理与原子灾备能力。

```mermaid
%%{init: {'theme': 'default'}}%%
flowchart TD
    Emit["Harness 观测写盘<br/>原子写 · bounded 4000"]
    WebUI["Web 管理控制台<br/>Workflow · 记忆 · 权限"]
    OpsCLI["运维与迁移 CLI<br/>迁移 · 备份 · 资产收敛"]

    Redact["四处统一脱敏<br/>密钥集 · 正则 Redact"]
    Auth["单进程鉴权边界<br/>HttpOnly Cookie · 同源"]
    Cutover["Cutover 灾备引擎<br/>独占锁 · SHA-256 校验"]

    Pipe["增量读与归一化<br/>UTF-8 安全 · 16 类事件"]
    Asset["资产治理与解析<br/>乐观锁 · 生效快照"]

    Proj["TraceProjection<br/>双视图 DAG · 超 8 轮折叠"]
    Studio["Trace Studio · CLI<br/>三区联动 · 250ms 跟随"]

    Runs[("Runs FS<br/>trace · manifest · snapshot")]
    PG[("PostgreSQL<br/>控制面 · 队列 · 记忆")]
    Backup[("Backup 归档库<br/>pg_dump · 校验清单")]

    Emit --> Redact
    Redact --> Pipe
    Pipe --> Proj
    Proj --> Studio
    Studio --> Runs

    WebUI --> Auth
    Auth --> Asset
    Auth --> Proj
    Asset --> PG

    OpsCLI --> Cutover
    Cutover --> Runs
    Cutover --> PG
    Cutover --> Backup
```

观测链路上，`Trace.emit` 与 `Trace.save` 以 `bounded(4000)` 防止大 payload 撑爆日志并经临时文件 `rename` 原子落盘，写盘、归一化、投影与 CLI 渲染四处复用统一 `Redaction` 脱敏引擎；`TraceReader` 基于字节偏移与 `StringDecoder('utf8')` 安全增量读取半行，`normalizeObservableEvent` 将其规整为 16 类 `ObservableKind`，再由 `TraceProjection` 投影为支持 `sequence` / `ancestry` 双视图切换且超过 8 轮自动折叠中间层的 DAG，驱动 Trace Studio 的「执行图 / 时间线 / 检视器」三区联动（运行中 2500ms 静默轮询）以及 CLI `agent:open` 的 250ms 纯本地轮询（`Ctrl+C` 安全脱离不停止任务）。控制面采用 `HttpOnly; SameSite=Strict` Cookie 与写接口严格同源校验，所有资产编辑均受 `expected_revision` 乐观锁保护，内置 `WorkflowStudio`、`RepoMemory` 与 `RepoPermissions` 专页；运维侧提供基于独占锁与 `Cutover Journal` 的 SQLite 到 PostgreSQL 原子切流、全量 SHA-256 校验的 `pg_dump` / `pg_restore` 备份恢复，以及尊重操作员覆写与删除主权的 `migrate:builtin-assets` 幂等升级。

---

## 核心设计速览

### 六大任务流差异

除 `conversation` 强制只读外，其余任务流的读写与审批边界均由 `CommandSnapshot` 的 `permission`（`read_only` / `read_write` / `read_write_approval`）与 `permissionPhase`（`normal` / `planning` / `approved_write`）共同决定：

| 任务流 | 权限与审批边界 | 特有机制与收口行为 |
| --- | --- | --- |
| `conversation` | 强制 `read_only`（无 Sandbox） | 必须调用 `reply_to_pr`（冲突讨论可提交提案）结束；绝不修改代码或写回 |
| `review` | 默认 `read_only`；配 `read_write_approval` 时走审批计划 | 配备目标分支只读工具与 `git_diff`；剩余 10 步引导按需通过 Issue 工具建单 |
| `ci` | `read_only` 仅诊断；`read_write` / `approved_write` 多轮修复 | 唯一带远端 CI 轮询闭环（需连续两次一致终态）；最多 3 轮修复-推送-重测，空改动视为未解决并阻塞 |
| `conflict` + `/approval` | `read_write_approval` 下先只读出方案，人工 `/approval` 后写回 | 预执行本地 `git merge --no-commit --no-ff` 暴露冲突；未完成时保留现场与 `workspace-evidence.json` |
| `repair` | `planning` 出计划；`read_write` / `approved_write` 单轮执行 | 面向无远端 CI 信号的通用单轮修复，按实际变更决定是否写回 |
| `custom` | 完全按命令快照权限（支持三种权限模式） | 零内置输出协议，完全由 Prompt / Skill 编排；空改动轮次视为正常交付回答 |

### 分层权限白名单与多模型适配

- **四级权限矩阵（`仓库级 > 全局级 > 陌生人策略`）**：`blocked`（或未开启陌生人放行）全部拒绝；`lv0` 仅允许 `@bot` 普通对话与 `read_only` 命令；`lv1` 允许对话与全部命令，禁止控制类动作（`/approval`、`/stop`、`/close`）；`lv2` 全权放行，且 `/approval` 强制校验已验签 webhook 来源、非 bot 身份以及评论晚于当前方案发布时间。GitLab 侧同时要求远端成员权限 `>= Developer (30)`。
- **五大 Provider 与输出预算**：统一基于 OpenAI-Compatible 传输层适配 **Zhipu / Z.ai**（`reasoning_effort` 7 档映射 `thinking`）、**DeepSeek**（`reasoning_effort` + 布尔 `thinking`）、**OpenRouter**（`reasoning_effort` + Referer/Title 头）、**Kimi**（布尔 `thinking`）与 **Qwen**（`enable_thinking` + `thinking_budget` + `reasoning_effort`）。`OutputBudget` 默认 `60,000` tokens 并与模型能力上限取较小值，冻结于快照并在单跳 HTTP 层完成脱敏与退避重试。

---

## PR 交互速览

在 PR / MR 的普通评论区（Conversation）以 `@<你的App或Bot名称>` 开头即可触发，完整参数、自动化配置与自定义命令示例见 [部署与使用教程](docs/QUICKSTART.md#日常使用与常见命令)：

| 评论示例 | 行为说明 |
| --- | --- |
| `@my-patchpaw 解释一下这次改动` | 普通只读对话，结合当前 PR 改动与分层记忆回答 |
| `@my-patchpaw /review` | 只读代码审查并发布审查意见，不修改代码 |
| `@my-patchpaw /CI` | 读取当前提交的 CI 状态与失败日志，进入诊断或修复闭环 |
| `@my-patchpaw /conflict` | 分析 PR 与目标分支冲突并输出方案（默认不直接写入） |
| `@my-patchpaw /approval` | 批准当前有效的冲突或写入方案后执行写回（别名 `/approve`） |
| `@my-patchpaw /stop` | 协作停止当前运行中的任务并保留工作区现场与基线 |
| `@my-patchpaw /close` | 机械回收本 PR 的本地会话、工作区、记忆与运行记录（不关闭远端 PR） |

---

## 快速开始

推荐使用 Docker Compose 部署（自动编排 `pgvector/pgvector:pg16` 与 PatchPaw 服务）：

```sh
cp .env.example .env
mkdir -p secrets
# 编辑 .env（配置 PATCHPAW_PUBLIC_ORIGIN、模型凭据与 GitHub/GitLab 参数，按需放入 PEM）
docker compose run --rm patchpaw npm run generate:admin-token
# 将生成的 token 写入 .env 的 PATCHPAW_ADMIN_TOKEN 后初始化目标仓库
docker compose run --rm patchpaw npm run bootstrap:control-plane -- owner/repository
docker compose up -d
```

- 完整分步教程（GitHub App 注册、原生 Node.js 部署、HTTPS 反向代理、控制台模型绑定与自定义命令）：见 **[部署与使用教程](docs/QUICKSTART.md)**。
- 容器细节、镜像版本固定、工具链扩展与数据备份：见 **[Docker 部署指南](docs/DOCKER.md)**。
- GitLab.com / 自托管实例接入或与 GitHub App 共存：见 **[GitLab 从零接入教程](docs/GITLAB.md)**。

---

## 技术栈

| 层面 | 技术选型 |
| --- | --- |
| 服务端与运行时 | TypeScript、Node.js 22（>= 22.22.0）、Fastify 5 |
| Agent Harness | Mastra (`@mastra/core`)、OpenAI Compatible SDK (`@ai-sdk/openai-compatible`)、Zod |
| 存储与检索 | PostgreSQL 16 + `pgvector`、Drizzle ORM |
| 前端控制台与观测 | React 19、Vite 7（内置 Trace Studio / Workflow Studio） |
| 代码托管集成 | Octokit (`@octokit/auth-app`, `@octokit/rest`)、GitLab REST / Standard Webhooks |
| 部署与运维 | Docker Compose v2、Git linked worktree、`pg_dump` / `pg_restore` |

---

## 文档索引

| 文档 | 内容说明 |
| --- | --- |
| [部署与使用教程](docs/QUICKSTART.md) | 准备清单、GitHub App 注册、原生部署、HTTPS 反向代理、常用命令与自定义命令实战 |
| [Docker 部署指南](docs/DOCKER.md) | Docker Compose 配置、镜像版本固定、工具链扩展与容器升级 |
| [GitLab 接入教程](docs/GITLAB.md) | GitLab.com 与自托管实例的 Bot、PAT、Webhook 与 MR 交互配置（[English](docs/GITLAB.en.md)） |
| [配置参考](docs/CONFIGURATION.md) | 环境变量、端口、数据目录与必填项说明（模板见 [.env.example](.env.example)） |
| [GitHub App 说明](docs/GITHUB-APP.md) | GitHub App 权限模型与事件订阅补充说明 |
| [运维说明](docs/OPERATIONS.md) | 备份、恢复、升级检查与 SQLite 到 PostgreSQL 数据迁移 |
| [安全边界](docs/SECURITY-MODEL.md) | 信任边界、凭据保护与非 OS 沙箱限制 |
| [平台支持](docs/PLATFORMS.md) | Linux、macOS、Docker 与 WSL2 平台支持矩阵 |
| [贡献指南](CONTRIBUTING.md) | 开发流程、测试与代码提交规范 |

---

## 安全边界与许可

PatchPaw 是单管理员自托管工具，会在隔离的 Git worktree 中执行仓库代码与模型生成的验证命令，**不提供多租户隔离或 OS 级沙箱**。请使用专用非 root 账号或在隔离主机/虚拟机中处理不可信仓库；所有模型产出与修复提交仍需人工审阅。

安全漏洞报告请见 [SECURITY.md](SECURITY.md)（请勿在公开 Issue 中上传凭据、私钥或未脱敏日志）。本项目基于 [Apache-2.0](LICENSE) 许可证开源。
