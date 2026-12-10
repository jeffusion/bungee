# 排查就绪、插件和配置发布

适用于进程已启动，但管理不可用、代理失败或保存配置后未生效的情况。先保留错误时间和日志窗口，再按下列顺序缩小范围。

## 区分健康状态

管理监听默认 `127.0.0.1:8089`。对自定义地址替换下面的 URL：

```bash
curl -i http://127.0.0.1:8089/health
curl -i http://127.0.0.1:8089/health/management
curl -i http://127.0.0.1:8089/health/data
```

`live` 只表示进程存活；`management` 表示管理能力就绪；`data` 需要已确认服务 Worker；`degraded` 标识发布或能力降级。总体 health 的 HTTP 200 不证明数据面可用。管理和数据专项未就绪返回 503。

如果页面提示管理访问未就绪，检查所选 provider 的 control 入口、产物和本地依赖初始化日志。所选插件失败保持认证模式并拒绝访问，不会退回匿名；无关插件失败只影响它的消费者。需要恢复身份时使用[停机离线恢复](offline-recovery.md)，不要清除数据库中的认证选择。

## 保存成功但代理仍使用旧配置

1. 使用 Dashboard 或已授权的 `GET /api/config/runtime` 比较目标 revision 和 serving revision，查看 operation/recovery 状态。
2. 检查新 Worker 的初始化、内容 hash、catalog hash、绑定和 ACK；失败时旧 admission 可以继续服务。
3. 检查 master、ingress 与 Worker 的 loopback 监督链路、实例身份及租约。不要删除锁文件、篡改 epoch 或将未知进程当成已退出。
4. 恢复 stopped 时在管理入口查看原因，满足重试条件后使用正式重试操作。可以保存修正后的配置；确定失败的目标安全收尾后，后台应用最新目标。切换结果、进程退出或释放未知时，保存不会绕过原有对账和安全屏障。

发布进行中仍可继续编辑和保存。较早目标被新配置取代不表示保存失败，也不表示该目标曾接流。旧 Worker 排空期间不会启动第三批；候选取消后也要确认退出和必要清理，才会准备最新目标。检查等待原因时区分“最新配置等待应用”和“当前接流正在结束旧连接”。

只修改上游目标等纯配置内容时，发布在现有 Worker 上原地热切换：serving revision 已推进，但 Worker PID 和实例 ID 保持不变，没有新进程启动，也没有旧进程退出。这表示新请求已经走新版本，不是发布未生效。以 `GET /api/config/runtime` 的 serving revision、各 Worker 的 `content_hash` 和受控代理请求为准确认。

原地发布在新请求切到新版本后，要等旧版本上的长连接（HTTP 流、SSE、WebSocket）全部结束才能回收旧版本槽并收敛。期间操作保持 `draining`，新请求不受影响；并发保存会以 `active_publication_in_progress` 暂缓，待旧连接结束或排空超时收尾后恢复。

成功判断是目标配置成为实际服务版本并处理受控代理请求；数据库提交或进程存活都不是该判断。

| 信号 | 含义与处理 |
| --- | --- |
| `control_readiness_failed` | 写入返回 503 时，候选控制能力或发布准备未通过，该次写入未提交；若已保存操作的 `error_code` 为此值，则该 revision 已提交，但发布或恢复未能通过控制面就绪检查。查看 operation、serving revision 和控制插件初始化日志，区分两种情况。 |
| `control_recovering` | 503：控制面暂不接纳此次配置写入。查看响应 `reason`（若有）和 `/api/config/runtime`，等待恢复或处理阻塞原因；这不表示旧的接流版本已停止。 |
| `plugin_inactive` | 503：插件的 control API 被当前配置的 activation 门禁拒绝。检查插件是否已启用；不要把它当成上游 503 或插件 handler 已运行。 |
| `result_unknown` | 503：配置写入结果未能确认，不等于未提交。保留 `mutation_id`，用 `GET /api/config/operations/:id` 和运行状态对账；不要换 ID 自动重发。插件业务写入则检查相应插件的结果查询或恢复入口。 |

## 插件未执行

1. 插件中心确认全局 activation 已提交并发布。
2. 对 scoped 插件确认目标 Route、Service 或 Upstream binding 启用且作用域正确；global 服务插件不出现在绑定选择器是正常行为。
3. 检查 manifest schema 3、宿主版本、编译入口、bodyRequirements 和依赖版本。缺失、重复 provider 或依赖环不能通过忽略错误解决。
4. 检查服务 readiness 与调用范围。未选中 endpoint 的内容需求不执行；没有计量消费者时计量插件不解析正文。

开发产物检查可使用 `bun run build`、`bun run generate:widgets` 和 `bun run check:architecture`，它们应在开发环境执行。具体接口见[SDK 参考](../reference/plugin-api.md)。

## 请求日志或统计异常

访问日志写入、日志与统计查询、日志清理分别由观测 Worker 执行。清理使用自己的 SQLite 连接，长扫描不占用管理请求处理线程；各连接仍共享 `access.db` 及其写入锁。只看到日志或统计错误时，先分别核验代理转发、管理健康和观测查询，不把缺失记录当成没有流量。

访问日志写入 Worker 通信失败后，会先确认旧 Worker 已退出，再退避并重建连接。结果未知的在途批次不重放，队列达到上限时也可能丢记录。检查 `access log delivery failed`、`access log admission lost entries` 或 `access log worker exit unconfirmed; recovery halted`。连接恢复后用新请求核验记录，不能据此推断旧记录已补齐；这不是查询或清理 Worker 的统一自愈承诺。

周期清理在管理面与数据面就绪后启动。用管理界面或 `GET /api/logs/cleanup/config` 检查状态，按需使用 `POST /api/logs/cleanup`。`observability_unavailable` 表示清理当前不可用；`log_cleanup_result_unknown` 表示等待超时，原清理可能仍在运行。先检查日志和保留期结果，再决定是否重试；不要删除数据库或 SQLite 侧文件来清理。

## 数据库或关闭故障

启动拒绝未知版本、缺失迁移记录和结构损坏。先停止整个实例并备份三库及秘密密钥，再核对[存储基线](../architecture/storage.md#数据库基线与升级)；不要修改迁移编号冒充升级成功。

写入失联或超时可能意味着结果未知。保留 operation ID，先查询结果或 reconciliation；不能换 ID 自动重执行。数据库关闭 ACK 未确认时实例锁保留。完整停机需要存储关闭及实际进程退出证据，不能用 terminate 请求代替证明。
