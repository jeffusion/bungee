# @jeffusion/bungee-types

TypeScript type definitions for [Bungee](https://github.com/jeffusion/bungee) - a high-performance reverse proxy server.

## Installation

```bash
npm install @jeffusion/bungee-types
# or
bun add @jeffusion/bungee-types
```

## Usage

```typescript
import type { AppConfig } from '@jeffusion/bungee-types';

const config: AppConfig = {
  routes: [
    {
      path: '/api',
      endpoints: [
        { target: 'http://localhost:3000' }
      ]
    }
  ]
};
```

## Available Types

### Core Configuration Types
- `AppConfig` - Main application configuration
- `RouteConfig` - Route configuration with direct `endpoints`, `service_references`, or both. A route that references Services and has no direct targets can omit `endpoints`.
- `Endpoint` - Direct upstream target, weight, conditions and directional rules.
- `ServiceReference` - Selects a configured Service by `service_id`; references and endpoints in the same route share a selection order.

### Modification and Plugin Types
- `ModificationRules` - Request rules for headers, JSON body and query parameters.
- `ResponseModificationRules` - Response rules for headers and body, without query parameters. `body_formats` selects `json`, `sse-json`, or both; omitting it allows both.
- `DirectionalModificationRules` - Contains optional `request` and `response` rules, used by `RouteConfig` and `Endpoint`.
- `PluginConfig` - Plugin configuration
- `LoggingConfig` - Logging configuration
- `RedactionCatalog`, `RedactionRule`, `RedactionHit` - Shared rule definitions, ordered log references and content-free match evidence

## Type Exports

### Root Entry
```typescript
import type { AppConfig } from '@jeffusion/bungee-types';
```

### Type-Only Export
```typescript
import type { RouteConfig } from '@jeffusion/bungee-types/types';
```

### Daemon Metadata File

The `./daemon-file` subpath exports runtime helpers for creating, reading, transitioning and removing `daemon.json` under the configured runtime directory. Use this subpath for file operations; use the root entry for daemon control types and metadata encoding and decoding.

```typescript
import { readDaemonMetadataFile } from '@jeffusion/bungee-types/daemon-file';
```

### Redaction runtime

Import `validateRedactionCatalog`, `resolveRedactionRules`, `compileRedactionRules` and `previewRedactionJson` from `@jeffusion/bungee-types/redaction`. This entry uses RE2JS. Resolve references in binding order, not catalog order. See the [rule configuration](../../plugins/request-body-redaction/README.md).

## Documentation

For storage aggregates and runtime validation, see [configuration reference](../../docs/reference/configuration.md). Management identity and proxy Keys are plugin capabilities; an exported TypeScript shape does not bypass configuration validation.

Plugin runtime interfaces use `@jeffusion/bungee-core/plugin`, not this package.

## License

MIT
