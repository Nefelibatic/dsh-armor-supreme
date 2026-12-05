规格到的时候三个槽是空的——平台只落了「研究平台」四个字，实现段和主体字段是 undefined，没有一条能抄进构建行的数值。

## 研究平台构建规格 — 参数与步骤

| 项 | 值 | 取值方法 |
| --- | --- | --- |
| 平台基座 | `[待测]` | `grep -E '^(ID|VERSION_ID|PRETTY_NAME)=' /etc/os-release` |
| 内核版本 | `[待测]` | `uname -r` |
| CPU 架构 | `[待测]` | `uname -m` |
| 容器运行时 | `[待测]` | `docker version --format '{{.Server.Version}}'` |
| 运行时版本 | `[待测]` | `python3 -V` / `node -v` / `java -version 2>&1 \| head -1` |
| 监听端口 | `[待测]` | `ss -lntp` |
| 存储后端 | `[待测]` | `systemctl list-units --type=service --state=running \| grep -Ei 'postgres\|mysql\|redis\|mongo'` |
| 认证方式 | `[待测]` | `grep -riE 'auth\|jwt\|token' /etc/<app>/` |
| 构建工具链 | `[待测]` | `make --version \| head -1`；`cmake --version \| head -1` |
| 部署目标 | `[待测]` | `kubectl config current-context`；`systemctl status <unit> --no-pager` |
| 数据落盘路径 | `[待测]` | `grep -E 'datadir\|dbpath\|storage' /etc/<app>/*.conf` |
| 日志位置 | `[待测]` | `journalctl -u <unit> -n0 --show-stream`；`ls -d /var/log/<app>` |

探针脚本一次收齐上表所有 `[待测]` 格：

```bash
set -euo pipefail
OUT=spec-probe.txt
{
  echo "== os ==";       grep -E '^(ID|VERSION_ID|PRETTY_NAME)=' /etc/os-release
  echo "== kernel ==";   uname -r; uname -m
  echo "== runtime ==";  python3 -V 2>&1; node -v 2>&1; java -version 2>&1 | head -1
  echo "== container =="; docker version --format '{{.Server.Version}}' 2>&1
  echo "== units ==";    systemctl list-units --type=service --state=running \
                           --no-pager --no-legend | awk '{print $1}'
  echo "== listen ==";   ss -lntp
  echo "== conf ==";     find /etc -maxdepth 3 -name '*.conf' -newermt '-180 days' 2>/dev/null | head -40
  echo "== logs ==";     ls -d /var/log/*/ 2>/dev/null | head -20
} | tee "$OUT"
```

三个空缺各自的填法，一行一个，填完就能直接建：

- **平台** — 基座 + 版本 + 架构，例：`Ubuntu 22.04 / x86_64 / Docker 24.0.7`，决定包名、systemd 单元名、路径前缀。
- **实现** — 语言 + 框架 + 版本锁定，例：`Python 3.11 / FastAPI 0.110 / uvicorn 0.29`，决定依赖文件与构建命令。
- **主体** — 这个平台做什么、对外暴露哪几个接口、数据从哪进哪出，例：`HTTP :8080 收样本 → 队列 → worker 解析 → PostgreSQL 落结果`，决定表结构与端口分配。

交互面按接口清单展开，每条给方法、路径、请求体字段、状态码：

```bash
# 接口面盘点（开放服务 → 路由 → 方法）
ss -lntp | awk 'NR>1{print $4}' | sort -u
curl -s -o /dev/null -w '%{http_code} %{url_effective}\n' http://127.0.0.1:8080/healthz
curl -s http://127.0.0.1:8080/openapi.json | jq -r '.paths | to_entries[] | "\(.key)"'
```

验证：`spec-probe.txt` 里 12 项全部有实际输出、无 `command not found`，且 `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:<port>/healthz` 返回 `200`。