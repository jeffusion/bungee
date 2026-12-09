# Core Capabilities

Bungee matches an incoming request to a Route, selects an upstream through one or more target pools, and forwards the request. This page explains how those pools, directional rules, retries, and plugins compose. See the [configuration reference](../reference/configuration.md) for the aggregate schema.

## Route, Service, and Endpoint selection

A Route can forward to its own `endpoints`, follow `service_references`, or mix both in one pool. A Service can in turn own endpoints and reference other Services. References use stable Service IDs; configuration validation rejects unknown targets and cycles. An Endpoint is a concrete upstream destination, while a reference represents a whole Service, with its own weight and priority in the parent pool.

At each layer, Bungee considers endpoints and references together in their shared position order. It excludes disabled candidates, checks endpoint `condition` expressions against the request state at that layer, and prefers the lowest numeric priority with an eligible candidate. The selected Service enters its own pool and uses its own selection and failover policies. For example, `Route → Service A → Service B → Endpoint` is one selected path, not a flattened list of every endpoint reachable from the Route.

Request hooks run from global and Route scope through the selected Services, outermost first, to the selected Endpoint. Response hooks unwind that path: Endpoint → inner Service → outer Service → Route → global. When a dispatch adapter participates, its inbound hooks run after the global hooks. An endpoint or Service outside the selected path does not run its scoped hooks for that attempt. See the [plugin architecture](plugins.md) for activation and scope boundaries.

## Directional rules

Put outbound rules under `request.headers`, `request.query`, or `request.body`, and inbound rules under `response.headers` or `response.body`. There is no `response.query`. The Route and selected Endpoint are merged before applying these rules: Endpoint overrides Route for request fields, Route overrides Endpoint for response fields, and removal lists form a deduplicated union. `response.body_formats` selects the formats for body operations: the default is `['json', 'sse-json']`; an explicit Route list replaces the Endpoint list. `sse-json` applies to JSON object data frames, not every event or arbitrary text.

The rule objects use these operations in order, not `set`:

| Operation | Effect |
| --- | --- |
| `add` | Write the named value, even if it already exists. Query and header writes replace the current value rather than appending another. |
| `replace` | Write only when the named field already exists. |
| `default` | Write only when the field is missing (`undefined` for body fields, not `null`). |
| `remove` | Delete named fields unless the same rule also names them in `add` or `replace`. |

`request.body.remove` first checks for a literal top-level key. If no such key exists, a dotted name such as `metadata.internal_note` walks nested JSON objects. It does not walk arrays. Other body operations use top-level keys, including `response.body.remove`. Header and query operations can run without reading the body. The gateway applies request body rules to JSON objects or an empty body on methods other than `GET` and `HEAD`; it does not apply them to an opaque upload.

This fragment can be added to a Route or Endpoint:

```json
{
  "request": {
    "headers": { "add": { "X-Proxy-Method": "{{ method }}" } },
    "query": { "default": { "locale": "en" }, "remove": ["debug"] },
    "body": { "remove": ["metadata.internal_note"] }
  },
  "response": {
    "headers": { "add": { "X-Proxy-Method": "{{ request.headers['x-proxy-method'] }}" } },
    "body": { "remove": ["diagnostics"] },
    "body_formats": ["json"]
  }
}
```

### Expression context by stage

Bungee evaluates `{{ ... }}` against the context for the current stage. An expression occupying the whole value can return a JSON value; headers and query parameters stringify the result. An expression that references the body can require JSON parsing; static metadata rules do not.

| Name | Request selection and rules | Response rules |
| --- | --- | --- |
| `headers`, `body` | Current request headers and the parsed request body, when available. | Current response headers and JSON body; for an SSE body rule, `body` is that event's JSON object. |
| `request` | Request view at the current stage (`headers`, `body`). | Final outbound request view (`headers`, `body`). |
| `response` | Unavailable; request expressions cannot reference it. | Response view (`headers`, `body`). Response header rules can request a JSON body but cannot read individual SSE events. |
| `url`, `method`, `env` | The request URL fields (`pathname`, `search`, `host`, `protocol`), method, and process environment. | The same request-side fields, not properties of the response. |
| `stream` | Unset. | The expression context type allows optional `phase` and `chunkIndex`, but the gateway does not populate `stream` for response rules, including SSE rules. SDK stream hooks receive their own `chunkIndex` and stream state. |

## Load balancing, health, and failover

Route and Service pools use the same four `load_balancing.policy` values:

| Policy | How it selects within a priority group |
| --- | --- |
| `weighted_random` | Random selection proportional to effective weight; the default. |
| `round_robin` | Rotate through eligible candidates in pool order, without weighting. |
| `least_requests` | Prefer the lowest active-request count divided by effective weight. |
| `consistent_hash` | Use a weighted, stable choice for `hash_policy.header`, falling back to `hash_policy.expression` when the header supplies no key. Without a usable key, use weighted random. |

A Service's active `health_check` runs periodic probes against its endpoints, independently of request failover. When a target pool enables failover, passive health uses actual attempts to track failures and recovery. A Service can configure failure and success thresholds, recovery backoff and half-open probes, slow start after recovery, and automatic disablement. The Route's `failover` does not accept these health policies: it controls switching between targets in the Route's own pool.

A layer with failover enabled can try another candidate when the current branch fails and another attempt is possible. An HTTP `POST` network error or timeout does not trigger target switching. For responses, `failover.retry_on` accepts exact statuses and patterns such as `5xx`; `failover.retry_on_response` adds case-sensitive substring tests, with either match sufficient. Body inspection runs only if the layer still has a candidate. For an uncompressed SSE response, it reads an initial prefix, targeting 4 KiB or the first event boundary; for a non-SSE response, the target is 1 MiB. Reading stops at chunk boundaries, so the last read can cross the target. Encoded bodies are inspected only if the inspector reaches EOF within the limit and can decode the body. With no match, it restores the retained wire prefix so delivery can continue. This is not a detector for errors later in a stream. See the [response detector](../../packages/core/src/worker/request/response-detector.ts) for inspection behavior.

Route `retry` is separate from switching pools: it can retry the same selected Endpoint for an unsuccessful response whose numeric status is listed in `retry.retry_on`, if the request body is replayable. `max_retries` counts additional attempts and defaults to `1` when enabled. It does not promise replay after a WebSocket operation has connected, or make every network or body-processing failure retryable. Attempts restore the pre-attempt state so failed-attempt mutations do not leak into the next one. Retrying may still repeat upstream side effects.

The [physical request budget](../../packages/core/src/worker/upstream/service-execution.ts) is shared across layers, not reset for each branch. Its ceiling is `N × (1 + R) + 1`: `N` counts configured, non-disabled endpoints reachable from the effective Route through non-disabled references, deduplicated by Endpoint ID; it does not depend on current health or request-specific conditions. `R` is the enabled Route's `max_retries` (default `1`), or `0` when Route retry is off. The extra slot accommodates the single SDK repair retry that can be claimed for a request. Only physical dispatch spends a slot; traversing a reference does not. The formula is a ceiling, not an attempt plan or proof that every reachable endpoint will be tried. Candidate eligibility, replayability, deadlines, and admission can stop execution earlier. Trying to dispatch after exhausting the ceiling returns `503` (`physical_request_budget_exhausted`).

## Bodies, streaming, and plugin boundaries

HTTP bodies are opaque byte streams by default. Rules and plugins can request a parsed view, a rewrite, or replay; replay is a separate requirement that buffers input when needed for another attempt. A read-only JSON view preserves the original wire representation. The gateway owns the shared `BodySource` and exposes its versioned `BodyHandle` to consumers rather than handing each one a competing reader. A rewrite creates a new representation. Optional observers such as logs or metering can lose completeness without necessarily stopping forwarding; a mandatory content requirement can reject processing. See the [HTTP body architecture](http-body.md) for ownership, decoding and resource limits.

SDK 3 runtime plugins declare synchronous `bodyRequirements(context)` and register hooks with `register(hooks)`. The request modes are `none`, `json-read` and `json-write`; response requirements select `json` and/or `sse-json`, and `replay` is independent. `BodyHandle` provides controlled wire bytes, decoded bytes, JSON and SSE events. SSE hooks use an envelope `{data, json?, event?, id?, retry?, comments?, raw?}`. The event metadata stays separate from the JSON payload, and a converter that produces a different event type supplies its own envelope. See the [plugin SDK reference](../reference/plugin-api.md#正文与-sse) and [plugin development guide](../guides/plugin-development.md).

WebSocket upgrades require `websocket.enabled: true` on the matching Route. Pass-through uses handshake and message interfaces rather than HTTP body rules or SSE hooks. It can switch candidates before a successful upgrade for eligible handshake failures, not replay messages after the connection opens. The shared host also supports a managed Responses session when a Route plugin selects that mode. Provider-specific conversion, access policies and token accounting are optional plugin behavior, not automatic properties of HTTP or WebSocket forwarding. See the [LLM adapter reference](../reference/llm-protocol-adapter.md) and [access-control architecture](access-control.md).
