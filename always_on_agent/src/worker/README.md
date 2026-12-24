# 最小 Worker 模块说明

本文件总结 Worker 的实现范围、已确认语义、与 Inbox 的对接方式及当前限制。

## 1. 范围

- 数据库表已由人工在 LakeBase 建好：`inbox.inbox_events`、`outbox.outbox_messages`。
- Worker 每次只领取 1 条 Inbox 事件，同步调用执行端，再回写 Inbox 状态。
- 不做事件合并、不处理审批、不做异常重试、不做幂等处理。
- Worker 使用 Inbox 的领取租约与结算事务；调用执行端期间不持有数据库事务。
- 不处理租约过期、任务过期及崩溃后的自动回收。
- Worker 不直接写 Outbox；Outbox 的生产与投递不在本模块范围内。
- 不实现真实 HTTP 客户端，调用端由 `InvokeAgent` 接口承载。

## 2. 已确认的调用与数据语义

| 项目 | 结论 |
| --- | --- |
| 领取数量 | 每次 1 条；Worker 依赖的 `PgInbox` 需设置 `claim_batch_limit=1`、`merge_limit=1` |
| `eventId` | 使用 Inbox 平台事件实例 ID：`inbox_events.event_id`（`ClaimedEvent.event_id`），转换为十进制字符串 |
| 来源事件 ID | 保留在 `Event.event_id`（来自 `extra_metadata.source_event_id`），不作为 `/invocations` 的 `eventId` |
| `prompt` | 从事件 `payload.text` 提取；缺失或不是字符串时不调用执行端，直接标记 `failed` |
| `sessionId` | 事件本身带非空会话时使用原值；`trigger` / `schedule_fire` / `followup_fire` 暂用常量 `TASK_SESSION_ID` |
| 调用方式 | 同步 `POST /invocations`，非流式 |
| 接口地址 | 已定义路径常量 `/invocations`；完整地址值待联调确认 |
| 领取顺序 | `priority DESC, available_at ASC, event_id ASC`（由 Inbox `claim` 实现） |
| 尝试次数 | 领取时 `attempts` 加一；仅领取 `attempts < max_attempts` 的事件 |
| 最终状态 | 成功写 `done`，失败写 `failed`；两种终态都写 `processed_at` |
| 租约/事务 | 接受 Inbox 现有租约与事务；成功结算由 Worker 开启事务后调用 `complete` 并提交 |
| Outbox | Worker 不写 Outbox；1 条 Inbox 最多对应 1 条 Outbox 的约束不在本模块实现 |

当前 `inbox_events.priority` 的事件类型映射仍为 timer=0、trigger=5、approval=8、用户消息/mention=10；按 `priority DESC` 排序时，用户消息会排在定时事件之前。若需保持定时事件优先，需要调整 `priority_of` 的数值映射。

## 3. 当前代码结构

### `src/worker/mod.rs`

- `Worker<Db, I, A>`：
  - `Db`：LakeBase，用于为 Inbox 成功结算开启事务；
  - `I`：`InboxConsumer`（实际使用 `PgInbox`），负责领取、完成和失败结算；
  - `A`：`InvokeAgent`，负责同步调用执行端。
- `Worker::run_once(agent_id)`：
  1. 通过 `InboxConsumer::claim` 领取 1 条事件；
  2. 没有任务时返回 `RunResult::Idle`；
  3. 领取结果不是恰好 1 条时，调用 Inbox `fail` 并返回 `RunResult::Failed`；
  4. 从 `payload.text` 提取 prompt，失败则调用 Inbox `fail`；
  5. 解析 sessionId：有值用原值，无值用 `TASK_SESSION_ID`；
  6. 构造 `Invocation` 并同步调用执行端；
  7. 成功：开启 LakeBase 事务，调用 Inbox `complete`，提交事务，返回 `RunResult::Done`；
  8. 失败：调用 Inbox `fail` 写入错误原因，返回 `RunResult::Failed`。
- `RunResult` 取值：`Idle`、`Done`、`Failed`。
- `TASK_SESSION_ID = "session-todo"`：任务类事件的会话占位常量，真实来源待定。

### `src/worker/invocations.rs`

- `Invocation`：发给执行端的请求字段。
  - `event_id`：Inbox 平台事件 ID；
  - `session_id`：解析后的 sessionId；
  - `prompt`：从 `payload.text` 提取的提示词。
- `InvokeAgent`：接收 `&Invocation`，同步返回 `Result<(), Error>`。
- `INVOCATIONS_PATH = "/invocations"`。
- 调用客户端需发送 `POST /invocations`、非流式请求：`eventId=invocation.event_id`、`sessionId=invocation.session_id`、`prompt=invocation.prompt`。

### `src/worker/tests.rs`

测试使用真实 `PgInbox` + 内存 `FakeDb` + 执行端测试替身，覆盖：

- 队列为空返回 `Idle`；
- 调用成功时标记 `done`，并验证传给执行端的 eventId 为 Inbox 平台事件 ID、sessionId、prompt；
- `schedule_fire` 无 session 时使用 `TASK_SESSION_ID`；
- 调用失败时标记 `failed`，写入错误原因与 `processed_at`；
- `payload` 缺少 `text` 时不调用执行端，直接标记 `failed`；
- 误配置导致一次领取多条事件时，拒绝调用并将该批标记 `failed`。

### Inbox 对接改动

- `Claim` 的 `events` 元素改为 `ClaimedEvent { event_id, event }`，向 Worker 暴露平台事件 ID。
- `PgInbox` 领取按 `priority DESC, available_at ASC, event_id ASC`，过滤 `attempts < max_attempts`，领取时 `attempts` 加一。
- `PgInbox` 保留现有租约、Agent 级单活与事务结算语义。
- Worker 没有设置租约续期；当前 Inbox 的 `renew` 也是无过期语义的归属校验。
- Worker 构造 `PgInbox` 时必须使用单事件参数：`claim_batch_limit=1`、`merge_limit=1`。

## 4. 当前限制与待办

- `TASK_SESSION_ID` 仅为任务类事件的占位会话 ID，真实新会话 ID 来源待确定。
- 未实现真实 HTTP 调用；完整 `/invocations` 地址待联调确定。
- Worker 不写 Outbox；当前 Outbox final/approval 消息的生产者不在本模块内。
- 未把 Worker 装配进 `agent-runtime`，也未实现常驻轮询循环。
- 无租约过期和崩溃回收：事件停留在 `processing` 时不会自动恢复。
- 无异常重试、无幂等处理。

## 5. 验证

在当前代码状态下：

- `cargo test --locked`：137 个测试全部通过。
- `cargo clippy --all-targets --locked -- -D warnings`：通过。
- `cargo fmt --all -- --check`：通过。
