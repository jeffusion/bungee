# 插件 SDK 参考

插件通过 `@jeffusion/bungee-core/plugin` 导入公开类型和工具。该入口不启动宿主。协议转换通过 `@jeffusion/bungee-llms/plugin-api` 导入；禁止核心或转换包的源码、dist 深层导入。

完整类型以 [Plugin 与 manifest 类型](../../packages/core/src/plugin.types.ts)、[Hook 定义](../../packages/core/src/hooks/plugin-hooks.ts)、[控制面契约](../../packages/core/src/plugin-control/contracts.ts)及[公开 SDK](../../packages/core/src/gateway/plugin.ts)为准。开发流程见[插件指南](../guides/plugin-development.md)，机制见[插件架构](../architecture/plugins.md)。

## Manifest

所有 runtime 插件使用 `schemaVersion: 3`。路径相对插件目录；构建工具编译入口并改写发行 manifest，源码路径不是发行目录结构。

| 字段 | 含义与限制 |
| --- | --- |
| `name`, `version` | 唯一名称、SemVer 版本；与导出构造器元数据一致 |
| `artifactKind` | runtime 插件为 `runtime-plugin` |
| `main` | worker 插件入口 |
| `builtin` | 可选布尔标记；原生静态设置组件要求 `true`，不代表插件已激活 |
| `runtimeScope` | `scoped`（缺省）、`global` 或 `global-and-scoped`；双作用域插件自动发布全局服务，显式绑定运行自身配置，详见 [LLM 协议适配器](llm-protocol-adapter.md) |
| `bindingScopes` | 允许直接绑定的作用域：`route`、`service`、`upstream`（Endpoint）。显式声明必须为非空、无重复的列表；`scoped` 和 `global-and-scoped` 缺省允许三者，`global` 不允许声明此字段或直接绑定到这些作用域。 |
| `bindingConfigMode` | `inline`（缺省）按 `configSchema` 编辑，无字段时不提供编辑操作。`settings-page` 只用于作用域绑定，要求 `contributes.settings` 显式声明静态路径，或在没有设置路径时提供唯一一个静态 `contributes.navigation` 入口。 |
| `configUpdate` | `static`（缺省）或 `dynamic`。`static` 在每次配置发布中替换 worker；`dynamic` 允许在自身激活、绑定、选项与作用域均未变化时随其他纯配置变更原地热切换。仅无状态 worker hook 插件可声明，含 `control`、`ingress`、`management`、`services`、`endpointProviders` 或 `requestLogging` 的声明被拒绝 |
| `capabilities` | 运行、控制面及 UI 能力，见下表 |
| `engines.bungee` | 可运行的宿主版本范围 |
| `control.entry`, `control.rpc` | 控制面入口、声明的 bound-attempt RPC |
| `ingress.entry` | ingress 入口，不自动加载 worker 全部代码 |
| `dependencies` | 必需插件及版本范围，加入自动激活闭包 |
| `optionalDependencies` | 不支持；依赖图拒绝该字段 |
| `services` | 提供／消费的 ID、正整数契约版本、进程及服务种类，见[插件通信](#持久化和插件通信) |
| `configSchema` | 插件选项字段；类型、默认值、验证和显示规则见类型定义 |
| `configConstraints` | 跨字段约束；`allowed-tuples` 按 `fields` 顺序列出允许的 `tuples`，可附 `message`。至少引用两个不同、无 `fieldTransform` 的已声明标量字段；`tuples` 至少包含一个不重复的元组，每个元组长度与 `fields` 相同且各值符合对应字段的 schema |
| `permissions` | 可选且不重复的权限标记：`network`、`filesystem`、`database`、`storage`、`ui:modals`、`ui:popups`、`ui:forms`、`ui:navigation`、`api:routes`、`api:plugins`、`api:logs`。不代替管理 API 授权 |
| `metadata` | 可选展示字段 `name`、`description`、`icon`；不改变插件身份 |
| `uiExtensionMode` | none、native-static 或 sandbox-iframe |
| `ui.components` | 构建期原生组件名称及相对入口 |
| `contributes` | API、导航、widgets、设置、端点提供方及资源扩展等声明，见[贡献声明](#apiui-与资源扩展) |
| `management.loginComponent`, `management.setupComponent` | 已声明的原生登录、首次账号初始化组件名称 |
| `translations` | 按语言组织的插件 namespace 翻译 |

| 能力 | 声明条件 |
| --- | --- |
| `hooks` | 插件注册 worker Hook；运行时插件必须至少声明 `hooks` 或 `api` 之一。 |
| `api` | `contributes.api` 必须声明此能力，并同时声明 `controlPlane` 和 `control` 入口；实际调用仍按当前管理身份授权。 |
| `nativeWidgetsStatic` | 与 `uiExtensionMode: "native-static"` 成对出现；组件在构建阶段注册。 |
| `sandboxUiExtension` | 与 `uiExtensionMode: "sandbox-iframe"` 成对出现；iframe 通过受限宿主动作交互。 |
| `dynamicRuntimeLoad` | 所有 runtime 插件必需，不代表可动态注入原生 UI 组件。 |
| `controlPlane` | 当且仅当声明 `control` 入口时使用。 |
| `requestLogging` | 同时要求 `runtimeScope: "global"`、`hooks` 和 `ingress.entry`；见[请求日志扩展](#请求日志扩展)。 |
| `routingConditions` | 全局插件（`global` 或 `global-and-scoped`）且包含 `hooks` 时可声明，用于在选路阶段向核心提供同步的 `evaluateConditionOutcome`（或布尔 `evaluateCondition`）、`getBoundConditionKeys` 与 `conditionBodyDemand`。 |

完整可运行例子见[最小插件](../guides/plugin-development.md#创建插件)。严格字段和组合约束由 [manifest parser](../../packages/core/src/plugin-manifest-catalog/manifest-parser.ts)维护。声明能力是 Host 授权边界，不是 JavaScript 代码安全沙箱。iframe 的权限标记如何对应宿主动作，见[沙箱策略](../../packages/core/src/ui/plugin-sandbox-policy.ts)。

## 插件实例

```ts
interface Plugin {
  bodyRequirements(context: PluginBodyRequirementContext): PluginBodyRequirements;
  init?(context: PluginInitContext): Promise<void>;
  register(hooks: PluginHooks): void;
  reset?(): void | Promise<void>;
  onDestroy?(): Promise<void>;
}
```

`definePlugin` 约束构造器静态 `name`、`version`；构造器接收 binding options。`init` 在实例注册前取得作用域和已声明的能力。不得把 init 理解成“整个部署只执行一次”；global 的含义是每个声明进程的全局实例。临时状态通过 reset 清理，资源通过 onDestroy 释放，销毁需要等待在途租约。

worker 初始化的 `PluginInitContext.signal?` 传递宿主关闭／候选取消信号。异步初始化应将它传给支持取消的 I/O，并在等待结束后、发布服务或启动定时任务前检查取消。该信号不表示初始化已结束；宿主仍等待实际初始化和清理完成。不响应取消的初始化可能阻止后续配置应用，宿主不会把进程退出当作资源已释放，也不保证回滚外部副作用。

宿主适配普通插件类时，`init` 拒绝后仍等待该实例的 `onDestroy`；已创建但尚未注册的 handler 也必须收尾。自定义静态 `createHandler` 应在失败返回前清理其内部已创建的资源。`services.onDispose` 只支持同步清理；异步清理应由 `onDestroy` 或初始化自身的 `catch/finally` 等待完成。

实例清理由其所属作用域负责；插件工厂元数据卸载不会构造临时实例调用 `onDestroy`。全局 context 清理仍等待存储刷新并撤销授权；失败会向宿主传播，不记为清理成功。

清理异常会向宿主传播，不能通过重试初始化或再次调用 registry 的 `destroy()` 洗成成功。候选资源的清理结果未知或失败时，发布保留占用，不启动替代批次。

缺少 `bodyRequirements` 或返回无效需求会使初始化／执行失败，不从 Hook 名称推断需求。该方法同步、无副作用，根据当前 method、URL、scope 和实际启用功能返回内容需求。

| `PluginBodyRequirementContext` 字段 | 含义 |
| --- | --- |
| `requestId`, `method`, `url` | 当前请求身份、HTTP 方法、URL |
| `routeId?`, `serviceId?`, `upstreamId?` | 已选择的对象；只计算实际进入的 Service 栈和已选 Endpoint 的插件需求 |
| `stage` | route 或 selected |

| 需求 | 效果 |
| --- | --- |
| `request: 'none'` | 不请求正文视图，元数据插件通常选择此项 |
| `request: 'json-read'` | 共享只读 JSON，发送仍保留 wire 字节 |
| `request: 'json-write'` | 为改写建立可变副本；改写后建立新表示 |
| `response: ['json', 'sse-json']` | 选择需要的响应视图，可只声明其中一种 |
| `replay: true` | 独立要求重放保留，不等于解码需求 |
| `observe: {request?, response?, sse?}` | 可降级观察，不升级强制转发需求 |

## Hook 注册和返回值

通过 `register(hooks)` 注册 `tap`／`tapPromise`，名称用于定位，`stage` 用于同一 Hook 内排序。不同执行边界不能靠 stage 互换。

| Hook | 执行方式 | 回调结果 |
| --- | --- | --- |
| `onRequestInit` | 并行初始化 | 不改写请求 |
| `onBeforeRequest` | 串行瀑布 | 返回修改后的 MutableRequestContext |
| `onValidateOutbound` | 串行瀑布 | 读取最终深冻结的 OutboundValidationContext，发送前校验 |
| `onInterceptRequest` | 串行 Bail | 返回 InterceptResult 或不拦截 |
| `onDispatchRequest` | 串行 Bail | 返回编译目标、协议及可选准备回调，或不接管；见[内部调度](#内部调度与准备) |
| `onResponse` | 串行瀑布，参数为 Response、ResponseContext | 返回 Response |
| `onRawResponse` | 原始响应边界 | 返回 RawResponseResult；严格完成／错误契约见类型 |
| `onStreamChunk` | 串行 Map | 封套数组；null 或空数组过滤，多个输出为 N:M |
| `onFlushStream` | 串行瀑布 | 返回剩余 SSEEnvelope 数组 |
| `onError`, `onFinally` | 并行通知 | 错误观察、清理与完成通知 |
| `onAttemptObservation` | 独立有界的只读并行观察 | 接收 `AttemptObservationEvent`，不改写请求或决定重试；异步回调须遵守 `isActive` 租约 |
| `onWebSocketSessionMode` | 入口路由级串行 Bail，参数为请求 `URL` | 返回 `responses` 选择宿主管理的 Responses 会话；不选择则走直通路径 |
| `onWebSocketHandshake` | 握手瀑布 | 握手上下文，不处理 HTTP body |
| `onWebSocketObservation` | 独立有界只读观察 | 遵守 isActive 租约 |
| `onRequestLog` | 全局同步 Bail | 声明 `requestLogging` 的采集插件返回 `true` |
| `onRequestLogBody` | 入口路由优先的同步 Bail | 返回正文解析函数或流式解析器，`null` 跳过，`undefined` 继续匹配 |
| `onRequestLogApplication` | 入口路由级同步 Bail | 返回本次访问的应用协议观察器 |

网关阶段 Hook（`onGateway*`）、准入与观察的全部签名见 Hook 定义。`onAttemptObservation` 提供尝试身份和 `selected`、`request`、`response`、`incomplete`、`end`、`request-end` 等生命周期事件；每次 `await` 后及更新观察者自身状态前检查 `isActive()`。平台装配要求必需网关阶段恰好一个 provider；普通 scoped 插件不应重复注册核心阶段提供者。

请求顺序为 Global → Route → 外层 Service → 内层 Service → Endpoint。同层 stage 与同名覆盖保持各自作用域语义。每个响应 Hook 家族按 Endpoint → 内层 Service → 外层 Service → Route → Global → dispatch adapter 运行。Service 请求 Hook 每个调用帧执行一次，Endpoint 请求 Hook 每次物理尝试执行；Service 切换不重跑祖先请求 Hook。

`RawResponseContext` 与 `ResponseContext` 的必填可写字段 `responseOrigin` 标识当前响应结果的语义来源（`upstream` 或 `gateway`）。解码、脱敏和保留原结果含义的协议转换继承来源；插件提供独立的本地结果时，必须在返回前设为 `gateway`。来源跨响应 Hook 与作用域继承，不能因创建 `new Response`、状态码变化或正文表示变化自行推断，也不能将网关结果重新标为上游结果。

`RawResponseContext.redactDiagnostic?(message)` 脱敏宿主为该尝试获取的凭据，不向插件暴露秘密。先提取必要的有界诊断，再用该函数处理；它不是任意秘密探测器，也不能让原始正文或堆栈变得适合写入诊断。没有该函数时仍不得附带未经检查的上游内容。

本地适配或视图校验失败应通过既有结构化 completion 报告失败及原因；包装成协议错误 JSON 不会使其成为上游协议终态。真实上游响应码仍属于对应 attempt，不因本地替换而修改。

支持上游协议解析的原始响应适配器可通过 `RawResponseContext.reportUpstreamProtocol` 报告已确认的终态或错误。宿主将证据记入当前上游尝试，不据此改写主请求结果、健康状态或重试决策。不要把 EOF、客户端断开、本地超限或转换后的响应当作上游协议证据，也不要在诊断码中包含正文或凭据。

失败分支及时运行自身 `onError`、`onFinally` 并释放请求态，最终响应仅经过当前分支的 Service 栈。共享子 Service 经不同路径串行重入前，前一次调用帧已经结束；`requestId` 保持不变，`attemptId` 标识物理尝试。观察者按当前 Endpoint、由内向外的 Service、Route、Global 保留最具体的同名实例；实际执行的 Hook 实例分别保有租约。

路由或服务阶段 `onInterceptRequest` 返回成功响应时，宿主仍执行当前访问权限的只读检查，再返回本地响应；不连接上游或预留上游预算。拦截响应不执行上游响应 Hook。

URL 可改 pathname、search、hash，不能改 protocol、host 或 port。Headers 在请求上下文中为普通记录，不是 Headers 实例。对冻结 JSON／事件进行转换时创建新对象，不能修改共享视图。

## 正文脱敏

声明 `bodyRedaction` 能力的插件通过绑定选项 `actions` 引用[共享规则库](../../plugins/request-body-redaction/README.md)。每个动作的 `ruleId` 指定匹配条件，可选的 `replacement` 只属于该动作。`PluginInitContext.redactionCatalog` 只提供当前绑定引用的定义，不提供实例的日志选择。按 `actions` 的顺序执行，而不是按规则库中的排列顺序执行。

保存 `PluginInitContext.recordRedaction`，在 `onBeforeRequest` 中调用 `recordRedaction?.({ ruleId, path, matches, replacements })` 报告本绑定的出站命中。`path` 仅允许安全的结构路径，不含任意字段名、匹配文本或替换值。已执行但未命中时调用 `recordRedaction?.()`。宿主按分支隔离命中记录，在上游尝试中记录 `outbound_redaction`；它描述插件处理，不证明最终发送、交付或日志副本的状态。

## 内部请求注解

`MutableRequestContext.annotations?: Record<string, PluginConfigValue>` 为插件拥有的内部 JSON 元数据。核心只负责传递、复制和冻结，不解释键或模型语义。dispatch 到最终 route/service、返回新上下文的请求 hook 和上游 hook 均传递注解。

每层故障切换从其父层已处理的分支基线深复制注解；`OutboundValidationContext.annotations` 是最终注解的深冻结快照，attempt 之间不共享可变对象。修复重试保存当次最终注解，跳过已完成转换后重新校验。辅助请求和每次 WebSocket generation 都从新上下文开始，不继承父请求或上次生成的注解。

注解不从客户端正文或请求头加载，不写入上游请求、历史缓存或持久化数据。业务契约由相应插件的公开 contract 定义，例如[模型目录身份](llm-protocol-adapter.md#最终模型身份校验)。

## 正文与 SSE

上下文提供 `bodyHandle`；`bytes()`、`decoded()`、`json()`、`events()` 共享同一表示的计算，见 [BodyHandle 类型](../../packages/core/src/gateway/body-contracts.ts)。不自行 clone、tee、getReader 或从网络 Response 调用 json/text/arrayBuffer。四种表示及资源上限见[正文架构](../architecture/http-body.md)。

SSEEnvelope：

```ts
interface SSEEnvelope {
  data: string;
  json?: unknown;
  event?: string;
  id?: string;
  retry?: string;
  comments?: string[];
  raw?: string;
}
```

修改 data 或元数据后清除 raw；JSON 与 data 保持一致。原始 event 独立于 JSON.type，不能注入 `_event` 或推断已有事件名。协议转换器显式产生新协议事件。

```ts
hooks.onStreamChunk.tap('example', envelope => {
  if (!envelope.json || typeof envelope.json !== 'object') return [envelope];
  const json = { ...envelope.json, customField: true };
  return [{ ...envelope, raw: undefined, data: JSON.stringify(json), json }];
});
```

可选消费者独立取消、积压与超时；观察失败标记 incomplete，不将 unknown 记成零。安全准入、可靠预算等强制能力不能通过吞异常放行。

SSE 回调可用 `DataAdmissionError` 的 `source: 'response_plugin'` 标记本地转换拒绝。宿主结束本次响应，将已脱敏的 SSE `details.event` 和 JSON `details.type` 分别写入尝试日志，并按 `response_plugin_failed` 记录结果。值缺失、无效或被脱敏时可使用 `[MISSING]`、`[INVALID]` 或 `[REDACTED]`。该失败不计入端点熔断。上游错误或缺失终态通过正常完成契约上报。

## 请求日志扩展

`requestLogging` 能力要求全局 worker Hook 和 ingress 入口。宿主每个生效修订装配至多一个采集插件。Ingress 入口导出 `requestLogging = true`，由宿主验证并启用入站采集；Worker 注册 `onRequestLog` 启用采集。插件不构造主记录或自行判断请求结果。历史查询与采集启停独立。

### 记录单位与请求结果

主记录通过 `scope` 区分请求与连接。HTTP/SSE 从入站建立请求记录，协议观察只补充同一 `requestId = accessId`；WebSocket 连接为 `scope='connection'`，其上可靠识别的应用操作为 `scope='request'`。操作使用独立 requestId，通过 connectionId 关联接入。共享握手只属于连接，物理尝试不增加请求数。

`RequestResult.state` 是列表、筛选和统计使用的唯一请求结果：

| 状态 | 含义 |
| --- | --- |
| `running` | 请求仍在进行，或必要的结算事实尚未闭合 |
| `succeeded` | 已完成公共交付并满足适用协议条件，不保证客户端应用读取或实际业务成功 |
| `failed` | 已确认 HTTP、协议、网关或传输失败 |
| `cancelled` | 有明确取消证据 |
| `incomplete` | 协议明确报告部分完成，不用于表示缺少终态 |
| `unconfirmed` | 宿主已停止等待确认，但证据不足，附带 `reason` |

确认结果携带 `basis`（`http`、`protocol`、`gateway` 或 `transport`）和可选 `code`。主记录的 HTTP 状态码描述公共客户端响应，尝试的状态码描述真实上游响应；未确认时为空，不从内部错误数字补值。WebSocket 操作的 `httpStatus` 为 `null`，不能用握手 101 或连接关闭码表示操作结果；连接尝试的 `status` 则保留真实上游握手响应码，以 `scope='connection'` 区分。协议终态、语义观察完整度和正文捕获状态相互独立。

### 应用协议观察

`onRequestLogApplication` 先从入口 Route 选取第一个匹配观察器，再尝试全局观察器。识别独立于正文记录开关。HTTP 读取最终响应的共享 `BodyHandle`；直通和托管 WebSocket 使用同一个客户端侧只读消息接口。需读取二进制 UTF-8 JSON 时，显式调用 `message.json({ binary: true })`。

观察器通过 `await records.start({ protocol, operation, requireTerminal, body?, startedAt?, requestToken? })` 认领请求，未接纳时返回 `undefined`。HTTP 复用入站主记录；WebSocket 可在后续帧确认归属后传入客户端首帧的 `startedAt`，并传回该帧的宿主 requestToken 关联真实执行。Token 不包含消息内容，不应为延迟认领保留原始大消息。`requireTerminal` 声明该协议是否必须观察到明确终态。

`records.finish(id, { state, code? }, frame?)` 上报标准终态候选，`state` 为 `succeeded`、`failed`、`cancelled` 或 `incomplete`。省略候选表示没有可确认终态。宿主根据可信响应来源确定候选依据：上游终态为 `protocol`，独立本地终态为 `gateway`；插件不自行声明依据或直接改写主结果。对于 HTTP SSE 的显式成功终态，可传回本次最终响应 `BodyHandle.events()` 返回的完整终态帧原对象，由宿主独立核对公共交付；不要为 EOF 推断的结果传帧。托管 WebSocket 在最终 `settled` 前保留候选，后续网关拒绝可以否定候选成功。候选在原消息的交付回调内报告，不能延迟到 `settled` 才补报而丢失终态时点。

HTTP 应用协议观察排除 `responseOrigin='gateway'` 的响应，避免把本地错误信封当成上游协议失败。托管 WebSocket 的本地完成须有实际完成终态；宿主仅为维持业务输出而合成的完成帧不能补足上游缺失的终态证据。

可信协议完成不能豁免未完成的公共交付。上游已完成、但必要输出交付前明确取消时，请求仍为已取消，并保留上游终态；超时或明确交付故障另行分类，不伪装成协议取消。正文捕获失败不改变这些事实。各传输的完成证据见[请求统计口径](statistics.md#请求结果与原生事实)。

WebSocket 可提供同步 `shouldObserveWebSocket(direction, message)`，仅在确定无需识别或结算时返回 `false`。需要按操作采集正文时，使用同步 `prepareWebSocket(event, bodies)` 代替该方法和 WebSocket `observe`。它按客户端侧消息顺序完成关联，只有返回的生命周期回调进入有界队列；回调不得保留大消息或整个解析对象。消息超过日志观察预算时标记 `oversized`，此时消息视图不提供 JSON；转发仍按原有传输限额执行。`hostedErrorOutcome` 标记托管网关发出的最终拒绝。

托管 WebSocket 观察器可提供同步、幂等的 `abandonWebSocketOperation(operationId)`，放弃该操作尚未交付的 prepare 状态和正文捕获；迟到的认领回调不得恢复或关联已放弃操作，其他操作和协议选择不变。返回值必须为 `undefined`，Promise、thenable 或其他返回值均视为清理失败，不等待异步清理。聚合观察器仅在所有可能被 prepare 触及的子观察器均支持时暴露此能力。缺少能力或调用抛错时，宿主保守停止，不能据此继续后续操作。此接口不适用于直通 WebSocket 或 HTTP。

### 输入输出与原生证据

每条记录通过相同的 `input`、`output` 两个 `ContentView` 提供内容：

- `capture.state` 为 `pending`、`available`、`empty` 或 `unavailable`；不可用附带原因，不能当作实际为空。
- `projection` 为 `complete` 或 `partial`，表示规范内容的投影完整度，不是请求结果。
- `contentRef` 与 `nativeRef` 各自记录可用性和引用。新保存的正文在落盘前按已知敏感字段及凭据文本规则脱敏；这不保证识别任意秘密，也不改写已保存的历史正文。一份不可用不代表另一份也不可用。
- 有序 `ContentPart` 使用 `type: text | json | blob`。`group` 区分候选、输出项和 part；工具、推理、多模态不得混入最终回答文本。无法确定逻辑边界并安全保存的增量不进入证据，投影标为 `partial`。

启用正文采集时，`onRequestLogBody` 按方法、路径、传输类型、正文阶段和媒体类型选择解析器，入口 Route 优先。非流式解析函数取得 `(body, consumer, content)`，通过 `content.project(...)` 提供规范投影，返回 `{ native: JsonValue }` 或 `undefined`。流式解析器从 `textChunks()` 或 `events()` 选择一种共享视图，逐块输出一个原生 JSON 值；`format: "text"` 表示原始文本片段，由宿主在预算内收齐后脱敏和转义。JSON 在有界预算内按完整字段和标量流式脱敏。

流式解析器通过 `body.project(direction, contributions, projection)` 提供规范内容。每项贡献为 `{ mode: "append" | "replace", part }`；最终快照用 `replace` 替换同组增量，不能重复追加。`body.projectionByteLimit` 是宿主从既有日志预算授予的 UTF-8 投影暂存上限，不是正文保存上限。解析器检测到无法可靠脱敏的跨事件增量时，在输出前调用 `body.discardNative()`，仍可继续规范投影。任一表示超限或拒绝保存，不要求停止另一表示；普通 JSON 仅可复用已脱敏且成功保存的原生引用。

WebSocket 正文开启且宿主有流式存储时提供 `bodies`。`bodies.start(message)` 已包含首个输入帧；后续已归属帧用 `body.append("input" | "output", message)` 分方向追加，不能重复首帧。`body.project(...)` 使用同一规范投影接口。可可靠脱敏的原生消息按方向和观察顺序保存为 JSON 数组；跨消息分片无法安全保存时调用 `body.discardNative(direction, message)` 而不追加该帧。宿主只用可选的 `message` 判定是否超限，不读取该帧正文，也不丢弃可用的规范内容。未认领候选调用 `discard()`；归属不明确时调用 `discardRequest()` 或 `discardResponse()`。归属可靠但缺少业务终态，不等于正文不可用。

### 宿主事实合并与故障边界

宿主分离入站 `ownerId` 和语义 `observationOwnerId`，使用确切进程 UUID 与启动 nonce，不能用 PID、配置修订或 master 代次替代。HTTP 公共响应流事实来自 ingress，语义闭合事实来自实际接收请求的 worker；没有收到协议认领不等于已经确认无协议。宿主在同一事务中合并初始化、绑定、语义、传输和内容事实，并唯一投影请求结果。

事实可以先于初始化到达，入口身份未完整前不计入主请求。公共传输结束后仍缺必要事实时，宿主按持久化的有界收尾期限处理。同一可信生产者的更高 `revision` 可以更正已有结果，重复或更低修订不覆盖较新事实；更正更新原请求及其 `changeId`，不新增请求计数。只有确切进程退出或观察流已排空关闭才产生 owner 结束围栏，master 重启或接管存活进程不代表请求结束。

请求结果结算不关闭独立的语义观察或正文捕获。观察所有者确证结束时，未结束的观察标记为丢失，正文保留已有证据，仅将缺失的捕获证据标记为不可用；迟到的真实正文仍可补齐，不重新结算请求结果。

正文解析、脱敏、限额和写入异常只影响日志捕获；日志队列与持久化保持有界、异步、best-effort，不改变代理准入、转发、重试或超时决策。第三方协议通过公开 Hook 扩展，不向内置协议数组动态注册。完整签名见[公开类型](../../packages/core/src/gateway/request-log-contracts.ts)，内置协议和设置见[请求日志插件](../../plugins/request-logs/README.md)。

## 内部调度与准备

`onDispatchRequest` 只解析编译配置声明的 `gateway_target`，返回最终 target/protocol 及可选一次性 `prepareRequest`。宿主按入口路由执行访问控制，并结合最终目标模型与适用策略进行只读授权；内部派发目标路由不重复执行入站鉴权。准备回调随后运行，再转换正文并进入正常上游链路。Ingress 插件通过 `authorize(target, policy)` 返回拒绝或 null；此阶段不调用 plan、生成准入票据或提交预算。实际发送前仍执行正式准入，每次最终模型映射和尝试都检查适用权限；预算与限速继续作用于实际目标。

HTTP 调度收到 ingress 验证的 `trustedPeer`，无法验证时为空。按声明预读 JSON，也可以由调度 Hook 在确有需要时通过共享 `bodyHandle` 读取。成功选中目标时，调度上下文的请求头成为目标规则执行前的输入，可用于移除原入口凭据。目标服务和上游仍可通过自身规则设置出站凭据。

声明 `protocol` 的生成调度使用 `@jeffusion/bungee-llms/plugin-api` 的 `protocolRequestPath`：Responses 为 `/responses`，Chat Completions 为 `/v1/chat/completions`，Anthropic Messages 为 `/v1/messages`，Gemini 为 `/v1beta/models/{model}:generateContent` 或 `:streamGenerateContent`，流式 Gemini 设置 `alt=sse`。函数覆盖上述四种格式，具体插件的可选协议仍由其配置和转换能力限定。端点不继承入口路径。service 目标进入所选 Service 的正常分层选择，不执行入口的 `path_rewrite`；route 目标在端点前加目标 route.path，再执行该目标的路径规则。未声明协议的调度使用入口相对路径，同样只为 route 目标添加路由前缀。附属 Responses 请求使用相同端点规则。

上游 URL 的路径作为网关基址前缀拼接。Responses 保留宿主及提供商插件的 `/responses` 入口契约：公共 OpenAI API 的上游基址包含 `/v1`；ChatGPT OAuth 上游基址使用 origin，由其插件改写到 `/v1/responses` 或原生 Codex 后端。其他三种端点已包含 API 版本，上游基址不应重复包含 `/v1` 或 `/v1beta`。

准备回调获得可信 principal、固定 servingRevision、取消信号和 `executeAuxiliary`，WS 还提供宿主生成的连接身份及关闭信号。附属请求只能选择当前插件编译配置中已声明的 route/service；不能提供任意地址、凭据或可信身份，也不能再次内部转交或创建附属请求。它复用唯一 Gateway provider 和完整目标插件链，不通过监听端口绕回自身。

调度适配器声明 `handlesNonJsonSSE: true` 时，共享 SSE 处理只把非 JSON 帧和协议结束标记交给该适配器的流式 Hook。截断帧在进入 Hook 前报错。普通响应转换继续保留原先的非 JSON 帧处理。

同一已认证的 Responses WS 连接切换模型时，宿主可在 Chat Completions 调度的准备回调中提供 `crossModelHistory`，其中 `responseId` 对应当前请求的 `previous_response_id`，`items` 来自该连接的有界历史。准备回调必须解析引用、更新正文并返回 `canonicalInput` 才可发往目标。宿主不将该历史交给未匹配的调度、原生 Responses 目标或附属请求。

附属请求具有独立 requestId、父请求关联、admission、尝试和结算。返回 `kind: response` 时包含 status、共享 BodyHandle、completion、实际模型/upstream 及不透明凭据作用域、dispose；`kind: reused` 返回已授权的复用值及实际目标身份。复用检查在实际凭据与模型解析及只读授权之后、上游连接和预算提交之前执行。调用方必须检查完成状态并释放响应；宿主禁用附属正文日志，保留状态及计量。

显式传入附属 signal 表示取消由共享调用的聚合等待者管理；未传则继承父请求取消。共享调用必须通过公共 `services.runBackground` 保持独立授权帧和租约，不能借用已结束或已取消请求的 RPC 授权。

## 持久化和插件通信

控制面取得命名空间 `durableState`，所有操作异步。`get/list` 返回不可变版本记录，`transact` 用 expectedVersion 做同库原子 CAS；普通更新不生成历史命令。幂等业务操作经声明的 RPC command journal，未知结果先查询或 reconciliation，禁止换 ID 自动重执行。

普通 KV、秘密存储、可靠事件与命令日志位于 plugin-state.db；观察数据位于 access.db。状态、结果及 outbox 的原子契约、纯 planner 读集、队列与关闭 ACK 见[存储说明](../architecture/storage.md)。插件不能取得配置库裸连接。

worker 的远程 KV 无本地缓存；`flush()` 等待调用前本能力已受理的写，不发送空刷新 RPC。写失败会在原调用和后续 `flush()` 中保持拒绝；能力撤销后禁止调用。`flush()` 不重试写入，也不替代插件对写 Promise 的等待和错误处理。

观察插件在 control entry 导出 `createObservationAdapter(observation)`，返回已注册的方法表；SQL 仅在观察 Worker 的 `observation.withDatabase` 回调内执行。Worker 和 control 实例通过可选的 `context.storage.invokeObservation<T>(operation, args)` 调用自身命名空间的方法，使用前必须检查能力是否已授予，缺失时报错。Host 校验激活状态、命名空间、已注册方法及撤销／关闭状态，不向插件调用方传递数据库连接。

`AttemptObservationEvent`、`WebSocketObservationEvent` 的 `observedAtMonotonicMs` 在 Host 产生事件时、观察队列入队前捕获。只在同一 attempt 内计算差值，不能跨进程比较绝对值。`TokenMeteringResult.generationDurationMs` 仅对完整成功流提供：从上游转换前首个非空文本、推理或工具参数输出，到所有已观察输出分支的完成标记；没有完整完成标记时使用正常流 EOF。此字段要求 Host 正常完成，且无明确协议失败、响应错误或观察丢失；`generationOutput` 提供对应输出的 `tokens` 和 `source`（official 或 estimated），不要求输入用量已知。生成观测独立于既有会计 `outcome`、`observationIncomplete` 和用量字段：会计层仍可因缺少协议完成标记或完整官方用量判为 failed 或 incomplete，预算与原有 Token 统计继续使用会计字段。非流式、未观察到首输出、缺少时间或非正耗时不提供生成耗时；输出未知或部分估算时不提供 `generationOutput`。

`services.provides` 和 `services.consumes` 使用 `id`、正整数契约 `version`、`process`（`worker`、`control` 或 `ingress`）与 `kind` 声明服务。消费方额外指定提供插件 `plugin`。`scope` 仅支持 `global`（默认）；不支持可选服务。使用以下 SDK 能力，不直接读取另一个插件的状态命名空间：

| `kind` | `context.services` 接口与用途 |
| --- | --- |
| `local`（默认） | `publish` / `consume`：同进程受控对象门面。 |
| `rpc` | `rpc`：声明式异步数据调用，不能传递进程内句柄。 |
| `events` | `events`：瞬时通知与持久化至少一次交付的主题。 |
| `snapshot` | `snapshot`：带摘要校验的不可变版本快照。 |
| `stream` | `stream`：有界、可取消的分块字节通道。 |

使用可选的 RPC 或通道能力前，先检查宿主是否已授予。声明例子可查 [model-mapping manifest](../../plugins/model-mapping/manifest.json)和[插件服务类型](../../packages/core/src/plugin-services.ts)。

Stream 的读信用 `creditBytes` 和 duplex 的 `readCreditBytes` 均以字节计，默认及最大值为 245760（240 KiB，即四个 60 KiB chunk），超限以 `invalid` 拒绝。消费数据后只等量返还信用；绝对窗口为恢复偏移加已消费字节数加固定信用额度，心跳重发不会增加额度。写信用上限仍为 491520（480 KiB）。这些是插件通信的流控预算，与公共 WebSocket 消息大小限制无关。

本地服务门面受控转发 AbortSignal、Promise、异步迭代器和函数回调，数据及二进制视图提供隔离副本；实现对象身份不对外开放。所有操作仍受消费方和提供方排空、租约及撤销检查。跨进程 RPC 继续使用数据契约，不能传递这些进程内句柄。需要在插件租约结束后保存的日志详情必须在记录时取快照。

## API、UI 与资源扩展

插件 API 声明 `path`、`methods`、`handler`、`execution: "control"` 及 `capability` 或 `methodCapabilities`。Host 按当前 management subject 授权后调用。不得从请求 JSON 自行信任 principal。资源 collection／extension reader 只取得 get/list，不启动停用插件，不授予写能力。

| `contributes` 字段 | 声明与限制 |
| --- | --- |
| `endpointProviders` | 插件提供的端点来源。每项含唯一 `id`、`label`、`listEndpoints` 和至少一个 `profiles.{id}`（`origin` 必须是精确 HTTPS Origin，`credentialPolicy` 见下文）；可选 `icon` 与 `managePath`。`listEndpoints` 引用 `contributes.api` 中已声明的 GET control handler，返回 `{ items: [{ ref, label, subtitle?, badge?, profile, available, status?, reason? }] }`，不能另外指定路径；`managePath` 必须指向本插件已声明的导航或设置页。声明后插件不可绑定（`bindingScopes` 为空），见[端点提供方](#端点提供方)。 |
| `conditionCatalog` | 引用 `contributes.api` 中已声明的 GET control handler，返回 `{ items: [{ plugin, key, label, description?, expression, enabled, status? }] }`；要求同时声明 `routingConditions`、`api` 与 `control` 入口，供管理端选择绑定规则，或在 Endpoint / ServiceReference 条件编辑器中插入 `{{ pluginCondition(plugin, key) }}`。 |
| `nativeWidgets` | `id`、`title`、`size`（`small`、`medium`、`large` 或 `full`）和 `component`，可选 `presentation: "kpi"` 与 `props`。组件名来自 `ui.components`，要求 `native-static`。 |
| `nativeSettingsComponent` | 设置页组件名，必须同时声明 `contributes.settings`、`builtin: true` 和 `native-static`，并在 `ui.components` 注册组件。 |
| `commands` | 命令元数据：`command`、`title`，可选 `category`、`icon`。声明不等于注册可执行处理器。 |

公开 `CredentialPolicy` 声明端点提供方可使用凭据的精确 HTTPS origin（`allowedOrigins`）、路径与方法组合（`allowedRequests`）及凭据请求头名称（`allowedHeaderNames`）。目标必须符合声明；请求条目可提供 `outboundHeaders`，指定透传头 `passthrough` 和宿主设置的固定头 `set`。配置只保存 `endpoint.provider` 引用与 profile origin，不携带秘密值；账号类资源的具体实现见 [ChatGPT OAuth manifest](../../plugins/chatgpt-oauth/manifest.json)。

### 条件提供者与应用绑定

全局条件提供者用 `evaluateConditionOutcome(input)` 返回是否允许，并可在拒绝时附带 `429` / `503` 状态和错误码。表达式 `pluginCondition(plugin, key)` 只取 `allowed`。`global-and-scoped` 插件的 Route、Service、Endpoint 实例可用 `getBoundConditionKeys()` 声明消费同一全局提供者的条件；Route 及显式全局绑定在选路前拒绝请求，Service 与 Endpoint 在选路时过滤候选。自动全局提供者不自带绑定。`conditionBodyDemand` 可依据表达式和宿主按插件汇总的 `boundKeys` 声明动态 JSON 读取需求。这里的 `json-read` 仅使 HTTP 选路在有 JSON 正文时读取，不等同于常规插件 Hook 的强制正文需求。见[需求、方向和版本](../architecture/http-body.md#需求方向和版本)。

### 端点提供方

声明 `contributes.endpointProviders` 的插件把自身管理的资源作为 Route / Service 的上游端点交给宿主使用，宿主不需要了解资源类型。契约如下：

- 配置中的端点通过 `endpoint.provider = { plugin, provider, profile, ref }` 引用提供方资源。`plugin` 必须是已安装且声明了对应 `provider` / `profile` 的插件；`ref` 对宿主不透明，由提供方解析。`target` 必须等于所选 profile 的 `origin`。
- 提供方插件不能再作为普通中间件绑定到 Route / Service / Endpoint（解析后的 `bindingScopes` 为空），同一端点的 `plugins` 中也不能再绑定该提供方插件；配置编译时拒绝这两种情况。
- 宿主为每个 `provider` 端点实例化提供方插件，`PluginInitContext.endpointProvider` 携带 `{ provider, profile, ref }`；控制面 RPC 的 `ControlRpcContext.binding`（`ControlBindingIdentity`，四元组）标识当前端点。凭据通过控制面 RPC 获取，只能发送到 `credentialPolicy` 允许的 origin、路径、方法和请求头。
- 宿主不对 `provider` 端点执行主动健康探测；可达性由提供方自行负责。
- 管理界面在 Route / Service 编辑器的「添加目标」弹窗中按提供方列出资源（调用 `listEndpoints`），支持搜索、按徽章／状态筛选和多选；已挂载的资源禁用。编辑已有 `provider` 端点时显示绑定卡片，不能改写成普通端点，可切换到同一提供方的其他资源。

在线激活 control 插件时，模块通过 `supportsOnlinePreparation: true` 声明加载、`createControl` 和 `start` 可以先于配置保存执行。这些步骤完成必需的读取、校验和服务注册。宿主在准备阶段限制存储写入，插件把恢复写入、外部请求和后台调度注册到 `ControlHostContext.afterActivation`。配置确认持久化并结束 ingress 切换临界区后，宿主执行这些回调。准备失败或撤销会释放候选实例并丢弃回调。缺少声明的 control 插件可以在已保存配置的启动路径加载，在线新启用会拒绝保存。

在线更新启动的候选 worker 在准备阶段可以读取已声明的快照并发出 bootstrap 查询。插件应把带操作 ID 的命令留到 worker 接流后执行。依赖 bootstrap 命令才能初始化的插件会使在线保存失败，已保存配置的正常启动仍可执行这些命令。

运行就绪必须依赖 `start` 已完成的校验和可用的服务。维护任务的执行条件和恢复行为由插件定义。插件模块和通道仍遵循受信插件的副作用约定。宿主只限制它授予的能力。

`native-static` 组件随 UI 构建注册，不能运行时任意注入 Svelte 模块；iframe 扩展使用沙箱协议，不能当作原生组件访问宿主。导航是业务页入口，设置和 widget 使用对应 contributes 字段，不使用旧 handler/settingsPage 示范。

原生导航项可通过 `contributes.navigation[].layout: "standalone"` 让菜单入口直接渲染声明的 `component`。组件自行提供页面标题和容器。宿主仍检查插件启用状态和组件归属，插件设置页继续使用详情布局。

插件 UI 遵循[UI 指引](../../packages/ui/AGENTS.md)和[工业规范](../../packages/ui/docs/INDUSTRIAL_DESIGN_SYSTEM.md)。宿主提供 widget 外框，组件不重复绘制卡片。类型和示例见 [UI SDK](../../packages/ui/src/plugin-sdk)及[user-auth manifest](../../plugins/user-auth/manifest.json)。

## 管理认证登录界面

管理认证插件通过 manifest 声明登录与首次账号初始化组件。`management.loginComponent` 和 `management.setupComponent` 必须引用 `ui.components` 中的组件名；组件随 `native-static` UI bundle 编译、发布，并应与运行它的 Bungee 版本匹配。

```json
{
  "uiExtensionMode": "native-static",
  "ui": {
    "components": [
      { "name": "ExampleManagementLogin", "entry": "ui/ManagementLogin.svelte" },
      { "name": "ExampleManagementSetup", "entry": "ui/ManagementSetup.svelte" }
    ]
  },
  "management": {
    "loginComponent": "ExampleManagementLogin",
    "setupComponent": "ExampleManagementSetup"
  }
}
```

登录组件使用 `@bungee/plugin-sdk` 导出的纯类型 `ManagementLoginContext`。上下文类型如下；它不提供可变 endpoint、平台 store 或通用认证实现。`login` 的结果为 `unknown`，必须按插件自己的响应协议进行运行时收窄和解释；只有确认插件登录成功后才调用 `complete()`。平台会独立使用 Cookie-only verify 核验登录模式、provider 和会话，再初始化既有 Dashboard、导航与插件 API，不接受插件提供的 subject 或 token 作为认证结论。

```typescript
export interface ManagementLoginContext {
  readonly provider: Readonly<{ name: string; publicOrigin: string }>;
  loginOptions<T = unknown>(): Promise<T>;
  beginLogin(input: { methodId: string; returnTo?: string }): Promise<{ authorizationUrl: string; flowId: string }>;
  login(input: unknown): Promise<unknown>;
  complete(): Promise<void>;
}
```

```typescript
import type { ManagementLoginContext } from '@bungee/plugin-sdk';

interface LoginResult {
  readonly success: true;
}

function isLoginResult(value: unknown): value is LoginResult {
  return typeof value === 'object' && value !== null
    && 'success' in value && value.success === true;
}

async function submitLogin(context: ManagementLoginContext, payload: unknown): Promise<void> {
  const result = await context.login(payload);
  if (!isLoginResult(result)) return; // 保留插件自己的字段校验与错误展示
  await context.complete();
}
```

登录组件负责凭据输入、认证步骤、错误与恢复帮助；平台负责通用页面框架、路由、会话验证及登录后的初始化导航。静态翻译必须在登录前可用，并放在插件自己的 namespace 中。不要依赖登录事件、导入 Dashboard 的 `$api`／`$stores`、自行恢复宿主会话，或通过公开插件 catalog 查找登录组件；组件缺失时平台应显示不可用状态，不能退回匿名管理。

`@bungee/plugin-sdk` 的 `isManagementLoginStaleError(error)` 识别 `code: 'management_login_stale'`：新登录、注销、模式变化或页面失效使旧操作无效。组件不应把此类过期结果显示为当前登录失败；此函数不识别或吞掉其他认证错误。

登录上下文提交请求时会绑定当前 provider。provider 已变化时请求以 `409 authentication_provider_changed` 拒绝；未携带绑定 header 的 API 调用不具有该 provider 变化检查。浏览器交接只接受 Cookie 会话；请求代次保护只能避免过期结果污染当前 UI 状态，不能撤销已创建的服务端会话，也不能消除浏览器全部 Cookie 竞态。

JSON login 保留原有凭据交接。可选 `ManagementProvider.loginOptions`、`beginLogin`、`completeLogin` 分别通过固定 `GET /api/auth/login/options`、`POST /api/auth/login/start` 和 `GET /api/auth/login/callback/:methodId` 分派到当前 provider；未实现时返回 501。start 校验公开 Origin 和 provider 绑定。回调保留 provider 的重定向及多条 Set-Cookie；provider 切换后丢弃旧响应。Host 不解释协议业务，也不开放任意匿名插件路径；登录交互响应不缓存。

初始化组件使用 `@bungee/plugin-sdk` 导出的纯类型 `ManagementSetupContext`：

```typescript
export interface ManagementSetupContext {
  readonly provider: Readonly<{ name: string; publicOrigin: string }>;
  initialize(input: unknown): Promise<void>;
}
```

Host 将独立初始化页面的请求绑定当前 provider 与页面生命周期，通过固定 `POST /api/auth/setup` 调用 `ManagementProvider.initialize(request)`。user-auth 的输入为 `{username, password, passwordConfirmation}`，不接受其他字段。Host 负责公开 Origin 校验和初始化框架，插件校验字段并原子建立首个账号。此页面初始化成功回登录页，不创建会话，也不执行登录后的 Dashboard 初始化。

`ManagementProvider.setupStatus()` 返回 `uninitialized` 或 `ready`。未初始化时 Host 只呈现受限初始化入口；状态或组件不可用时拒绝访问，不匿名放行。`ControlPlugin.readManagementSetup(state)` 只取得 `get/list` 并返回 `{initialized:boolean}`，不启动插件或写状态，读取失败不能当作未初始化。user-auth 启动时才为真正的空命名空间 CAS 创建最小未初始化元数据；ready 状态丢失用户会明确报错。

插件启用请求可附带 `managementSetup`，交给目标 provider 的 `bootstrap(input)`。user-auth 支持两个严格输入：

- `{operation: "initialize", username, password, passwordConfirmation}`：仅未初始化时创建首个账号。
- `{operation: "verify", username, password}`：仅验证已有本地账号，不创建身份。

插件状态和配置库不构成跨库事务；账号创建成功而配置激活提交失败时，账号保留，后续按只读状态改用 verify。启用弹窗在确认 provider 选择后创建 Cookie 会话，并由宿主 Cookie-only verify 独立核验。账号、会话及恢复策略见 [user-auth](../../plugins/user-auth/README.md)。

## 离线恢复能力

`OfflineRecoveryCapability` 区分终端身份动作与结构化插件状态恢复。`PluginRecoveryAction`、`OfflineRecoveryPrompt` 和 `OfflineRecoveryContext` 由公开控制面 SDK 导出：

```typescript
interface OfflineRecoveryPrompt {
  readonly name: string;
  readonly label: string;
  readonly secret: boolean;
}
interface OfflineRecoveryContext {
  readonly durableState: PluginDurableState;
  readonly now?: () => number;
}
interface PluginRecoveryAction {
  readonly prompts: readonly OfflineRecoveryPrompt[];
  run(input: Record<string, string>, context: OfflineRecoveryContext): unknown | Promise<unknown>;
}
type OfflineRecoveryCapability =
  | {readonly kind: 'identity'; readonly actions: Readonly<Record<string, PluginRecoveryAction>>}
  | {readonly kind: 'plugin-state'; recover(input: unknown, context: OfflineRecoveryContext): unknown | Promise<unknown>};
```

插件在 control 模块的 `offlineRecovery` 中声明 `identity.actions`；动作名映射到各自的 prompts 和 run。宿主以 `--plugin <name> --action <action>` 通用分发，要求整个实例停机、stdin／stdout 为本地 TTY，关闭输入历史并隐藏 `secret: true` 输入。run 只取得该插件命名空间的 durableState 和时钟；宿主不先启动 control、不调用初始化状态读取，也不解释账号字段或自动修改 provider 配置。只有数据库关闭 ACK 齐备后才释放实例锁并返回结果。

user-auth 声明 `add-user`、`reset-password` 和 `reset`。`release-auth` 是宿主保留的通用解除保护动作，仍要求停机、本地 TTY 和匹配的 provider 选择。结构化 stdin 和 owner-only 文件只接受 `kind: plugin-state`，不能调用身份恢复能力；密码不通过 argv 或环境传入。输入限制与操作入口见[离线恢复](../guides/offline-recovery.md)。

---
