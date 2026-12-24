# 最小 Worker 模块说明

本文件总结本轮实现的背景、已确认语义、当前代码结构和待办事项。

## 1. 范围

- 只实现 `worker` 模块；本版不实现 `inbox`、`outbox` 及其他模块的存储或业务代码。
- 数据库表已由人工在 LakeBase 建好：
  - `inbox.inbox_events`
  - `outbox.outbox_messages`
- 本版不新增表、约束或迁移脚本。
- Worker 每次领取 1 条 Inbox 任务，并同步等待执行端返回。
- 本版不做事件合并、不处理审批、不设置领取租约、不处理任务过期和租约超时回收、不使用事务、不做异常重试、不做幂等处理。
- Worker 不直接写 Outbox；Outbox 消息的产生由其他组件负责。

## 2. 已确认的调用与数据语义

| 项目 | 结论 |
| --- | --- |
| `eventId` | 传 Inbox 的 `event_id`；该值唯一标识 1 条 Inbox 任务 |
| `prompt` | 各事件类型统一取 `payload.text` |
| `sessionId` | 非空；与 `/invocations` 返回的 `sessionId` 相同；生产端保证有值 |
| 调用方式 | 同步调用 `POST /invocations`，非流式 |
| 接口地址 | 已定义路径常量 `/invocations`；完整地址值待联调确认 |
| 幂等/重试 | 本版不考虑；调用失败直接标记 `failed`，不重试 |
| 优先级与领取顺序 | `priority DESC, available_at ASC, event_id ASC` |
| 事件类型 | 六种 `event_type` 都按普通事件处理，不做审批等特殊分支 |
| 尝试次数 | 领取时 `attempts` 加一 |
| 最终状态 | 成功写 `done`，失败写 `failed`；`processed_at` 在两种终态都写 |
| Outbox | 1 个 Inbox 任务最多生成 1 条 Outbox 消息；异常时可能没有 Outbox 消息；Worker 不负责写入 |
| 租约/过期 | 暂不考虑 Inbox 任务过期和领取租约 |
| 事务 | 暂不考虑事务 |

## 3. 当前代码结构

### `src/worker/mod.rs`

- `Worker<I, A>`：依赖 Inbox 调用端口 `I` 和执行端调用端口 `A`。
- `Worker::run_once(agent_id)`：
  1. 通过 Inbox 端口领取 1 条事件；
  2. 没有任务时返回 `RunResult::Idle`；
  3. 校验 `session_id` 非空；
  4. 同步调用执行端；
  5. 成功则调用 Inbox 成功结算并返回 `RunResult::Done`；
  6. 调用失败则调用 Inbox 失败结算，带上错误文本，并返回 `RunResult::Failed`。
- `RunResult` 取值：`Idle`、`Done`、`Failed`。

### `src/worker/invocations.rs`

- `InvokeAgent` 接口：接收单条 `Event`，同步返回 `Result<(), Error>`。
- `INVOCATIONS_PATH` 常量：`"/invocations"`。
- 调用客户端需要按以下映射构造非流式请求：

| 请求字段 | 来源 |
| --- | --- |
| `sessionId` | 事件的 `session_id` |
| `eventId` | 事件的 `event_id` |
| `prompt` | `payload.text` |

- 当前未实现真实 HTTP 客户端，也未引入 HTTP 依赖；完整地址待确定。

### `src/worker/tests.rs`

测试使用内存中的 Inbox 和执行端测试替身，覆盖：

- 无任务时返回 `Idle`；
- 调用成功时结算为 `Done`；
- 调用失败时结算为 `Failed`，并传入错误原因；
- 缺少 `session_id` 时不调用执行端，直接结算为 `Failed`；
- `session_id` 为空白时同样直接结算为 `Failed`。

### Inbox 模块

- `src/inbox/mod.rs` 已回滚，未保留本轮对 Inbox 接口的修改。
- 回滚后的 `crate::inbox::InboxConsumer` 仍是旧接口：`Claim` 可包含多条事件并带 `lease_id`，`complete` 需要事务，另有 `renew`。
- Worker 目前只使用 `crate::inbox::Event` 数据类型，不再直接依赖旧的 `InboxConsumer`。

## 4. 临时 Inbox 端口与 TODO

为了在 Inbox 接口未最终确定时保持 Worker 可编译、可测试，`worker/mod.rs` 中定义了临时端口 `worker::InboxTasks`：

```rust
pub trait InboxTasks {
    type Error;
    fn claim(&self, agent_id: &str)
        -> impl Future<Output = Result<Option<Event>, Self::Error>> + Send;
    fn complete(&self, event: &Event)
        -> impl Future<Output = Result<(), Self::Error>> + Send;
    fn fail(&self, event: &Event, reason: &str)
        -> impl Future<Output = Result<(), Self::Error>> + Send;
}
```

所有与 Inbox 对接的位置都用 `TODO(inbox)` 标明，后续需要替换为最终 Inbox 接口的实现或适配器：

| 位置 | TODO 说明 |
| --- | --- |
| `InboxTasks` 定义 | 当前临时端口用于表达最小 Worker 需求；待 Inbox 接口确定后替换 |
| `run_once` 中的 `claim` | 最终需只领取 `pending`、`available_at <= now()` 的一条，按优先级/可用时间/事件 ID 排序，领取时置为 `processing` 并将 `attempts` 加一 |
| `run_once` 中成功后的 `complete` | 最终需在无事务条件下置 `done` 并写 `processed_at` |
| `run_once` 中失败后的 `fail` | 最终需在无事务条件下置 `failed` 并写 `processed_at`、`last_error` |

待办：

- 确定 Inbox 最终接口，移除或替换 `worker::InboxTasks` 临时端口；
- 在此前，Inbox 的真实领取、成功结算、失败结算逻辑尚未接入；
- 若需要真实 HTTP 调用，新增 HTTP 客户端并确定完整 `/invocations` 地址、鉴权方式等。

## 5. 已知限制

- 未接入真实 Inbox 存储实现；领取排序、`attempts` 加一、`processed_at`/`updated_at` 回写等行为目前只体现在接口说明和 TODO 中，待 Inbox 实现落地。
- 未接入真实 HTTP 客户端，`InvokeAgent` 目前是调用端接口。
- 无租约、无过期回收：如果进程在事件处于 `processing` 时崩溃，本版不会自动回收该事件。
- 无异常重试、无幂等处理。

## 6. 验证

在当前代码状态下：

- `cargo test --locked`：14 个测试全部通过。
- `cargo clippy --all-targets --locked -- -D warnings`：通过。
- `cargo fmt --all -- --check`：通过。
