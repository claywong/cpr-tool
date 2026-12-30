# cpr-tool 技术方案

- 作者：ClaudeCode
- 日期：2026-12-02；2026-12-15 改为 sub2api 与转换站
- 状态：后端与前端已改写并通过类型检查与构建。**转换站页面驱动未用真实账号验证**（见第 14 章 R1）。
- 需求来源：[requirements.md](./requirements.md)

## 1. 目标

用一个前后端一体化的 Web 工具完成：

1. 管理「邮箱 + 密码 + MFA 密钥」账号。
2. 用 Playwright 驱动转换站「协议登录」，取得每个账号各工作空间的账号条目（含 RT）。
3. 把账号条目导入 sub2api。
4. 在界面上展示每个账号的进度与结果。

## 2. 调研结论（证据）

### 2.1 转换站 `https://convert.yaoheqi.xyz/`

来源：首页 HTML 与 `/app.js`（2026-12-15 用 `curl` 读取）。**未实际运行登录，页面行为未验证。**

| 项 | 事实 |
|---|---|
| 入口 | 顶部按钮 `button[data-format="protocol-login"]`（文案「协议登录」）显示 `#login-workbench` |
| 账号输入框 | `textarea#login-accounts`，每行 `账号----密码----2fa` |
| 登录模式 | 单选 `login-workspace-mode`：`session`（仅协议登录）、`all`（全部工作区 RT，默认） |
| 出口模式 | 单选 `login-proxy-mode`：`direct`（默认出口）、`local`、`pool`（自定义代理池） |
| 代理池输入 | `textarea#login-proxy-pool`，每行一个代理，支持 `host:port:user:pass`、`user:pass@host:port`、`socks5://user:pass@host:port`；协议登录按账号固定使用一个代理 |
| 开始按钮 | `button#start-protocol-login`（文案「开始获取全部 RT」） |
| 导入接口 | `POST /api/v2/accounts/import`，体 `{text, ...}` |
| 流水线接口 | `POST /api/v2/accounts/protocol-login-pipeline`，响应 `text/event-stream`；事件 `account_start`、`account_phase`、`account_log`、`account_timing`、`account_done`、`summary`、`browser_state` |
| 汇总字段 | `summary.results[]`：`id`、`ok`、`personalOk`、`businessSuccess`、`error`；`summary.accounts[]`：`id`、`email` |
| 导出按钮 | `#export-login-personal`（下载个人 sub2api）、`#export-login-business`（下载 Business sub2api）；有可导出 RT 时才可点 |
| 导出格式 | JSON `{type:"sub2api-data", version, exported_at, proxies, accounts[]}`；每个 account 带 `name`、`credentials`（含 `email`、`plan_type`、`chatgpt_account_id`、RT）、`extra`、`concurrency`、`priority` |
| 页面状态 | 站点把配置和账号存在浏览器本地（localStorage）；工具每次新建浏览器上下文，不保留 |

### 2.2 sub2api（`sub2api-ranxi`，源码 `../sub2api-ranxi2001`，对外 `https://4code.us`）

| 项 | 事实 | 位置 |
|---|---|---|
| 鉴权 | 请求头 `x-api-key: <admin api key>`；密钥在 sub2api 设置表 `admin_api_key` | `routes/admin.go` |
| 响应信封 | `{code, message, data}`，成功 `code=0` | 实测 |
| 账号列表 | `GET /api/v1/admin/accounts?platform=openai&type=oauth&search=&page=&page_size=&status=`；返回 `items[]`（含 `credentials`（不含令牌）、`extra`、`proxy_id`、`status`、`error_message`、`group_ids`、`credentials_status`）、`total`、`pages` | 实测 |
| 导入 | `POST /api/v1/admin/accounts/data`，体 `{data:{type,version,exported_at,proxies,accounts}, group_ids, skip_default_group_bind}`；返回 `account_created`、`account_failed`、`errors[]`，不返回账号 ID | `handler/admin/account_data.go:81-100` |
| 更新 | `PUT /api/v1/admin/accounts/:id`，体含 `credentials`、`status` 等 | `account_handler.go:170` |
| 清除错误 | `POST /api/v1/admin/accounts/:id/clear-error` | 路由表 |
| 批量更新代理 | `POST /api/v1/admin/accounts/bulk-update`，体 `{account_ids, proxy_id}` | `account_handler.go:199` |
| 批量删除 | `POST /api/v1/admin/accounts/batch-delete`，体 `{account_ids}`；空列表返回 400 | 实测 |
| 分组 | `GET /api/v1/admin/groups/all`；openai 分组现有 `2 codex`、`7 codex_api` | 实测 |
| 代理 | `GET /api/v1/admin/proxies/all`（含 `username`、`password`）；加 `?with_count=true` 带 `account_count`（不含密码） | 实测 |
| `ws_` 代理 | 实测有 9 个，全部 `active`，协议 `socks5` | 实测 |
| 账号形态 | 名称多为邮箱，但也有 `56-xxx@icloud.com` 等；邮箱在 `credentials.email` / `extra.email`。同邮箱每个工作空间一条，`credentials.chatgpt_account_id` 即工作空间 ID | 实测 |
| 错误信息 | `error_message` 是自由文本，例如 `Token revoked (401): ...`、`Token refresh failed (non-retryable) ...` | 实测 |

### 2.3 本机环境

Node v24.6.0、pnpm。Playwright 浏览器开发时执行 `pnpm exec playwright install chromium`。

## 3. 关键决定

| 编号 | 决定 | 理由 |
|---|---|---|
| D1 | 技术栈：Node.js 24 + TypeScript；后端 Fastify；前端 Vue 3 + Vite + Naive UI；包管理 pnpm | 沿用首版 |
| D2 | 一体化形态：一个进程，一个端口。Fastify 提供 `/api/*` 和前端静态文件。单个 Docker 镜像发布 | 满足需求 3.6 |
| D3 | 存储：SQLite（`better-sqlite3`），文件 `data/cpr-tool.db` | 沿用首版 |
| D4 | 密码和 MFA 密钥用 AES-256-GCM 加密后入库，密钥取自 `.env` 的 `TOOL_SECRET` | 账号数据属于敏感数据 |
| D5 | 转换站导出的账号条目（含令牌）以 JSON 加密暂存在 `accounts.rt_enc`；导入 sub2api 成功后立即置 NULL | 令牌会轮换；不留无用的敏感数据；导入失败时可只重试导入 |
| D6 | 驱动转换站：向页面注入脚本包装 `fetch`，复制流水线 SSE 响应流，实时读事件；结束后点击导出按钮，用 Playwright 下载事件读 JSON | 不依赖进度表格 DOM；导出格式与 sub2api 导入格式一致 |
| D7 | 导入 sub2api 以邮箱为单位：按（邮箱，`chatgpt_account_id`）匹配已有账号，匹配到的更新凭据，其余新建 | sub2api 导入接口不去重，直接新建会产生重复 |
| D8 | 授权按批提交：每批最多 10 个账号，批内由转换站并发，批间串行 | 控制站点压力；一批失败不影响其他批 |
| D9 | 每次运行新建浏览器上下文，运行结束即关闭，不保留 `localStorage` | 站点会在浏览器里存账号数据，不得留在磁盘 |
| D10 | 工具默认只监听 `127.0.0.1`；设置 `TOOL_TOKEN` 后，所有 `/api/*` 要求 `Authorization: Bearer <TOOL_TOKEN>` | 工具持有敏感数据 |
| D11 | 登录代理池 = sub2api 中名称以 `ws_` 开头且启用的代理，每批运行前现拉；拉不到或为空时整批失败，不退回默认出口 | 需求指定；避免用服务器真实出口登录 |
| D12 | 账号代理：同邮箱已有账号绑定了启用的代理则复用，否则按「导入配置」策略；已有账号更新凭据时不改代理 | 用户决定 |

## 4. 总体架构

```text
┌──────────── 浏览器（Vue 3 SPA） ────────────┐
│ 账号 · sub2api 账号 · 运行任务 · 守护 · 配置 │
└──────────────┬─────────────────────────────┘
               │ HTTP /api/*  +  SSE /api/jobs/:id/events
┌──────────────▼─────────────────────────────┐
│ Fastify 服务                                │
│  routes ── service ──┬─ AuthSiteClient      │──► Playwright ──► convert.yaoheqi.xyz
│  (薄层)   (业务编排)  ├─ Sub2apiClient       │──► fetch ──────► sub2api /api/v1/admin/*
│                      └─ Repository          │──► SQLite（加密字段）
└────────────────────────────────────────────┘
```

| 模块 | 职责 |
|---|---|
| `Repository` | 账号、任务、设置、守护数据的增删改查；加解密 |
| `AuthSiteClient`（`clients/auth-site-client.ts`） | 驱动转换站，返回每个邮箱的 `{email, status, accounts?, errorMessage?}`；选择器集中在文件顶部 `SITE` |
| `Sub2apiClient`（`clients/sub2api-client.ts`） | 调用 sub2api：`ping`、`importAccounts`、`listAccounts`、`findAccountsByEmail`、`listGroups`、`listProxies`、`listProxiesWithAuth`、`deleteAccounts`、`setProxy`、`refreshCredentials` |
| `ImportSettingsService` | 导入配置的校验、保存、按规则选账号代理 |
| `JobRunner` | 编排一次运行：分批 → 拉代理池 → 授权 → 导入 → 更新状态 → 推送事件 |
| `GuardService` | 守护，见第 16 章 |
| `parseAccountLines` | 解析 `邮箱----密码----MFA密钥` 文本，校验并去重 |

## 5. 数据模型

表 `accounts`：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | INTEGER PK | |
| `email` | TEXT UNIQUE | 小写后去重 |
| `password_enc` | BLOB | AES-256-GCM 密文 |
| `mfa_secret_enc` | BLOB | AES-256-GCM 密文 |
| `rt_enc` | BLOB NULL | 授权成功后暂存转换站导出的账号条目 JSON；导入成功后置 NULL（D5） |
| `status` | TEXT | 见下文状态机 |
| `error` | TEXT NULL | 最近一次失败的可展示原因，不含密码、令牌 |
| `attempts` | INTEGER | 授权次数 |
| `sub2api_account_ids` | TEXT NULL | 导入成功后该邮箱在 sub2api 的账号 ID，逗号分隔（每个工作空间一个） |
| `plan_type` | TEXT NULL | 套餐类型：`team`、`5xteam`、`10xteam`、`plus`、`pro100`、`pro200`、`pro500` |
| `price_cents` | INTEGER NULL | 购买价格，单位为分 |
| `expires_at` | TEXT NULL | 理论过期时间，ISO 8601（UTC），精确到小时（服务端把分钟与秒取整为 0） |
| `created_at` / `updated_at` | TEXT | RFC3339 |

表 `jobs`、`job_items`、`settings`、`guard_state`、`guard_events` 同首版。旧库（cpr 版）不兼容：2026-12-15 已清空。

账号状态机：

```text
pending ──► authorizing ──► authorized ──► importing ──► imported
               │                │              │
               ▼                ▼              ├─► import_failed / import_unknown
          auth_failed      （结果已暂存）      └─► free_only（只有 free 空间且已开启丢弃）
```

- `auth_failed`：转换站没有为该邮箱导出账号，或拉取 `ws_` 代理失败，或超时。可重试授权。
- `import_failed`：sub2api 拒绝，或本地读写失败。授权结果仍暂存，可只重试导入。
- `import_unknown`：导入请求结果未知，且 sub2api 中没有找到全部新账号。重试时已存在的工作空间走「更新」，不会重复新建。
- `free_only`：开启「丢弃 free 空间」后没有任何账号可导入。

## 6. 接口设计（工具自身）

响应格式：`{code, message, data}`。

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/health` | 返回版本、`sub2api` 连通性（调用 `GET /accounts?page_size=1`）、各状态计数、运行中任务 |
| `GET` | `/api/accounts` | 分页、按 `status` 和邮箱过滤；不返回密码、MFA 密钥、令牌 |
| `GET` | `/api/sub2api/accounts` | 分页列出 sub2api 的 openai oauth 账号；邮箱对得上本地账号的行带 `localAccountId`、`localStatus`；每行带 `usage`（5h、周限使用率快照，取自账号 `extra.codex_5h_used_percent` / `codex_7d_used_percent` 及对应 `reset_at`，没有时为 null） |
| `POST` | `/api/sub2api/accounts/delete` | 体 `{ids, localIds?}`，ids 为 1–500 个 sub2api 账号 ID（数字字符串）；返回 `{deleted, localRemoved}`。`localIds` 非空时，sub2api 删除成功后同步删除这些本地账号；sub2api 删除失败返回 502，本地不删。任务运行中返回 409 |
| `GET` | `/api/sub2api/options` | 返回 `{groups, proxies}`（只读） |
| `GET/PUT` | `/api/settings` | 导入配置，字段见 7.2 |
| `POST` | `/api/accounts/import-text` | 体 `{text, plan?}`，`plan` 为 `{planType?, price?, expiresAt?}`（`price` 单位为元，最多两位小数；`expiresAt` 为 ISO 8601），本批新增账号共用；`plan` 不合法返回 400；返回 `{added, addedIds, skipped}` |
| `DELETE` | `/api/accounts/:id` | 删除本地账号 |
| `PATCH` | `/api/accounts/plan` | 体 `{ids, plan}`，ids 为 1–500 个本地账号 ID；`plan` 为 `{planType?, price?, expiresAt?}`，键存在才修改，值为 `null` 表示清空，`expiresAt` 取整到小时；返回 `{updated}` |
| `POST` | `/api/accounts/delete` | 体 `{ids, deleteRemote?}`，ids 为 1–500 个本地账号 ID；返回 `{removed, sub2apiRemoved}`。`deleteRemote` 为 true 时先删除 sub2api 中同邮箱的全部账号，再删本地；sub2api 删除失败返回 502，本地不删。ids 里有属于运行中任务的账号时返回 409 |
| `POST` | `/api/jobs` | 体 `{accountIds?, statuses?}`；返回 `{jobId}` |
| `GET` | `/api/jobs/latest`、`/api/jobs/:id` | 任务摘要与逐账号结果 |
| `GET` | `/api/jobs/:id/events` | SSE，推送 `snapshot`、`item`、`log`、`done` |
| `POST` | `/api/jobs/:id/stop` | 不再启动新批次；已开始的批次跑完 |
| `GET/PUT` | `/api/guard`、`POST /api/guard/check` | 守护，见第 16 章 |

同一时刻只允许一个运行中的任务。再次创建时返回 409。

## 7. 核心流程

### 7.1 授权一批账号（`AuthSiteClient`）

1. 启动 Chromium（`headless` 由 `HEADLESS` 控制，默认 `true`），新建上下文，注入 `fetch` 包装脚本（D6）。
2. 访问转换站，点击「协议登录」，等待 `#login-accounts` 可见。
3. 填入本批账号，每行 `邮箱----密码----MFA密钥`。登录模式保持默认「全部工作区 RT」。
4. 有代理池时，选中「自定义代理池」，把每个代理一行填入 `#login-proxy-pool`。
5. 点击 `#start-protocol-login`。
6. 通过复制的 SSE 流读取 `account_log`、`account_done`、`summary`；`summary` 到达即流水线结束。
7. 整批超时（默认 20 分钟）仍无 `summary`：不再等待，直接尝试导出。
8. 点击 `#export-login-personal`、`#export-login-business`（按钮可用时），读取下载的 JSON，按（邮箱，`chatgpt_account_id`）去重合并。
9. 每个邮箱有导出条目则为成功，否则失败，原因取 `account_done` / `summary` 的 `error`，没有则写「授权超时或转换站没有返回该账号的结果」。
10. 关闭上下文和浏览器。

遇到手机号 / 验证码步骤时，转换站不代提交，该账号以失败结束，原因原样记录。

#### 7.1.1 登录通道

导入配置的 `authProvider` 选择登录通道，每批授权前读取（`AuthSiteRouter`），切换后不需要重启：

| 通道 | 值 | 说明 |
|---|---|---|
| 转换站 | `convert` | 7.1 的流程。用 `ws_` 代理池，一个邮箱导出全部工作空间 |
| Session Studio | `session` | `https://session.ameng2027.xyz/`（`SESSION_SITE_URL`）的「失效重登」，见下 |

自动回退（2026-12-30）：通道是转换站时，报 Turnstile 失败的账号自动用 Session Studio 再授权一次（`AuthSiteRouter.fallbackOnTurnstile`）。其他失败不回退。两边都失败时，错误信息保留两边的原因。回退的账号同样只得到一个工作空间，其密码和 MFA 密钥会发给 Session Studio。

Session Studio（`SessionStudioClient`，2026-12-15 用一个真实账号实测）：

1. 点击「失效重登」，往 `#relogin-input` 填入每行 `邮箱----密码----MFA密钥`；多账号时把 `#relogin-concurrency` 设为 2；点击 `#start-relogin`，再点 `#confirm-relogin`。
2. 监听页面对 `POST /api/v1/relogin` 的响应（NDJSON：`progress`、`result`）。请求体带 `email`，`result.payload.credential` 存在为成功，否则读 `message`、`detail`、`stage` 作为失败原因。
3. 出现邮箱验证码或手机验证弹窗时，点取消，该账号记为失败。
4. 全部账号有结果后，选 `#relogin-export-format` 的 `sub2api`，点 `#download-relogin-results`，按邮箱取条目。
5. 补全站点导出缺少的 `client_id`（取访问令牌的 `client_id`，没有则用默认值）、`expires_at`（取访问令牌的 `exp`）、`organization_id`（取 id_token 里的默认组织），使条目与转换站导出一致。

与转换站的区别：不用代理池，出口是站点自己的 IP；一次登录只返回一个工作空间（实测 Business）；站点按名额排队，实测单个账号约 25–30 秒。

### 7.2 导入 sub2api（`JobRunner.importOne`）

导入配置（界面「导入配置」，存 SQLite `settings` 表）：

| 配置 | 作用 |
|---|---|
| `groupIds` | 新建账号加入的分组；空表示不加入。已有账号不改分组 |
| `concurrencyLimit` / `priority` | 覆盖新建账号的并发、优先级；`null` 沿用转换站导出的值 |
| `rateMultiplier` | 新建账号的计费倍率，默认 `0.2`；`null` 沿用转换站导出的值。导入请求里写入每个账号的 `rate_multiplier` |
| `proxyMode` + `proxyIds` | 新建账号的代理策略：`none` 不指定；`fixed` 固定一个；`rotate` 按顺序轮换（游标存库）；`least_used` 选启用且 `account_count` 最少的 |
| `reuseProxy`（默认开） | 同邮箱已有账号绑定了启用的代理时，新建账号沿用它，不推进轮换 |
| `cleanupFree`（默认关） | 导入前丢弃计划类型为 free 的账号条目；全部是 free 时记 `free_only`，不导入 |
| `registerCredentialOps`（默认开） | 导入或更新账号后，调用 `POST /api/v1/admin/account-ops/token-guard-v2/accounts`，把登录邮箱、密码、2FA 密钥登记到 sub2api 凭证运营（`credential_mode=password_totp`，开启巡检与自动重登）。同邮箱每个工作空间账号各登记一次；失败只写运行日志，不影响导入。sub2api 需先初始化凭据加密 |

保存配置前向 sub2api 核对分组和代理是否存在。

对一个邮箱的导入步骤：

1. 解析暂存的账号条目；按 `cleanupFree` 过滤。
2. 查 sub2api 同邮箱的现有账号（`search` + 按 `credentials.email` 精确过滤）。
3. 按 `chatgpt_account_id` 分成「更新」和「新建」两组。
4. 更新：对每个已有账号 `PUT /accounts/:id`（传新凭据，`status=active`），再 `clear-error`。分组与代理保持不变。
5. 新建：按 7.2 配置决定代理；`POST /accounts/data` 导入（附分组、并发、优先级）；导入后再查同邮箱账号，与导入前对比得到新账号 ID；有代理时 `bulk-update` 绑定。
6. 导入结果未知（网络错误）：重新查询；新账号全在则继续，否则记 `import_unknown`。
7. 读回该邮箱账号，对每个新建或更新的账号调用 `POST /accounts/:id/models/sync-upstream` 取上游支持的全部模型，再用 `bulk-update` 把 `credentials.model_mapping` 整体设为这些模型（每个模型映射到自身，其他凭据字段不变）。同步失败只记日志，不影响导入结果。
8. 记录对应工作空间的账号 ID，状态置 `imported`，清除暂存。

| 响应 | 动作 |
|---|---|
| `account_failed > 0` 或 HTTP 4xx | `import_failed`，记录 `message` |
| 网络错误 / 超时 | `import_unknown`，核对账号目录 |
| HTTP 5xx / 429 | 指数退避重试，最多 3 次；仍失败则 `import_failed` |

### 7.3 一次运行（`JobRunner`）

1. 选出目标账号。已暂存授权结果的账号（`authorized`、`import_failed`、`import_unknown`）只重试导入，不重复授权。
2. 其余账号按 D8 分批。每批：现拉 `ws_` 代理（D11）→ 执行 7.1 → 成功项暂存结果并置 `authorized` → 失败项置 `auth_failed`。
3. 每批授权结束后，立即串行导入该批账号（7.2）。
4. 每次状态变化推送一条 SSE 事件。
5. 全部批次结束后置任务 `finished`。

## 8. 配置（`.env`）

| 变量 | 必填 | 说明 |
|---|---|---|
| `sub2api_url` | 是 | sub2api 地址，例如 `https://4code.us` |
| `sub2api_adminkey` | 是 | sub2api 管理密钥 |
| `TOOL_SECRET` | 是 | 32 字节密钥（base64），用于加密 D4 |
| `TOOL_TOKEN` | 否 | 设置后启用 API 鉴权（D10） |
| `TOOL_HOST` | 否 | 默认 `127.0.0.1` |
| `TOOL_PORT` | 否 | 默认 `3210` |
| `AUTH_SITE_URL` | 否 | 转换站地址，默认 `https://convert.yaoheqi.xyz/` |
| `SESSION_SITE_URL` | 否 | Session Studio 地址，默认 `https://session.ameng2027.xyz/` |
| `BATCH_SIZE` | 否 | 默认 10 |
| `BATCH_TIMEOUT_MS` | 否 | 默认 20 分钟 |
| `HEADLESS` | 否 | 默认 `true` |

启动时缺少必填项，进程必须退出并给出明确提示。`.env` 必须加入 `.gitignore`。

## 9. 安全要求

1. 日志、SSE、API 响应不得包含密码、MFA 密钥、令牌、`sub2api_adminkey`、`ws_` 代理的用户名和密码。邮箱不属于机密，原样显示。
2. 失败信息先过滤再入库：站点错误中如含令牌形态字符串或已知机密，替换为 `***`。
3. `ws_` 代理的完整 URL（含密码）只在内存中拼接，传给浏览器页面；不写日志、不入库。
4. Playwright 的 trace、截图、视频默认关闭。
5. 测试夹具只用占位账号，不得使用真实账号。
6. Docker 镜像中不烧入 `.env`，用 `env_file` 或环境变量传入。
7. 不使用 sub2api 的账号导出接口（会返回凭据原文，且要求二次验证）。

## 10. 目录结构

```text
cpr-tool/
├── .env                  # 不入库
├── .env.example
├── docs/
├── package.json          # pnpm workspace
├── apps/
│   ├── server/           # Fastify + Playwright
│   │   └── src/
│   │       ├── main.ts, app.ts, config.ts
│   │       ├── routes/   # api.ts, guard.ts
│   │       ├── services/ # job-runner.ts, import-settings.ts, guard.ts, account-removal.ts
│   │       ├── clients/  # auth-site-client.ts, sub2api-client.ts
│   │       ├── db/       # repository.ts, crypto.ts
│   │       └── lib/      # parse-accounts.ts, mask.ts
│   └── web/              # Vue 3 + Vite + Naive UI
├── .claude/skills/sub2api-account-import/
├── Dockerfile
└── docker-compose.yml
```

每个源文件不超过 2000 行，每个方法不超过 200 行。

## 11. 前端页面

侧边栏多页面（路由即菜单）：

1. **本地账号**：粘贴导入、状态过滤、搜索、运行、重试、删除（可同步删除 sub2api）。
2. **sub2api 账号**：只读列出 sub2api 的 openai oauth 账号（`GET /api/sub2api/accounts`），显示套餐、工作空间、代理 ID、状态与错误原因归类；邮箱对得上本地账号的行有「重新导入」；显示 5h 与周限使用率（快照，重置时间已过时显示「已重置」）；删除时弹窗默认选中「同步删除本地账号」。
3. **运行任务**：开始/停止、逐账号进度、实时日志（SSE）。
4. **守护**：见第 16 章。
5. **导入配置**：分组、并发、优先级、代理策略、丢弃 free。

顶部显示 sub2api 连通状态与运行中任务。

## 12. 测试方案

| 层 | 内容 | 方式 |
|---|---|---|
| 单元 | `parseAccountLines`、加解密、机密清除 | Vitest |
| 单元 | `Sub2apiClient` 对各类响应的处理 | Vitest + mock `fetch` |
| 集成 | `AuthSiteClient` 对转换站页面与 SSE 的解析 | 本地桩站模拟页面元素、`protocol-login-pipeline` 与导出下载 |
| 集成 | `JobRunner`、守护、导入配置 | 桩转换站 + 桩 sub2api |
| 真实验证 | 用 1 个真实账号走完整链路 | 手工，由用户提供账号并确认（**未做**） |

## 13. 实施阶段

| 阶段 | 内容 | 状态 |
|---|---|---|
| P0 | 工程骨架、配置加载、SQLite、加解密 | 已完成（沿用） |
| P1 | `parseAccountLines` + 账号 CRUD | 已完成（沿用） |
| P2 | `Sub2apiClient`：连通、代理、分组、账号列表 | 已完成；对真实 sub2api 做过只读冒烟 |
| P3 | `AuthSiteClient`（转换站） | 已改写；只对桩站测试，未对真实站验证 |
| P4 | `JobRunner` + SSE | 已改写 |
| P5 | Vue 前端 | 已改写；类型检查与构建通过 |
| P6 | Docker、README | 配置已更新；镜像未重新构建验证 |

## 14. 风险与待验证项

| 编号 | 风险 / 待验证 | 应对 |
|---|---|---|
| R1 | 转换站页面结构、SSE 事件字段、导出格式只通过阅读前端代码得知，未用真实账号运行 | 先用 1 个真实账号验证；选择器与路径集中在 `auth-site-client.ts` 顶部 `SITE`，事件解析集中在 `onSse` / `toResult` |
| R2 | 转换站是第三方服务，改版会使工具失效；站点还有会话授权（`401`）等未知门槛 | 失败时给出明确错误；用 `HEADLESS=false` 排查 |
| R3 | 令牌轮换：导出的 RT 导入 sub2api 后，转换站里的旧副本失效 | D5：导入后立即删除暂存 |
| R4 | 站点可能要求手机号 / 验证码或触发风控 | 不代提交；失败原样展示 |
| R5 | sub2api `PUT /accounts/:id` 更新 `credentials` 的语义（替换或合并）未确认 | 工具传完整凭据，两种语义结果相同；真实验证时读回确认 |
| R6 | 转换站导出的账号条目是否都带 `credentials.chatgpt_account_id`；缺失时无法匹配已有账号，会重复新建 | 真实验证时检查；缺失则改用 `extra.workspace_id` 或名称匹配 |
| R7 | 账号、密码、MFA 密钥和 `ws_` 代理凭据会被发送到第三方转换站 | 需求本身决定；用户必须确认信任该站点 |
| R8 | sub2api `error_message` 是自由文本，归类为 `credential_invalid` 等原因靠关键词匹配，可能误判 | 守护默认干跑；先看干跑结果再开自动模式 |

## 15. 待用户确认

1. 转换站「协议登录」的驱动是否可以先用 1 个真实账号验证。
2. 导入配置里的分组默认不指定；是否需要默认选 `codex`（id 2）。
3. 守护的自动模式何时开启（建议先干跑观察）。

## 16. 守护（定期检查 sub2api，凭据失效时自动重新导入）

状态：已改写。默认关闭、默认干跑。真实自动重新导入尚未用真实账号验证。

### 16.1 触发条件

只看 sub2api 账号 `status=error`，再按 `error_message` 归类的 `errorReason`（`Sub2apiClient.classifyError`）分类：

| `errorReason` | 归类关键词（不区分大小写） | 动作 |
|---|---|---|
| `access_token_expired` | `token ... expired`、`access_token_expired` | 本地有该账号时自动重新导入（可在页面取消勾选） |
| `credential_invalid` | `revoked`、`invalidated`、`invalid_grant`、`refresh ... fail`、`401`、`unauthorized`、`credential` | 同上 |
| `credential_expired` | 当前不会由归类产生，保留在可选名单中 | 同上 |
| `account_banned`、`account_unverified` | `banned`、`suspended`、`deactivated`；`verif`、`phone` | 只告警，不重新导入。同一账号同一原因 24 小时内只记一次 |
| `other` / 空 | 其他 | 忽略 |

同邮箱的多个 error 账号（多个工作空间）合并为一个候选，重新导入时整个邮箱重新授权。

### 16.2 安全机制

- 同一账号最多自动尝试 3 次，间隔 30 分钟、2 小时、6 小时；第 4 次检查时标记「已放弃」，等人处理。邮箱下全部账号在 sub2api 恢复非 error 后清除计数。
- 每轮最多 3 个、每日最多 20 次（均可配置）。
- 连续 3 次自动任务全部失败，记录 `repeated_failure` 事件并发飞书通知（6 小时内最多一次），守护保持开启。
- 已有任务运行时本轮跳过。
- 不再要求「固定工作空间」：导入按（邮箱，工作空间）更新，不会产生重复账号。

### 16.3 数据与接口

- 表：`guard_state`（每账号尝试次数、冷却、是否放弃）、`guard_events`（最近 500 条事件）。
- 设置存 `settings` 表键 `guard`。
- `GET /api/guard`（设置、状态、事件）、`PUT /api/guard`、`POST /api/guard/check`（立即检查一轮；自动模式下会真实触发）。
- 最近一次检查的摘要存 `settings` 表键 `guardLast`，重启后页面仍显示。事件 `check` 只在服务启动后的第一次检查、或 error 数量与上一轮不同时记录。
- 定时器：服务启动后每分钟检查是否到点，修改间隔和开关无需重启。
- 页面：「守护」标签页；「sub2api 账号」的状态列显示 `errorReason` 中文说明。

### 16.4 安全拦截监测

上游账号短时间内集中返回 `Potentially unintended activity` 时告警并暂停调度。实现见 `services/safety-watch.ts`，与 16.1–16.3 的凭据守护相互独立。

- 固定每分钟检查一次，读 `GET /ops/errors`，按账号统计时间窗内的拦截次数。默认 5 分钟内 5 次。默认关闭，开启后默认自动暂停。
- 暂停用 `POST /accounts/:id/schedulable`。出错分组里没有其他可调度账号时只告警，同一账号 30 分钟内最多通知一次。
- 不自动恢复调度。暂停之前的报错不再统计。
- 设置存 `settings` 表键 `safetyWatch`，账号处理记录存 `safetyWatchState`。事件类型 `safety_pause`、`safety_alert`、`safety_error` 写入 `guard_events`。
- 接口：`PUT /api/guard/safety`；`GET /api/guard` 返回 `safety` 字段。

## 17. 缺号报警（`services/restock-alert.ts`，2026-12-30）

范围：自动补货启用、非「仅模拟」、且规则已启用的分组。强制补货不计时。

计时：第一次发现缺号（库存低于触发门槛）或第一次查询失败时开始；原因变化不清零；补足后清零。时间阈值按当前原因取值，因此缺号已超过 15 分钟后新下的订单会立即触发报警。状态存 `settings` 表的 `restock-alerts`，重启后继续计时。

| 原因 | 阈值 |
|---|---|
| 未结订单占住分组 | 15 分钟 |
| 今日预算不够 | 10 分钟 |
| 配置问题（飞书或联系方式缺失、质量计划不可用、分组不可用、联系方式不符合商品要求） | 10 分钟 |
| 没有合格商品 | 30 分钟 |
| 监控或店铺查询失败 | 30 分钟 |

接收人同付款链接（`RESTOCK_FEISHU_*`），夜间照常发送。未解决时每 2 小时提醒一次；发过报警的分组补足后发一条恢复通知。发送失败下一轮重发。不覆盖 cpr 服务停止和自动补货关闭两种情况。

## 18. 自动售后的降智判定（2026-12-30）

检测记录算降智，需同时满足：回答判定 `answer_mismatch`；该轮 `quality_action` 是 `groups_removed`、`scheduling_disabled`、`models_isolated` 或 `already_quarantined`。一轮多个回答里少数答错、整轮 `passed`（账号状态未变）时不提交售后。`inconclusive` 和 `failure_counted`（未达确认轮数）同样不提交。下单后的即时检测（`checkQuality`）不受影响。
