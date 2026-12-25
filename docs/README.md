# Documentation

Bungee combines a high-performance reverse proxy core with bundled plugins for AI and LLM gateway workloads. The core runs independently of those plugins. Use the guides to operate an instance, the reference to look up supported interfaces, and the architecture documents to understand runtime boundaries.

## Guides

- [Deploy with Docker](guides/deployment.md)
- [Use the dashboard](guides/dashboard.md)
- [Configure management authentication and Key access](guides/authentication.md)
- [Recover plugin identity or state offline](guides/offline-recovery.md)
- [Troubleshoot readiness and publication](guides/troubleshooting.md)
- [Develop and validate the project](guides/development.md)
- [Create a plugin](guides/plugin-development.md)
- [Measure performance](guides/performance.md)

## Reference

- [Configuration and management API](reference/configuration.md)
- [CLI commands](reference/cli.md)
- [Plugin SDK and manifest](reference/plugin-api.md)
- [Request statistics](reference/statistics.md)
- [LLM protocol adapter](reference/llm-protocol-adapter.md)

## Architecture

- [Process model and configuration publication](architecture/runtime.md)
- [Core capabilities](architecture/core-capabilities.md)
- [Storage, migrations and readiness](architecture/storage.md)
- [Plugin dependencies, services and lifecycle](architecture/plugins.md)
- [Management authentication and data access](architecture/access-control.md)
- [HTTP body ownership and consumers](architecture/http-body.md)
- [WebSocket transport and observation](architecture/websocket.md)

## Bundled plugins

These plugins ship with Bungee. Availability in the installed catalog is not the same as activation; enable and configure the plugins needed for your routes. See [plugin dependencies and lifecycle](architecture/plugins.md).

| Area | Plugin | Role |
| --- | --- | --- |
| AI and upstreams | [`llm-protocol-adapter`](reference/llm-protocol-adapter.md) | Convert among OpenAI Responses, Chat Completions, Anthropic Messages, and Gemini GenerateContent, including Gemini ↔ Responses. |
| AI and upstreams | [`codex-router`](../plugins/codex-router/README.md) | Dispatch Responses requests by model to configured routes or Services. |
| AI and upstreams | [`agy-router`](../plugins/agy-router/README.md) | Add `agy-ext-*` models or replace native models on Antigravity CLI entry routes. |
| AI and upstreams | [`model-mapping`](../plugins/model-mapping/README.md) | Map model names and optionally declare catalog identity. |
| AI and upstreams | [`models-dev`](../plugins/models-dev/README.md) | Share the models.dev catalog, capabilities, and pricing metadata. |
| AI and upstreams | [`chatgpt-oauth`](../plugins/chatgpt-oauth/README.md) | Supply ChatGPT and Codex OAuth managed upstream accounts, separate from management sign-in. |
| Metering and budgets | [`token-metering`](../plugins/token-metering/manifest.json) | Provide shared Token metering to downstream plugins. |
| Metering and budgets | [`token-stats`](../plugins/token-stats/README.md) | Aggregate Token usage and estimate costs from catalog pricing. |
| Metering and budgets | [`token-budget`](../plugins/token-budget/INTEGRATION.md) | Define Token or USD budgets and apply them through routing conditions or plugin bindings. |
| Metering and budgets | [`llm-tps`](../plugins/llm-tps/README.md) | Measure streamed LLM generation speed globally. |
| Access and privacy | [`user-auth`](../plugins/user-auth/README.md) | Authenticate management users independently of data-plane Keys. |
| Access and privacy | [`key-access`](../plugins/key-access/manifest.json) | Manage API Keys, permissions, and route protection. |
| Access and privacy | [`key-rate-limit`](../plugins/key-rate-limit/manifest.json) | Apply per-Key rate limits to protected requests. |
| Access and privacy | [`request-body-redaction`](../plugins/request-body-redaction/README.md) | Redact matching JSON string values before forwarding. |
| Observability | [`request-logs`](../plugins/request-logs/README.md) | Inspect access records, WebSocket records, and upstream attempts. Enabled by default when available. |

## Packages and project conventions

- [LLM protocol conversion package](../packages/llms/README.md)
- [Shared types and file contracts](../packages/types/README.md)
- [Dashboard and plugin UI SDK](../packages/ui/README.md)

- [Industrial design system](../packages/ui/docs/INDUSTRIAL_DESIGN_SYSTEM.md)
- [Agent entry and repository rules](../AGENTS.md)
