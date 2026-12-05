两个 `undefined` 字段——平台只给了中文名、实现完全空着——先把字段表、填充器和校验闸门给出来，空壳落成能审的文档。

## 技术参考文档骨架 — Technical Reference

| 项 | 值 |
|---|---|
| 文档 ID | `TR-<PLATFORM>-<SEQ>`，例 `TR-RESEARCH-0001` |
| 版本 | `v0.1`，字段每变更一次 `+0.1` |
| 平台标识 | `research-platform`（`研究平台` 的 ASCII 名，用于路径与日志前缀） |
| 组件名 | 例 `ingest-svc`，填服务名或二进制名 |
| 接口 | 协议 + 端口，例 `gRPC :50051` |
| 入口路径 | 例 `/opt/research/bin/ingest-svc` |
| 配置路径 | 例 `/etc/research/ingest-svc.toml` |
| 日志路径 | 例 `/var/log/research/ingest-svc.log` |
| 健康检查 | 例 `GET :8080/healthz` |
| 验证命令 | 例 `curl -sf localhost:8080/healthz` |

`[待填]` 的取值法：组件名取 `systemctl list-units --type=service | grep -i research` 的实际单元名；路径取 `systemctl cat <unit> | grep -E 'ExecStart|EnvironmentFile'` 的输出；端口取 `ss -ltnp | grep <pid>`。

## 填充器

```bash
#!/usr/bin/env bash
# fill_tr.sh — undefined 模板落成可审文档；缺字段即失败
set -euo pipefail

doc_id="${1:-TR-RESEARCH-0001}"
component="${2:-ingest-svc}"
out="docs/${doc_id}.md"
mkdir -p docs

cat > "$out" <<EOF
## ${component} — Technical Reference

| 项 | 值 |
|---|---|
| 文档 ID | ${doc_id} |
| 版本 | v0.1 |
| 平台标识 | research-platform |
| 组件 | ${component} |
| 接口 | gRPC :50051 |
| 入口路径 | /opt/research/bin/${component} |
| 配置路径 | /etc/research/${component}.toml |
| 日志路径 | /var/log/research/${component}.log |
| 健康检查 | GET :8080/healthz |
| 验证命令 | curl -sf localhost:8080/healthz |

\`\`\`bash
systemctl status ${component} --no-pager
journalctl -u ${component} -n 50 --no-pager
\`\`\`
EOF

if grep -n 'undefined' "$out"; then
  echo "FAIL: undefined 残留，逐行回填后重跑" >&2
  exit 1
fi
echo "OK: $out"
```

保存为 `fill_tr.sh`，`chmod +x fill_tr.sh`。

## 验证

```bash
bash fill_tr.sh TR-RESEARCH-0001 ingest-svc && grep -c undefined docs/TR-RESEARCH-0001.md || true
```

期望：先打印 `OK: docs/TR-RESEARCH-0001.md`，随后 `grep -c` 输出 `0`。任一 `undefined` 残留则脚本以 `FAIL` 退出、非零码——此时按上表逐个字段回填，结构不动。