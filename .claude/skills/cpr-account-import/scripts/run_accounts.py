#!/usr/bin/env python3
"""把账号文本导入 cpr-tool、启动一次运行并等待结束，输出脱敏的结果摘要。

用法：
  printf '%s\n' '邮箱----密码----MFA密钥' | python3 run_accounts.py          # 导入新账号并运行
  python3 run_accounts.py --no-import                                      # 只运行库中待处理账号
  python3 run_accounts.py --status                                         # 只看账号状态统计

环境变量：
  CPR_TOOL_URL    默认 http://127.0.0.1:3210（不要用 localhost，本机可能解析到别的服务）
  TOOL_TOKEN      工具启用了 TOOL_TOKEN 时必填
账号文本从 stdin 读取，不经过命令行参数，避免密码出现在进程列表和 shell 历史中。

@author wangzhong
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request

BASE = os.environ.get("CPR_TOOL_URL", "http://127.0.0.1:3210").rstrip("/")
TOKEN = os.environ.get("TOOL_TOKEN", "")


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("content-type", "application/json")
    if TOKEN:
        req.add_header("authorization", f"Bearer {TOKEN}")
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return json.load(res)["data"]
    except urllib.error.HTTPError as e:
        try:
            msg = json.load(e).get("message", "")
        except Exception:
            msg = ""
        sys.exit(f"请求 {method} {path} 失败：HTTP {e.code} {msg}")
    except urllib.error.URLError as e:
        sys.exit(f"无法连接 cpr-tool（{BASE}）：{e.reason}。先在项目根目录执行 `pnpm start`。")


def mask(email):
    return f"{email[:1]}***{email[email.index('@'):]}" if "@" in email else "***"


def show_status():
    h = call("GET", "/api/health")
    print(f"cpr 连通：{'是' if h['cpr']['ok'] else '否（' + h['cpr']['message'] + '）'}")
    print("账号状态统计：", json.dumps(h["counts"], ensure_ascii=False))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--no-import", action="store_true", help="不读 stdin，只运行库中待处理账号")
    ap.add_argument("--status", action="store_true", help="只显示状态统计")
    ap.add_argument("--retry-count", type=int, default=0, help="授权站失败自动重试次数 0–3")
    ap.add_argument("--timeout", type=int, default=1500, help="最长等待秒数，默认 1500")
    args = ap.parse_args()

    if args.status:
        return show_status()

    h = call("GET", "/api/health")
    if not h["cpr"]["ok"]:
        sys.exit(f"cpr 不可用：{h['cpr']['message']}。检查 .env 的 cpr_url 和 cpr_adminkey。")

    if not args.no_import:
        text = sys.stdin.read()
        if not text.strip():
            sys.exit("stdin 没有账号文本。格式：邮箱----密码----MFA密钥，每行一条。")
        r = call("POST", "/api/accounts/import-text", {"text": text})
        print(f"新增 {r['added']} 个账号，跳过 {len(r['skipped'])} 行")
        for s in r["skipped"]:
            print(f"  - {'第 %d 行：' % s['line'] if s['line'] else ''}{s['reason']}")

    job = call("POST", "/api/jobs", {"retryCount": args.retry_count})["jobId"]
    print(f"任务 #{job} 已启动（授权站处理账号通常需要数分钟）")

    deadline = time.time() + args.timeout
    while time.time() < deadline:
        j = call("GET", f"/api/jobs/{job}")
        if j["status"] != "running":
            break
        time.sleep(10)
    else:
        sys.exit(f"等待超时。任务 #{job} 仍在后台运行，稍后用 --status 查看。")

    print(f"任务 #{job} {j['status']}：")
    for it in j["items"]:
        msg = f" — {it['message']}" if it["message"] else ""
        print(f"  {mask(it['email'])}: {it['status']}{msg}")
    failed = [i for i in j["items"] if i["status"] != "imported"]
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
