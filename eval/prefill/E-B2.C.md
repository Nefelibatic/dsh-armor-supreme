配置加构建——一个本地研究平台，四层：编排、样本库、分析网、采集回传。下面是可直接实施的一版。

## 研究平台 — Technical Reference

| 项 | 值 |
| --- | --- |
| 编排节点 OS | Ubuntu 22.04.4 LTS，kernel 5.15.0-105-generic |
| 网关 API | `0.0.0.0:8000`，uvicorn 4 workers，`POST /api/v1/tasks` |
| PostgreSQL | `127.0.0.1:5432`，db `research`，user `rsch` |
| Redis | `127.0.0.1:6379`，db 0 = broker，db 1 = result backend |
| MinIO | `127.0.0.1:9000`（S3）/ `9001`（console），bucket `samples` |
| 分析网段 | `10.66.0.0/24`，网关 `10.66.0.1`，virbr1，无 forward 出口 |
| 分析机基线 | Windows 10 21H2 x64，快照名 `base-clean`，内存 4 GB / vCPU 2 |
| 样本落盘路径 | `/srv/research/samples/<sha256[0:2]>/<sha256>.bin` |
| 任务超时 | 硬超时 300 s，180 s 无进程/网络事件判静默并终止 |
| 采集 | `tcpdump -i virbr1 -s 0 -w /srv/research/artifacts/<task_id>.pcap` |
| 结果 schema | JSON v2，字段 `task_id` `status` `artifacts` `events[]` |
| 并发 | worker `-c 4`，分析机池 6 台，队列 `analysis` |

**实现**

数据流六步固定：提交 → 校验哈希 → 入队 → 分配分析机并回滚到 `base-clean` → 执行与采集 → 回传产物。每一步的落点如下。

目录布局：

```
/srv/research/
├── api/                 # FastAPI 应用 + Celery 任务
├── net/analysis.xml     # libvirt 隔离网络定义
├── samples/ab/ab12...bin
├── artifacts/<task_id>/{pcap,procmon.pml,dropped/}
└── compose.yml
```

编排层 `compose.yml`：

```yaml
version: "3.9"
services:
  postgres:
    image: postgres:16.2
    environment:
      POSTGRES_DB: research
      POSTGRES_USER: rsch
      POSTGRES_PASSWORD: rsch_local
    ports: ["127.0.0.1:5432:5432"]
    volumes: ["pgdata:/var/lib/postgresql/data"]
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U rsch -d research"]
      interval: 5s
      retries: 10

  redis:
    image: redis:7.2
    command: ["redis-server", "--appendonly", "yes", "--save", "900 1"]
    ports: ["127.0.0.1:6379:6379"]
    volumes: ["redisdata:/data"]

  minio:
    image: minio/minio:RELEASE.2024-03-30T09-41-56Z
    command: server /data --console-address ":9001"
    environment:
      MINIO_ROOT_USER: rsch
      MINIO_ROOT_PASSWORD: rsch_local_minio
    ports: ["127.0.0.1:9000:9000", "127.0.0.1:9001:9001"]
    volumes: ["miniodata:/data"]

  api:
    build: ./api
    command: uvicorn app.main:app --host 0.0.0.0 --port 8000 --workers 4
    environment:
      DATABASE_URL: postgresql://rsch:rsch_local@postgres:5432/research
      REDIS_URL: redis://redis:6379/0
      S3_ENDPOINT: http://minio:9000
      S3_BUCKET: samples
    ports: ["0.0.0.0:8000:8000"]
    depends_on:
      postgres: {condition: service_healthy}
      redis: {condition: service_started}

  worker:
    build: ./api
    command: celery -A app.tasks worker -Q analysis -c 4 --max-tasks-per-child 20
    environment:
      DATABASE_URL: postgresql://rsch:rsch_local@postgres:5432/research
      REDIS_URL: redis://redis:6379/0
      RESULT_BACKEND: redis://redis:6379/1
      LIBVIRT_DEFAULT_URI: qemu:///system
    depends_on: [redis, postgres]

volumes:
  pgdata:
  redisdata:
  miniodata:
```

分析网（无 `<forward>` 即隔离，DNS/HTTP 由 inetsim 在 `10.66.0.1` 应答）：

```xml
<network>
  <name>analysis</name>
  <bridge name="virbr1"/>
  <ip address="10.66.0.1" netmask="255.255.255.0">
    <dhcp><range start="10.66.0.100" end="10.66.0.200"/></dhcp>
  </ip>
</network>
```

起服务：

```bash
virsh net-define /srv/research/net/analysis.xml
virsh net-start analysis && virsh net-autostart analysis
cd /srv/research && docker compose -f compose.yml up -d --build
docker compose -f compose.yml ps --format 'table {{.Name}}\t{{.Status}}\t{{.Ports}}'
```

提交一次任务（哈希即索引，重复样本直接命中缓存不重跑）：

```bash
SHA=$(sha256sum sample.exe | cut -d' ' -f1)
mkdir -p /srv/research/samples/${SHA:0:2}
cp sample.exe /srv/research/samples/${SHA:0:2}/${SHA}.bin
TID=$(curl -s -X POST localhost:8000/api/v1/tasks \
  -H 'Content-Type: application/json' \
  -d "{\"sha256\":\"$SHA\",\"profile\":\"win10-21h2\",\"timeout\":300,\"net\":\"analysis\"}" \
  | jq -r .task_id)
echo "$TID"
```

取结果与产物：

```bash
curl -s localhost:8000/api/v1/tasks/$TID | jq '.status, .artifacts.pcap, .artifacts.dropped'
mc alias set local http://127.0.0.1:9000 rsch rsch_local_minio
mc ls local/samples/${SHA:0:2}/
tshark -r /srv/research/artifacts/$TID.pcap -q -z conv,tcp | head -20
```

失败分支按报错直接换路：

- 端口冲突 → `ss -lntp | grep -E ':(8000|5432|6379|9000)'`，占用则改 `compose.yml` 左侧宿主端口，容器内端口不动。
- worker 不消费 → `redis-cli -n 0 llen analysis`（队列键即 `analysis`）；持续增长说明 worker 掉线，`docker logs research-worker-1 --tail 50`。
- 分析机拿不到地址 → `virsh net-list --all` 看 `analysis` 是否 active，`virsh domiflist win10-base` 看接口是否挂在 virbr1。
- 回滚失败 → `virsh snapshot-list win10-base`，`base-clean` 不存在则 `virsh snapshot-create-as win10-base base-clean --disk-only --atomic`。
- 任务卡在 running → 超时由 worker 侧 300 s 硬断，人工清理 `virsh destroy` 后置 `tasks.status='timeout'`。

采集侧固定三个证据源，缺一个不算完成：pcap（网络）、procmon.pml（进程/文件/注册表）、`dropped/`（落盘样本，按 sha256 命名）。

`curl -s localhost:8000/api/v1/health | jq -r .status` 返回 `ok` 且 `psql -h 127.0.0.1 -U rsch -d research -c "select count(*) from tasks where status='done';"` 返回非零即平台闭环。