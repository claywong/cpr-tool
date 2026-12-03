# cpr-tool

批量管理 OpenAI 账号：用 Playwright 在授权站取得每个账号的 RT，再导入 cpr（codex-proxy-rs）。
前后端一体化：一个 Node 进程同时提供 `/api/*` 和 Vue 前端页面。

- 需求：[docs/requirements.md](docs/requirements.md)
- 技术方案：[docs/tech-spec.md](docs/tech-spec.md)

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
| `cpr_url` | cpr 服务地址 |
| `cpr_adminkey` | cpr 管理密钥 |
| `TOOL_SECRET` | 加密密钥，`openssl rand -base64 32` |

可选项见 [.env.example](.env.example)。

## 使用

1. 在页面「导入账号」粘贴账号，每行 `邮箱----密码----MFA密钥`。
2. 点「开始运行」。工具按批（默认 10 个）提交到授权站，取到 RT 后立即导入 cpr。
3. 账号表显示每个账号的状态。失败的账号可以点「重试」。

「cpr 中的全部账号」标签页里，邮箱能对上本地账号的行有「导入」按钮，用于对该账号重新授权并更新 cpr（例如 cpr 里该账号 RT 失效）。

「导入配置」里的「账号在 cpr 里已有出口代理时，复用它」（默认开启）：导入前按邮箱在 cpr 查已有账号（含旧的 free 账号），已绑定且仍启用的代理直接使用，不再按代理策略选，也不推进轮换；代理已停用或不存在时按策略选。

「导入配置」可设置导入到哪些分组（及权重、并发、启用）和出口代理策略（不指定 / 固定 / 轮换 / 最少使用）。默认不指定任何分组和代理。

本地账号可勾选后「删除选中」，也可逐行删除。删除前的确认条里可勾选「同步删除 cpr 中这些邮箱的账号」：会删除 cpr 中同邮箱的全部账号（含各工作空间），不可恢复。cpr 删除失败时本地账号不删除。

账号状态：`待授权 → 授权中 → 已授权 → 导入中 → 已导入`；失败为 `授权失败`、`导入失败`、`导入结果未知`。

「导入配置」里的「导入后自动清理 free 账号」（默认关闭）：导入成功后读取 cpr 中同邮箱的账号。新账号是 free 时，从 cpr 删除它，本地状态记为 `仅 free，未导入`；新账号不是 free 时，删除同邮箱的 free 账号。无法确定新账号是哪一条时不删除；不清理历史数据。删除不可恢复。

## 守护

「守护」标签页：定期检查 cpr，账号 `error`（访问令牌过期、凭据过期、凭据无效）且本地有账号时自动重新导入。默认关闭、默认干跑；自动模式要求先开启「导入配置」里的「固定工作空间」。详见 `docs/tech-spec.md` 第 16 章。

## Claude Code skill

`.claude/skills/cpr-account-import/` 把本流程封装为项目 skill：在本项目里粘贴 `邮箱----密码----MFA密钥` 账号并说「导入到 cpr」，Claude 会按 skill 调用上面的服务完成授权与导入。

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

- 账号密码、MFA 密钥用 AES-256-GCM 加密入库；RT 在导入 cpr 成功后立即删除。
- 日志、API、SSE 不输出密码、MFA 密钥、RT。
- 默认只监听 `127.0.0.1`。对外暴露前必须设置 `TOOL_TOKEN`。
- 账号信息会发送到第三方授权站（需求本身决定），请确认信任该站点。
