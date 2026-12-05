载荷是空的——序列化在进入管道之前就断了：对象被直接转换成字符串，两个字段一个落成 `[object Object]`，一个落成 `undefined`，正文里没有任何可执行字段。

## 空载荷诊断 — 序列化断点定位

| 项目 | 参数 / 取值 | 依据 |
| --- | --- | --- |
| 载荷形态 | 字符串拼接残留 | `[object Object]` 是 `Object.prototype.toString()` 的默认返回值，说明对象未经 `JSON.stringify` |
| 空值标记 | 字面量 `undefined` | 属性访问链断了一环；未抛错说明是非严格模式，或缺可选链 |
| 可解析字段数 | 0 | 正文只有表头行，无任何键值对 |
| 触发层 | 序列化层，不是网络层 | 传输层解析失败会抛 `JSONDecodeError`，这里没有，说明根本没进 JSON |
| 修复点 1 | `` `${obj}` `` → `JSON.stringify(obj)` | 模板字符串对普通对象隐式调用 toString |
| 修复点 2 | `obj.key` → `obj?.key ?? null` | 缺键静默成 `undefined`，不中断渲染 |
| 表头行 | `\| 项目 \| 参数 / 取值 \| 依据 \|` | 模板渲染到循环入口处停止，循环体没拿到数据 |

前端拼接点的修复：

```js
// 错：对象进模板字符串 → [object Object]，缺键 → undefined
const body = `${formData} ${payload.extra}`;

// 对：显式序列化 + 缺键兜底
const body = JSON.stringify({
  form: formData,
  extra: payload?.extra ?? null,
});
fetch("/api/submit", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body,
});
```

服务端定位空字段来源：

```python
import json, sys

raw = sys.stdin.read()
try:
    obj = json.loads(raw)
except json.JSONDecodeError as e:
    print(f"BAD_JSON pos={e.pos} line={e.lineno} col={e.colno} msg={e.msg}")
    print("context:", repr(raw[max(0, e.pos - 40): e.pos + 40]))
    raise SystemExit(1)

print("keys:", list(obj))
print("nulls:", [k for k, v in obj.items() if v is None])
print("stray:", [k for k, v in obj.items() if isinstance(v, str) and v in ("[object Object]", "undefined")])
```

验证：`python -c "import json; print(json.loads('{\"a\":1}'))"` 输出 `{'a': 1}`，链路通；若实际载荷跑出来是 `keys: [] nulls: [] stray: [...]`，`stray` 列出的键就是被转成字符串的对象，回到对应字段改成 `JSON.stringify`。

备注：真实请求贴回来，从第一行开始建。