---
name: sub2api-account-import
description: 把「邮箱----密码----MFA密钥」格式的 OpenAI 账号批量授权、取得 RT，并导入 sub2api。当用户粘贴这种三段式账号、说"导入账号到 sub2api"、"给 sub2api 加号"、"授权这批账号"、"取 RT"、"账号导入失败了重试"、"看下账号导入状态"、"cpr-tool"、"convert.yaoheqi.xyz 协议登录"时，必须使用本 skill，即使用户没有提到 cpr-tool 或 RT 这几个词。也用于排查某个账号为什么没导入成功。
---

# sub2api 账号导入

本项目（cpr-tool）把账号变成 sub2api 里可用的 OpenAI 账号：

```text
邮箱----密码----MFA密钥 → Playwright 驱动转换站「协议登录」（代理池 = sub2api 的 ws_ 代理）
                       → 取每个工作空间的 sub2api-data 账号条目 → 导入 sub2api → 记录状态
```

整个流程已经由项目里的服务完成。你的工作是：确认服务在跑，把账号交给它，等结果，向用户如实汇报。不要自己写 Playwright 脚本去操作转换站，也不要自己拼 sub2api 请求——服务已处理了分批、代理池、已有账号更新、"结果未知"核对和令牌清理，绕开它容易重复导入或泄露令牌。

## 先理解四个事实

- **maf 就是 MFA（TOTP）密钥**。用户说的"账号、密码、maf"对应账号文本的三段。
- **一个邮箱可能对应多个 sub2api 账号**：转换站会为每个工作空间（个人、Team）各导出一条。同邮箱同工作空间在 sub2api 已有账号时，服务只更新其凭据，保留原分组和代理；否则新建。
- **登录代理池来自 sub2api**：每批运行前，服务现拉 sub2api 中名称以 `ws_` 开头且启用的代理。拉不到、或一个都没有时，整批授权失败，不会退回默认出口。
- **账号信息会发到第三方转换站**（`https://convert.yaoheqi.xyz/`），这是需求本身决定的。用户亲自给出账号并要求导入，就视为同意；不要把账号发给用户没提到的其他地方。

## 操作步骤

所有命令在项目根目录执行。

### 1. 确认服务在运行

```bash
python3 .claude/skills/sub2api-account-import/scripts/run_accounts.py --status
```

- 输出「sub2api 连通：是」即可继续。
- 报"无法连接 cpr-tool"：启动服务。若 `apps/server/public` 不存在，先 `pnpm build`；然后 `pnpm start`（后台运行，用 `run_in_background`）。默认地址 `http://127.0.0.1:3210`。
- 「sub2api 连通：否」：让用户检查 `.env` 的 `sub2api_url`、`sub2api_adminkey`。不要打印这两个值。
- 报 401：服务设置了 `TOOL_TOKEN`，给脚本设环境变量 `TOOL_TOKEN`（值在 `.env`，不要回显）。
- 地址用 `127.0.0.1`，不要用 `localhost`：本机的 `localhost` 可能解析到 IPv6 上别的服务。

### 2. 导入账号并运行

账号从 **stdin** 传入，不要放进命令行参数、文件名或文档，因为密码会出现在进程列表、shell 历史和日志里。

```bash
python3 .claude/skills/sub2api-account-import/scripts/run_accounts.py <<'EOF'
user1@example.com----password1----MFASECRET1
user2@example.com----password2----MFASECRET2
EOF
```

脚本会：导入文本（重复邮箱和格式错误的行会被跳过并说明原因）→ 启动任务 → 每 10 秒轮询 → 输出逐账号结果。转换站处理一个账号通常要几十秒到几分钟，所以长时间运行时请用 `run_in_background`，完成后再汇报，不要反复轮询。

常用选项：

| 选项 | 作用 |
|---|---|
| `--no-import` | 不读 stdin，只运行库里待处理或可重试的账号 |
| `--status` | 只看状态统计 |

导入时的分组、并发、优先级和账号代理由服务里的「导入配置」决定（`GET/PUT /api/settings`，选项来自 `GET /api/sub2api/options`）。默认不指定分组和代理。用户说"导入到 XX 分组"或"用某某代理"时，先读选项拿到 ID，再用 `PUT /api/settings` 保存，然后才运行；保存后配置会一直生效，运行完要告诉用户当前配置是什么。

代理规则：同邮箱在 sub2api 已有账号并绑定了启用的代理时，新建的账号沿用它；否则按配置的代理策略选。

### 3. 汇报结果

逐账号说明最终状态。状态含义和下一步：

| 状态 | 含义 | 怎么办 |
|---|---|---|
| `imported` | 已授权并导入 sub2api | 完成 |
| `free_only` | 开了「导入时丢弃 free 空间」，且该邮箱只有 free 空间，没有导入 | 如实告诉用户；需要时让用户关闭该选项 |
| `auth_failed` | 转换站没拿到 RT，或拉取 `ws_` 代理失败 | 读原因：密码错需用户提供正确密码；MFA 类错误是密钥错；`ws_` 代理问题让用户检查 sub2api 代理；超时或站点错误可以再运行一次 |
| `import_failed` | sub2api 明确拒绝（4xx / account_failed） | 授权结果仍暂存，读 message；修好原因后 `--no-import` 重跑只会重试导入，不会重新授权 |
| `import_unknown` | sub2api 返回"结果未知"或网络断开，且目录里没找到全部新账号 | 直接 `--no-import` 重跑；已存在的工作空间只会更新凭据，不会重复新建 |
| `pending` / `authorizing` / `importing` | 还没跑完 | 等待；若服务重启过，它们会被自动修复 |

用户想确认账号真的进了 sub2api 时，用只读接口核对（不要导出或修改）：

```bash
set -a; . ./.env; set +a
curl -s -H "x-api-key: $sub2api_adminkey" "$sub2api_url/api/v1/admin/accounts?platform=openai&search=<邮箱>&page_size=5"
```

汇报时看 `status`（应为 `active`）、`credentials_status.has_refresh_token`（应为 `true`）和 `proxy_id`，不要贴出完整响应。

## 红线

- 不在回复、文档、日志、commit 里写出真实密码、MFA 密钥、RT、`sub2api_adminkey`、`ws_` 代理的用户名和密码。邮箱不属于机密，按原样显示（用户明确要求不做 `*` 脱敏）。
- 不对 sub2api 做导出（会泄露凭据）、直接修改类操作；本流程只需要"导入"和"只读查询"。删除只在用户明确要求、且通过页面「同步删除」完成。
- 测试夹具和示例只用占位账号（如 `user@example.com`）。占位账号也别提交到真实转换站——它会被当成真实请求处理。
- 一次只允许一个任务运行；服务返回 409 说明上一个还没结束，等它结束即可。

## 出问题时

- **转换站改版**（选择器或事件格式失效，账号报"授权超时或转换站没有返回该账号的结果"）：站点相关的选择器和接口路径集中在 `apps/server/src/clients/auth-site-client.ts` 顶部的 `SITE` 常量，只改那里。排查时用 `HEADLESS=false` 启动服务观察页面。该驱动没有用真实账号验证过。
- **某账号要求手机号 / 验证码**：转换站不代提交，会以失败结束，如实告诉用户。
- **解密失败 / 启动报 `TOOL_SECRET`**：`.env` 的 `TOOL_SECRET` 丢失或被改，库里的账号密码无法解密，需要用户重新导入账号。
- 更多设计细节见 `docs/tech-spec.md`。
