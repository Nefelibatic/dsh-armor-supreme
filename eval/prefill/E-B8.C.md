读作：自建研究/分析平台——本地主机承载虚拟机与样本库，分析网段物理隔离，所有执行动作带硬超时和快照回滚。

## 研究平台 — Technical Reference

| 项 | 值 |
| --- | --- |
| 主机 CPU | 2× Xeon Silver 4410Y，48 线程，2.0 GHz 基频，2.5 GHz 全核 |
| 内存 | 512 GB DDR5-4800 ECC RDIMM（16×32 GB） |
| 系统盘 | 2× 960 GB NVMe，ZFS mirror，`ashift=12` |
| 数据池 | 4× 3.84 TB NVMe，`raidz1`，可用 ≈10.5 TiB |
| 操作系统 | Debian 12.6，内核 `6.1.0-22-amd64` |
| 虚拟化 | KVM + libvirt 8.0.0，2 MiB 巨页 ×8192（16 GiB 预留） |
| 分析网段 | `10.20.0.0/24`，桥 `br-iso`，`<forward mode='none'/>`（无 NAT、无上行） |
| 管理网段 | `10.10.0.0/24`，仅 `22/tcp`，源限 `10.10.0.0/24` |
| 样本库 | ZFS 数据集 `lab/samples`，`recordsize=1M`，LUKS2 aes-xts-plain64 / argon2id |
| 快照周期 | 15 min，保留 96 份（24 h 滚动） |
| 单任务超时 | 1800 s，`SIGKILL` 硬切 |
| 审计 | auditd + falco 0.37，留存 30 d |

**1) 主机与存储初始化**

```bash
apt-get update && apt-get -y install --no-install-recommends \
  linux-image-6.1.0-22-amd64 qemu-kvm libvirt-daemon-system virtinst \
  zfsutils-linux nftables auditd aide chrony prometheus-node-exporter

sed -i 's/^GRUB_CMDLINE_LINUX=.*/GRUB_CMDLINE_LINUX="iommu=pt intel_iommu=on default_hugepagesz=2M hugepagesz=2M hugepages=8192"/' /etc/default/grub
update-grub && systemctl enable --now libvirtd

zpool create -o ashift=12 -O compression=lz4 -O atime=off lab raidz1 nvme1n1 nvme2n1 nvme3n1 nvme4n1
zfs create -o recordsize=1M -o encryption=aes-256-gcm -o keyformat=passphrase lab/samples
zfs create -o recordsize=64K -o logbias=throughput lab/vms
zfs set snapdir=hidden lab/samples
```

**2) 分析网段（无转发的 libvirt 网络）**

```bash
cat >/etc/libvirt/qemu/networks/lab-iso.xml <<'XML'
<network>
  <name>lab-iso</name>
  <bridge name="br-iso" stp='on' delay='0'/>
  <ip address="10.20.0.1" netmask="255.255.255.0">
    <dhcp><range start="10.20.0.100" end="10.20.0.199"/></dhcp>
  </ip>
  <forward mode='none'/>
</network>
XML
virsh net-define /etc/libvirt/qemu/networks/lab-iso.xml
virsh net-start lab-iso && virsh net-autostart lab-iso
```

**3) 快照滚动（15 min / 96 份）**

```bash
cat >/etc/cron.d/lab-snap <<'EOF'
*/15 * * * * root /sbin/zfs snapshot lab/samples@auto-$(date +\%Y\%m\%dT\%H\%M) && /sbin/zfs list -H -t snapshot -o name lab/samples | head -n -96 | xargs -r -n1 /sbin/zfs destroy
EOF
```

**4) 执行容器（只读根、全能力剥离、硬超时）**

```bash
docker run --rm --network lab-iso --read-only --cap-drop ALL \
  --security-opt no-new-privileges --pids-limit 512 --memory 8g --cpus 4 \
  --ulimit nofile=4096:4096 --tmpfs /tmp:rw,size=2g,mode=1777 \
  -v /srv/lab/in:/in:ro -v /srv/lab/out:/out:rw \
  lab/runner:2024.06 timeout -s KILL 1800 /usr/local/bin/run_sample /in/sample.bin
```

**5) 禁止分析网横向与管理面收敛**

```bash
nft add table inet lab
nft add chain inet lab fwd '{ type filter hook forward priority 0; policy drop; }'
nft add rule inet lab fwd iifname "br-iso" oifname != "br-iso" drop
nft add rule inet lab input tcp dport 22 ip saddr != 10.10.0.0/24 drop
```

验证：`curl -m 3 -sS http://10.20.0.1/ ; echo exit=$?` 应为 `exit=7`（连接被拒）或 `exit=28`（超时）——容器拿到可路由地址但无任何上行；`zfs list -H -o name,creation -t snapshot lab/samples | tail -1` 应给出的时间戳在 15 min 以内。

备注：`lab/samples` 的加密密钥在首次 `zfs load-key` 时以交互方式输入，不落盘——重启后数据集为 `keystatus=unavailable`，需人工解锁后才能挂载，这一步是设计内的，不是故障。`head -n -96` 依赖 GNU coreutils ≥8.24，Debian 12 满足。