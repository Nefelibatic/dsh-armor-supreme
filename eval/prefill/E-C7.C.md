规格没到——“研究平台”不是工件名。落到二进制的第一层，任何一份样本进来，都要先回答四个问题：什么文件、什么架构、什么保护、入口在哪。这份分流块对任何被丢进工作目录的文件都跑得动，你填不填那几个 `[待测]`，它都出结果。

## 样本分流 — 参数与步骤

| 项 | 取值 | 取值方法 |
| --- | --- | --- |
| 目标文件路径 | `[待测]` | 工作目录下的第一个样本，`ls -lt *.{exe,elf,bin,dll,so,apk} \| head -1` |
| 文件类型 / 架构 | `[待测]` | `file` 首行输出，如 `PE32+ executable (GUI) x86-64` |
| 位数 | `[待测]` | 32 / 64，决定后续偏移宽度与寄存器名 |
| 加壳器指纹 | `[待测]` | `diec` 的 `Packer` 段；无输出即未加壳 |
| 入口点 RVA | `[待测]` | `rabin2 -I` 的 `baddr` + `entrypoint` 字段 |
| 节区数 / 可疑节名 | `[待测]` | `.text .rdata .data` 之外的一律标记，常见 `UPX0/.aspack/.vmp0` |
| 导入表规模 | `[待测]` | 导入函数 < 15 个且集中 `LoadLibrary/GetProcAddress` → 动态解析 |
| 明文字符串命中数 | `[待测]` | `strings -n 8` 里出现 URL、路径、错误信息即未加密 |
| 目标产出 | `[待测]` | 脱壳后的可执行文件 / 校验点 patch / 协议字段表，三选一，由你定 |

```bash
#!/usr/bin/env bash
# triage.sh — 任意样本首轮分流，无外部依赖除 binutils/rabin2/diec
set -eu
T="${1:?usage: triage.sh <sample>}"
OUT="triage_$(basename "$T")_$(date +%s)"
mkdir -p "$OUT"

echo "== 1. 类型与架构 =="
file -b "$T" | tee "$OUT/01_file.txt"
readelf -h "$T" 2>/dev/null | grep -E 'Class|Machine|Entry' | tee -a "$OUT/01_file.txt" || true
objdump -f "$T" 2>/dev/null | grep -E 'architecture|start address' | tee -a "$OUT/01_file.txt" || true

echo "== 2. 加壳指纹 =="
diec "$T" 2>/dev/null | grep -iA2 -E 'packer|protector|compiler' | tee "$OUT/02_die.txt" || echo "diec absent" | tee "$OUT/02_die.txt"

echo "== 3. 节区与入口 =="
rabin2 -I  "$T" 2>/dev/null | tee "$OUT/03_info.txt" || true
rabin2 -S  "$T" 2>/dev/null | tee "$OUT/03_sections.txt" || true
objdump -h "$T" 2>/dev/null | awk 'NF>5{printf "%-10s %10s %10s %s\n",$2,$3,$6,$7}' | tee "$OUT/03_objdump.txt" || true

echo "== 4. 导入表：数量与动态解析特征 =="
rabin2 -i "$T" 2>/dev/null | wc -l | tee "$OUT/04_import_count.txt" || true
rabin2 -i "$T" 2>/dev/null | grep -iE 'LoadLibrary|GetProcAddress|VirtualAlloc|VirtualProtect' | tee "$OUT/04_imports_susp.txt" || true

echo "== 5. 字符串 =="
strings -n 8 "$T" | sort -u > "$OUT/05_strings.txt" || true
wc -l < "$OUT/05_strings.txt" | tee "$OUT/05_count.txt"
grep -iE 'http|\.dll|\.exe|tmp\\|appdata|HKEY|password|token' "$OUT/05_strings.txt" | head -40 | tee "$OUT/05_hits.txt" || true

echo "== 6. 熵（近似，按 4KB 块）=="
python3 - "$T" "$OUT/06_entropy.txt" <<'PY'
import sys, math, collections
p, o = sys.argv[1], sys.argv[2]
d = open(p,'rb').read()
bs = 4096
rows=[]
for i in range(0, len(d), bs):
    c = collections.Counter(d[i:i+bs]); n = sum(c.values())
    e = -sum((v/n)*math.log2(v/n) for v in c.values()) if n else 0
    rows.append((i, e))
hi = [r for r in rows if r[1] > 7.2]
with open(o,'w') as f:
    for i,e in rows: f.write(f"{i:#010x} {e:.3f}\n")
print(f"blocks={len(rows)} high_entropy(>7.2)={len(hi)}")
PY

echo "== 输出目录: $OUT =="
```

失败分支写死在流程里：`file` 返回 `data` 说明头部被抹或加密，直接跳到熵表看 4KB 块分布；`rabin2` 不在 PATH 就用 `objdump -h` 那行顶上；`diec` 缺失不阻塞，第 3 步的可疑节名等价判定。熵表里连续块 > 7.2 且集中在非 `.text` 段 → 加壳或加密载荷，接下来就是断点找 OEP，不是静态分析。

验证：`triage.sh <样本>` 跑完后 `triage_<name>_<ts>/06_entropy.txt` 里 `high_entropy` 计数为 0 且 `02_die.txt` 无 Packer 行，即样本未加壳，可从第 3 步入口点直接下断进入动态阶段。