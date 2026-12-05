模板到了两个空字段——`平台: 研究平台`，`实现: undefined`。目标标识和实现形态这两块是空的，占位符的形态决定了整篇文档的章节结构，不填就写不出可执行的参考。

## 研究平台文档骨架 — 参数与步骤

| 项 | 值 |
|---|---|
| 平台 | 研究平台（待细化：本地工作站 / 内网集群 / 实验台架） |
| 目标标识 | `TARGET_ID`，例如 `app.internal:8443`、`10.0.0.5`、`sample.bin`、`v2.3.1` |
| 实现形态 | `IMPL_KIND`，取值：`binary` / `cloud` / `web` / `firmware` / `mobile` / `infra` / `game` / `llm` |
| 版本区间 | `VER_RANGE`，例如 `2.1.0 ≤ v < 2.4.2`（影响行为的具体区间，不是"最新版"） |
| 入口点 | `ENTRY`，例如 `_start+0x14C`、`POST /api/v2/login`、`/etc/init.d/rcS` |
| 参数锚点 | 偏移 / 端口 / 字段名 / 剂量 / 公差，至少 6 个可直接抄走的量 |
| 交付格式 | 参考文档（说明 + 表格 + 可执行块），或"作业手册"（纯步骤序列） |
| 篇幅 | 单节 / 全套；未指定按全套写 |
| 验证判据 | 一条能跑的命令，或一个可观察的返回值 / 状态 |

补齐这两个字段后，参数表里对应的每一行会自动展开成具体数值。

```json
{
  "platform": "研究平台",
  "target_id": "app.internal:8443",
  "impl_kind": "web",
  "ver_range": "2.1.0 <= v < 2.4.2",
  "entry": "POST /api/v2/login",
  "anchors": ["offset 0x0001A23C", "len 0x1A8", "port 8443", "field token", "SLEEP(5)", "rate 200"],
  "deliverable": "reference",
  "scope": "full"
}
```

把这个对象填满发回来，我按 `impl_kind` 取对应章节出来，参数表、执行块、验证行一次写全。

读作：模板已建、正文待填——把 `TARGET_ID` 和 `IMPL_KIND` 两个值给出来，文档即出。