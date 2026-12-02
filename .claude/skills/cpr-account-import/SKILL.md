---
name: cpr-account-import
description: 把「邮箱----密码----MFA密钥」格式的 OpenAI 账号批量授权、取得 RT，并导入 cpr（codex-proxy-rs）。当用户粘贴这种三段式账号、说"导入账号到 cpr"、"给 cpr 加号"、"授权这批账号"、"取 RT"、"账号导入失败了重试"、"看下账号导入状态"、"cpr-tool"、"ooo.20240125.xyz 授权"时，必须使用本 skill，即使用户没有提到 cpr-tool 或 RT 这几个词。也用于排查某个账号为什么没导入成功。
---

# cpr 账号导入

本项目（cpr-tool）把账号变成 cpr 里可用的 OpenAI 账号：

```text
邮箱----密码----MFA密钥 → Playwright 在授权站取 RT → 调用 cpr 导入接口 → 记录状态
```

整个流程已经由项目里的服务完成。你的工作是：确认服务在跑，把账号交给它，等结果，向用户如实汇报。不要自己写 Playwright 脚本去操作授权站，也不要自己拼 cpr 请求——服务已处理了分批、重试、"结果未知"核对和 RT 清理，绕开它容易重复导入或泄露 RT。

## 先理解三个事实

- **maf 就是 MFA（TOTP）密钥**。用户说的"账号、密码、maf"对应账号文本的三段。
- **RT 会轮换**。cpr 导入 RT 时会向 OpenAI 换取新令牌，旧 RT 随即失效。所以服务在导入成功后立即删除库里的 RT；永远不要复用、记录或展示某个 RT。
- **账号信息会发到第三方授权站**（`https://ooo.20240125.xyz/`），这是需求本身决定的。用户亲自给出账号并要求导入，就视为同意；不要把账号发给用户没提到的其他地方。

## 操作步骤

所有命令在项目根目录执行。

### 1. 确认服务在运行

```bash
python3 .claude/skills/cpr-account-import/scripts/run_accounts.py --status
```

- 输出「cpr 连通：是」即可继续。
- 报"无法连接 cpr-tool"：启动服务。若 `apps/server/public` 不存在，先 `pnpm build`；然后 `pnpm start`（后台运行，用 `run_in_background`）。默认地址 `http://127.0.0.1:3210`。
- 「cpr 连通：否」：让用户检查 `.env` 的 `cpr_url`、`cpr_adminkey`。不要打印这两个值。
- 报 401：服务设置了 `TOOL_TOKEN`，给脚本设环境变量 `TOOL_TOKEN`（值在 `.env`，不要回显）。
- 地址用 `127.0.0.1`，不要用 `localhost`：本机的 `localhost` 可能解析到 IPv6 上别的服务。

### 2. 导入账号并运行

账号从 **stdin** 传入，不要放进命令行参数、文件名或文档，因为密码会出现在进程列表、shell 历史和日志里。

```bash
python3 .claude/skills/cpr-account-import/scripts/run_accounts.py <<'EOF'
user1@example.com----password1----MFASECRET1
user2@example.com----password2----MFASECRET2
EOF
```

脚本会：导入文本（重复邮箱和格式错误的行会被跳过并说明原因）→ 启动任务 → 每 10 秒轮询 → 输出逐账号结果。授权站处理一个账号通常要几十秒到几分钟，所以长时间运行时请用 `run_in_background`，完成后再汇报，不要反复轮询。

常用选项：

| 选项 | 作用 |
|---|---|
| `--no-import` | 不读 stdin，只运行库里待处理或可重试的账号 |
| `--retry-count N` | 授权站失败自动重试 0–3 次 |
| `--status` | 只看状态统计 |

导入时的分组和出口代理由服务里的「导入配置」决定（`GET/PUT /api/settings`，选项来自 `GET /api/cpr/options`）。默认不指定，新账号未分组。用户说"导入到 XX 分组"或"用某某代理"时，先读选项拿到 ID，再用 `PUT /api/settings` 保存，然后才运行；保存后配置会一直生效，运行完要告诉用户当前配置是什么。

### 3. 汇报结果

逐账号说明最终状态。状态含义和下一步：

| 状态 | 含义 | 怎么办 |
|---|---|---|
| `imported` | 已授权并导入 cpr | 完成 |
| `auth_failed` | 授权站没拿到 RT | 读原因：`invalid_username_or_password` 是密码错，需用户提供正确密码；MFA 类错误是密钥错；超时或站点错误可以再运行一次 |
| `import_failed` | cpr 明确拒绝（4xx） | RT 仍暂存，读 message；修好原因后 `--no-import` 重跑只会重试导入，不会重新授权 |
| `import_unknown` | cpr 返回"结果未知"或网络断开，且 cpr 目录里没找到该账号 | 直接 `--no-import` 重跑；服务会先核对 cpr 目录，已存在就不重复导入 |
| `pending` / `authorizing` / `importing` | 还没跑完 | 等待；若服务重启过，它们会被自动修复 |

用户想确认账号真的进了 cpr 时，用只读接口核对（不要导出或修改）：

```bash
set -a; . ./.env; set +a
curl -s -H "x-api-key: $cpr_adminkey" "$cpr_url/api/admin/accounts?search=<邮箱>&pageSize=5"
```

汇报时看 `status`（应为 `normal`）和 `hasRefreshToken`（应为 `true`），不要贴出完整响应。

## 红线

- 不在回复、文档、日志、commit 里写出真实密码、MFA 密钥、RT、`cpr_adminkey`。邮箱不属于机密，按原样显示（用户明确要求不做 `*` 脱敏）。
- 不对 cpr 做删除、导出、修改类操作；本流程只需要"导入"和"只读查询"。
- 测试夹具和示例只用占位账号（如 `user@example.com`）。占位账号也别提交到真实授权站——它会被当成真实请求处理。
- 一次只允许一个任务运行；服务返回 409 说明上一个还没结束，等它结束即可。

## 出问题时

- **授权站改版**（选择器或字段失效，全部账号都报"站点没有返回该账号的任务"）：站点相关的选择器和字段名集中在 `apps/server/src/clients/auth-site-client.ts` 顶部的 `SITE` 常量，只改那里。排查时用 `HEADLESS=false` 启动服务观察页面。
- **某账号要求手机号 / 短信 CDK**：第一版不支持，授权站会以失败结束，如实告诉用户。
- **解密失败 / 启动报 `TOOL_SECRET`**：`.env` 的 `TOOL_SECRET` 丢失或被改，库里的账号密码无法解密，需要用户重新导入账号。
- 更多设计细节见 `docs/tech-spec.md`，接口与状态机在第 5、6 节。
