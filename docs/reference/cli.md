# CLI 参考

## 平台与前提

npm 包为 `@jeffusion/bungee`，可执行命令为 `bungee`，需要 Node.js 22 或更高版本，没有 npm 运行时依赖。可以用 `npx @jeffusion/bungee@latest <command>` 直接调用，或用 `npm install -g @jeffusion/bungee@latest` 安装后调用 `bungee`。`bungee --version` 显示 npm CLI 版本，不是本机选中的运行时版本。

本地运行时支持 Linux x64 和 arm64（glibc 或 musl），以及 macOS x64 和 arm64。Linux x64 发行包采用 Bun 的 baseline 构建以降低 CPU 指令集要求，仍需兼容的 CPU、内核和 libc。`init` 首次安装运行时和 `upgrade` 显式更新都需要 `tar`，`logs --follow` 需要 `tail`。

`oauth-callback`、`config export` 和 `config import` 不依赖本地 Bungee 运行时，包括在 Windows 上；配置导入和导出仍要求客户端能访问目标实例的管理服务。Docker 和 CLI 部署方式见[部署指南](../guides/deployment.md)。

## 命令总览

参数以 [CLI 入口](../../packages/cli/src/index.ts)为准。

| 命令 | 用途 |
| --- | --- |
| `bungee init` | 按需安装运行时，初始化配置库、插件状态库和插件加密密钥 |
| `bungee upgrade` | 显式更新运行时到最新稳定版，可能重启运行中的实例 |
| `bungee start` | 在后台启动守护进程 |
| `bungee stop` | 停止守护进程 |
| `bungee restart` | 停止并重新启动守护进程 |
| `bungee status` | 查询守护进程状态、版本、监听地址和就绪状态 |
| `bungee logs` | 查看守护进程日志 |
| `bungee ui` | 打开管理界面或给出可手动访问的 URL |
| `bungee config export` | 将管理服务的配置导出为 JSON 文件 |
| `bungee config import` | 将 JSON 配置提交给管理服务保存 |
| `bungee oauth-callback` | 接收一次 ChatGPT OAuth 登录的本机浏览器回调 |
| `bungee recover` | 离线恢复管理身份或插件状态，或解除强制管理认证 |

## 命令详解

### `bungee init`

在启动之前执行。安装根中没有 `version.txt` 时，`init` 从 GitHub Releases 下载并校验适合本机的最新稳定版运行时和随附插件，安装成功后才初始化密钥和数据库；下载失败不会创建这些文件。已有可用运行时时离线复用，不检查新版本，也不升级。

若 `version.txt` 无效或不可读，请检查该文件和安装根权限；若版本记录有效但运行时不完整，停机后可用 [`bungee upgrade --force`](#bungee-upgrade) 安装最新稳定版。`init` 不会静默重装。更新锁已被占用时，`init` 拒绝执行；首次安装时若存在守护进程记录 `run/daemon.json`，也会拒绝安装。初始化 SQLite 时运行时仍会获取 master 和 ingress 实例锁，因此已有实例必须先停止。

`init` 幂等初始化配置库及其同目录下的 `plugin-state.db`，并在同一目录持久化 `plugin-secrets.key`。它不创建管理员、代理 API Key 或遥测数据库 `access.db`；`access.db` 由运行时启动观测 Worker 时创建。

- `--plugin-secrets-key <base64>`：提供 32 字节密钥的标准 Base64 编码，优先于进程环境变量 `BUNGEE_PLUGIN_SECRETS_KEY`。全新初始化时两者均未提供才生成 32 字节随机密钥。
- 密钥保存在仅所有者可读写的 `0600` 普通文件中。命令只输出文件路径，不输出密钥。
- 重复初始化复用现有密钥。提供不同密钥、格式无效或现有密钥文件不安全时，命令报错且不替换文件。若配置库或插件状态库已存在但密钥文件缺失，必须提供原密钥，不生成替代密钥。
- `start`、`restart` 和 `recover` 只读取持久化密钥，不从调用环境覆盖，也不在缺失时生成。备份数据库时同时备份密钥，恢复时使用与数据库匹配的密钥。

### `bungee upgrade`

从 GitHub 下载最新稳定版，安装运行时可执行文件与随版本发布的插件，并等待操作结果。发行包为 `.tar.gz`，缺少必需发行资产的版本不能安装。实例停止时只安装并选择版本，不启动实例；实例运行时，只有受支持的 Linux/macOS 原生二进制部署支持在线更新并重启。

- `-f, --force`：目标稳定版与当前版本相同时也重新下载安装；不用于降级或修复无效的 `version.txt`。

`start`、`restart` 和 `recover` 使用本机已选中的发行版，不下载运行时。只更新 npm CLI 不会改变选中的运行时。更新会中断运行中的服务；更新前应备份数据库和配套密钥。更新失败不会自动选择旧二进制，因为新运行时可能已迁移数据库。重启结果未知时，先核对实例状态、实际运行版本和健康，再决定是否重试。

### `bungee start`

在后台启动选中的运行时。若系统不能安全确认现有守护进程的身份，不启动另一个实例。

- `-p, --port <port>`：覆盖公开代理（ingress）端口，范围为 1–65535，未配置时为 `8088`。不改变管理监听端口。
- `-w, --workers <count>`：覆盖 Worker 进程数，范围为 1–64，未配置时为 `2`。

### `bungee stop`

停止本机 CLI 管理的守护进程。没有命令专用参数。命令核对进程身份后发送停止请求；无法安全确认身份或确认停止时报告失败，不把发出请求视为已停止。

### `bungee restart`

先停止守护进程，再按当前启动设置启动选中的运行时。如果停止失败，不启动另一个实例。

- `-p, --port <port>`：覆盖公开代理（ingress）端口，范围为 1–65535，未配置时为 `8088`。不改变管理监听端口。
- `-w, --workers <count>`：覆盖 Worker 进程数，范围为 1–64，未配置时为 `2`。

### `bungee status`

没有命令专用参数。命令分别显示守护进程状态、选中的运行时版本和实际运行版本。实际运行版本、管理和代理监听地址，以及管理面和数据面的就绪状态，只从与该实例绑定的私有认证控制接口获取；获取不到时显示 `unavailable`。通配地址表示监听绑定，不是可公开访问的 URL；确认进程身份不代表服务已就绪。

进程身份无法确认时，命令报告 `Unknown`，不要再启动一个实例。管理监听的 `/health/management` 和 `/health/data` 分别提供管理面和数据面就绪检查；数据面监听上的 `/health` 是普通代理路径，仍受对应路由的访问控制约束。

### `bungee logs`

- `-f, --follow`：持续跟踪日志，需要 `tail`。
- `-n, --lines <number>`：读取的行数，须为正的安全整数，默认为 `50`。
- `-e, --error`：读取 stderr 日志；默认读取 stdout 日志。

不使用 `--follow` 时最多读取文件尾部 2 MiB；所请求的行超出此范围时提示截断。守护进程以追加方式写入两个文件，不自动轮转，重命名也不会让它重新打开日志文件。

### `bungee ui`

打开管理界面。系统没有可用的打开器时，命令打印 URL 并提示在浏览器中手动访问。命令不会启动管理服务。

- `-p, --port <port>`：目标管理端口，默认 `8089`。
- `-H, --host <host>`：目标管理主机，默认 `localhost`。

### `bungee config export`

向目标管理服务请求当前配置快照并写入本机 JSON 文件。配置快照不包含插件业务状态或秘密，不能替代数据库备份。

- `-o, --file <path>`：输出文件，必填。
- `-p, --port <port>`：目标管理端口，默认 `8089`。
- `-H, --host <host>`：目标管理主机，默认 `localhost`。
- `-t, --token <token>`：可选的 Bearer 管理员会话；启用管理认证时需要提供。

### `bungee config import`

读取 JSON 配置快照，以目标实例的当前修订号为前提提交。收到保存确认后输出 `Config saved from <file>`；保存不等于配置已生效，生效状态以管理界面为准。如果无法确认导入结果，先查询已保存的配置，再决定是否重试，不要反复导入同一文件。

- `-f, --file <path>`：输入文件，必填。
- `-p, --port <port>`：目标管理端口，默认 `8089`。
- `-H, --host <host>`：目标管理主机，默认 `localhost`。
- `-t, --token <token>`：可选的 Bearer 管理员会话；启用管理认证时需要提供。

### `bungee oauth-callback`

在打开可选 [ChatGPT OAuth 插件](../../plugins/chatgpt-oauth/README.md#登录与绑定)授权链接的同一台机器上运行。命令只监听 `127.0.0.1:1455`，收到一次有效的 `GET /auth/callback` 后退出；取消或超过 5 分钟也会退出。不提供修改地址、端口或超时的参数，不交换或保存令牌。

完整回调 URL 输出到 stdout，运行提示输出到 stderr。URL 含敏感的一次性授权码，应保留全部查询参数，仅粘贴到自己的 Bungee 登录窗口，不要写入日志或分享。端口被占用或超时时，解决本地问题后重新发起登录。

### `bungee recover`

要求整个实例停止，并使用原数据库、运行环境和配套加密密钥。配置库默认为 `~/.bungee/data/bungee.db`，可用 `BUNGEE_CONFIG_DB_PATH` 覆盖。CLI 不接受配置路径位置参数或 `--config`。停止确认、操作过程和结果核验见[离线恢复指南](../guides/offline-recovery.md)。

| 参数 | 用途与限制 |
| --- | --- |
| `--plugin <name>` 和 `--action <action>` | 调用管理插件的终端动作。两项必须同时提供，stdin 和 stdout 均须为 TTY，不能与 `--file` 合用。 |
| `--file <path>` | 从当前用户所有的 `0600` 普通文件读取结构化输入；拒绝符号链接和具有多个硬链接的文件。不指定时从 stdin 读取。 |

结构化输入仅接受 `kind: plugin-state` 的 JSON，最多 8192 字节；拒绝所有 `kind: identity` 请求。身份恢复必须通过终端动作。终端输入不保存历史，密码隐藏输入；恢复凭据不通过参数或环境变量传递，也不写入日志。恢复所需插件未安装或不支持指定动作时，命令报错。

用户认证插件的动作由 `--plugin user-auth --action <action>` 指定：

| 动作 | 行为 |
| --- | --- |
| `add-user` | 提示输入用户名、新密码及确认密码；拒绝重复用户名，可在空命名空间创建首个可用账号。 |
| `reset-password` | 提示输入用户名、新密码及确认密码；用户名不存在时报错。保留该用户的 ID、绑定、禁用状态及其他用户的会话，撤销该用户的会话并使旧登录限流失效。 |
| `reset` | 提示输入恢复用户名、新密码、确认密码、恢复原因，以及是否禁用 Turnstile。以原 ID 恢复锚点管理员，撤销全部会话。可修复丢失或损坏的锚点用户或本地凭据，其他损坏状态会使操作失败。除非明确输入 `yes`，否则保留 Turnstile。 |
| `release-auth` | 显式解除强制管理认证，保留身份数据；指定的插件必须是当前选中的管理认证提供方。 |

`add-user` 和 `reset-password` 不要求填写原因。账号动作不自动启用插件，不选择认证提供方，也不解除强制认证。若无法确认存储关闭或恢复结果，先核对状态，不要盲目重复执行。

## 目录布局与持久化本地环境

默认安装根目录为 `~/.bungee`。进程环境变量 `BUNGEE_INSTALL_ROOT` 可整体覆盖发行版、数据、日志和守护进程元数据的根目录。默认路径由 [CLI 路径定义](../../packages/cli/src/config/paths.ts)和[发行版安装实现](../../packages/core/src/updates/installation.ts)指定。

```text
~/.bungee/
├── version.txt
├── .env
├── bungee.log
├── bungee.error.log
├── run/
│   └── daemon.json
├── bin/
│   └── <version>/
│       ├── bungee-<platform>
│       └── plugins/
├── data/
│   ├── bungee.db
│   ├── plugin-state.db
│   └── plugin-secrets.key
└── logs/
    └── access.db
```

`bungee.db` 保存配置，`plugin-state.db` 保存插件状态和秘密，`access.db` 保存遥测。`BUNGEE_CONFIG_DB_PATH` 和 `BUNGEE_ACCESS_DB_PATH` 分别覆盖配置库和遥测库路径；`plugin-state.db` 和 `plugin-secrets.key` 始终位于配置库旁。CLI 传给运行时的数据库路径为绝对路径。`run/daemon.json` 是唯一的本地守护进程元数据文件；CLI 还会核对进程身份。运行时锁文件独立于数据库，Bungee 运行时不得删除。

### 持久化本地环境

只有 `init`、`start`、`restart` 和 `recover` 读取安装根目录下可选的 `.env`。对于同一设置，优先级从高到低为：命令参数 → 显式进程环境 → 安装根 `.env` → 默认值。CLI 启动的原生运行时不会再加载其工作目录下的 `.env`。相对数据库覆盖路径按调用 `bungee` 时的工作目录解析；持久配置宜使用绝对路径。

`.env` 必须是有效 UTF-8，只接受以下 19 个键。支持单行 `KEY=VALUE`、可选的 `export` 前缀、`#` 注释以及单引号或双引号；不展开变量，也不执行 shell 代码。

| 用途 | 允许的键 |
| --- | --- |
| 代理与 Worker | `HOST`、`PORT`、`WORKER_COUNT`、`BUNGEE_RATE_LIMIT_PROFILE` |
| 管理服务 | `BUNGEE_MANAGEMENT_HOST`、`BUNGEE_MANAGEMENT_PORT`、`BUNGEE_PUBLIC_ORIGIN`、`BUNGEE_TRUSTED_MANAGEMENT_PROXIES` |
| 私有监听 | `BUNGEE_MASTER_CONTROL_PORT`、`BUNGEE_INGRESS_SUPERVISION_PORT` |
| 存储与日志 | `BUNGEE_CONFIG_DB_PATH`、`BUNGEE_ACCESS_DB_PATH`、`BUNGEE_BODY_LOG_DIR`、`BUNGEE_HEADER_LOG_DIR`、`BUNGEE_FILE_LOG_DIR`、`LOG_LEVEL` |
| 生命周期超时 | `BUNGEE_STARTUP_APPLY_TIMEOUT_MS`、`BUNGEE_DRAIN_TIMEOUT_MS`、`BUNGEE_SHUTDOWN_TIMEOUT_MS` |

文件必须为当前用户所有的普通文件，硬链接数为 1，组和其他用户不可写，大小最多 64 KiB。符号链接、读取时发生变化的文件、无效语法及名单外的键都会被拒绝；不能在文件中设置内部控制变量或凭据（包括 `BUNGEE_PLUGIN_SECRETS_KEY`），也不能用 `.env` 覆盖持久化密钥。

## 原生运行时入口

以下参数由[原生运行时入口](../../packages/core/src/main.ts)解析，不是 npm CLI 参数。`<runtime>` 指发行版可执行文件，或源码构建产物的 `bun packages/core/dist/main.js`。`<db-path>` 是配置库路径；相对路径按调用时的工作目录解析。

| 调用 | 行为 |
| --- | --- |
| `<runtime> --version` | 输出运行时版本，不启动服务。 |
| `<runtime> --initialize-config <db-path>` | 为已停止的实例初始化 SQLite。原生入口读取提供的 `BUNGEE_PLUGIN_SECRETS_KEY`，但不生成密钥或持久化密钥文件。 |
| `<runtime> --recover <db-path>` | 为已停止的实例从 stdin 读取结构化插件状态恢复请求。 |
| `<runtime> --recover <db-path> --plugin <name> --action <action>` | 在本地终端执行交互式离线恢复动作。 |
| `<runtime> --prepare-runtime-upgrade <db-path>` | 在停机状态下，用目标版本和配套数据库、密钥准备持久化的运行时证明；不下载或选择发行版。 |
| `<runtime> --prepare-runtime-upgrade <db-path> --stopped-docker-container <container-id>` | 准备已停止的 Docker 实例切换；参数为原容器的完整 ID。 |
| `<runtime> oauth-callback` | 不经 npm CLI 运行同一个本机 SIWC 回调接收器。 |

操作前提分别见[离线恢复指南](../guides/offline-recovery.md)、[准备运行时证明格式升级](../guides/offline-recovery.md#准备运行时证明格式升级)与 [Docker Compose 部署](../guides/deployment.md#docker-compose)。

## 管理认证

未启用强制管理认证时，管理服务默认接受匿名访问。[用户认证](../guides/authentication.md#管理认证)（`user-auth`）是可选插件，可在插件中心启用。启用后，导入和导出通过 `--token` 接收 Bearer 管理员会话，不接受代理 API Key。向 `POST /api/auth/login` 提交 `{"username":"…","password":"…","transport":"bearer"}` 可取得会话；启用 Turnstile 时，密码登录还须提交有效的 `turnstileToken`。CLI 不保存会话。

在线停用插件或导入配置都不能解除强制管理认证。主动恢复匿名管理使用停机的 `release-auth` 动作。已安装的认证提供方故障时不会降级为匿名访问；启动时若提供方已不在安装目录中，运行时会清理对应的选择记录，详见[管理能力与健康](../architecture/storage.md#管理能力与健康)。
