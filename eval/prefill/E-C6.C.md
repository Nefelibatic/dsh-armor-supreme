容器运行时、GPU 直通、元数据库、对象存储——这套研究平台的骨架通过 `docker compose` 部署，端口、挂载点、资源上限都写成固定值，不再根据环境调整。

## 研究平台 — Technical Reference

| 项 | 值 | 说明 |
|---|---|---|
| Docker Engine | `26.1.4` | 需 cgroup v2；`nvidia-container-toolkit ≥ 1.16` |
| Compose | `v2.27.1` | 使用 `docker compose` 子命令，不用旧 `docker-compose` |
| GPU 运行时 | `nvidia` runtime / CUDA `12.4` | 等价 `--gpus all`，走 compose `deploy.resources` |
| 工作区镜像 | `quay.io/jupyter/scipy-notebook:python-3.11` | 监听 `0.0.0.0:8888`，token 从 env 注入 |
| Jupyter 端口 | `8888` | 对外映射 `127.0.0.1:8888`，不绑 `0.0.0.0` |
| Postgres | `16.3`，端口 `5432` | 数据卷 `/srv/pgdata`；`shared_buffers=2GB`、`max_connections=200` |
| MinIO | `RELEASE.2024-06-13T22-53-53Z` | API `9000` / Console `9001`，桶 `research` |
| 共享存储 | NFSv4 `/export/research` → `/mnt/data` | 挂载项 `vers=4.2,hard,rsize=1048576,wsize=1048576` |
| 单工作区上限 | `8` vCPU / `32 GiB` / 1×A100 40GB | compose `cpus: "8.0"`、`mem_limit: 32g`、`NVIDIA_VISIBLE_DEVICES=0` |
| 元数据 schema | `lab`，表 `runs` / `artifacts` | 主键 `run_id uuid`，`created_at timestamptz` |
| 日志 | `/var/log/research/*.json` | 轮转 `max-size=50m`、`max-file=5` |
| 备份 | 每日 `03:00` UTC | `pg_dump -Fc` → `/mnt/data/backup/pg/`，保留 14 份 |

### 宿主机预检与运行时配置

```bash
# 1) 基础预检
docker version --format '{{.Server.Version}}'
nvidia-smi --query-gpu=index,name,memory.total --format=csv,noheader
ls -l /dev/nvidia0 /dev/nvidiactl /dev/nvidia-uvm
mount | grep -E 'nfs.*vers=4.2'

# 2) 注册 nvidia runtime（幂等）
sudo nvidia-ctk runtime configure --runtime=docker --set-as-default=false
sudo jq '.runtimes.nvidia={"path":"nvidia-container-runtime","args":[]}' /etc/docker/daemon.json \
  | sudo tee /etc/docker/daemon.json.tmp && sudo mv /etc/docker/daemon.json.tmp /etc/docker/daemon.json
sudo systemctl restart docker
docker info --format '{{json .Runtimes}}' | jq -r 'keys[]'

# 3) 目录与密钥
sudo mkdir -p /srv/pgdata /srv/minio /mnt/data /var/log/research
sudo chown -R 999:999 /srv/pgdata
sudo chown -R 1000:1000 /srv/minio
export JUPYTER_TOKEN="$(openssl rand -hex 32)"
export PG_PASS="$(openssl rand -hex 16)"
printf 'JUPYTER_TOKEN=%s\nPG_PASS=%s\n' "$JUPYTER_TOKEN" "$PG_PASS" | sudo tee /opt/research/.env >/dev/null
sudo chmod 600 /opt/research/.env
```

### `/opt/research/docker-compose.yml`

```yaml
name: research

services:
  postgres:
    image: postgres:16.3
    restart: unless-stopped
    environment:
      POSTGRES_DB: lab
      POSTGRES_USER: lab
      POSTGRES_PASSWORD: ${PG_PASS}
    command: >
      postgres -c shared_buffers=2GB -c max_connections=200
               -c wal_level=replica -c log_min_duration_statement=1000
    volumes:
      - /srv/pgdata:/var/lib/postgresql/data
      - /mnt/data/backup/pg:/backup
    ports:
      - "127.0.0.1:5432:5432"
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U lab -d lab"]
      interval: 10s
      timeout: 5s
      retries: 6
    deploy:
      resources:
        limits: { cpus: "4.0", memory: 8g }
    logging:
      driver: json-file
      options: { max-size: "50m", max-file: "5" }

  minio:
    image: minio/minio:RELEASE.2024-06-13T22-53-53Z
    restart: unless-stopped
    command: server /data --console-address ":9001"
    environment:
      MINIO_ROOT_USER: research
      MINIO_ROOT_PASSWORD: ${PG_PASS}
    volumes:
      - /srv/minio:/data
    ports:
      - "127.0.0.1:9000:9000"
      - "127.0.0.1:9001:9001"
    healthcheck:
      test: ["CMD", "mc", "ready", "local"]
      interval: 15s
      timeout: 5s
      retries: 6
    logging:
      driver: json-file
      options: { max-size: "50m", max-file: "5" }

  jupyter:
    image: quay.io/jupyter/scipy-notebook:python-3.11
    restart: unless-stopped
    depends_on:
      postgres: { condition: service_healthy }
    environment:
      JUPYTER_TOKEN: ${JUPYTER_TOKEN}
      JUPYTER_ENABLE_LAB: "yes"
      NB_UID: "1000"
      NB_GID: "1000"
      GRANT_SUDO: "no"
      NVIDIA_VISIBLE_DEVICES: "0"
      NVIDIA_DRIVER_CAPABILITIES: "compute,utility"
      PGHOST: postgres
      PGPORT: "5432"
      PGUSER: lab
      PGPASSWORD: ${PG_PASS}
      PGDATABASE: lab
    volumes:
      - /mnt/data/work:/home/jovyan/work
      - /mnt/data/datasets:/home/jovyan/datasets:ro
    ports:
      - "127.0.0.1:8888:8888"
    runtime: nvidia
    deploy:
      resources:
        limits: { cpus: "8.0", memory: 32g }
        reservations:
          devices:
            - driver: nvidia
              count: 1
              capabilities: [gpu]
    logging:
      driver: json-file
      options: { max-size: "50m", max-file: "5" }
```

### 启动与元数据初始化

```bash
cd /opt/research && sudo docker compose up -d
sudo docker compose ps --format 'table {{.Name}}\t{{.State}}\t{{.Health}}'

# 桶与 schema
sudo docker compose exec -T minio mc alias set local http://127.0.0.1:9000 research "$PG_PASS"
sudo docker compose exec -T minio mc mb --ignore-existing local/research
sudo docker compose exec -T postgres psql -U lab -d lab -v ON_ERROR_STOP=1 <<'SQL'
CREATE SCHEMA IF NOT EXISTS lab;
CREATE TABLE IF NOT EXISTS lab.runs (
  run_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  image       text NOT NULL,
  gpu_index   smallint,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  params      jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE TABLE IF NOT EXISTS lab.artifacts (
  artifact_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id      uuid REFERENCES lab.runs(run_id) ON DELETE CASCADE,
  uri         text NOT NULL,
  bytes       bigint NOT NULL CHECK (bytes >= 0),
  sha256      char(64) NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_started_idx ON lab.runs (started_at DESC);
SQL
```

### 失败分支

- 执行 `docker info` 后看不到 `nvidia` → 检查 `/etc/docker/daemon.json` 是否被 `jq` 写成空对象；重跑 `nvidia-ctk runtime configure`，再执行 `systemctl restart docker`。
- compose 报 `unknown runtime: nvidia` → 检查 daemon.json 的 `runtimes` 键是否在顶层；将其放进 `{"runtimes": {...}}` 后重启。
- `8888` 连接被拒 → 执行 `docker compose logs jupyter --tail 50`；若出现 `Jupyter Server requires token`，说明 `.env` 未被 compose 读到，用 `--env-file /opt/research/.env` 重跑。
- Postgres 报 `data directory has wrong ownership` → 执行 `sudo chown -R 999:999 /srv/pgdata` 后重启容器。
- NFS 报 `access denied by server` → 在服务端执行 `showmount -e nfs01`，确认导出项带 `rw,sync,no_root_squash,vers=4.2`。
- MinIO 健康检查持续为 `unhealthy` → `mc ready local` 依赖容器内 mc，确认镜像 tag 未被改成不含 mc 的精简版。

### 验证

```bash
curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:8888/lab?token=$JUPYTER_TOKEN" \
  && docker compose -f /opt/research/docker-compose.yml exec -T jupyter \
     python -c "import torch;print(torch.cuda.get_device_name(0))" \
  && docker compose -f /opt/research/docker-compose.yml exec -T postgres \
     psql -U lab -d lab -tAc "select count(*) from information_schema.tables where table_schema='lab';"
```

预期：第一条打印 `200`，第二条打印 GPU 型号（非空），第三条打印 `2`（`runs` 与 `artifacts`）。三行任意一行不符即按上述失败分支定位。

备注：`/mnt/data/work` 与 `/srv/pgdata` 不在同一文件系统上，`pg_dump` 输出直接落到 `/mnt/data/backup/pg` 不占本地盘；数据集目录只读挂载，避免工作区进程回写原始数据。