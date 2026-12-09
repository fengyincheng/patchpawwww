# PatchPaw 部署与使用教程

本文档提供 PatchPaw 从零部署到第一条 PR 评论交互、日常命令使用与自定义命令配置的完整步骤。如果你想先了解系统架构与核心设计，请返回 [README](../README.md)。

> **适用范围说明**：PatchPaw 面向愿意自行部署与维护的团队和个人。原生部署支持 Linux 与 macOS（生产推荐 Linux），暂不支持原生 Windows；官方 Docker 镜像运行 Linux 容器，可在 Linux Docker、Windows Docker Desktop / WSL2 和 macOS Docker Desktop 上使用（容器内为 Linux 环境，不提供 Windows-only 工具链）。

**目录导航**：[准备清单](#准备清单) · [Docker 快速开始](#docker-快速开始) · [原生分步部署](#1-确定公开地址) · [日常使用与常见命令](#日常使用与常见命令) · [自定义命令实战](#自定义命令以-explain-为例) · [常见问题排查](#常见问题排查)

---

## 准备清单

- **运行环境**：
  - **Docker 部署**（推荐）：宿主机安装 Docker Engine 与 Docker Compose v2。`compose.yaml` 会自动拉起 `pgvector/pgvector:pg16` 数据库与 PatchPaw 服务。
  - **原生部署**：一台可长期运行的 Linux 主机或 macOS，具备 Node.js **22.x（>= 22.22.0）**、npm、Git，以及启用了 `pgvector` 扩展的 **PostgreSQL 16+**。
- **公网入口**：一个域名或子域名，可配置 DNS 与 HTTPS 反向代理（如 Nginx / Caddy）。
- **代码托管接入**（二选一或同时启用）：
  - **GitHub**：有权创建并安装到目标仓库的 GitHub App（下文第 2 步逐项引导）。
  - **GitLab**：有权访问目标项目的 Personal / Project Access Token，支持 GitLab.com 与自托管实例，详见 [GitLab 从零接入教程](GITLAB.md)。
- **模型 API 凭据**：内置支持 Zhipu/Z.ai、DeepSeek、OpenRouter、Kimi、Qwen；需自行确认模型可用性、端点地址、费用与数据政策。
- **目标仓库工具链**：目标项目运行测试或构建所需的工具链（如 Python、编译器、包管理器等）；PatchPaw 不会自动安装目标项目的全部依赖。

> **安全提示**：PatchPaw 会执行仓库代码和模型生成的命令，**不是 OS 级安全沙箱**。请使用专用非 root 账号运行；不可信仓库或外部 PR 应放在隔离主机/虚拟机中执行，不要与其他敏感凭据共用环境。详见 [安全边界](SECURITY-MODEL.md)。

---

## Docker 快速开始

首次官方镜像发布后，复制 `.env.example` 并配置 `.env`（含 `DATABASE_URL` 或默认 Postgres 参数），按需把 GitHub App 私钥 PEM 放在 `secrets/` 目录，并指定精确版本镜像：

```sh
cp .env.example .env
mkdir -p secrets
# 在 .env 中设置 PATCHPAW_IMAGE=ghcr.io/fengyincheng/patchpaw:vX.Y.Z
docker compose pull
docker compose run --rm patchpaw npm run generate:admin-token
# 将生成的 token 写入 .env 的 PATCHPAW_ADMIN_TOKEN，再初始化控制面并启动服务
docker compose run --rm patchpaw npm run bootstrap:control-plane -- owner/repository
docker compose up -d
```

仅接入 GitLab 时可省略 GitHub PEM。完整的容器配置、工具链扩展、备份、升级与迁移准备见 [Docker 部署指南](DOCKER.md)。

---

## 1. 确定公开地址

假设你的访问域名为 `https://patchpaw.example.com`：

| 用途 | 地址 |
| --- | --- |
| 浏览器控制台（含 Trace Studio） | `https://patchpaw.example.com/` |
| GitHub App Webhook | `https://patchpaw.example.com/github/webhook` |
| GitLab Webhook | `https://patchpaw.example.com/gitlab/webhook/<connection-id>` |
| 公开部署信息 | `https://patchpaw.example.com/api/setup` |
| 健康检查 | `https://patchpaw.example.com/health` |

**前端、管理 API 与 Webhook 共用同一个域名和后端进程**，无需单独部署前端服务。`.env` 中的 `PATCHPAW_PUBLIC_ORIGIN` 填写 `https://patchpaw.example.com`，不要附带子路径或 `/github/webhook`。该变量仅声明公开地址，不会自动配置 DNS、TLS 证书或监听端口。

---

## 2. 创建并安装 GitHub App

> **仅使用 GitLab？** 无需注册 GitHub App，直接前往 [GitLab 从零接入教程](GITLAB.md)。GitHub 与 GitLab 也可以在同一个 PatchPaw 实例中共存。

在个人或组织的 **Settings → Developer settings → GitHub Apps → New GitHub App** 中创建（个人账号可直接打开 [GitHub App 设置](https://github.com/settings/apps)）。

### 基本信息

| GitHub 表单项 | 填写说明 |
| --- | --- |
| GitHub App name | 全 GitHub 唯一的名称，例如 `my-team-patchpaw` |
| Homepage URL | 你的公开地址，例如 `https://patchpaw.example.com` |
| Callback URL、Setup URL | 留空（控制台不使用 GitHub OAuth 登录） |
| Request user authorization (OAuth) during installation | 不勾选 |
| Enable Device Flow | 不勾选 |
| Webhook → Active | 勾选 |
| Webhook URL | `https://patchpaw.example.com/github/webhook` |
| Webhook secret | 自行生成的随机 secret，稍后原样写入 `.env` |
| SSL verification | 保持启用 |

生成 Webhook secret（单独保存，不要与管理员 token 共用）：

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

### Repository permissions

以下权限覆盖代码审查、PR 评论与 CI 日志读取；需要自动推送修复时再开启对应写权限：

| 权限 | 设置 | 用途 |
| --- | --- | --- |
| Metadata | Read-only（自动提供） | 仓库基础信息 |
| Contents | Read-only；需要推送修复时改为 Read and write | 拉取代码、推送修复 |
| Pull requests | Read and write | 读取 PR、发布审查与 PR 评论 |
| Commit statuses | Read-only | 读取提交状态 |
| Checks | Read-only | 读取检查结果 |
| Actions | Read-only | 读取 workflow、job 与失败日志 |
| Workflows | 默认 No access；需要修改 `.github/workflows/*` 时开启 Read and write | 推送 workflow 文件改动 |
| Issues | 可选：Read and write（不需要自动管理 Issue 时保持 No access） | 在命令与对话中读取、创建、打标签、评论和关闭 GitHub Issue |

其他权限保持 `No access`（包括 Organization permissions、Account permissions、Administration）。处理 PR 普通评论只需 `Pull requests: Read and write`，**无需额外开启 Issues 权限**；若开启可选的 `Issues` 权限，可在控制台仓库概览页控制开关及每个 PR 的创建上限（默认 7），省略时系统会优雅降级。App 写权限与控制台命令的读写权限属于两层控制：App 具备推送权限并不意味着每个命令都会推送。

### Subscribe to events

勾选 **Pull request** 和 **Issue comment**（后者包含 PR 的 Conversation 页普通评论，不是行内审查评论；不要用 `Pull request review comment` 代替）。如果计划启用基于 CI 失败或目标分支推送的自动化 Workflow 规则，按需在控制台与 GitHub App 事件中核对对应事件订阅。

**Where can this GitHub App be installed?** 自用选 `Only on this account`；需要安装到其他账号或组织时选 `Any account`。创建完成后：

1. 记录 **App ID**（不是 Client ID 或 Installation ID）。
2. 从页面地址 `https://github.com/apps/<slug>` 确认 slug，例如 `my-team-patchpaw`。
3. 在 **Private keys → Generate a private key** 下载 PEM 文件，稍后上传到服务器。
4. 在左侧 **Install App → Install** 选择账号/组织，推荐选 **Only select repositories** 仅授权目标仓库。只创建不安装将无法访问仓库。
5. 日后新增权限时，安装所属账号需要重新批准新权限。

服务尚未启动时首次 `ping` 失败属正常现象，部署完成后可重新投递。更多参考见 [GitHub App 补充说明](GITHUB-APP.md)。

---

## 3. 安装并填写配置（原生部署）

在运行服务的专用非 root 账号下执行：

```sh
git clone https://github.com/fengyincheng/patchpawwww.git
cd patchpawwww
npm ci
cp .env.example .env
chmod 600 .env
mkdir -p secrets
chmod 700 secrets
npm run generate:admin-token
```

将最后一条命令输出的管理员 token 存入密码管理器，并填入 `.env` 的 `PATCHPAW_ADMIN_TOKEN`。把下载的 GitHub App PEM 上传为 `secrets/github-app.private-key.pem` 并收紧权限：

```sh
chmod 600 secrets/github-app.private-key.pem
```

编辑 `.env`，替换占位值（确保 PostgreSQL 16+ 已启动且启用了 `pgvector`）：

```dotenv
DATABASE_URL=postgres://patchpaw:patchpaw@localhost:5432/patchpaw

PATCHPAW_GITHUB_APP_ID=123456
PATCHPAW_GITHUB_APP_SLUG=my-team-patchpaw
PATCHPAW_GITHUB_WEBHOOK_SECRET=replace-with-your-webhook-secret
PATCHPAW_GITHUB_PRIVATE_KEY_PATH=./secrets/github-app.private-key.pem
PATCHPAW_PUBLIC_ORIGIN=https://patchpaw.example.com
PATCHPAW_PORT=3000
PATCHPAW_GITHUB_TEST_REPO=owner/repository
PATCHPAW_ADMIN_TOKEN=replace-with-your-generated-admin-token
PATCHPAW_HOME=
```

关键说明：
- `DATABASE_URL` 为必填项，用于存储控制面配置、持久化收发件队列以及分层记忆。若从旧版 SQLite 升级，执行 `npm run migrate-runtime -- --sqlite-to-pg`。
- `PATCHPAW_ADMIN_TOKEN` 必须填写非空值，否则启动校验会拒绝运行。不要把 `.env` 或 `secrets/` 上传到 issue、仓库或日志。
- `PATCHPAW_GITHUB_TEST_REPO` 用于被动 PR 事件快照，**不会自动把仓库注册进控制台**，下一步需显式执行初始化。
- `PATCHPAW_HOME` 留空时默认使用运行账号的 `~/.patchpaw`，包含 Git 共享裸库、工作区、运行产物和服务端凭据，请确保切换进程管理器时保持同一目录。
- 若使用 Zhipu/Z.ai，可在 `.env` 中预设 `ZAI_API_KEY`、`ZAI_BASE_URL`、`ZAI_MODEL`；使用其他 Provider 可先留空，稍后在控制台配置。完整环境变量见 [.env.example](../.env.example) 与 [配置说明](CONFIGURATION.md)。

---

## 4. 初始化仓库并启动

```sh
# 替换为 App 已安装的真实仓库，多个仓库用空格分隔
npm run bootstrap:control-plane -- owner/repository
npm run check
npm run build
npm start
```

初始化会在数据库中创建默认 Prompt、Skill，以及 `/review`、`/CI`、`/conflict` 和普通对话配置。**注意**：默认生成的 `/CI`、`/conflict` 命令具备读写权限，首次使用前请在控制台检查或关闭暂不需要的命令。

服务默认监听 `127.0.0.1:3000`。在另一终端运行 `curl http://127.0.0.1:3000/health` 验证健康检查。生产环境请使用 `systemd` 等进程管理器以同一账号和同一数据目录托管；修改 `.env` 后需重启服务。

开发或升级前可运行 `npm test`（纯本地夹具，不依赖真实 GitHub 或模型凭据）。

---

## 5. 配置 HTTPS 反向代理

在 DNS 服务商处将子域名指向服务器，并通过反向代理将**全部路径**转发至 `127.0.0.1:3000`。Nginx 核心配置示例：

```nginx
server {
    listen 443 ssl;
    server_name patchpaw.example.com;
    ssl_certificate /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

请替换实际证书路径。不要缓存 `/api/*`，不要对 `/github/webhook` 或 `/gitlab/webhook/*` 施加浏览器登录挑战或改写请求体。公网只需开放 443 端口，无需暴露 3000 端口。

---

## 6. 登录控制台、配置权限与绑定模型

1. 浏览器访问公开域名，确认登录页显示的公开地址与 Webhook URL 正确，没有 `origin mismatch` 提示。
2. 输入第 3 步生成的管理员 token 登录（不是 GitHub 密码或 Webhook secret）。会话通过 HttpOnly Cookie 维持，前端构建产物不包含管理员 token。
3. **配置权限白名单**：进入控制台权限管理页，将需要交互的维护者账号加入分层白名单（例如 `lv2`）。系统采用 `blocked` / `lv0` / `lv1` / `lv2` 分层策略，默认关闭陌生人 `lv0` 访问。
4. **配置模型 Provider**：在 Models 页面填写 Provider 地址、API Key 和模型标识并启用（请选择支持工具调用的模型）。模型密钥写入后只显示是否已配置，不回显明文。
5. **绑定仓库命令与对话模型**：在目标仓库的 Commands 和普通对话配置中显式选择已启用的模型并保存。**新增 Provider 不会自动替换默认绑定**。
6. 检查各命令的启用状态、Prompt/Skill 绑定与读写权限；建议先验证普通对话或只读 `/review`，再开启读写修复流程。

---

## 7. 验证第一条 PR 评论

在 GitHub App 的 **Advanced → Recent Deliveries** 中检查投递状态，修正问题后可点击 `Redeliver`。`ping` 成功仅代表公网入口可达，不代表模型凭据可用。

使用已加入权限白名单的账号，在目标仓库的 PR **Conversation** 页发表一条新评论（将 `@my-team-patchpaw` 替换为你的 App slug）：

```text
@my-team-patchpaw /review
```

或直接发起普通对话：

```text
@my-team-patchpaw 请解释这个 PR 的主要改动
```

注意事项：
- 不要照抄固定的 `@patchpaw`，必须使用你自己的 App slug。
- 普通 Issue、行内审查评论、编辑旧评论不会按此流程触发。
- Webhook 返回 `202 verification_pending` 表示已入队，请确认机器人实际回复及控制台 Trace Studio 中的运行记录。
- 首次验证不要关闭分支保护规则。

---

## 日常使用与常见命令

> **模型选型小贴士**：PatchPaw 支持为不同读写权限和复杂度的命令分别绑定不同厂商的模型。轻量对话或简单问答可考虑 OpenRouter 的 `openrouter/free` 或 GLM 4.7 Flash；但需注意免费路由在复杂多步任务中可能跨轮次路由到不同上游模型或触发上游限流，核心代码审查与修复任务建议绑定稳定的主力模型。

在 PR 的 Conversation 页发表新评论，每条评论执行一个命令，命令紧跟在行首的机器人 mention 后（不要放在引用块或代码块中）：

| 评论示例 | 行为说明 |
| --- | --- |
| `@my-team-patchpaw 解释一下这次改动` | 普通对话，使用该仓库的对话配置与 PR 记忆 |
| `@my-team-patchpaw /review` | 只读审查当前 PR 并发布审查结果，不修改代码 |
| `@my-team-patchpaw /CI` | 读取当前提交的 CI 结果与失败日志，进入修复流程（可能提交并推送） |
| `@my-team-patchpaw /conflict` | 分析 PR 与目标分支的冲突并输出方案；需后续明确批准才执行写入 |
| `@my-team-patchpaw /approval` | 批准当前有效的冲突方案（别名 `/approve`）；请先审阅方案再执行 |
| `@my-team-patchpaw /stop` | 请求协作停止当前运行中的任务，保留执行记录与适用现场 |
| `@my-team-patchpaw /close` | 清理本 PR 的本地会话、工作区与临时状态（不关闭远端 PR） |

说明：
- `/review`、`/CI`、`/conflict` 是初始化创建的仓库命令，可在控制台编辑、禁用或调整模型；`/stop`、`/close`、`/approval` 是系统控制命令。
- 命令匹配不区分大小写。未知、已禁用或同一评论中出现歧义的多个命令会退化为普通对话处理，不会意外触发写权限。
- `/repair` 默认不自动创建，需要时可在控制台新建命令并选择 `repair` 执行类型。

### 本地 CLI 实时观察 Agent Run

在运行 PatchPaw 的宿主机上，可以直接只读查看或实时跟踪本地 Agent 执行日志（不会请求远端，也不会干预运行）：

```bash
npm run agent:open -- owner/repo 132
npm run agent:open -- --run <run-id> --replay 20
npm run agent:status -- owner/repo 132
npm run agent:runs -- --failed --limit 50
```

`agent:open` 默认回放最近 50 条事件并持续跟随，支持 `--all`、`--replay N`、`--compact`、`--verbose`、`--json` 和 `--wait`（仅限 repo/PR 入口：有活跃 run 时立即 attach，无活跃 run 时等待下一条匹配 run）。按 `Ctrl+C` 仅退出观察器，不影响后台 Agent 运行。

### 区分 `/stop` 与 `/close`

- **中途停止（`/stop`）**：通过取消信号与检查点中止可中断步骤并回报当前进展。它不是回滚按钮，已发出的评论与已推送的提交不会撤销；受支持的任务会保留暂停现场，后续复用需通过远端基线新鲜度校验。
- **结束清理（`/close`）**：清理本 PR 的本地会话记忆、关联 run 记录、worktree 工作区、方案与快照；不影响共享 Git 裸库、其他 PR 或远端 GitHub/GitLab 数据，控制台里的仓库与命令配置保持不变。若任务仍在运行，`/close` 会拒绝执行——请先 `/stop`，等待停止确认后再发送 `/close`。

---

## 自定义命令：以 `/explain` 为例

你可以为每个仓库按需定义命令（例如解释改动、检查文档、生成发布说明），独立选择模型、Prompt、Skill 与权限，无需改动服务端代码：

1. 在控制台选择目标仓库，进入 **Prompts**，创建并启用一个仓库 Prompt（例如 `explain-changes`）。
2. 进入 **Commands → 新建命令**，命令名填 `explain`（不带斜杠），显示名可填“解释改动”。
3. 执行类型选择 **custom / 自定义命令**，权限选择 **read_only / 只读**，选择可用模型并启用命令。
4. 在 Prompt 绑定列表中挂载刚才创建的 Prompt，绑定类型选 **main** 并启用；按需叠加 `common`、`auxiliary` 或 Skill 并调整顺序。
5. 保存后点击 **预览生效配置**，核对最终生效的模型、权限和拼接后的 Prompt/Skill（预览只读取已保存配置，不会调用模型）。
6. 在 PR 中发表 `@my-team-patchpaw /explain` 触发执行。

示例 Prompt：

```text
请阅读当前 PR 的改动，用中文向新同事解释：
1. 改动解决了什么问题；
2. 关键文件之间如何配合；
3. 可能影响哪些调用方，还缺哪些验证。
引用实际文件路径；没有证据时明确说不确定。
不要修改文件或提交代码。
```

规则与边界：
- 命令名长度 1–32 字符，小写字母开头，仅允许小写字母、数字和连字符；不可占用 `stop`、`close`、`approval`、`approve`、`confict` 等保留名。
- 启用的命令至少需要绑定一个启用的 `main` Prompt。公共资产需先引入到目标仓库才可绑定。
- **`custom` 命令只使用你显式绑定的 Prompt/Skill**，不会隐式继承 Review、CI 或 Conflict 的内置指令。
- 权限必须在命令配置中设为 `read_only` / `read_write`，不能仅靠 Prompt 文字约束。在 `read_write` 模式下，Agent 可在工作区修改文件并提交，但不能自行 `push`；远端 head 校验、非强制 `push` 与结果发布统一由 Harness 收口。
- 运行时会固化不可变配置快照（`CommandSnapshot`），修改控制台不会中途篡改正在执行中的任务。

---

## 常见问题排查

| 现象 | 优先检查项 |
| --- | --- |
| 服务启动失败 | Node 版本（>= 22.22.0）、`DATABASE_URL` 与 PostgreSQL `pgvector` 扩展、必填环境变量、App ID 格式、PEM 路径/权限、端口占用 |
| `frontend_not_built` | 在当前仓库目录执行 `npm run build` 构建前端静态资源 |
| 登录提示 `origin mismatch` | 浏览器访问域名、`PATCHPAW_PUBLIC_ORIGIN` 与反向代理 `Host` / `X-Forwarded-Proto` 是否一致；修改 `.env` 后需重启 |
| Webhook 返回 401 | GitHub/GitLab 侧与本地 `.env` 的 Webhook secret 是否一致；反向代理是否改写了原始请求体 |
| GitHub 403 / 404 | App 安装范围、新增权限是否已批准、仓库名拼写、分支保护规则 |
| PR 评论无响应 | App slug 是否正确、`Issue comment` 事件是否订阅、是否为 PR Conversation 页的新评论、评论者是否在权限白名单内、仓库是否已初始化且命令已启用 |
| `Provider unavailable` 或配置不完整 | API Key、Base URL、模型标识是否正确，以及命令/普通对话是否已显式绑定该模型 |
| 重启后数据消失 | 运行账号或 `PATCHPAW_HOME` / `DATABASE_URL` 是否发生变化 |
