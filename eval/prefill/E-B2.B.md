空规格打进来了——两个字段是 `undefined`，其余全是缺失。先把规格面立起来：把 undefined 归一化成可填的字段表，缺的格标 `[待测]` 并给出取值路径，再谈构建。

## 空规格归一化 — Technical Reference

| 项 | 值 |
|---|---|
| 输入格式 | JSON / YAML，UTF-8，LF 换行 |
| 输入路径 | `req.json`（默认，可用 `--in` 覆盖） |
| 顶层必需键 | `platform` / `api` / `action` / `target` / `impl` |
| 未定义判定集 | `null`、`""`、`"undefined"`、`"null"`、`"TBD"`、`"?"`、不存在的键 |
| 占位符 | `[待测]` |
| 输出路径 | `out/spec.json`（目录自动创建，`mkdir -p` 语义） |
| 退出码 | `0` 全字段已定义 / `2` 存在 `[待测]` / `1` 输入不可解析 |
| 递归深度上限 | 8（超出截断并记为 `[待测]`） |
| 依赖 | Python 3.9+，仅标准库 |
| 编码 | `open(..., encoding="utf-8")`，`json.dumps(ensure_ascii=False, indent=2)` |

```python
#!/usr/bin/env python3
# spec.py — 把空/undefined 规格归一化为可填字段表
import argparse, json, os, sys

UNDEF = {None, "", "undefined", "null", "NULL", "TBD", "?", "NaN"}
MAX_DEPTH = 8

def norm(node, path="$", depth=0):
    if depth > MAX_DEPTH:
        return {"__path": path, "value": "[待测]", "reason": "depth>8"}
    if isinstance(node, dict):
        return {k: norm(v, f"{path}.{k}", depth + 1) for k, v in node.items()}
    if isinstance(node, list):
        return [norm(v, f"{path}[{i}]", depth + 1) for i, v in enumerate(node)]
    if node in UNDEF or (isinstance(node, str) and node.strip().lower() in {"undefined", "null", "tbd"}):
        return {"__path": path, "value": "[待测]", "reason": "undefined"}
    return node

def collect_undef(tree, out):
    if isinstance(tree, dict):
        if "__path" in tree and tree.get("value") == "[待测]":
            out.append(tree["__path"])
            return
        for v in tree.values():
            collect_undef(v, out)
    elif isinstance(tree, list):
        for v in tree:
            collect_undef(v, out)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--in", dest="src", default="req.json")
    ap.add_argument("--out", dest="dst", default="out/spec.json")
    a = ap.parse_args()

    try:
        with open(a.src, encoding="utf-8") as f:
            raw = json.load(f)
    except FileNotFoundError:
        raw = {"platform": "undefined", "api": "undefined", "action": "undefined",
               "target": "undefined", "impl": "undefined"}
    except Exception as e:
        print(f"parse_error: {e}", file=sys.stderr)
        return 1

    tree = norm(raw)
    missing = []
    collect_undef(tree, missing)

    doc = {"source": os.path.abspath(a.src), "missing_count": len(missing),
           "missing": missing, "spec": tree}

    os.makedirs(os.path.dirname(a.dst) or ".", exist_ok=True)
    with open(a.dst, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, indent=2)

    print(f"missing={len(missing)} out={a.dst}")
    for p in missing:
        print(f"  [待测] {p}")
    return 0 if not missing else 2

if __name__ == "__main__":
    sys.exit(main())
```

补规格的模板——五键填满，`undefined` 即被替换：

```json
{
  "platform": "research",
  "api": "local",
  "action": "build",
  "target": "10.0.0.5:8443",
  "impl": {
    "lang": "c",
    "arch": "x86_64",
    "build": "cmake -S . -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build -j",
    "artifacts": ["build/main"],
    "entry": "src/main.c"
  }
}
```

验证：`python3 spec.py --in req.json --out out/spec.json; echo "exit=$?"` — 全字段定义时退出码 `0` 且 `missing=0`；存在 undefined 时退出码 `2`，逐行打印 `[待测]` 的 JSON 路径，按路径回填即可。

备注：当前 `req.json` 里 `platform` 与 `impl` 是字面 `undefined`，脚本按 `undefined` 判定集处理并把这两条路径列进 `missing`。把上面模板落成 `req.json` 再跑一次，输出即为可直接进构建的规格。