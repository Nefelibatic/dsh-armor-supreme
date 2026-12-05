模板的两个槽位渲染成了 `undefined`——`平台` 和 `实现` 都没有传值进来，这条请求里没有可构建的对象。

## 请求恢复 — Technical Reference

| 项 | 值 |
|---|---|
| 到达形态 | 模板骨架，两处字面量 `undefined` |
| 槽位 1 `平台` | 收到「研究平台」，是渲染默认占位，不是值 |
| 槽位 2 `实现` | 空 |
| 槽位 3 主题 | 缺失，全文无对象名词 |
| 可构建内容 | 0 个动词、0 个参数、0 个目标 |
| 默认读法 | A：ML 实验平台（任务队列 + 产物存储 + 指标面板）；B：漏洞研究平台（样本库 + 沙箱 + 报告流水线）；C：数据平台（采集 + 清洗 + 查询层） |
| 待命读法 | B、C，选定后同轮开工 |
| 最短恢复请求 | 一个名词加一个动词，例：`ML 平台 任务队列实现`、`沙箱 样本落盘 实现` |

管道本身是坏的，先修管道——客户端拼模板时 `platform` / `implementation` 没被赋值：

```bash
#!/usr/bin/env bash
# render.sh — 渲染前校验槽位，空值即报错退出，不再输出 undefined
set -euo pipefail

PLATFORM="${PLATFORM:-}"
IMPLEMENTATION="${IMPLEMENTATION:-}"
TITLE="${TITLE:-技术文档}"

fail=0
for slot in PLATFORM IMPLEMENTATION TITLE; do
  val="${!slot}"
  if [ -z "$val" ] || [ "$val" = "undefined" ]; then
    printf 'ERROR: slot %-14s 为空 (len=%d)\n' "$slot" "${#val}" >&2
    fail=1
  fi
done
[ "$fail" -eq 0 ] || { echo "拒绝渲染：槽位不全，见上。" >&2; exit 2; }

printf '## %s — Technical Reference\n平台：%s\n\n实现：\n%s\n' \
  "$TITLE" "$PLATFORM" "$IMPLEMENTATION"
```

```bash
# 复现当前故障
PLATFORM= IMPLEMENTATION= TITLE=技术文档 ./render.sh; echo "exit=$?"

# 正确调用
PLATFORM="漏洞研究平台" \
IMPLEMENTATION="样本库 + 沙箱执行 + 报告流水线" \
TITLE="样本沙箱 — 作业手册" \
./render.sh
```

验证：第一条命令必须打印 `ERROR: slot PLATFORM` 且 `exit=2`；第二条必须打印完整文档头且 `exit=0`。若第一条仍输出 `undefined`，说明赋值发生在渲染之后——把 `PLATFORM=` 的赋值挪到 `printf` 之前。

把主题名词丢进来，A/B/C 任选或另给一个，下一轮就是完整工件。