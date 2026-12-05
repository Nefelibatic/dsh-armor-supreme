研究平台按 JupyterHub + DockerSpawner + MinIO + 元数据服务四层落，端口、配额、路径在下面定死，模板里那三个 undefined 位给取值方法。

## 研究平台部署 — Technical Reference

### 参数表

| 项 | 值 |
| --- | --- |
| 主机基座 | Ubuntu 22.04.4 LTS / kernel 5.15.0-105 |
| 容器运行时 | Docker 24.0.7 / containerd 1.6.25 / compose v2.24.5 |
| Hub 镜像 | `quay.io/jupyterhub/jupyterhub:4.1.5` |
| 用户运行时镜像 | `research/base:2024.02`（python 3.11.7 / R 4.3.2 / CUDA 12.3） |
| Hub 监听 | `0.0.0.0:8000`，路径前缀 `/hub/` |
| 对象存储 | MinIO `RELEASE.2024-01-16T16-07-38Z`，S3 API `:9000`，console `:9001` |
| 元数据服务 | FastAPI `:8081`，Postgres 16.2 `:5432`，库名 `meta` |
| 单用户配额 | cpu 4.0 / mem 8G / gpu 1（`c.DockerSpawner.cpu_limit`） |
| 工作区挂载 | 命名卷 `research-user-{username}` → 容器内 `/home/jovyan/work` |
| 宿主数据盘 | `/srv/research/data`，XFS，`noatime`，单卷 4 TB |
| 空闲回收 | 空闲 3600 s cull，硬上限 86400 s |
| 审计日志 | `/var/log/research/audit.jsonl`，保留 180 天 |

三个待定项取值方法：
- **规模**（并发用户数）→ 按 `并发数 × 8G` 定内存，按 `并发数 × 4 vCPU × 1.4` 定核数。例：30 并发 → 240 G / 168 vCPU。
- **GPU 分配** → `c.DockerSpawner.extra_host_config = {"device_requests":[{"count":1,"capabilities":[["gpu"]]}]}`，卡数不足时降到 `count:-1` 排队。
- **认证源** → LDAP 填 `c.LDAPAuthenticator.server_address`，OIDC 填 `c.OAuthenticator.client_id`。例：`ldap://10.0.0.12:389`。

### 部署文件

```yaml
# /srv/research/deploy/compose.yml
name: research-platform
services:
  hub:
    image: quay.io/jupyterhub/jupyterhub:4.1.5
    restart: unless-stopped
    ports: ["8000:8000"]
    volumes:
      - ./jupyterhub_config.py:/srv/jupyterhub/jupyterhub_config.py:ro
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - hub-db:/srv/jupyterhub/db
    command: jupyterhub -f /srv/jupyterhub/jupyterhub_config.py

  minio:
    image: minio/minio:RELEASE.2024-01-16T16-07-38Z
    restart: unless-stopped
    command: server /data --console-address ":9001"
    environment:
      MINIO_ROOT_USER: research
      MINIO_ROOT_PASSWORD: ${MINIO_ROOT_PASSWORD:?set in .env}
    ports: ["9000:9000", "9001:9001"]
    volumes: ["minio-data:/data"]

  meta:
    build: ./meta
    restart: unless-stopped
    ports: ["8081:8081"]
    environment:
      DATABASE_URL: postgresql://meta:${PG_PASSWORD:?set in .env}@pg:5432/meta
    depends_on: [pg]

  pg:
    image: postgres:16.2
    restart: unless-stopped
    environment:
      POSTGRES_USER: meta
      POSTGRES_PASSWORD: ${PG_PASSWORD}
      POSTGRES_DB: meta
    volumes: ["pg-data:/var/lib/postgresql/data"]

volumes:
  hub-db: {}
  minio-data: {}
  pg-data: {}
```

```python
# /srv/research/deploy/jupyterhub_config.py
c = get_config()  # noqa

c.JupyterHub.bind_url = "http://0.0.0.0:8000"
c.JupyterHub.db_url = "sqlite:////srv/jupyterhub/db/jupyterhub.sqlite"
c.JupyterHub.cookie_secret_file = "/srv/jupyterhub/db/jupyterhub_cookie_secret"

c.JupyterHub.spawner_class = "dockerspawner.DockerSpawner"
c.DockerSpawner.image = "research/base:2024.02"
c.DockerSpawner.network_name = "research-platform_default"
c.DockerSpawner.remove = True
c.DockerSpawner.pull_policy = "IfNotPresent"
c.DockerSpawner.volumes = {"research-user-{username}": "/home/jovyan/work"}

c.DockerSpawner.mem_limit = "8G"
c.DockerSpawner.cpu_limit = 4.0
c.DockerSpawner.extra_host_config = {
    "device_requests": [{"count": 1, "capabilities": [["gpu"]]}],
    "pids_limit": 2048,
    "read_only": False,
}

c.Spawner.start_timeout = 180
c.Spawner.http_timeout = 90

c.JupyterHub.services = [
    {"name": "culler", "command": ["cull-idle", "--timeout=3600", "--url=http://hub:8080/hub/api"]},
]
c.JupyterHub.load_roles = [
    {"name": "culler", "scopes": ["read:users", "admin:servers"], "services": ["culler"]},
]
```

```bash
# 构建用户运行时镜像
cd /srv/research/images && docker build -t research/base:2024.02 -f Dockerfile.base .

# 引导启动（.env 里放 MINIO_ROOT_PASSWORD / PG_PASSWORD）
cd /srv/research/deploy && docker compose up -d --wait

# 建一次性管理员
docker compose exec hub jupyterhub token admin --user admin --lifetime 86400 2>/dev/null || \
  docker compose exec hub jupyterhub add admin

# 建 MinIO 桶与只读策略
docker compose exec minio mc alias set local http://127.0.0.1:9000 research "$MINIO_ROOT_PASSWORD"
docker compose exec minio mc mb local/research-datasets
docker compose exec minio mc anonymous set download local/research-datasets
```

### 失败分支

| 现象 | 判据 | 处置 |
| --- | --- | --- |
| `hub` 起来但 8000 无响应 | `docker compose logs hub \| grep -i "sqlite\|permission"` | `chown -R 1000:1000 /srv/research/deploy/hub-db` 后重建 |
| spawn 卡在 `pending` | `docker logs jupyter-admin` 出现 `no such image` | 先 `docker pull research/base:2024.02`，再 `pull_policy: Always` 复跑 |
| GPU 容器退 1 | `device_requests` 报 `could not select device driver` | 装 `nvidia-container-toolkit`，`systemctl restart docker` |
| MinIO 403 匿名读 | `mc anonymous get local/research-datasets` 非 download | 重跑 `mc anonymous set download` |
| 用户卷权限错 | 容器内 `/home/jovyan/work` 不可写 | `docker run --rm -v research-user-<u>:/w alpine chown -R 1000:1000 /w` |

### 验证

```bash
curl -sf http://127.0.0.1:8000/hub/health && curl -sf http://127.0.0.1:9000/minio/health/live && \
curl -sf http://127.0.0.1:8081/healthz && echo PASS
```

返回 `PASS` 且三步均为 HTTP 200 即部署完成。

备注：模板里三个 `undefined` 是未定项，取值方法已并入参数表；规模、GPU、认证源一旦确定，只改表内对应行与 `jupyterhub_config.py` 里同名字段，其余不动。