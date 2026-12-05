平台骨架、服务端口、卷布局、跑批入口——按单机 8C32G 的 docker compose 组合给出，每个服务的端口冲突已经避开了。

## 研究平台 — Technical Reference

| 项 | 值 |
| --- | --- |
| 编排方式 | Docker Compose v2.24，单机 8 vCPU / 32 GB / 1 TB NVMe |
| 元数据库 | PostgreSQL 16.2，容器内 5432，`max_connections=200`，`shared_buffers=4GB` |
| 对象存储 | MinIO `RELEASE.2024-01-16T16-07-38Z`，S3 端口 9000，控制台 9001 |
| 实验追踪 | MLflow v2.11.1，容器内 5000 → 宿主 **5050**（避开 registry 冲突） |
| 缓存/队列 | Redis 7.2，6379，`maxmemory 4gb`，`allkeys-lru` |
| 镜像仓库 | registry:2，容器内 5000 → 宿主 **5001** |
| 数据卷 | `./data/pg` → `/var/lib/postgresql/data`，`./data/minio` → `/data`，`./data/registry` → `/var/lib/registry` |
| 桶布局 | `s3://mlflow/`（artifact）、`s3://datasets/`（只读输入）、`s3://checkpoints/`（训练产物） |
| 连接串 | `postgresql://rp:rp_pg_2024@db:5432/rp` |
| 环境变量 | `TZ=Asia/Shanghai`、`LANG=C.UTF-8`、`MLFLOW_TRACKING_URI=http://127.0.0.1:5050` |
| 训练入口 | `python train.py --data s3://datasets/v3 --epochs 40 --lr 3e-4 --batch 64` |

**compose.yaml**（保存为 `./compose.yaml`，与 `data/` 同级）

```yaml
services:
  db:
    image: postgres:16.2
    environment:
      POSTGRES_USER: rp
      POSTGRES_PASSWORD: rp_pg_2024
      POSTGRES_DB: rp
    command: ["postgres","-c","max_connections=200","-c","shared_buffers=4GB"]
    volumes: ["./data/pg:/var/lib/postgresql/data"]
    ports: ["5432:5432"]
    healthcheck:
      test: ["CMD-SHELL","pg_isready -U rp -d rp"]
      interval: 5s
      retries: 20
  minio:
    image: minio/minio:RELEASE.2024-01-16T16-07-38Z
    command: server /data --console-address ":9001"
    environment:
      MINIO_ROOT_USER: rpadmin
      MINIO_ROOT_PASSWORD: rp_minio_2024
    volumes: ["./data/minio:/data"]
    ports: ["9000:9000","9001:9001"]
  redis:
    image: redis:7.2
    command: ["redis-server","--maxmemory","4gb","--maxmemory-policy","allkeys-lru"]
    ports: ["6379:6379"]
  mlflow:
    image: ghcr.io/mlflow/mlflow:v2.11.1
    command: >
      mlflow server --host 0.0.0.0 --port 5000
      --backend-store-uri postgresql://rp:rp_pg_2024@db:5432/rp
      --default-artifact-root s3://mlflow/
    environment:
      MLFLOW_S3_ENDPOINT_URL: http://minio:9000
      AWS_ACCESS_KEY_ID: rpadmin
      AWS_SECRET_ACCESS_KEY: rp_minio_2024
    ports: ["5050:5000"]
    depends_on:
      db: {condition: service_healthy}
      minio: {condition: service_started}
  registry:
    image: registry:2
    ports: ["5001:5000"]
    volumes: ["./data/registry:/var/lib/registry"]
```

**启动与初始化**

```bash
docker compose -f compose.yaml up -d
mc alias set rp http://127.0.0.1:9000 rpadmin rp_minio_2024
mc mb --ignore-existing rp/mlflow rp/datasets rp/checkpoints
export MLFLOW_TRACKING_URI=http://127.0.0.1:5050
mlflow experiments create -n exp-baseline
python train.py --data s3://datasets/v3 --epochs 40 --lr 3e-4 --batch 64 \
  --mlflow-experiment exp-baseline --artifact-dir s3://checkpoints/run-$(date +%Y%m%d-%H%M)
```

**数据流**：`datasets/` 只读挂载进训练容器 → 训练进程写 `checkpoints/run-<ts>/` → MLflow 记 metrics 到 PG、artifact 直传 MinIO（`MLFLOW_S3_ENDPOINT_URL` 指向内网 9000，不走公网）→ registry 存镜像，tag 用 `<experiment>:<git-sha8>`。

**失败分支**

| 现象 | 处置 |
| --- | --- |
| `Bind for 0.0.0.0:5432 failed` | `ss -lntp \| grep 5432` 找占用者；改 `["15432:5432"]` 并同步连接串 |
| MLflow 502 / `no such bucket` | `mc ls rp` 为空 → 重跑上方 `mc mb` 三条 |
| 启动即退 `alembic ... locked` | `psql -h 127.0.0.1 -U rp -d rp -c "select version_num from alembic_version"`，`docker compose restart mlflow` |
| MinIO 上传 403 | 检查 `AWS_ACCESS_KEY_ID` 与 `MINIO_ROOT_USER` 是否一致，二者必须同为 `rpadmin` |

**验证**：`curl -sf -o /dev/null -w "%{http_code}\n" http://127.0.0.1:5050/health && mc ls rp | wc -l` → 期望输出 `200` 与 `3`。