# cpr-tool

批量管理 OpenAI 账号：用 Playwright 驱动转换站（`https://convert.yaoheqi.xyz/`）的「协议登录」取得每个账号各工作空间的 RT，再导入 sub2api。
登录用的代理池取自 sub2api 中名称以 `ws_` 开头的启用代理。
前后端一体化：一个 Node 进程同时提供 `/api/*` 和 Vue 前端页面。

- 需求：[docs/requirements.md](docs/requirements.md)
- 技术方案：[docs/tech-spec.md](docs/tech-spec.md)

> 注意：转换站的页面驱动（`apps/server/src/clients/auth-site-client.ts`）只对桩站测试过，**未用真实账号验证**。页面选择器集中在该文件顶部的 `SITE` 常量，站点改版时只改那里。

## 快速开始

```bash
pnpm install
pnpm --filter @cpr-tool/server exec playwright install chromium   # 首次
cp .env.example .env                                              # 然后填写
pnpm build                                                        # 构建前端到 apps/server/public
pnpm start                                                        # http://127.0.0.1:3210
```

`.env` 必填项：

| 变量 | 说明 |
|---|---|
| `sub2api_url` | sub2api 服务地址，例如 `https://4code.us` |
| `sub2api_adminkey` | sub2api 管理密钥（Admin API Key） |
| `TOOL_SECRET` | 加密密钥，`openssl rand -base64 32` |

可选项见 [.env.example](.env.example)。`AUTH_SITE_URL` 默认 `https://convert.yaoheqi.xyz/`。

## 使用

1. 在页面「导入账号」粘贴账号，每行 `邮箱----密码----MFA密钥`。
2. 点「开始运行」。运行前，工具先查 sub2api：同邮箱已有账号且全部状态正常（`active`）时，不授权、不覆盖，本地只记为「已导入」，任务日志写明原因；无法查询 sub2api 时，该账号不授权，记为「导入失败」。其余账号按批（默认 10 个）提交到转换站。每批运行前，工具从 sub2api 现拉 `ws_` 开头的启用代理，作为转换站的「自定义代理池」。拉不到代理时整批授权失败，不会退回默认出口。
3. 转换站为每个邮箱导出各工作空间（个人、Team）的账号。工具立即把它们导入 sub2api：
   - sub2api 里已有同邮箱、同工作空间的账号：只更新凭据，保留原分组和代理。
   - 没有：新建账号。同邮箱已有账号绑定了启用的代理时，新账号沿用它；否则按「导入配置」的代理策略选。
4. 账号表显示每个账号的状态。失败的账号可以点「重试」。

「sub2api 账号」标签页列出 sub2api 中的 openai oauth 账号（同邮箱每个工作空间一条）。邮箱能对上本地账号的行有「重新导入」按钮，用于对该账号重新授权并更新 sub2api（例如凭据失效）。

「导入配置」可设置：

- 登录通道：「转换站」（默认，用 `ws_` 代理登录，一个邮箱导出全部工作空间）或「Session Studio」（`SESSION_SITE_URL`，用站点自己的出口，不使用代理池，一次登录只得到一个工作空间，需要邮箱验证码或手机验证的账号会失败）。每批账号授权前读取，切换后不用重启。
- 新账号加入哪些分组（默认不加入任何分组）。
- 新账号的并发上限、优先级、账号计费倍率（默认 0.2；留空沿用转换站导出的值）。
- 每次导入后，账号的模型白名单都会同步为上游支持的全部模型（等同 sub2api 后台的「同步上游支持的模型」）。同步失败时只记日志，账号照常导入。
- 出口代理策略（不指定 / 固定 / 轮换 / 最少使用），以及「同邮箱已有账号绑定了代理时复用它」（默认开启）。
- 「导入时丢弃 free 空间的账号」（默认关闭）：开启后，计划类型为 free 的账号不导入；一个邮箱只有 free 空间时不导入任何账号，本地状态记为 `仅 free，未导入`。不会删除 sub2api 中已有的账号。

本地账号可勾选后「删除选中」，也可逐行删除。删除前的确认条里可勾选「同步删除 sub2api 中这些邮箱的账号」：会删除 sub2api 中同邮箱的全部账号（含各工作空间），不可恢复。sub2api 删除失败时本地账号不删除。

账号状态：`待授权 → 授权中 → 已授权 → 导入中 → 已导入`；失败为 `授权失败`、`导入失败`、`导入结果未知`；`仅 free，未导入` 见上。

## 守护

「守护」标签页：定期检查 sub2api，账号 `error`（访问令牌过期、凭据过期、凭据无效，由 `error_message` 归类）且本地有账号时自动重新导入。默认关闭、默认干跑。同邮箱多个工作空间账号合并为一个候选。详见 `docs/tech-spec.md` 第 16 章。

## Claude Code skill

`.claude/skills/sub2api-account-import/` 把本流程封装为项目 skill：在本项目里粘贴 `邮箱----密码----MFA密钥` 账号并说「导入到 sub2api」，Claude 会按 skill 调用上面的服务完成授权与导入。

## 开发

```bash
pnpm dev:server    # 后端（tsx watch）
pnpm dev:web       # 前端（Vite，代理 /api 到 3210）
pnpm test          # 单元 + 集成测试（含真实 Chromium 对授权站桩）
pnpm typecheck
```

## Docker

```bash
docker compose up -d --build
```

数据保存在命名卷 `cpr-tool-data`。镜像不包含 `.env`，由 `env_file` 传入。

## 安全说明

- 账号密码、MFA 密钥用 AES-256-GCM 加密入库；转换站导出的账号条目（含令牌）暂存时同样加密，导入 sub2api 成功后立即删除。
- 日志、API、SSE 不输出密码、MFA 密钥、令牌、`sub2api_adminkey`、`ws_` 代理的用户名和密码。
- 默认只监听 `127.0.0.1`。对外暴露前必须设置 `TOOL_TOKEN`。
- 账号信息会发送到第三方转换站（需求本身决定），请确认信任该站点。
