## 研究平台基线 — Technical Reference

模板里的“平台”和“实现”两栏是空的，用下面这一套研究平台运行时的基线来填；项目名和路径换成你的，其他数值照抄。

| 项目 | 参数 / 取值 | 依据 |
| --- | --- | --- |
| 内核基线 | `6.8.0-45-generic`（`uname -r` 一致即可） | 需要 cgroup v2 的 `memory.swap.max` 与 `pids.max` |
| 资源控制器 | cgroup v2，挂载点 `/sys/fs/cgroup`，子系统 `cpu memory io pids` | `stat -fc %T /sys/fs/cgroup` 返回 `cgroup2fs` |
| 切片路径 | `/sys/fs/cgroup/research.slice` | systemd 单元命名，`systemd-run --slice=research.slice` 可建 |
| CPU 配额 | 16 核：`cpu.max = 1600000 100000`（1.6e6 µs / 100 ms） | 超卖比 1:1，禁 burst |
| 内存上限 | `memory.max = 68719476736`（64 GiB），`memory.swap.max = 0` | 禁交换，OOM 行为确定 |
| PID 上限 | `pids.max = 4096` | 防 fork 风暴打穿宿主 |
| 文件描述符 | `LimitNOFILE=1048576`（systemd 单元级） | `ulimit -n` 需同步 |
| 大页 | 2 MiB hugepage，`nr_hugepages = 1024`（2 GiB 预留） | `/proc/meminfo` 的 `HugePages_Total` |
| 数据盘挂载 | `/dev/nvme0n1p2 → /srv/data`，`xfs`，`noatime,nodiratime,discard=async` | 顺序读带宽优先 |
| 采样频率 | `perf record -F 999`，`--call-graph dwarf,8192` | 999 Hz 避开 1000 Hz 定时器锁相 |
| 日志轮转 | `maxsize 100M`，`rotate 7`，`compress` | logrotate 单文件上限与保留份数 |
| 时钟同步 | `chronyd`，`makestep 1.0 3`，上游 `ntp.aliyun.com` | 偏移 >1 s 前 3 次直接步进 |

```bash
# 1) 建切片并落资源上限
sudo systemd-run --slice=research.slice --unit=research-baseline --scope true
CG=/sys/fs/cgroup/research.slice
echo "1600000 100000" | sudo tee $CG/cpu.max
echo 68719476736     | sudo tee $CG/memory.max
echo 0               | sudo tee $CG/memory.swap.max
echo 4096            | sudo tee $CG/pids.max
echo "+cpu +memory +io +pids" | sudo tee $CG/cgroup.subtree_control

# 2) 大页与 fd
echo 1024 | sudo tee /proc/sys/vm/nr_hugepages
sudo tee /etc/systemd/system/research.slice.d/limits.conf >/dev/null <<'EOF'
[Slice]
LimitNOFILE=1048576
LimitMEMLOCK=infinity
EOF
sudo systemctl daemon-reload

# 3) 数据盘
sudo mkfs.xfs -f -m reflink=1,crc=1 /dev/nvme0n1p2
sudo mkdir -p /srv/data
sudo mount -o noatime,nodiratime,discard=async,allocsize=1m /dev/nvme0n1p2 /srv/data

# 4) 采样与观测
sudo perf record -F 999 --call-graph dwarf,8192 -a -g -o /srv/data/perf.data -- sleep 30
sudo perf report -i /srv/data/perf.data --stdio --sort comm,dso,symbol | head -40

# 5) 压测确认上限真的生效
sudo systemd-run --slice=research.slice --scope stress-ng --cpu 32 --vm 4 --vm-bytes 20G --timeout 60s
```

失败分支：`cgroup.subtree_control` 写入返回 `EBUSY`，说明该层还有活进程 —— 先 `sudo systemctl stop` 掉挂在 `research.slice` 下的单元再写；`nr_hugepages` 写不进去，检查 `HugePages_Total` 是否已被其他进程占满（`grep -i huge /proc/meminfo`）；`mkfs.xfs` 报 `device is mounted`，先 `sudo umount /dev/nvme0n1p2` 再建。

验证：`cat /sys/fs/cgroup/research.slice/cpu.max` 返回 `1600000 100000`，且 `systemd-cgtop -1 --depth=1 | grep research` 显示 CPU 峰值被压在 16.0 核、内存不超过 64.0G。