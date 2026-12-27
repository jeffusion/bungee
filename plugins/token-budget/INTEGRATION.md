# Token Budget 插件集成契约

`token-budget` 使用一个全局计账与条件提供者，以及显式的作用域绑定（`schemaVersion: 3`，声明 `routingConditions` 能力）。它独立于 `key-access` 运行，既支持匿名/共享池流量，也支持按已认证 API Key 独立或共享限额。

## 数据模型与规则配置

规则保存在 `plugin-state.db` 的 `token-budget` 命名空间，通过控制 API 热更新，**不触发主配置发布或 Worker 重启**。

每条命名规则 `BudgetRule` 定义：

```ts
{
  id: string;                 // 唯一标识，用于 pluginCondition('token-budget', '<id>')
  name: string;
  description?: string;
  enabled: boolean;
  match: {
    routes?: string[] | null;     // 匹配 entryRouteId 或 routeId
    services?: string[] | null;   // 匹配经过的 serviceIds 栈（含 ServiceReference 目标服务）
    endpoints?: string[] | null;  // 匹配选中的 Endpoint ID
    models?: string[] | null;     // 区分大小写，支持 `*` 通配符
  };
  subject:
    | { scope: 'all' }
    | { scope: 'per_key' }
    | { scope: 'keys'; keyIds: string[]; isolation: 'shared' | 'per_key' };
  unit: 'tokens' | 'usd';
  mode: 'daily' | 'weekly' | 'monthly' | 'cumulative'; // UTC 周期
  limit: number;              // Token 正安全整数 / USD 正数（最多 6 位小数，内部按 nanoUSD 计）
}
```

调用方范围 `all` 将匿名与已认证请求计入同一共享桶；`per_key` 只统计已认证请求，每个 Key 独立计账；`keys` 只统计列出的已认证 Key，按 `isolation` 选择共享桶或独立桶。入口和最终路由都公开时，请求不会因携带 Key 就归到该 Key。

## 将规则应用到流量

规则只定义计量范围、额度和周期。启用后，符合规则范围的可计量请求会进入账本；未被任何地方引用的规则不会因额度耗尽而阻断流量。同一规则可同时用于多个绑定和表达式，引用不会重复计费。

在 Route、Service 或 Endpoint 的「插件」面板添加 `token-budget`，在配置中选择一个或多个已有规则（`options: { ruleIds: ["free-pool"] }`），然后保存所属资源。所有选中规则均须通过。

| 引用位置 | 条件不通过时 |
| --- | --- |
| Route 插件或显式全局绑定 | 选路前拒绝请求：额度耗尽返回 `429`，规则缺失、状态不可用或账本数值异常返回 `503`。 |
| Service 插件 | 从候选中排除指向该服务的引用，不必逐个编辑该服务的端点。 |
| Endpoint 插件 | 从候选中排除该端点。 |
| Endpoint / ServiceReference 生效条件 | `{{ pluginCondition('token-budget', 'free-pool') }}` 返回布尔值；由整个表达式决定该候选是否可用。 |

新增或移除插件绑定属于路由配置发布；调整规则限额或启停仍通过插件控制面热更新。

## 控制 API

| 路径 | 方法 | 权限 | 说明 |
| --- | --- | --- | --- |
| `/rules` | `GET` / `POST` | `config.read` / `config.write` | 列出规则及状态摘要，或创建新规则 |
| `/rules/:ruleId` | `GET` / `PUT` / `DELETE` | `config.read` / `config.write` | 查询、更新或删除指定规则 |
| `/rules/:ruleId/usage` | `GET` | `config.read` | 查看规则下全部计账桶用量及最近 50 条尝试记录 |
| `/conditions` | `GET` | `config.read` | 返回通用条件目录（由 `contributes.conditionCatalog` 声明） |
| `/keys/:keyId` | `GET` | `keys.read` | 只读查询覆盖指定 API Key 的规则与当前用量摘要 |

写入规则时宿主通过 `validateRoutingReferences` 校验引用的 Route、Service、Endpoint 与未撤销 API Key。

按密钥选路与计量使用当前路由已裁决的密钥 ID，而不读取请求中的凭证明文；默认凭证提取方式和路由覆盖由 [访问控制](../../docs/architecture/access-control.md) 管理。

## 选路条件与模型口径

- 规则缺失或快照不可用时条件不通过。非升级的 `GET` 或 `HEAD` 模型列表查询（路径以 `/models` 或 `/models/` 结尾）不检查额度。其他请求在额度耗尽时条件不通过；规则停用、调用方不在范围内或请求模型不匹配时，单独的规则判断通过。规则停用后不再为新的尝试记账。删除规则前应先移除引用。
- Route / Service / Endpoint 匹配字段定义**计量范围**；应用位置由绑定或表达式所在位置决定。例如，付费服务可用 `!pluginCondition('token-budget', 'free-pool')` 引用只统计免费服务流量的规则。
- 动态正文需求仅在已引用且包含模型筛选的启用规则适用时解析选路所需的 JSON。选路阶段按当前请求模型匹配；结算使用实际尝试模型计价，实际模型或客户请求模型任一命中即可记账。
- 规则与计账桶状态、流量判断均只按已确认用量计算。未知 Token、未知费用及待结算记录保留在最近尝试记录中供排查，不影响流量；在线用量页面不提供人工补记入口。账本数值损坏仍按不可用处理并拒绝受保护请求。

## HTTP 与 WebSocket 计量

HTTP 准入通过 `json-if-present` 请求已有 JSON 或按需解析 JSON 媒体类型。解码后为零字节的正文保留为空，不生成 JSON 对象。普通二进制和握手不触发预算解析，其他策略的强制正文校验仍然有效。非空 JSON 格式错误仍会报错。

托管 Responses 在实际发送时按尝试结算，预热和本地响应不产生账目。直通 Responses 复用 [WebSocket 计量](../../docs/architecture/websocket.md#每次生成的-token-统计) 识别的响应，以连接和响应 ID 派生的稳定标识去重。匹配规则时使用实际服务链、端点、客户模型和上游模型。已关联但用量不完整的响应按账本规则标记未知。未绑定响应 ID 的消息不单独计费。直通模式在握手时选路，观察中断或结算队列超限可能漏记，不能保证逐条生成前拦截。

## 同步、结算与故障恢复

- **Control → Ingress**：`publishPolicy` 发布 `{ version, rules, buckets }` 快照，用于确定实际尝试需要计量的账本桶。
- **Control → Worker**：通过声明的 `token-budget.state.snapshot.v1` snapshot 通道同步只读预算状态，选路求值零 RPC 延迟。每次 `settle`、`observe`、`cancel` 或规则写入后更新快照并由 Worker 同步。
- **按 Attempt 原子结算**：`DataAdmissionHost.beforeAttempt` 按故障切换后实际命中的 `(routeId, serviceIds, upstreamId, model, clientModel)` 重新生成尝试级快照，一次 RPC `prepare` / `settle` / `cancel` 原子更新命中的全部 `(ruleId, bucketKey)` 账本桶。
- **直通 WS 结算**：已关联的响应通过 `observe` 在一次耐久事务中写入尝试、全部命中桶和版本。重放保留首次入账结果，不产生中间待结算记录。已发送但缺少用量或价格的响应在尝试明细中标记为 unknown，不计入预算。
- **匿名流量记账**：非受保护路由的匿名请求使用匿名身份完成耐久租约与结算。用量仅影响 Worker 条件快照，结算和取消无需冻结同一身份或重新发布 Ingress 规则。
- **离线恢复**：`offlineRecovery` 接收 `{ requestId, attemptId, inputTokens?, outputTokens?, costUsd?, reason }`，无需 `keyId`，按原尝试关联的全部账本桶原子补记并保留不可变审计记录。
