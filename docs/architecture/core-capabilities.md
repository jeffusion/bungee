# 反向代理核心能力

Bungee 先为请求匹配路由，再经一层或多层目标池选出上游端点并转发。本文说明目标选择、双向改写、重试和插件如何配合。完整字段见[配置参考](../reference/configuration.md#聚合配置结构)。

## 路由、服务与端点选择

路由（Route）可以直接转发到自己的 `endpoints`，也可以通过 `service_references` 引用服务（Service），两类目标可混合在同一目标池中。服务也可以拥有端点、引用其他服务。引用使用稳定的服务 ID；配置校验拒绝未知目标和循环引用。端点（Endpoint）是具体的上游地址；服务引用代表整个服务，在父目标池中有独立的权重和优先级。

每层按共同的 `position` 顺序处理端点和引用，排除禁用目标，并用本层的请求状态检查端点的 `condition` 表达式。从存在合格目标的组中，优先选用数值最小的优先级。若选中服务，则进入该服务的目标池，使用服务自己的调度与故障转移策略。`路由 → 服务 A → 服务 B → 端点` 是一条选中路径，而不是把路由可达的所有端点展平后再做选择。

请求钩子从全局、路由作用域依次进入选中的外层服务、内层服务和端点；响应钩子以相反顺序运行。调度适配器参与时，其入站钩子在全局钩子之后执行。未选中的端点和服务不执行此次尝试的作用域钩子。参见[插件架构](plugins.md)中的激活与作用域边界。

## 请求与响应改写

出站规则放在 `request.headers`、`request.query` 或 `request.body`；入站规则放在 `response.headers` 或 `response.body`，没有 `response.query`。应用规则前合并路由与选中端点：请求字段以端点为准，响应字段以路由为准，删除列表取去重并集。`response.body_formats` 指定正文格式，默认 `['json', 'sse-json']`；路由显式设置时覆盖端点列表。`sse-json` 仅处理数据为 JSON 对象的事件帧，不处理任意文本或所有事件。

规则按以下顺序执行，不使用 `set`：

| 操作 | 行为 |
| --- | --- |
| `add` | 写入指定值，即使字段已存在。查询参数和请求头或响应头的写入替换当前值，不追加同名值。 |
| `replace` | 仅在字段已存在时写入。 |
| `default` | 仅在字段缺失时写入；正文字段缺失是指 `undefined`，不包括 `null`。 |
| `remove` | 删除指定字段，但同一规则已用 `add` 或 `replace` 指定的字段除外。 |

`request.body.remove` 先按原名检查顶层键；找不到才沿 `metadata.internal_note` 等点分隔路径访问嵌套 JSON 对象，不遍历数组。其他正文操作使用顶层键，包括 `response.body.remove`。头部和查询参数操作不需要读取正文。请求正文规则作用于非 `GET`、`HEAD` 请求的 JSON 对象或空正文，不改写不透明的上传内容。

以下片段可添加到路由或端点：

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

### 各阶段的表达式上下文

`{{ ... }}` 使用当前阶段的上下文。表达式占据整个值时可以返回 JSON 值；头部和查询参数将结果转为字符串。引用正文可能需要解析 JSON，仅使用静态元数据的规则不需要解析正文。

| 名称 | 请求选择与请求规则 | 响应规则 |
| --- | --- | --- |
| `headers`、`body` | 当前请求头和可用的已解析请求正文。 | 当前响应头和 JSON 正文。对 SSE 正文规则，`body` 是当前事件的 JSON 对象。 |
| `request` | 当前阶段的请求视图（`headers`、`body`）。 | 最终出站请求视图（`headers`、`body`）。 |
| `response` | 不可用，请求表达式不能引用。 | 响应视图（`headers`、`body`）。响应头规则可读取 JSON 正文，不能读取单个 SSE 事件。 |
| `url`、`method`、`env` | 请求 URL 字段（`pathname`、`search`、`host`、`protocol`）、请求方法和进程环境。 | 同样来自请求侧，不是响应属性。 |
| `stream` | 未设置。 | 类型允许可选的 `phase` 和 `chunkIndex`，但网关不会为响应规则填充 `stream`，SSE 规则也不例外。SDK 流式钩子会收到自己的 `chunkIndex` 和流状态。 |

## 负载均衡与健康状态

路由与服务目标池支持相同的 `load_balancing.policy`：

| 策略 | 同一优先级组内的选择方式 |
| --- | --- |
| `weighted_random` | 按有效权重随机选择，默认策略。 |
| `round_robin` | 按目标池顺序轮转合格候选，不使用权重。 |
| `least_requests` | 优先选取活跃请求数除以有效权重后最小的候选。 |
| `consistent_hash` | 用 `hash_policy.header` 取键，按权重稳定映射；头部未提供键时尝试 `hash_policy.expression`，没有可用键时按权重随机选择。 |

服务的主动 `health_check` 定期探测其端点，与请求故障转移无关。启用故障转移时，被动健康检查根据实际尝试追踪故障和恢复。服务可设置失败及成功阈值、恢复退避、半开探测、恢复后的慢启动和自动禁用。路由的 `failover` 不接收这些健康策略，只控制本路由目标池内的切换。

### 故障转移与响应体探测

启用故障转移的层在当前分支失败且仍可尝试时，可以切到同层的另一个目标。HTTP `POST` 的网络错误或超时不会触发目标切换。响应状态匹配 `failover.retry_on`（支持具体状态码与 `5xx` 等模式），或正文匹配 `failover.retry_on_response` 中区分大小写的子串，任一命中即可触发切换。仅当该层还有候选时才检查响应体。

探测只读取开头的字节，不能发现响应流后段的错误。当前探测器通过 `Content-Type` 识别 SSE：未编码的 SSE 以 4 KiB 或首个事件分隔符为读取目标；其他响应（包括非 SSE 的流式响应）以 1 MiB 为目标。读取按块进行，末块可能跨过目标大小。有内容编码的响应仅在探测范围内到达 EOF 且可解码时检查。未命中时把保留的原始字节接回响应流，再继续交付。参见[响应探测器](../../packages/core/src/worker/request/response-detector.ts)。

### 路由重试

路由的 `retry` 不同于目标切换：不成功的响应状态码在 `retry.retry_on` 中，且请求正文可重放时，才可重试同一个已选端点。`max_retries` 计额外尝试次数，启用时默认 `1`。它不保证 WebSocket 建连后可以重放，也不把所有网络或正文处理错误视为可重试。每次尝试恢复此前的请求状态，不继承失败尝试的修改；重试仍可能重复上游副作用。

### 物理请求预算

[物理请求预算](../../packages/core/src/worker/upstream/service-execution.ts)由各层共享，不为每个分支重新计算。上限为 `N × (1 + R) + 1`：

- `N`：在实际生效的路由上，经未禁用的引用可达的已配置、未禁用端点数，按端点 ID 去重；不受当前健康状态或本次请求条件影响。
- `R`：启用路由重试时的 `max_retries`（默认 `1`）；未启用时为 `0`。
- 额外的 `1`：同一请求最多一次的 SDK 修复重试额度。

真正向上游发送请求才扣除额度，遍历服务引用不扣除。这是上限，不是尝试顺序，也不保证遍历全部可达端点。候选资格、重放条件、期限和准入可能更早终止尝试。预算耗尽后尝试再次发送，返回 `503 physical_request_budget_exhausted`。

## 正文、流式传输与插件边界

HTTP 正文默认是不透明的字节流。规则和插件可以请求解析视图、改写或重放；重放是独立需求，只在再次尝试需要时缓冲输入。只读 JSON 视图不改变原始传输字节，改写则生成新表示。网关持有共享的 `BodySource`，通过带有表示版本的 `BodyHandle` 交给消费者，而不是让各方争抢同一个流。日志或计量等可选观测可以丢失部分结果而不中断转发；强制内容要求无法满足时可以拒绝处理。参见 [HTTP 正文架构](http-body.md)。

SDK 3 运行时插件通过同步的 `bodyRequirements(context)` 声明需求，通过 `register(hooks)` 注册钩子。请求模式为 `none`、`json-read` 或 `json-write`；响应需求可选 `json` 和 `sse-json`，`replay` 独立。`BodyHandle` 提供受控的原始字节、解码字节、JSON 和 SSE 事件。SSE 钩子使用 `{data, json?, event?, id?, retry?, comments?, raw?}`，事件元数据独立于 JSON 载荷。转换后生成不同类型的事件时，由转换方提供事件结构。参见[插件 SDK 参考](../reference/plugin-api.md#正文与-sse)和[插件开发指南](../guides/plugin-development.md)。

WebSocket 升级要求匹配的路由设置 `websocket.enabled: true`。透传使用握手及消息接口，不使用 HTTP 正文规则或 SSE 钩子；符合条件的握手失败可以在升级成功前触发候选切换，但不会在建连后重放消息。路由插件选择托管的 Responses 会话模式时，由共享宿主提供相应支持。提供商协议转换、访问策略和 Token 计量都来自可选插件，不是 HTTP 或 WebSocket 转发自带的行为。参见 [LLM 协议转换参考](../reference/llm-protocol-adapter.md)和[访问控制架构](access-control.md)。
