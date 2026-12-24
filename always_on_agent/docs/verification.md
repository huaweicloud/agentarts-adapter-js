# 常驻智能体本地验证记录

[设计与接口](api-handler-dispatcher-design.md#公共接口定版) · [本地操作](local-mock.md) · [完整验收计划](acceptance-tests.md) · [外部依赖](decisions/external-dependencies.md) · [团队实现与 PR 复验](team-integration.md)

## 本次范围

在 Windows 本机验证 Rust 的 Handler、Dispatcher、Correlation 和 Ledger。主链路中 Gateway、Timer、[Worker](../src/mock/worker.rs)、队列、LakeBase、Agent Bucket、工单和产物授权使用替身。渠道测试使用 MockColink 或本机回环 HTTP 服务。无真实外发或云上凭证。

| 关注点 | 验证证据 | 通过条件 |
| --- | --- | --- |
| 入站与审批 | [受理](../tests/flows/admission.rs)、[事务](../tests/flows/contracts.rs)、[HTTP 边界](../tests/flows/ingress.rs) | 重投、改投、审批策略变化、事务回滚、超时重投、慢上传和停止受理符合契约 |
| 投递可靠性 | [发送资格](../tests/flows/leases.rs)、[故障恢复](../tests/flows/recovery.rs) | 目标内互斥，失租的原持有者不再发起请求，预检退避保留发送预算 |
| 渠道边界 | [连接器](../tests/flows/colink.rs) | 未授权目标或失效产物不发出。相互矛盾的回执不登记。只有可信终态未送达才能重试 |
| 恢复与工单 | [故障注入](../tests/flows/operations.rs) | 已成功但 Ledger 写失败时按有效租约暂存。待核对只查证，补证后不再次外发。人工证据须匹配当前消息、尝试和目标 |
| 定时与进程 | [注册样例重放和反馈](../tests/flows/operations.rs)、[双进程](../tests/flows/processes.rs) | 两类定时样例重新加载后回原目标，丢 ACK 不重复执行。目标失效补报可跨重启。双程序能消费积压、共享审批锚点 |
| 三阶段回归 | [17 个回归用例](../tests/flows/regressions.rs) | 外发前撤销、超时与停机保留回执、回复锚点隔离、租户和来源隔离、错误目标回滚、审批续办保留定时来源、失败反馈不阻塞后续任务 |
| 团队实现对接 | [字段转换](../src/async_delivery/team.rs)、[启动检查](../tests/flows/processes.rs) | 使用 #59 的 PgInbox、PgOutbox 和 FakeDb 检查映射。两个进程都拒绝未验证的真实后端。未用真实数据库或 #60 的执行循环跑端到端 |

常规检查包含 141 个单元测试、69 个集成测试和 1 个编译期反例，合计 211 项。默认特性的 Debug、全特性的 Debug 和 Release 均通过。另用 Release 运行两个耗时用例，去重后共 213 项。格式、Clippy、全目标检查和 Release 构建均通过。

## 四轮复审问题与本次修复

| 编号 | 本地实现与复验位置 | 真实接入仍需确认 |
| --- | --- | --- |
| R01 至 R04 | [回链预留](../src/correlation/store.rs)、[最终授权与回执备份](../src/dispatcher/service.rs)、[人工补证](../src/dispatcher/review.rs)、[排空](../src/dispatcher/runtime.rs)。组合故障见[回归用例](../tests/flows/regressions.rs) | 跨沙箱可见性、强杀与失租后的渠道核对。最终授权完成后发生的撤销仍须在审批答复提交时拦截 |
| R05、R06 | [事务与原目标复核](../src/mock/queues/transaction.rs)、[结算接口](../src/async_delivery/worker/mod.rs)。验证实例错配拒绝、输出换目标回滚、Sender 和审批续办的定时来源 | 不同实现共享同一事务实例，数据库回滚和提交结果未知时的恢复 |
| R07 至 R09 | [反馈领取](../src/mock/queues/recovery.rs)、[目标保序](../src/dispatcher/ordering.rs)、[执行替身](../src/mock/worker.rs)。验证机器人移除、跨页补报、后序在途消息和终止失败释放执行位 | 管理方幂等收取、真实租约接管、目标内保序和跨目标并发 |
| R10 至 R12 | [入站校验和审计](../src/api_handler/ingest.rs)、[分事件指标](../src/metrics.rs)、[接口适配](../src/async_delivery/team.rs)。验证保留字段、可信来源域与启动限制 | Gateway、Timer 的 ID 唯一域，日志与指标平台接入，团队实现与可靠链路的完整装配 |

## ACK 延迟

使用 [profile.rs](../tests/flows/profile.rs) 在 Release 下采样。每种路径单独创建本地队列，预热 5 次，随后每批 4 个并发请求，共 25 批。首次入队和引用回复每次使用新事件 ID，重复路径重投同一已受理事件。三组共 300 个计入统计的请求，不包含预热。测试进程使用同一台机器的 HTTP 客户端和文件存储，未启动实际 DSH 执行。

Handler 从完整请求体读完开始计时，包含认证、反查、提交和 ACK 响应构造。回环计时包括本机客户端发送至收到并解析响应。单位均为毫秒，百分位取排序后第 ⌈样本数 × 分位数⌉ 个样本。

| 路径 | 计时范围 | 样本数 | 失败数 | P50 | P95 | P99 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 首次入队 | Handler | 100 | 0 | 62.63 | 186.86 | 224.09 |
| 首次入队 | 回环 HTTP | 100 | 0 | 63.27 | 187.41 | 224.58 |
| 已受理重投 | Handler | 100 | 0 | 1.01 | 1.76 | 6.92 |
| 已受理重投 | 回环 HTTP | 100 | 0 | 1.30 | 2.08 | 8.07 |
| 引用回复反查 | Handler | 100 | 0 | 36.66 | 64.64 | 68.03 |
| 引用回复反查 | 回环 HTTP | 100 | 0 | 37.06 | 65.07 | 68.42 |

本次样本用于本机回归。首次入队的 Handler P95 距 200 毫秒目标仅余 13.14 毫秒，P99 已达 224.09 毫秒。生产验收还需明确正常负载、冷启动与网络开销，在目标环境验证 Gateway、真实数据库、Bucket、Worker 和渠道依赖接入后的 P95、P99 与失败率。

## 故障演练

使用真实时钟运行明确未送达的重试路径。每次重新构造 Dispatcher 并从共享目录恢复，检查退避期内无法提前领取。最终 Release 复验中，四次尝试在累计约 0.06、10.11、40.19 和 100.22 秒完成。第四次失败进入死信，后续轮询不再发送。

回链测试在精确记录和线程摘要的不同写入阶段注入故障。并发读写、恢复重放、摘要未完成与多候选场景分别验证。单机文件条件写只能验证替身行为。跨沙箱一致性、真实进程在各个外发窗口被终止、平台查询的终态保证、工单鉴权、归档和指标接入仍需联调。Unix SIGTERM 分支需要在 Linux 运行时验证。

## 复现

在 `always_on_agent/` 下执行。即使设置了外部 `CARGO_TARGET_DIR`，LakeBase 凭据测试也会在本目录的 `target/` 下创建测试文件。最后两项独立运行，避免常规 CI 等待百秒级真实退避或把其他测试的负载混入延迟采样。

```powershell
New-Item -ItemType Directory -Force -Path ./target | Out-Null
cargo fmt --all -- --check
cargo check --locked --all-targets --all-features
cargo clippy --locked --all-targets --all-features -- -D warnings
cargo build --release --locked --all-features --bins
cargo test --locked
cargo test --locked --all-features
cargo test --release --locked --all-features
cargo test --release --locked --all-features --test flows real_backoff_after_restart -- --ignored --nocapture
cargo test --release --locked --all-features --test flows ack_profile -- --ignored --nocapture
```
