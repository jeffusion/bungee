# Bungee

**A high-performance reverse proxy with a bundled, plugin-based AI and LLM gateway.**

[![CI status](https://github.com/jeffusion/bungee/actions/workflows/ci.yml/badge.svg)](https://github.com/jeffusion/bungee/actions/workflows/ci.yml) [![GitHub release](https://img.shields.io/github/v/release/jeffusion/bungee)](https://github.com/jeffusion/bungee/releases) [![MIT license](https://img.shields.io/github/license/jeffusion/bungee)](LICENSE) [![GitHub stars](https://img.shields.io/github/stars/jeffusion/bungee?style=social)](https://github.com/jeffusion/bungee/stargazers)

English | [简体中文](README_zh.md)

![LLM gateway dashboard with traffic topology, generation speed, Token usage, and upstream distribution](docs/showcase/bungee-01-dashboard.png)

## What Bungee does

**Reverse proxy core.** Built with Bun and TypeScript, Bungee proxies HTTP and SSE streams, with opt-in WebSocket forwarding per route. Routes can target endpoints directly or reference reusable Services, including nested Services. The core handles request and response rewriting, load balancing, health checks, retries, and failover. Independent ingress, management, and data workers let Bungee publish configuration revisions without replacing the public listener. Connections on draining workers may still need to reconnect.

**AI and LLM gateway.** Bundled plugins add protocol conversion, model routing and mapping, managed upstream accounts, Token metering, budget enforcement, and streaming speed measurement. These capabilities are not core routing requirements: enable and configure the plugins you need. Protocol conversion covers OpenAI Responses and Chat Completions, Anthropic Messages, and Gemini GenerateContent, subject to the [supported conversion paths](docs/reference/llm-protocol-adapter.md).

## Bundled plugins

| Area | Plugins |
| --- | --- |
| AI and upstreams | [Protocol adapter](docs/reference/llm-protocol-adapter.md), [Codex Router](plugins/codex-router/README.md), [Antigravity Router](plugins/agy-router/README.md), [Model mapping](plugins/model-mapping/README.md), [models.dev catalog](plugins/models-dev/README.md), [ChatGPT and Codex OAuth upstreams](plugins/chatgpt-oauth/README.md) |
| Metering and budgets | [Token metering service](plugins/token-metering/manifest.json), [Token statistics and cost estimates](plugins/token-stats/README.md), [Per-Key Token and cost budgets](plugins/token-budget/INTEGRATION.md), [Streaming generation speed](plugins/llm-tps/README.md) |
| Access and privacy | [Management authentication](plugins/user-auth/README.md), [API Key access](plugins/key-access/manifest.json), [Per-Key rate limits](plugins/key-rate-limit/manifest.json), [Request body redaction](plugins/request-body-redaction/README.md) |
| Observability | [Request logs and upstream attempt timelines](plugins/request-logs/README.md) |

See the [plugin index](docs/README.md#bundled-plugins) for the full catalog.

## Core AI and LLM gateway plugins

These plugins ship with Bungee but are not required for ordinary reverse proxying. Configure the ones your gateway needs.

- **[LLM protocol adapter](docs/reference/llm-protocol-adapter.md).** Convert between OpenAI Responses, Chat Completions, Anthropic Messages, and Gemini GenerateContent, including Gemini ↔ Responses. It converts requests and JSON or SSE responses, and passes through same-protocol traffic. Inputs and tools must be representable in the target protocol. The adapter depends on `models-dev` and supports both explicit bindings and a shared conversion service for other plugins.
- **[Codex Router](plugins/codex-router/README.md).** In the Responses route editor's plugin section, add a non-OpenAI model or replace a native OpenAI model with a binding to a route or Service. Targets can speak any of the four protocols above; the entry accepts Responses, not Chat Completions or Messages. Bindings use the models.dev catalog and can restrict tools (`allowedTools`), opt into lossy continuation, or use a native relay for eligible agent collaboration. API Key mode does not guarantee automatic discovery in the Codex model picker.
- **[Antigravity Router (AGY)](plugins/agy-router/README.md).** Point Antigravity CLI in Google account mode to the gateway with `CLOUD_CODE_URL`. Open `/#/plugins/agy-router/settings` from Plugin Management or via **Open settings** next to a saved route binding to add `agy-ext-*` models or replace native IDs. Catalog bindings advertise supported thinking levels. Planner and executor selection requires a Google account with Orchestrator model selection enabled. Targets use their own credentials and accept Chat Completions, Gemini GenerateContent, or Responses over HTTP SSE. Unbound native model requests and account or quota requests still go to Cloud Code. The plugin depends on `models-dev` and `llm-protocol-adapter`.
- **[ChatGPT OAuth](plugins/chatgpt-oauth/README.md).** Use a ChatGPT account as a managed upstream, separate from dashboard sign-in. Sign in with ChatGPT (`chatgpt-siwc`, `api.openai.com`) and Codex OAuth (`chatgpt`, `chatgpt.com`) use distinct, non-interchangeable credentials. The plugin stores tokens encrypted, refreshes them, adapts request paths, and adds a quota card to the dashboard.
- **Model catalog and mapping.** [models.dev](plugins/models-dev/README.md) shares model capabilities, context windows, and reference prices. [Model mapping](plugins/model-mapping/README.md) rewrites model names at the configured scope and can declare the catalog identity used by metering and protocol conversion.
- **Usage, budgets, and speed.** [Token metering](plugins/token-metering/manifest.json) provides a shared usage parser. [Token statistics](plugins/token-stats/README.md) breaks down usage by time, model, and Key; costs are estimates, not provider invoices. [Token budgets](plugins/token-budget/INTEGRATION.md) enforce Token or USD limits for Keys on protected routes, with UTC daily, weekly, or monthly periods, or a cumulative limit. [LLM generation speed](plugins/llm-tps/README.md) adds overview, endpoint, model, and route cards for streaming generation.
- **Access, privacy, and request logs.** [Management authentication](plugins/user-auth/README.md) is separate from [API Keys and route protection](plugins/key-access/manifest.json) and [per-Key rate limits](plugins/key-rate-limit/manifest.json). [Request redaction](plugins/request-body-redaction/README.md) replaces matching JSON strings before forwarding and offers a local preview; it does not guarantee removal from original request logs. [Request logging](plugins/request-logs/README.md) is enabled by default when the plugin is available and shows request and upstream retry timelines.

## Quick start

### CLI

The npm CLI manages local Linux and macOS runtimes. For container deployments, use the separate Docker Compose workflow below.

```bash
npx @jeffusion/bungee@latest upgrade
npx @jeffusion/bungee@latest init
npx @jeffusion/bungee@latest start
npx @jeffusion/bungee@latest status
```

`upgrade` selects a runtime release; routine startup does not download one. `init` creates the configuration and plugin-state databases and persists a private plugin encryption key. See the [CLI reference](docs/reference/cli.md) for initialization, import/export, and daemon commands.

### Docker Compose

Set a stable, privately stored `BUNGEE_PLUGIN_SECRETS_KEY` before initializing:

```bash
docker compose run --rm --no-deps bungee ./docker-entrypoint.sh --initialize-config /usr/app/data/bungee.db
docker compose up -d
```

See the [Docker guide](README.docker.md) for volume paths, health checks, and binary update behavior.

### From source

Use the Bun version pinned in [package.json](package.json). Run the full build before the first source launch. The example uses a fresh local data directory and loopback listeners. Keep the generated key private; if reusing the data, reuse its original key. If the ports are already in use, select distinct ports for the development instance.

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

### Listeners, access, and storage

- Open the dashboard at `http://127.0.0.1:8089/`. The public proxy uses port `8088` by default and never serves management routes. The default standalone proxy binds all interfaces; the management listener defaults to loopback. The supplied Compose settings also publish management on host loopback.
- Management starts anonymous and new routes are public unless explicitly protected. Before exposing management, enable [`user-auth`](docs/guides/authentication.md) and create or verify an administrator. For data-plane access, enable `key-access` and set route protection separately from the permissions granted to each Key. Revoking the last Key does not make a protected route public.
- `bungee.db` holds revisioned configuration, `plugin-state.db` holds plugin state and encrypted credentials, and `access.db` holds telemetry. The CLI stores the first two under `~/.bungee/data/` and telemetry under `~/.bungee/logs/`. Back up the encryption key alongside the databases. Import/export uses validated configuration snapshots, not runtime YAML or JSON files. See [storage](docs/architecture/storage.md) and [deployment](docs/guides/deployment.md).

## Dashboard showcase

The screenshots use the Simplified Chinese dashboard and local demo data. Plugin pages and widgets depend on the enabled plugins and their configuration.

<details>
<summary>Routes and services</summary>

![Route inventory with target types, features, and health](docs/showcase/bungee-02-routes.png)
![Route editor with model mapping, protocol conversion, and generation-speed settings](docs/showcase/bungee-03-route-editor.png)
![Service inventory with upstream previews, references, and health](docs/showcase/bungee-04-services.png)
![Service editor showing upstream targets and navigation to traffic scheduling and health checks](docs/showcase/bungee-05-service-editor.png)

</details>

<details>
<summary>Request logs and plugin management</summary>

![Request logs with filters, outcomes, and upstream attempts](docs/showcase/bungee-06-logs.png)
![Request detail timeline showing an upstream 503 followed by a successful 200 retry](docs/showcase/bungee-07-log-detail.png)
![All 15 bundled plugins, with search, status filters, and activation switches](docs/showcase/bungee-08-plugins.png)

</details>

<details>
<summary>AI routing, usage, access, and managed upstreams</summary>

![Antigravity Router settings with added and replaced models, planner and executor roles, and a forwarding preview](docs/showcase/bungee-17-agy-router.png)
![Codex Router editor with added and replaced models, target services, and receiving protocols](docs/showcase/bungee-18-codex-router.png)
![Token statistics with time trends and model breakdown](docs/showcase/bungee-09-token-stats.png)
![Token budget policies for API Keys](docs/showcase/bungee-10-token-budget.png)
![API Key list with a separate tab for route access](docs/showcase/bungee-11-key-access.png)
![Request redaction editor and a local JSON preview with three replacements](docs/showcase/bungee-12-request-redaction.png)
![ChatGPT account management before adding an account](docs/showcase/bungee-13-chatgpt-oauth.png)

</details>

<details>
<summary>System settings, menus, and design reference</summary>

![Global request, logging, and WebSocket settings](docs/showcase/bungee-14-config.png)
![Menu editor with navigation groups and page entries](docs/showcase/bungee-15-menus.png)
![Live design reference with color tokens, typography, and interface components](docs/showcase/bungee-16-design-system.png)

</details>

## Documentation

- [Documentation index](docs/README.md) and [dashboard guide](docs/guides/dashboard.md)
- [Configuration and management API](docs/reference/configuration.md), [plugin SDK](docs/reference/plugin-api.md), and [plugin development](docs/guides/plugin-development.md)
- [Core capabilities](docs/architecture/core-capabilities.md) and [runtime architecture](docs/architecture/runtime.md)

Bungee does not currently provide a dedicated gRPC proxy mode, automatic TLS provisioning, or a Prometheus exporter.

## Contributing

Follow the [development guide](docs/guides/development.md) and [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/). [Open an issue](https://github.com/jeffusion/bungee/issues/new/choose) before substantial changes, and include tests when changing behavior.

## License

[MIT](LICENSE)
