# Key 策略与预算集成契约

`key-access`、`key-rate-limit` 和 `token-budget` 都是全局运行时插件。预算的 ingress 入口是 [server/policy.ts](server/policy.ts)。三个插件各自的原生 `KeyPolicy.svelte` 组件接收 `{ pluginName?: string; apiBase?: string }`，由插件页面或设置页呈现。预算与限速页面通过 Key 资源扩展读取策略及就绪状态；访问策略页面通过 `key-access` 的控制 API 读取路由保护状态和各 Key 的策略。

## 管理控制面

三个插件都提供 `GET/PUT /keys/:keyId`（相对于插件控制 API 基址）。PUT 请求体为策略对象，或以 `null` 清除策略。Host 先校验 `keys.read`／`keys.write` 权限，再调用插件；写入要求 API 上下文含可信管理身份。

- `key-access`：`{ routes: string[] | null, models: string[] | null }`。仅对受保护路由应用策略，两个维度都必须通过。`null` 不限制该维度，空数组不匹配任何值。`routes` 非 `null` 时必须包含请求涉及的每个受保护路由（入口和最终路由）；`models` 非 `null` 时至少有一项必须匹配最终模型名称。模型名称区分大小写，支持 `*` 通配符，不含通配符时做精确匹配。
- `key-rate-limit`：`{ rps: number, burst: number, unit?: "second" | "minute" }`。`rps` 始终是每秒补充的请求额度，须为正有限数；`burst` 是桶容量，须为正安全整数。`unit` 只控制界面输入和显示，省略时按秒显示。例如 `{ "rps": 0.5, "burst": 5, "unit": "minute" }` 显示为每分钟 30 次，桶容量仍为 5 次。
- `token-budget`：`{ mode: "daily" | "weekly" | "monthly" | "cumulative", unit?: "tokens" | "usd", limit: number }`。省略 `unit` 时按 Token 计，额度须为正安全整数；USD 额度以美元输入，须为正数、最多六位小数，并能转换为安全整数 nanoUSD（1 USD = 1,000,000,000 nanoUSD）。

Control Host 注入 `validateKeyPolicyReferences(keyId, policy): boolean | Promise<boolean>`，检查数据域 Key 存在且未撤销，以及策略引用的路由 ID 存在。缺少校验器时拒绝写入，不会把缺失引用解释为不限制。

| 插件 | 发布结构 `{ version, value }` 中的 `value` |
| --- | --- |
| `key-access` | `{ protectedRouteIds, byKey, credentials }`；`byKey` 按 Key ID 保存策略或 `null`，`credentials` 保存含凭据摘要和生命周期状态的记录，不含明文 Key。 |
| `key-rate-limit` | `{ byKey }`，按 Key ID 保存策略或 `null`。 |
| `token-budget` | `{ version, byKey }`，按 Key ID 保存[预算账本](#预算账本与历史数据)。 |

预算的准入版本取自独立耐久记录 `admission-version`。策略写入、新结算或将 `pending` 转为 `unknown` 的启动恢复会递增该版本；`prepare` 与仅清除 `pending` 的 `cancel` 保持准入版本不变，耐久记录的 CAS 版本独立更新。

## 预算数据面

Host 调用预算实例的 `prepareAdmissionAttempt({ target, snapshot, body, callBudget })`。`snapshot` 是 ingress 准入凭证中的预算快照；没有预算时为 `null`。预算插件在 [server/rpc.ts](server/rpc.ts) 用 `businessRpc` 声明 `token-budget.admission.v1` 服务，由 control 发布、worker 通过 `callBudget(method, payload)` 调用。Host 将可信 `principal`、`requestId`、`attemptId` 绑定到当前尝试；请求体字段不作为身份来源。

发送前，插件通过 `token-metering.v1.prepareAttempt` 确认能否计量；不支持则返回 `422 token-budget.unmeterable`。USD 预算还用该次尝试的 `model` 和 `pricingProvider` 调用 `token-stats.pricing.v1.canPrice`，不可定价时返回 `422 token-budget.unpriceable`。服务调用或耐久准备失败时返回 `503 token-budget.prepare_failed`，不得发送该尝试。

| RPC | 请求体 | 语义 |
| --- | --- | --- |
| `prepare` | `{ snapshot: { keyId, requestId, month, day, week, policy, version } }` | 固定请求快照并耐久登记 `pending`。相同快照幂等；身份、周期或策略不一致时拒绝。故障转移的每次尝试单独准备。 |
| `settle` | `{ result: TokenMeteringResult, costNanoUsd?: number \| null }` | 累计输入和输出 Token，不重复加计缓存；输入和输出分别以官方用量为优先。更高 `settlementVersion` 按差额更新；同版本同内容幂等，同版本不同内容拒绝。缺少有效观察时记为 `unknown`，完整官方结果可恢复 Token 结算。费用为非负安全整数 nanoUSD；省略或传 `null` 表示未知。 |
| `cancel` | `{ sent: false }` | 只取消未发送的 `pending` 尝试，不计费用或用量；重复取消已取消的尝试是幂等的。 |
| `status` | `null` | 查询同一可信上下文的尝试记录或 `null`。ACK 结果不明确时按原尝试查询，不得换 ID 重发。 |

插件为请求注册必需的计量回调，按尝试 ID 筛选结果。无论预算单位，回调都尝试调用 `token-stats.pricing.v1.price`；服务失败或没有匹配价格时，以 `costNanoUsd: null` 结算，不按零价处理。尝试未发送时取消；发送后等待 `token-metering.drainRequest(requestId)`，若没有成功结算的计量回调，则提交观察不完整的结果，记为未知。

`prepare` 的 ACK 必须确认耐久写入后才可发往上游。Host 在结算前冻结该 Key 的预算准入，待耐久写入完成且 ingress 接受账务发布后才解除冻结；发布失败或写入结果不确定时，不能按旧低用量快照继续准入。已经发送的流继续处理。`prepare`、`status` 与仅清除 `pending` 的 `cancel` 不改变预算准入版本，保持 `preview → prepare → admit` 的版本比较稳定。

账务仅写入 `token-budget` 命名空间。停用不清除配置或账务：新请求不再选择该插件；存量请求保留预算处理器、计量服务租约和结算所需的 RPC，直至必需的结算完成。

## 四种周期与两种单位

日/月按 UTC 日历，周按 UTC 周一日期（例如周日 2026-02-01 属于 2026-01-26 周）。准入快照同时固定 day/week/month；迟到结算、跨日/周/月、修改策略或切换单位都只更新原快照周期。Token 和金额各自同时记录累计、每日、每周、每月，不重置旧账。金额只累加整数 nanoUSD，较高结算版本按差额修订，未知价格保留之前已经入账的金额并单独标 unknown，相同版本相同内容幂等。

Token 的 `unresolved` 和费用的 `money.unresolved` 独立：Token 策略只因 Token 未知拒绝准入（`503 token-budget.accounting_unknown`），USD 策略只因费用未知拒绝准入（`503 token-budget.cost_unknown`）。在途 `pending` 不预留额度；冷启动将两类 `pending` 分别转为 `unknown`。未发送的尝试取消后不记 Token 或费用。所选周期的用量达到额度后，新请求返回 `429 token-budget.exhausted`。

## 预算账本与历史数据

`GET /keys/:keyId` 返回的 `usage`、资源扩展的 `readResource().usage` 和发布内容 `value.byKey[keyId]` 共享以下账本字段；只有两个 `usage` 视图额外包含尝试计数和明细：

```ts
{
  policy, cumulative, monthly: {[UTCMonth]: tokens},
  daily: {[UTCDate]: tokens}, weekly: {[UTCMondayDate]: tokens},
  unresolved: {[attemptRecordId]: 'pending'|'unknown'},
  money: {
    cumulativeNanoUsd, monthlyNanoUsd: {[UTCMonth]: nanoUSD},
    dailyNanoUsd: {[UTCDate]: nanoUSD}, weeklyNanoUsd: {[UTCMondayDate]: nanoUSD},
    unresolved: {[attemptRecordId]: 'pending'|'unknown'}
  },
  collection: {
    dailyWeeklyStartedAtMs: number|null, moneyStartedAtMs: number|null,
    legacyTokensExcluded: boolean
  },
  // usage additionally contains attemptCount and at most 50 attempts:
  attempts: [{requestId,attemptId,month,day:null|string,week:null|string,
    status,inputTokens:null|number,outputTokens:null|number,inputSource,outputSource,
    partial,costNanoUsd:null|number,costStatus:'pending'|'known'|'unknown'|'untracked'}]
}
```

费用展示除以 1e9，USD limit 本身仍为美元数。collection 时间表示此 Key 开始采集新字段的实际时间；null 表示尚未开始。legacyTokensExcluded 标识旧 Token 历史不包含在每日/每周账本中。旧累计/月度 Token 原样保留，旧 month-only 在途快照只更新累计/月度，没有真实日期就不推断日/周；旧历史没有金额就不从 Token 或当前价格反算。金额账本只包含实际记账的费用，与旧 Token 历史起点可能不同。`untracked` 表示旧 attempt 没有费用观察，不能显示为费用 0。

## 离线金额人工补记

offlineRecovery 的 recoverUsage 输入包含 `{keyId,requestId,attemptId,reason}`，可提供 `inputTokens,outputTokens` 一对、`costUsd`（非负且最多六位小数），或同时提供两者；只有各自未解决轴允许人工补记。0 美元必须是人工核验确认的显式值。Token 补记保留独立费用 unknown，随后允许费用单独补记。Token 与费用分别使用不可变 recovery/recovery-cost 审计记录，记录原 attempt、理由、时间、固定周期及 Token/金额差额；完全相同输入幂等，内容冲突拒绝。人工恢复后的该 attempt 拒绝自动结算覆盖审计值。
