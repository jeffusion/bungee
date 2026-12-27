# 安装与部署

| 方式 | 适用场景 | 运行时更新 | 默认数据位置 |
| --- | --- | --- | --- |
| [Docker Compose](#docker-compose) | 已有 Docker 与 Compose 的环境 | 切换发布镜像；容器内在线更新仅保留在当前容器 | `/usr/app/data` 和 `/usr/app/logs` 两个卷 |
| [CLI 部署](#cli-部署) | 在受支持的 Linux 或 macOS 上用 `bungee init` 首次安装并初始化 | `bungee upgrade` 显式更新；支持在线更新的实例也可从管理界面操作 | `~/.bungee/data/` 和 `~/.bungee/logs/` |
| [从源码运行](#从源码运行) | 开发、调试和验证代码 | 更新源码并重新构建，不支持在线安装二进制 | 配置库默认 `data/bungee.db`，观测库默认 `logs/access.db`；建议使用独立目录 |

## Docker Compose

### 初始化、启动与验证

准备 Docker、Docker Compose 和 `openssl`，在仓库根目录使用随仓的 [Compose 文件](../../docker-compose.yml)。默认使用发布镜像，可用 `BUNGEE_VERSION` 选择标签；只有需要本地镜像时才先运行 `docker compose build`。

1. **准备 `.env` 和密钥。** 如果没有 `.env`，从 [`.env.example`](../../.env.example) 创建；不要覆盖已有文件。

   ```bash
   if [ ! -e .env ] && [ ! -L .env ]; then
     (umask 077; cp .env.example .env)
   fi
   ```

   新实例用 `openssl rand -base64 32` 生成一次密钥，将结果填入 `.env` 中的 `BUNGEE_PLUGIN_SECRETS_KEY` 并妥善保存。复用数据卷时必须沿用原密钥。它用于加密插件凭据，不是管理密码或代理 API Key。

   这个 `.env` 只供 Compose 插值，不会把任意宿主机变量或文件变量传入容器。要传入 `BUNGEE_PUBLIC_ORIGIN` 等可选变量或覆盖 `LOG_LEVEL` 等固定值，请在 Compose 服务的 `environment` 中显式设置，不要挂载 `/usr/app/.env`。

2. **初始化存储。** 首次部署时运行下列命令，成功退出后再启动服务。临时容器退出后自动删除，初始化的数据留在卷中。

   ```bash
   docker compose run --rm --no-deps bungee ./docker-entrypoint.sh --initialize-config /usr/app/data/bungee.db
   ```

3. **启动并确认就绪。** `up -d` 在后台启动服务；用 `ps` 查看状态，等 `bungee` 显示 `healthy`。如果一直未就绪，先查看容器日志，再按[就绪与配置发布排障](troubleshooting.md)定位。

   ```bash
   docker compose up -d
   docker compose ps
   ```

   也可手动执行镜像内的健康脚本。退出码为 0 表示管理面和数据面均已就绪；检查不依赖宿主机发布管理端口。

   ```bash
   docker compose exec bungee /usr/app/healthcheck.sh
   ```

4. **打开管理界面并验证转发。** 默认访问 `http://127.0.0.1:8089/`。在「网关管理 → 路由管理」创建路由（例如 `/demo`），指向容器内的 Bungee 已能访问的 HTTP 上游。等保存发布生效后，访问 `http://127.0.0.1:8088/demo`，核对响应是否符合该上游的预期。需要更详细的界面操作时，见[配置路由与服务](dashboard.md#配置路由与服务)。

### 持久化与日常操作

| 卷 | 容器路径 | 内容 |
| --- | --- | --- |
| `data` | `/usr/app/data` | `bungee.db`（配置）、`plugin-state.db`（插件业务状态和加密凭据） |
| `logs` | `/usr/app/logs` | `access.db`（观测数据）和请求日志文件 |

以下命令按需执行，不是连续步骤：

```bash
# 跟踪服务日志；Ctrl+C 只退出日志查看
docker compose logs -f bungee

# 重启同一容器中的服务
docker compose restart bungee

# 停止并移除容器，保留命名卷
docker compose down
```

`down` 移除容器但保留命名卷；保留数据时不要使用 `down -v`。离线恢复须先停止原实例；临时容器必须使用原卷、原密钥和与原实例实际运行版本相匹配的镜像。不要用空卷执行恢复，且只有恢复成功后才能启动。重置密码、恢复原管理员和退出管理保护的具体步骤见[离线恢复](offline-recovery.md)。

### 更新镜像及停机切换

官方镜像基于 Alpine，使用 tini 启动原生 musl 发行版二进制。`/usr/app/runtime/version.txt` 选择 `bin/<version>/` 下的稳定 `x.y.z` 版本及同目录的 `plugins/`。版本缺失或无效时启动失败，不会自动下载或选择其他版本。

管理界面的[二进制更新](../architecture/runtime.md#二进制更新)只替换当前容器可写层中的运行时和随附插件，不拉取镜像、不访问宿主机。重启同一容器会保留该更新；重建容器会回到所选镜像自带的版本，但保留数据卷。重建或离线恢复前，核对镜像与现有数据库兼容；更新失败不会自动回滚可能已经迁移的数据库。

如果尚未完成的配置发布绑定了旧插件目录，在启动替换镜像前执行停机切换：

1. 记录原容器的完整 64 位小写十六进制 ID，赋给 `stopped_container_id`。停止原容器，在 Docker 宿主机确认其 PID 为零、整个切换期间不会重启，且没有其他运行实例使用同一个数据卷。备份已停机的数据库及侧文件。
2. 将 Compose 指向已存在于本地的替换镜像，保留原数据卷、日志卷和密钥。执行离线准备；它在实例锁保护下记录操作者的停机确认。使用同一个容器 ID 重试会返回原切换结果。

   ```bash
   docker compose run --rm --no-deps --pull never bungee ./docker-entrypoint.sh \
     --prepare-runtime-upgrade /usr/app/data/bungee.db --stopped-docker-container "$stopped_container_id"
   ```

3. 准备成功后，只启动替换实例，不再启动原容器。确认 `/health/data` 返回 `200`，再验证实际代理请求。

   ```bash
   docker compose up -d --no-deps --pull never bungee
   ```

## CLI 部署

准备 Node.js 22 或更高版本。首次安装运行时和显式更新都需要 `tar`。本机守护进程支持 Linux x64/arm64（glibc 或 musl）和 macOS x64/arm64；Linux x64 使用 Bun `baseline` 构建，仍需满足运行时的 CPU、系统和 libc 要求。`logs --follow` 另需 `tail`。

1. **安装 CLI。** npm 包只提供 `bungee` 命令，不包含运行代理服务的原生程序。

   ```bash
   # 安装 bungee 命令
   npm install -g @jeffusion/bungee@latest
   ```

   不想全局安装时，跳过第一条命令，把以下每条命令开头的 `bungee` 换成 `npx @jeffusion/bungee@latest`，例如 `npx @jeffusion/bungee@latest init`。

2. **安装运行时并初始化实例。** 在启动前执行 `init`。首次运行会从 GitHub Releases 下载适合本机的最新稳定版运行时和随附插件；已有可用运行时时则离线复用，不会升级。成功后会列出配置库、插件状态库和密钥的位置，默认都在 `~/.bungee/data/`。如果下载失败，命令不会创建密钥或数据库；解决报错后再继续。若复用数据库，须保留匹配的 `plugin-secrets.key`，不要将密钥内容复制到日志。

   ```bash
   # 按需安装运行时，创建 SQLite 配置库和插件状态库，并持久化加密密钥
   bungee init
   ```

3. **启动并确认就绪。** 启动复用已安装的运行时，不会重新下载。看 `status` 的 `Running version` 和 `Health`：`management` 与 `data` 都应显示 `ready`。如果未就绪或显示 `unavailable`，先查错误日志；状态是 `Unknown` 时不要再启动一个实例。

   ```bash
   # 后台启动服务
   bungee start
   # 查看运行版本、监听地址和就绪状态
   bungee status
   ```

4. **打开管理界面并验证转发。** 默认管理监听为 `127.0.0.1:8089`；`bungee ui` 默认尝试打开 `http://localhost:8089/`，打不开时打印 URL。如果改了监听，用 `status` 的 `Management URL` 手动访问，或为 `ui` 指定 `--host` 和 `--port`。

   ```bash
   # 打开默认地址的管理界面
   bungee ui
   ```

   [配置第一条路由](dashboard.md#配置路由与服务)，指向已能访问的 HTTP 上游，等发布生效后从代理端口 `8088` 请求该路径并核对响应。

### CLI 常用运维命令

| 你想做什么 | 命令 |
| --- | --- |
| 核对实际版本、地址和就绪状态 | `bungee status` |
| 跟踪普通日志或查看错误日志 | `bungee logs --follow` 或 `bungee logs --error` |
| 打开管理界面 | `bungee ui`，非默认监听可加 `--host` 或 `--port` |
| 重启、停止或再次启动 | `bungee restart`、`bungee stop` 或 `bungee start`，按需执行 |
| 更新运行时 | `bungee upgrade` 更新到最新稳定版；已是该版本时可加 `--force` 重装。已运行的实例可能重启，更新前先备份并安排维护时间。 |

默认安装根为 `~/.bungee/`，可在调用 CLI 时显式设置 `BUNGEE_INSTALL_ROOT`。使用同一个安装根管理同一实例，并保留与配置库匹配的 `plugin-secrets.key`。文件布局、已有密钥的初始化选项、配置导入导出及完整参数见 [CLI 参考](../reference/cli.md)；启动设置见[持久化本地环境](../reference/cli.md#持久化本地环境)。

## 从源码运行

按[源码快速开始](../../README.md#from-source)安装依赖、构建，再用独立的数据库目录初始化并启动开发实例。本地服务占用默认端口时，为开发实例选择不同的端口。构建入口、测试与开发约定见[开发指南](development.md)。

## 监听地址与安全边界

- **代理**默认监听 `0.0.0.0:8088`，不提供管理接口。随仓 Compose 将该端口发布到宿主机所有 IPv4 接口。新路由默认公开；如需保护，启用 [`key-access`](authentication.md) 并为路由显式配置访问策略。撤销最后一个 Key 不会把受保护的路由变成公开路由。
- **管理**默认在 `http://127.0.0.1:8089/` 提供界面，另有 `/api`、`/health` 和启用的 iframe 插件资源 `/plugins`。Compose 在容器内监听 `0.0.0.0`，在宿主机默认仅发布到环回。端口冲突时可设置 `BUNGEE_MANAGEMENT_PUBLISH_PORT`；对局域网开放前先配置[管理认证](authentication.md)，按需设置公开 Origin，生产环境建议使用 HTTPS。
- **管理认证**默认不启用。启用「用户认证」插件 `user-auth` 后，管理使用管理员 Cookie 或 Bearer 会话，与代理 Key 独立。已选中的提供方故障不会恢复匿名访问；主动退出保护须走离线流程。插件从安装目录缺失时，启动会清理无效配置引用、保留插件业务状态；更换安装目录或镜像时应核对认证提供方仍在目录中。详见[认证与访问控制](authentication.md)。
- **内部监听**仅供本机进程协调；不要发布私有 master/control 或 ingress 监督端口。

客户端 WebSocket 连接数由「系统管理 → 全局设置」中的 `websocket_max_connections` 控制，默认 512；设为 `null` 可取消附加连接数限制，消息及缓冲预算仍有效。发布配置即可应用，无须重建容器，但 worker 排空可能需要客户端重连。参见[配置参考](../reference/configuration.md)和 [WebSocket 资源与关闭](../architecture/websocket.md#资源与关闭)。

## 环境变量

下表描述部署用变量。CLI 与原生运行时的数据库路径覆盖建议用绝对路径；相对路径按调用工作目录解析。CLI 安装根的 `.env` 只支持[白名单变量](../reference/cli.md#持久化本地环境)，不是 Compose `.env`。配置由 SQLite 与校验后的内存快照管理，不读取 `CONFIG_PATH` 指定的 YAML 或 JSON 运行配置文件。

| 变量 | 默认值 | 用途与限制 |
| --- | --- | --- |
| `BUNGEE_VERSION` | `latest` | Compose 镜像标签，不是容器内运行时版本开关 |
| `GITHUB_REPOSITORY_OWNER` | `jeffusion` | Compose 使用的 GHCR 镜像所属组织或用户 |
| `HOST` / `PORT` | `0.0.0.0` / `8088` | 代理监听；随仓 Compose 的发布映射固定为 8088 |
| `WORKER_COUNT` | `2` | 数据 worker 数量，1–64 |
| `BUNGEE_MANAGEMENT_HOST` / `BUNGEE_MANAGEMENT_PORT` | `127.0.0.1` / `8089` | 管理监听；主机值须为 IP 地址，镜像内默认 `0.0.0.0` |
| `BUNGEE_MANAGEMENT_PUBLISH_HOST` / `BUNGEE_MANAGEMENT_PUBLISH_PORT` | `127.0.0.1` / `8089` | 仅用于 Compose 宿主机发布 |
| `BUNGEE_MASTER_CONTROL_PORT` | `3011` | 私有 master/control 端口，固定监听 `127.0.0.1` |
| `BUNGEE_INGRESS_SUPERVISION_PORT` | `3010` | 私有 ingress 监督端口，固定监听 `127.0.0.1` |
| `BUNGEE_PUBLIC_ORIGIN` | 未设置 | 管理回调及 Cookie/CSRF 使用的公开 HTTP(S) Origin |
| `BUNGEE_TRUSTED_MANAGEMENT_PROXIES` | 未设置 | 以逗号分隔的可信代理 IP 地址，可代为提供单个客户端 IP |
| `BUNGEE_PLUGIN_SECRETS_KEY` | 无 | Docker 必须显式设置；CLI 从初始化时持久化的密钥文件读取 |
| `BUNGEE_CONFIG_DB_PATH` | 原生 `data/bungee.db`；CLI 安装根下 `data/bungee.db` | 配置库路径；镜像默认 `/usr/app/data/bungee.db` |
| `BUNGEE_ACCESS_DB_PATH` | 原生 `logs/access.db`；CLI 安装根下 `logs/access.db` | 观测库路径；镜像默认 `/usr/app/logs/access.db` |
| `BUNGEE_BODY_LOG_DIR` | `access.db` 同级的 `bodies/` | 捕获的正文文件目录 |
| `BUNGEE_HEADER_LOG_DIR` | `access.db` 同级的 `headers/` | 捕获的请求头和响应头文件目录 |
| `BUNGEE_FILE_LOG_DIR` | `access.db` 所在目录 | 文件访问日志目录 |
| `LOG_LEVEL` | `info` | 运行日志级别，随仓 Compose 显式设为 `info` |
| `BUNGEE_INSTALL_ROOT` | CLI `~/.bungee/`；镜像 `/usr/app/runtime` | 版本化运行时安装根 |
| `BUNGEE_STARTUP_APPLY_TIMEOUT_MS` | `30000` | 启动时应用配置的期限，单位 ms |
| `BUNGEE_DRAIN_TIMEOUT_MS` | `30000` | 启动清理和运行时协调的排空期限，单位 ms |
| `BUNGEE_SHUTDOWN_TIMEOUT_MS` | `5000` | 停机协调等待期限，单位 ms |
| `BUNGEE_RATE_LIMIT_PROFILE` | 未设置 | 仅设为 `1` 时采集限流诊断统计，退出时向标准错误输出摘要 |

四个运行时监听端口必须互不相同，取值 1–65535。三个生命周期超时必须是正的安全整数。`BUNGEE_DRAIN_TIMEOUT_MS` 与[配置发布策略](../reference/configuration.md)中默认 `300000` ms 的 `publication.drain_timeout_ms` 不同，后者用于滚动发布的 worker 排空。

## 健康检查

在管理监听上发出 `GET` 或 `HEAD` 请求；成功为 `200`，对应能力不就绪为 `503`。

| 路径 | 检查范围 |
| --- | --- |
| `/health` | 汇总 `live`、`management`、`data` 和 `degraded`；只有存活和管理就绪是返回 `200` 的必要条件，不代表代理可用 |
| `/health/live` | 运行时存活 |
| `/health/management` | 管理能力就绪 |
| `/health/data` | 数据面具备已确认可服务的 worker |

Docker 内置健康脚本将管理通配地址转换为容器环回地址，同时检查管理与数据。若需定位单项异常，可访问对应端点；若要确认某条路由和上游可用，还需发出实际代理请求。

## 备份与恢复

一致性备份前停止整个实例。保留数据和日志目录中的 `bungee.db`、`plugin-state.db`、`access.db` 及 SQLite 侧文件，另存单独配置的正文、头部、文件日志目录和匹配的 `plugin-secrets.key` 或 `BUNGEE_PLUGIN_SECRETS_KEY`。恢复时使用匹配的数据和密钥，并核对运行时版本与数据库兼容再启动。

不要删除正在运行实例的锁文件，也不要通过删除 WAL 文件转换日志模式。观测库的日志模式取决于实际加载的 SQLite 运行时，另装 `sqlite3` 命令不会改变它；模式不兼容时会在迁移前拒绝启动。详见[存储与迁移](../architecture/storage.md)。

只恢复配置时，可使用先前导出的配置快照运行 `bungee config import --file <file>`；它不是完整数据库恢复，也没有自动回滚接口。CLI 的运行时版本切换见 [`bungee upgrade`](../reference/cli.md#bungee-upgrade)。
