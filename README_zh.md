# Bungee

**高性能反向代理底座，随项目交付插件化 AI / LLM 网关。**

[![CI 状态](https://github.com/jeffusion/bungee/actions/workflows/ci.yml/badge.svg)](https://github.com/jeffusion/bungee/actions/workflows/ci.yml) [![GitHub 发行版](https://img.shields.io/github/v/release/jeffusion/bungee)](https://github.com/jeffusion/bungee/releases) [![MIT 许可证](https://img.shields.io/github/license/jeffusion/bungee)](LICENSE) [![GitHub Stars](https://img.shields.io/github/stars/jeffusion/bungee?style=social)](https://github.com/jeffusion/bungee/stargazers)

[English](README.md) | 简体中文

![大模型网关仪表板，展示流量拓扑、生成速度、Token 用量和上游分布](docs/showcase/bungee-01-dashboard.png)

## Bungee 能做什么

**反向代理底座。** Bungee 基于 Bun 和 TypeScript，支持 HTTP 和 SSE 流式转发，可按路由启用 WebSocket。路由可以直连端点，也可以引用可复用、可嵌套的服务。核心负责请求与响应改写、负载均衡、健康检查、重试和故障转移。入口、管理面和数据面 Worker 各司其职，发布配置修订时不替换公共监听器；排空中的 Worker 上仍可能有连接需要重连。

**AI / LLM 网关。** 随项目交付的插件提供协议转换、模型路由与映射、托管上游账号、Token 计量、预算和流式生成速度监测。普通反向代理无需启用这些能力；按需启用并配置插件。协议适配覆盖 OpenAI Responses、Chat Completions、Anthropic Messages 和 Gemini GenerateContent，具体方向见[支持的转换路径](docs/reference/llm-protocol-adapter.md)。

## 随项目交付的插件

| 领域 | 插件 |
| --- | --- |
| AI 与上游 | [协议适配](docs/reference/llm-protocol-adapter.md)、[Codex 路由](plugins/codex-router/README.md)、[Antigravity 路由](plugins/agy-router/README.md)、[模型映射](plugins/model-mapping/README.md)、[models.dev 目录](plugins/models-dev/README.md)、[ChatGPT 与 Codex OAuth 上游](plugins/chatgpt-oauth/README.md) |
| 计量与预算 | [Token 计量服务](plugins/token-metering/manifest.json)、[Token 统计与费用估算](plugins/token-stats/README.md)、[按 Key 的 Token 与费用预算](plugins/token-budget/INTEGRATION.md)、[流式生成速度](plugins/llm-tps/README.md) |
| 访问与隐私 | [管理认证](plugins/user-auth/README.md)、[API Key 访问控制](plugins/key-access/manifest.json)、[按 Key 限速](plugins/key-rate-limit/manifest.json)、[请求体脱敏](plugins/request-body-redaction/README.md) |
| 可观测性 | [请求日志与上游尝试时间线](plugins/request-logs/README.md) |

完整清单及各插件的职责见[插件索引](docs/README.md#bundled-plugins)。

## AI / LLM 网关核心插件

以下能力随项目交付，由插件提供；普通反向代理不依赖它们，按网关用途启用并配置即可。

- **[LLM 协议适配器](docs/reference/llm-protocol-adapter.md)。** 支持 OpenAI Responses、Chat Completions、Anthropic Messages 和 Gemini GenerateContent 四种协议互转，包括 Gemini ↔ Responses。转换覆盖请求及 JSON、SSE 响应，同协议透传。输入和工具仍须满足目标协议的语义约束。插件依赖 `models-dev`，既支持显式绑定，也为其他插件提供转换服务。
- **[Codex Router](plugins/codex-router/README.md)。** 在 Responses 入口路由的「插件」区新增非 OpenAI 模型或替换 OpenAI 原生模型，可将请求转给使用上述任一协议的路由或服务。入口只接受 Responses，不提供 Chat Completions 或 Messages 入站。绑定复用 models.dev 目录，支持工具白名单（`allowedTools`）、可选有损续聊及符合条件的 Agent 协作原生中继。API Key 模式不保证自动将新增模型列入 Codex 的选择器。
- **[Antigravity Router（AGY）](plugins/agy-router/README.md)。** Antigravity CLI 的 Google 账号模式通过 `CLOUD_CODE_URL` 接入。从插件管理或已保存路由绑定旁的「前往设置」进入 `/#/plugins/agy-router/settings`，可新增 `agy-ext-*` 模型或替换原生 ID。目录绑定按模型能力发布思考档位；加入规划者或执行者列表需要 Google 账号已开启 Orchestrator 模型选择。目标使用各自的凭据，支持 Chat Completions、Gemini GenerateContent 和基于 HTTP SSE 的 Responses；未绑定的原生模型请求和账号、额度请求仍发往 Cloud Code。插件依赖 `models-dev` 与 `llm-protocol-adapter`。
- **[ChatGPT OAuth](plugins/chatgpt-oauth/README.md)。** 将 ChatGPT 账号作为托管上游，与仪表板管理登录分离。「使用 ChatGPT 登录」（`chatgpt-siwc`，`api.openai.com`）和 Codex OAuth（`chatgpt`，`chatgpt.com`）的凭据不可互换。插件负责加密保存令牌、到期刷新、适配请求路径，并在仪表板提供额度卡片。
- **模型目录与映射。** [models.dev](plugins/models-dev/README.md) 共享模型能力、上下文窗口和参考价格；[模型映射](plugins/model-mapping/README.md) 在配置的作用域内改写模型名，并可声明供计量和协议适配使用的目录身份。
- **用量、预算与生成速度。** [Token 计量](plugins/token-metering/manifest.json) 提供全局共享的用量解析服务；[Token 统计](plugins/token-stats/README.md) 按时间、模型和 Key 展示用量，费用是估算值而非提供商账单。[Token 预算](plugins/token-budget/INTEGRATION.md) 为受保护路由上的 Key 执行 Token 或 USD 限额，可按 UTC 日、周、月计算，也可设累计限额。[LLM 生成速度](plugins/llm-tps/README.md) 提供总览、端点、模型和路由四张流式生成速度卡片。
- **访问、脱敏与日志。** [管理认证](plugins/user-auth/README.md) 与数据面的 [API Key 和路由保护](plugins/key-access/manifest.json)、[按 Key 限速](plugins/key-rate-limit/manifest.json) 分开。[请求脱敏](plugins/request-body-redaction/README.md) 在转发前替换匹配的 JSON 字符串并提供本地预览，不保证清除原始请求日志中的内容。[请求日志](plugins/request-logs/README.md) 插件可用时默认启用，展示请求与上游重试时间线。

## 快速开始

### CLI

npm CLI 管理 Linux 和 macOS 上的本机运行时。容器部署使用下方独立的 Docker Compose 流程。

```bash
npx @jeffusion/bungee@latest upgrade
npx @jeffusion/bungee@latest init
npx @jeffusion/bungee@latest start
npx @jeffusion/bungee@latest status
```

`upgrade` 安装并选择运行时发行版，日常启动不会下载发行版。`init` 建立配置库和插件状态库，并持久化私有的插件加密密钥。初始化、导入导出和守护命令见 [CLI 参考](docs/reference/cli.md)。

### Docker Compose

初始化前设置稳定、私密的 `BUNGEE_PLUGIN_SECRETS_KEY`：

```bash
docker compose run --rm --no-deps bungee ./docker-entrypoint.sh --initialize-config /usr/app/data/bungee.db
docker compose up -d
```

卷路径、健康检查和容器内二进制更新行为见 [Docker 指南](README.docker.md)。

### 从源码运行

使用 [package.json](package.json) 固定的 Bun 版本。首次运行源码前先完整构建。以下示例使用独立数据目录及环回监听；请私密保存生成的密钥。再次使用这份数据时沿用原密钥。如果所用端口已被占用，先为开发实例另选端口。

```bash
bun install --frozen-lockfile
bun run build

export BUNGEE_DEV_DIR="$(mktemp -d)"
export BUNGEE_PLUGIN_SECRETS_KEY="$(openssl rand -base64 32)"
export BUNGEE_CONFIG_DB_PATH="$BUNGEE_DEV_DIR/data/bungee.db"
export BUNGEE_ACCESS_DB_PATH="$BUNGEE_DEV_DIR/logs/access.db"
export HOST=127.0.0.1 BUNGEE_MANAGEMENT_HOST=127.0.0.1
bun packages/core/src/main.ts --initialize-config "$BUNGEE_CONFIG_DB_PATH"
bun run dev
```

### 监听、访问与存储

- 在 `http://127.0.0.1:8089/` 打开仪表板。公共代理默认使用 `8088`，不提供管理路由。独立运行时，代理默认监听所有接口，管理监听默认绑定环回；随仓 Compose 配置也默认仅在宿主环回发布管理端口。
- 管理默认匿名，新路由默认公开。对外开放管理前，启用 [`user-auth`](docs/guides/authentication.md) 并创建或验证管理员。数据面访问由 `key-access` 单独控制；路由是否受保护与每个 Key 获准访问的范围分别配置，撤销最后一个 Key 不会使受保护路由公开。
- `bungee.db` 保存带修订号的配置，`plugin-state.db` 保存插件状态和加密凭据，`access.db` 保存遥测。CLI 默认把前两者放在 `~/.bungee/data/`，把遥测放在 `~/.bungee/logs/`。备份数据库时也要保留加密密钥。导入导出使用经校验的配置快照，不把 YAML 或 JSON 当作运行时配置文件。详见[存储架构](docs/architecture/storage.md)与[部署指南](docs/guides/deployment.md)。

## 界面展示

截图使用简体中文界面和本地演示数据。插件页面和卡片随插件启用状态与配置变化。

<details>
<summary>路由与服务</summary>

![路由列表，展示目标类型、功能和健康状态](docs/showcase/bungee-02-routes.png)
![路由编辑器中的模型映射、协议适配和生成速度设置](docs/showcase/bungee-03-route-editor.png)
![服务列表，展示上游预览、引用和健康状态](docs/showcase/bungee-04-services.png)
![服务编辑器中的上游目标，以及流量调度和健康检查入口](docs/showcase/bungee-05-service-editor.png)

</details>

<details>
<summary>请求日志与插件管理</summary>

![请求日志列表，展示筛选条件、请求结果和上游尝试](docs/showcase/bungee-06-logs.png)
![请求详情时间线，首次上游响应为 503，重试成功返回 200](docs/showcase/bungee-07-log-detail.png)
![15 个随项目交付的插件，提供搜索、状态筛选和启用开关](docs/showcase/bungee-08-plugins.png)

</details>

<details>
<summary>AI 路由、用量、访问与托管上游</summary>

![Antigravity 模型路由设置，展示新增、替换、规划者和执行者角色及转发预览](docs/showcase/bungee-17-agy-router.png)
![Codex 模型路由编辑器，展示新增、替换及目标服务和协议](docs/showcase/bungee-18-codex-router.png)
![Token 统计，展示用量趋势与模型分布](docs/showcase/bungee-09-token-stats.png)
![针对 API Key 的 Token 预算策略](docs/showcase/bungee-10-token-budget.png)
![API Key 列表和独立的路由访问选项卡](docs/showcase/bungee-11-key-access.png)
![请求脱敏编辑器及本地 JSON 预览中的三处替换](docs/showcase/bungee-12-request-redaction.png)
![尚未添加账号的 ChatGPT 账号管理页](docs/showcase/bungee-13-chatgpt-oauth.png)

</details>

<details>
<summary>全局设置、菜单与设计参考</summary>

![全局请求限制、日志与 WebSocket 设置](docs/showcase/bungee-14-config.png)
![菜单编辑器，展示导航分组及页面条目](docs/showcase/bungee-15-menus.png)
![可交互的设计参考，展示颜色、字体与界面组件](docs/showcase/bungee-16-design-system.png)

</details>

## 文档

- [文档索引](docs/README.md)与[仪表板指南](docs/guides/dashboard.md)
- [配置与管理 API](docs/reference/configuration.md)、[插件 SDK](docs/reference/plugin-api.md)与[插件开发](docs/guides/plugin-development.md)
- [核心能力](docs/architecture/core-capabilities.md)与[运行时架构](docs/architecture/runtime.md)

目前不提供专用 gRPC 代理模式、自动 TLS 证书配置或 Prometheus 指标导出。

## 贡献

请遵循[开发指南](docs/guides/development.md)和 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/v1.0.0/)。较大变更请先[开议题](https://github.com/jeffusion/bungee/issues/new/choose)，修改行为时请附上相应测试。

## 许可证

[MIT](LICENSE)
