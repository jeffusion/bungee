# 性能测量

在隔离开发环境执行。记录 Bun、OS、CPU、内存、配置与构建来源；使用相同工作负载比较，先验证响应和清理，再解释延迟或吞吐。不要将本地 loopback、合成输入或单次 RSS 差值写成生产 SLA。

## 测量正文共享资源

在仓库根目录运行：

```sh
bun run benchmark
```

此入口执行 [measure-body-resources.ts](../../tests/benchmarks/measure-body-resources.ts)，独立于功能回归。它只构造合成 JSON，输出元数据，不保存正文。运行可能临时占用较多内存，不要与生产实例争用资源。

对于 `identity`、`gzip`、`zstd`，工具测量以下组合：

| `pattern` | 正文大小 | 并发 |
| --- | --- | --- |
| `repeated`（重复字符） | 800 KiB、2 MiB、50 MiB、50 MiB 加 1 字节 | 1 |
| `repeated` | 800 KiB | 2、8 |
| `mixed`（固定种子的混合字符） | 800 KiB | 8 |
| `repeated` | 2 MiB | 8 |

输出首先记录 Bun 版本和资源配置，随后逐组输出 `bytes`、`wireBytes`、`coding`、`concurrency`、`pattern`、`ms`、`rssDelta`、`peakRetained`、`decompressions`、`jsonParses`、`observed`、`saved`、`codes`、`incomplete` 和 `remaining`。每组检查正文、可选观察、日志资源及解码器计数恢复到起始值。

最后一项单独预占 Worker 正文保留预算，确认后续缓冲被 `body_buffer_capacity` 拒绝并释放预算；它成功时输出 `{"pressure":"body_buffer_capacity","released":true}`。资源泄漏、未触发压力拒绝或拒绝码不符会使工具非零退出。

日志保存限额显式设为 1 MiB，超限仅停止日志，不代表 HTTP 或 Token 解析超限。资源参数和默认值见[正文资源边界](../architecture/http-body.md#解码解析与资源边界)。RSS 包含合成输入、运行时、HTTP 容器及 GC，不能等同于保留预算。

解压／解析次数用于检查同一表示复用，incomplete 和错误码用于解释容量拒绝。比较时同时检查成功数、失败数和资源释放，不能通过减少消费者或忽略失败宣称性能改善。
