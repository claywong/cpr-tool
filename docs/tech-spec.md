# cpr-tool 技术方案

- 作者：ClaudeCode
- 日期：2026-12-02
- 状态：P0–P5 已实现并验证；P6（Docker）已编写，镜像未构建验证
- 真实验证（2026-12-02）：用 1 个真实账号走通「授权站取 RT → 导入 cpr」，cpr 账号目录中已出现该账号（`hasRefreshToken=true`）。授权站对错误密码返回 `invalid_username_or_password`，工具原样记录为 `auth_failed`。
- 需求来源：[requirements.md](./requirements.md)

## 1. 目标

用一个前后端一体化的 Web 工具完成：

1. 管理「邮箱 + 密码 + MFA 密钥」账号。
2. 用 Playwright 在授权站获取每个账号的 RT。
3. 把 RT 导入 cpr。
4. 在界面上展示每个账号的进度与结果。

## 2. 调研结论（证据）

### 2.1 授权站 `https://ooo.20240125.xyz/`

来源：首页 HTML 与 `/static/app.js`（2026-12-02 用 `curl` 读取）。**未实际运行授权，页面行为未验证。**

| 项 | 事实 |
|---|---|
| 账号输入框 | `textarea#accountsInput`，占位符 `account@example.com----gpt密码----mfa秘钥`，每行一条 |
| maf 含义 | 即 MFA（TOTP）密钥。需求中的 maf 等于它 |
| 提交按钮 | `button#submitButton`，文案「开始授权」 |
| 批量与队列 | 一次可提交多行，站点用全局队列和并发上限处理 |
| 失败重试 | `input#retryCountInput`，0–3 |
| 可选项 | 短信 CDK `#cdkInput`（遇到手机号步骤才需要）、Team 空间 ID `#workspaceInput`、自定义代理 |
| 授权数据表 | `tbody#taskRows`，列：账号、授权时间、状态、进度、操作 |
| 提交接口 | `POST /api/submissions`，返回 `submissionId` |
| 轮询接口 | `GET /api/submissions/{submissionId}`，返回 `tasks[]` |
| 任务字段 | `taskId`、`email`、`status`（`queued` / `running` / `success` / `failed` / `state_unknown`）、`step`、`refreshToken`、`errorMessage` |
| RT 的本地副本 | 成功任务写入 `localStorage["codexOAuthSuccessfulTasks"]`，含 `refreshToken` |
| 页面按钮 | 「批量复制 RT」`#batchRt`、「批量下载账号」`#batchAccounts` |

### 2.2 cpr（`../codex-proxy-rs/docs/api.md`）

| 项 | 事实 | 位置 |
|---|---|---|
| 鉴权 | 请求头 `x-api-key: <admin-api-key>` | `api.md:87-90` |
| 响应信封 | 成功 `{code:200,message,data}`；失败 `{code:4xxxx/5xxxx,message,data:null}` | `api.md:102-130` |
| 单个导入 | `POST /api/admin/accounts/import`，体 `{provider,data,settings?,outboundProxyId?}` | `api.md:1295` |
| 后台批量导入 | `POST /api/admin/accounts/import-tasks`，体 `{submissionId(UUID),items[]}`，返回 202；最多 200 项 | `api.md:1296,1657-1678` |
| RT-only 格式 | `data:{accounts:[{refreshToken:"rt_..."}]}`；导入时服务端用 RT 换取 AT | `api.md:1776-1790` |
| 幂等 | 导入「按上游身份更新账号」。同一账号重复导入是更新，不会产生重复账号 | `api.md:1295` |
| 结果未知 | 错误码 `50202` 表示执行结果未知；必须先核对账号目录，再决定是否重试 | `api.md:130-140,1672` |
| 账号查询 | `GET /api/admin/accounts?search=<邮箱>` | `api.md:1291` |
| 日志约束 | 不得把真实 token 写入日志、issue、fixture 或文档 | `api.md:1790` |

### 2.3 本机环境

Node v24.6.0、pnpm、Python 3.11、Go 1.24、Rust 均已安装（`which` 检查）。Playwright 浏览器未检查，开发时执行 `pnpm exec playwright install chromium`。

## 3. 关键决定

| 编号 | 决定 | 理由 |
|---|---|---|
| D1 | 技术栈：Node.js 24 + TypeScript；后端 Fastify；前端 Vue 3 + Vite（与 cpr 前端同栈）；包管理 pnpm | Playwright 在 Node 下支持最好；单语言前后端；与 cpr 前端风格一致 |
| D2 | 一体化形态：一个进程，一个端口。Fastify 提供 `/api/*` 和前端静态文件。单个 Docker 镜像发布 | 满足需求 3.6 |
| D3 | 存储：SQLite（`better-sqlite3`），文件 `data/cpr-tool.db` | 单机、零运维、可查询状态 |
| D4 | 密码和 MFA 密钥用 AES-256-GCM 加密后入库，密钥取自 `.env` 的 `TOOL_SECRET` | 账号数据属于敏感数据 |
| D5 | RT 导入 cpr 成功后，立即从 SQLite 删除 RT 密文 | OpenAI 的 RT 会轮换，旧 RT 导入后失效；不留无用的敏感数据 |
| D6 | 取 RT 的主路径：Playwright 监听页面对 `GET /api/submissions/{id}` 的响应，读 `tasks[].refreshToken`。备用路径：读 `localStorage["codexOAuthSuccessfulTasks"]` | 读 JSON 比解析表格稳定；两条路径都来自站点自己的数据 |
| D7 | 导入 cpr 用 `POST /api/admin/accounts/import`，每个账号一次调用，串行执行 | 逐账号返回结果，实现最简单；批量量级小 |
| D8 | 授权按批提交：每批最多 10 个账号，批内由站点队列并发；批间串行 | 控制站点压力；一批失败不影响其他批 |
| D9 | 每次运行新建浏览器上下文，运行结束即关闭，不保留 `localStorage` | 站点会在浏览器里存 RT 和密码，不得留在磁盘 |
| D10 | 工具默认只监听 `127.0.0.1`；设置 `TOOL_TOKEN` 后，所有 `/api/*` 要求 `Authorization: Bearer <TOOL_TOKEN>` | 工具持有敏感数据 |

以上 D1、D3、D8 对应需求中的待确认 Q3、Q4、Q6。用户可以改。

## 4. 总体架构

```text
┌──────────── 浏览器（Vue 3 SPA） ────────────┐
│ 账号列表 · 批量导入 · 运行任务 · 实时进度    │
└──────────────┬─────────────────────────────┘
               │ HTTP /api/*  +  SSE /api/jobs/:id/events
┌──────────────▼─────────────────────────────┐
│ Fastify 服务                                │
│  routes ── service ──┬─ AuthSiteClient      │──► Playwright ──► ooo.20240125.xyz
│  (薄层)   (业务编排)  ├─ CprClient           │──► fetch ──────► cpr /api/admin/*
│                      └─ AccountRepository   │──► SQLite（加密字段）
└────────────────────────────────────────────┘
```

模块职责：

| 模块 | 职责 |
|---|---|
| `AccountRepository` | 账号与任务的增删改查；加解密 |
| `AuthSiteClient` | 用 Playwright 提交一批账号，等待结束，返回每个账号的 `{email, status, refreshToken?, errorMessage?}` |
| `CprClient` | 调用 cpr 管理接口：`importRefreshToken`、`findAccountByEmail`、`ping` |
| `JobRunner` | 编排一次运行：分批 → 授权 → 导入 → 更新状态 → 推送事件 |
| `parseAccountLines` | 解析 `邮箱----密码----MFA密钥` 文本，校验并去重 |

## 5. 数据模型

表 `accounts`：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | INTEGER PK | |
| `email` | TEXT UNIQUE | 小写后去重 |
| `password_enc` | BLOB | AES-256-GCM 密文 |
| `mfa_secret_enc` | BLOB | AES-256-GCM 密文 |
| `rt_enc` | BLOB NULL | 授权成功后暂存；导入成功后置 NULL（D5） |
| `status` | TEXT | 见下文状态机 |
| `error` | TEXT NULL | 最近一次失败的可展示原因，不含密码、RT |
| `attempts` | INTEGER | 授权次数 |
| `cpr_account_id` | TEXT NULL | 导入成功后 cpr 返回的账号 ID（响应中有时才存） |
| `created_at` / `updated_at` | TEXT | RFC3339 |

表 `jobs`：`id`、`created_at`、`finished_at`、`status`、`total`、`options_json`。
表 `job_items`：`job_id`、`account_id`、`status`、`message`。

账号状态机：

```text
pending ──► authorizing ──► authorized ──► importing ──► imported
               │                │              │
               ▼                ▼              ▼
          auth_failed      （RT 已暂存）   import_failed / import_unknown
```

- `auth_failed`：授权站返回 `failed`，或超时。可重试授权。
- `import_failed`：cpr 明确拒绝（4xx）。RT 仍暂存，可只重试导入。
- `import_unknown`：cpr 返回 `50202` 或网络超时。**先调用 `findAccountByEmail` 核对**；找到则置 `imported`，找不到才允许重试。

## 6. 接口设计（工具自身）

所有响应沿用 cpr 的信封风格：`{code, message, data}`。

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/health` | 返回工具版本、cpr 连通性（调用 `GET {cpr_url}/api/admin/accounts?pageSize=1`） |
| `GET` | `/api/accounts` | 分页、按 `status` 和邮箱过滤；不返回密码、MFA 密钥、RT |
| `POST` | `/api/accounts/import-text` | 体 `{text}`；返回 `{added, skipped:[{line, reason}]}` |
| `DELETE` | `/api/accounts/:id` | 删除账号 |
| `POST` | `/api/accounts/delete` | 体 `{ids, deleteCpr?}`，ids 为 1–500 个本地账号 ID；返回 `{removed, cprRemoved}`。`deleteCpr` 为 true 时先删除 cpr 中同邮箱的全部账号（含各工作空间），再删本地；cpr 删除失败返回 502，本地不删。任务运行中返回 409 |
| `POST` | `/api/jobs` | 体 `{accountIds?, statuses?, retryCount?, workspaceId?}`；默认处理 `pending` 与 `auth_failed`；返回 `{jobId}` |
| `GET` | `/api/jobs/:id` | 任务摘要与逐账号结果 |
| `GET` | `/api/jobs/:id/events` | SSE，推送 `item_update`、`job_done` |
| `POST` | `/api/jobs/:id/stop` | 不再启动新批次；已开始的批次跑完 |

同一时刻只允许一个运行中的任务。再次创建时返回 409。

## 7. 核心流程

### 7.1 授权一批账号（`AuthSiteClient`）

1. 启动 Chromium（`headless` 由 `HEADLESS` 控制，默认 `true`），新建上下文。
2. 访问 `https://ooo.20240125.xyz/`，等待 `#accountsInput` 可见。
3. 在 `#accountsInput` 填入本批账号，每行 `邮箱----密码----MFA密钥`。
4. 如果设置了 `retryCount`，填入 `#retryCountInput`。
5. 点击 `#submitButton`（文案「开始授权」）。
6. 监听 `**/api/submissions/*` 响应，记录每个 `taskId` 的最新 `status` 与 `refreshToken`。
7. 当本批全部任务的 `status` 为 `success` 或 `failed` 时，结束。
8. 整批超时（默认 20 分钟）时，把未结束的账号标为 `auth_failed`，原因「授权超时」。
9. 兜底：监听拿不到 RT 时，读 `localStorage["codexOAuthSuccessfulTasks"]`。
10. 关闭上下文和浏览器。

遇到「手机号步骤」时，站点要求短信 CDK。工具第一版不支持 CDK；该账号会以 `failed` 结束，原因原样记录。

### 7.2 导入 cpr（`CprClient`）

请求：

```http
POST {cpr_url}/api/admin/accounts/import
x-api-key: {cpr_adminkey}
Content-Type: application/json

{ "provider": "openai", "data": { "accounts": [ { "refreshToken": "<rt>" } ] } }
```

处理规则：

| 响应 | 动作 |
|---|---|
| `code=200` | 状态置 `imported`，清空 `rt_enc` |
| HTTP 4xx | 状态置 `import_failed`，记录 `message` |
| `code=50202` 或网络超时 | 状态置 `import_unknown`，调用 `findAccountByEmail` 核对 |
| HTTP 5xx / 429 | 指数退避重试，最多 3 次；仍失败则置 `import_failed` |

导入配置（界面「导入配置」，存 SQLite `settings` 表，`GET/PUT /api/settings`）决定请求中的附加字段：

| 配置 | 请求字段 | 说明 |
|---|---|---|
| 分组 + 启用 + 权重 + 并发 | `settings:{enabled,concurrencyLimit,weight,groupIds}` | 未选分组时不传 `settings`（cpr 要求这四项同时提交）；默认 `enabled=true`、`weight=1`、并发继承 |
| 出口代理 `none` | 不传 `outboundProxyId` | 默认 |
| `fixed` | `outboundProxyId=<所选>` | 固定一个 |
| `rotate` | 按顺序循环 | 游标存库，跨运行延续；未选则用全部启用代理 |
| `least_used` | 每次选启用且 `accountCount` 最少的代理 | 每个账号导入前实时查询 cpr |

保存配置前向 cpr 核对分组和代理是否存在（`GET /api/admin/account-groups/options`、`GET /api/admin/proxies`）。选项来自 `GET /api/cpr/options`。

### 7.3 一次运行（`JobRunner`）

1. 选出目标账号，按 D8 分批。
2. 每批：置 `authorizing` → 执行 7.1 → 成功项置 `authorized` 并暂存 RT → 失败项置 `auth_failed`。
3. 每批授权结束后，立即串行导入该批的 `authorized` 账号（7.2）。RT 不在内存和库里久留。
4. 每次状态变化推送一条 SSE 事件。
5. 全部批次结束后置任务 `finished`。

## 8. 配置（`.env`）

| 变量 | 必填 | 说明 |
|---|---|---|
| `cpr_url` | 是 | cpr 地址。已存在 |
| `cpr_adminkey` | 是 | cpr 管理密钥。已存在 |
| `TOOL_SECRET` | 是 | 32 字节密钥（base64），用于加密 D4 |
| `TOOL_TOKEN` | 否 | 设置后启用 API 鉴权（D10） |
| `TOOL_HOST` | 否 | 默认 `127.0.0.1` |
| `TOOL_PORT` | 否 | 默认 `3210`（避开常见的 3000） |
| `AUTH_SITE_URL` | 否 | 默认 `https://ooo.20240125.xyz/` |
| `BATCH_SIZE` | 否 | 默认 10 |
| `HEADLESS` | 否 | 默认 `true` |

启动时缺少必填项，进程必须退出并给出明确提示。`.env` 必须加入 `.gitignore`。

## 9. 安全要求

1. 日志、SSE、API 响应不得包含密码、MFA 密钥、RT、`cpr_adminkey`。邮箱不属于机密，日志和界面原样显示（用户明确要求不做 `*` 脱敏）。
2. 失败信息先过滤再入库：站点 `errorMessage` 中如含 RT 形态字符串（`rt_` 开头），替换为 `***`。
3. Playwright 的 trace、截图、视频默认关闭。调试时开启，输出目录加入 `.gitignore`，并提示用户其中含密码。
4. 测试夹具只用占位账号，不得使用真实账号。
5. Docker 镜像中不烧入 `.env`，用 `env_file` 或环境变量传入。

## 10. 目录结构

```text
cpr-tool/
├── .env                  # 不入库
├── .env.example
├── docs/
├── package.json          # pnpm workspace
├── pnpm-workspace.yaml
├── apps/
│   ├── server/           # Fastify + Playwright
│   │   └── src/
│   │       ├── main.ts
│   │       ├── config.ts
│   │       ├── routes/
│   │       ├── services/ # job-runner.ts, account-service.ts
│   │       ├── clients/  # auth-site-client.ts, cpr-client.ts
│   │       ├── db/       # schema.ts, repository.ts, crypto.ts
│   │       └── lib/      # parse-accounts.ts, mask.ts
│   └── web/              # Vue 3 + Vite
│       └── src/ (views/, components/, api/)
├── Dockerfile            # 多阶段：构建 web → 复制到 server/public
└── docker-compose.yml
```

每个源文件不超过 2000 行，每个方法不超过 200 行。

## 11. 前端页面

单页，三个区块：

1. **导入区**：文本框粘贴账号；提交后显示新增数与被跳过的行及原因。
2. **账号表**：分页（每页 50）、按状态过滤、按邮箱搜索；另有「cpr 中的全部账号」标签页，只读列出 cpr 里的所有账号（`GET /api/cpr/accounts`）；邮箱能对上本地账号的行带 `localAccountId`，显示「导入」按钮，点击后对该本地账号重新授权并导入（`POST /api/jobs {accountIds:[id]}`），cpr 按上游身份更新同一账号。每行显示完整邮箱、状态徽标、最近错误和操作（重试、删除）。
3. **运行区**：「开始运行」按钮、重试次数输入、实时进度条与日志（SSE）；顶部显示 cpr 连通状态。

## 12. 测试方案

| 层 | 内容 | 方式 |
|---|---|---|
| 单元 | `parseAccountLines`、加解密、机密清除、状态机转换 | Vitest |
| 单元 | `CprClient` 对各类响应的处理 | Vitest + mock `fetch` |
| 集成 | `AuthSiteClient` 对 `/api/submissions/*` 响应的解析 | 本地桩服务模拟授权站页面和接口 |
| 集成 | 导入 → cpr | 对本地启动的 `../codex-proxy-rs` 测试实例；不得对生产 cpr 跑 |
| E2E | 页面操作全流程 | Playwright Test，桩授权站 + 桩 cpr |
| 真实验证 | 用 1 个真实账号走完整链路 | 手工，由用户提供账号并确认 |

## 13. 实施阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 | 工程骨架、配置加载、SQLite、加解密 | 启动成功，缺少配置时退出 |
| P1 | `parseAccountLines` + 账号 CRUD + 导入文本接口 | 单元测试通过 |
| P2 | `CprClient` + `/api/health` | 对测试实例导入 1 个占位 RT 的结果符合 7.2 |
| P3 | `AuthSiteClient`（先对桩，再对真实站） | 真实站 1 个账号取到 RT |
| P4 | `JobRunner` + SSE | 桩环境下批量跑通，状态机正确 |
| P5 | Vue 前端 | 三个区块可用 |
| P6 | Docker、README | `docker compose up` 可用 |

## 14. 风险与待验证项

| 编号 | 风险 / 待验证 | 应对 |
|---|---|---|
| R1 | 授权站页面结构、接口字段只通过阅读前端代码得知，未实际运行 | P3 先用 1 个真实账号验证；选择器和字段集中在 `auth-site-client.ts` 一个文件，便于修改 |
| R2 | 授权站是第三方服务，改版会使工具失效 | 监听失败时给出明确错误；保留 `localStorage` 兜底 |
| R3 | RT 轮换：RT 被 cpr 换取后，授权站里的旧 RT 失效 | 不再使用该 RT；D5 导入后即删除 |
| R4 | 站点可能要求短信 CDK 或触发风控 | 第一版不支持 CDK；失败原样展示 |
| R5 | cpr 导入为 RT-only，会在导入时访问 OpenAI 换取 AT，可能慢或被限流 | 串行导入 + 退避重试；超时走 `import_unknown` 核对 |
| R6 | cpr 没有按邮箱搜索以外的核对手段 | `search` 参数对邮箱是否生效，P2 用测试实例确认 |
| R7 | 账号、密码、MFA 密钥会被发送到第三方授权站 | 这是需求本身决定的；用户必须确认信任该站点 |

## 15. 待用户确认

1. D1：技术栈用 Node.js + Vue 3，是否接受。
2. D3：存储用 SQLite，是否接受。
3. D5：导入成功后删除 RT，是否接受。
4. D8：每批 10 个账号、批间串行，是否接受。
5. 第一版是否不做 CDK 支持和 cpr 的 `settings`（分组、权重、并发）。
6. 授权站 `settings` 里的「Team 空间 ID」是否需要在界面中暴露。

## 16. 守护（定期检查 cpr，凭据失效时自动重新导入）

状态：已实现（2026-12-02），默认关闭、默认干跑。真实自动重新导入尚未用真实账号验证。

### 16.1 触发条件

只看 cpr 账号 `status=error`，再按 `errorReason`（源码 `gateway-core/src/account/model.rs:621`）分类：

| `errorReason` | 动作 |
|---|---|
| `access_token_expired`、`credential_expired`、`credential_invalid` | 本地有该账号时自动重新导入（可在页面取消勾选） |
| `account_banned`、`account_unverified` | 只告警，不重新导入（重新授权无效或需人工）。同一账号同一原因 24 小时内只记一次 |
| 其他、空 | 忽略 |

### 16.2 安全机制

- 同一账号最多自动尝试 3 次，间隔 30 分钟、2 小时、6 小时；第 4 次检查时标记「已放弃」，等人处理。账号在 cpr 恢复正常后清除计数。
- 每轮最多 3 个、每日最多 20 次（均可配置）。
- 连续 3 次自动任务全部失败，守护自动关闭并记录事件。
- 已有任务运行时本轮跳过。
- 本地账号带 `warning`（cpr 中出现同邮箱多个账号）时暂停。
- 自动模式要求开启「固定工作空间」，否则保存被拒绝，运行时降级为干跑。

### 16.3 固定工作空间（pinWorkspace，导入配置中的开关，默认关闭）

- 每次导入成功后，工具在 cpr 里按邮箱查到该账号，记录其上游 `accountId` 到本地 `accounts.upstream_account_id`。
- 开启后，重新导入把它作为授权站的「Team 空间 ID」传入；一次提交只能有一个空间 ID，所以按目标空间分组后分别提交。
- 导入后若 cpr 中同邮箱有多个账号，写入 `accounts.warning` 并在运行日志提示。
- 只记录非 free 的空间。重新导入前，若记录的空间在 cpr 中是 free，本次不固定，避免账号升级到付费空间后一直授权到 free；cpr 中找不到该空间的账号或查询失败时，保持固定。
- 未验证：授权站的「Team 空间 ID」与 cpr 的 `accountId` 是否是同一种 ID。验证方法：对已知有重复问题的账号开启后重新导入一次，看 cpr 是否仍新增账号。

### 16.3.1 清理 free 账号（cleanupFree，导入配置中的开关，默认关闭）

- 原因：cpr 按「上游用户 ID + 上游工作空间 ID」识别账号，同邮箱的 free 空间与付费空间是两条账号，导入不会互相覆盖。
- 触发：每次导入成功后，工具读 cpr 中同邮箱的全部账号，再判断新账号（`planType` 为 `Free` 不区分大小写即 free）。
  - 新账号是 free：调用 `POST /api/admin/accounts/delete` 删除新账号；本地状态记为 `free_only`，清除 RT 与 cpr 账号 ID，不更新上游空间记录。
  - 新账号不是 free：删除同邮箱的其他 free 账号。
- 安全：只处理本次导入的邮箱；不清理历史数据。新账号 ID 不是来自导入响应（按邮箱查目录得到）且同邮箱有多条时，无法确定新账号，不删除。删除失败只写日志，状态保持 `imported`，保留重复提示。
- 限制：判断发生在导入之后，cpr 中会短暂出现 free 账号；授权站结果没有套餐字段，无法在导入前判断。
- 未验证：对真实 cpr 调用删除接口的行为；刚导入的账号 `planType` 是否已有值（为空时按非 free 处理，不删除）。

### 16.3.2 复用已有出口代理（reuseProxy，导入配置中的开关，默认开启）

- 导入前按邮箱查 cpr 账号列表，读取 `outboundProxyId`。同邮箱有多条时，优先取上游空间与本地记录一致的，其次取非 free 的，最后取任意一条。
- 该代理在 cpr 中仍启用：作为本次导入的 `outboundProxyId`，不再按代理策略选，也不推进轮换游标。
- 该代理已停用或已不存在：按原代理策略选，日志写明原因。查询失败时同样按策略选。
- 未验证：对真实 cpr，导入已有上游身份的账号时，请求里的 `outboundProxyId` 是否会覆盖账号原有绑定。本规则让两者一致，所以不依赖该行为。

### 16.4 数据与接口

- 表：`guard_state`（每账号尝试次数、冷却、是否放弃）、`guard_events`（最近 500 条事件）；`accounts` 新增 `upstream_account_id`、`warning`（旧库启动时自动补列）。
- 设置存 `settings` 表键 `guard`。
- `GET /api/guard`（设置、状态、事件）、`PUT /api/guard`、`POST /api/guard/check`（立即检查一轮；自动模式下会真实触发）。
- 最近一次检查的摘要存 `settings` 表键 `guardLast`（每次覆盖），重启后页面仍显示。事件 `check`（检查完成）只在服务启动后的第一次检查、或 error 数量与上一轮不同时记录，无变化不写，避免挤掉重要事件。
- 定时器：服务启动后每分钟检查是否到点，修改间隔和开关无需重启。
- 页面：「守护」标签页；「cpr 中的全部账号」的状态列显示 `errorReason` 中文说明。
