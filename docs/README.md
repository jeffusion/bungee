# Bungee 文档

Bungee 的反向代理核心可独立运行；随项目交付的插件提供 AI 与 LLM 网关等可选能力。按当前任务选读操作指南、接口参考或架构说明。

## 入门与操作指南

- [安装与部署（CLI 与 Docker）](guides/deployment.md)：选择部署方式，初始化、启动并核对服务就绪。
- [使用管理界面](guides/dashboard.md)：配置路由与服务、管理插件并查看运行状态。
- [管理认证与 Key 访问控制](guides/authentication.md)：保护管理界面和代理路由。
- [离线恢复](guides/offline-recovery.md)：在停机状态下恢复插件账号或业务状态。
- [就绪与配置发布排障](guides/troubleshooting.md)：定位启动、发布和数据面异常。
- [开发与验证](guides/development.md)：构建、测试和发布规则。
- [开发插件](guides/plugin-development.md)：新增插件并接入宿主。
- [性能测量](guides/performance.md)：运行和解读性能基准。

## 参数与接口参考

- [配置与管理 API](reference/configuration.md)
- [CLI 命令](reference/cli.md)
- [插件 SDK 与清单](reference/plugin-api.md)
- [请求统计](reference/statistics.md)
- [LLM 协议转换](reference/llm-protocol-adapter.md)

## 架构设计

- [进程模型与配置发布](architecture/runtime.md)
- [反向代理核心能力](architecture/core-capabilities.md)
- [存储、迁移与就绪](architecture/storage.md)
- [插件依赖、服务与生命周期](architecture/plugins.md)
- [管理认证与数据访问](architecture/access-control.md)
- [HTTP 正文的所有权与消费者](architecture/http-body.md)
- [WebSocket 转发与观测](architecture/websocket.md)

## 随项目交付的插件

下列 15 个插件随 Bungee 交付。出现在安装目录中不等于已启用；按需启用并配置。关于依赖、启用与停止行为，见[插件生命周期](architecture/plugins.md)。

| 类别 | 插件 | 职责 |
| --- | --- | --- |
| AI 与上游 | [`llm-protocol-adapter`](reference/llm-protocol-adapter.md) | 在受支持的转换路径上对接 OpenAI Responses、Chat Completions、Anthropic Messages 和 Gemini GenerateContent，包括 Gemini ↔ Responses。 |
| AI 与上游 | [`codex-router`](../plugins/codex-router/README.md) | 按模型将 Responses 请求分发到指定路由或服务。 |
| AI 与上游 | [`agy-router`](../plugins/agy-router/README.md) | 在 Antigravity CLI 入口路由添加 `agy-ext-*` 模型或替换原生模型。 |
| AI 与上游 | [`model-mapping`](../plugins/model-mapping/README.md) | 映射模型名称，可选声明目录身份。 |
| AI 与上游 | [`models-dev`](../plugins/models-dev/README.md) | 提供共享的 models.dev 模型目录、能力与价格元数据。 |
| AI 与上游 | [`chatgpt-oauth`](../plugins/chatgpt-oauth/README.md) | 提供托管的 ChatGPT 与 Codex OAuth 上游账号，独立于管理登录。 |
| 计量与预算 | [`token-metering`](../plugins/token-metering/manifest.json) | 为依赖它的插件提供共享 Token 计量。 |
| 计量与预算 | [`token-stats`](../plugins/token-stats/README.md) | 按 API Key、模型和提供商查询 Token 用量，并按目录或自定义价格估算费用。 |
| 计量与预算 | [`token-budget`](../plugins/token-budget/INTEGRATION.md) | 定义 Token 或美元预算，通过路由条件或插件绑定应用。 |
| 计量与预算 | [`llm-tps`](../plugins/llm-tps/README.md) | 全局测量流式 LLM 的生成速度。 |
| 访问与隐私 | [`user-auth`](../plugins/user-auth/README.md) | 提供独立于数据面 Key 的管理用户认证。 |
| 访问与隐私 | [`key-access`](../plugins/key-access/manifest.json) | 管理 API Key、权限和路由访问保护。 |
| 访问与隐私 | [`key-rate-limit`](../plugins/key-rate-limit/manifest.json) | 对受保护请求按 Key 限流。 |
| 访问与隐私 | [`request-body-redaction`](../plugins/request-body-redaction/README.md) | 转发前脱敏命中的 JSON 字符串值。 |
| 观测 | [`request-logs`](../plugins/request-logs/README.md) | 查看访问、WebSocket 和上游尝试记录；可用时默认启用。 |

## 子包与项目规范

- [CLI 包说明](../packages/cli/README.md)
- [LLM 协议转换包](../packages/llms/README.md)
- [共享类型与文件契约](../packages/types/README.md)
- [UI 设计系统与前端规范](../packages/ui/README.md)
- [工业设计系统](../packages/ui/docs/INDUSTRIAL_DESIGN_SYSTEM.md)
- [Agent 入口与仓库规则](../AGENTS.md)
