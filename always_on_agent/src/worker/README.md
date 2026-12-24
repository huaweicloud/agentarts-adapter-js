# 最小 Worker 模块说明

本文件总结 Worker 的实现范围、已确认语义、与 Inbox 的对接方式及当前限制。

## 1. 范围

- 数据库表已由人工在 LakeBase 建好：`inbox.inbox_events`、`outbox.outbox_messages`。
- Worker 每次只领取 1 条 Inbox 事件，同步调用执行端，再回写 Inbox 状态。
- 不做事件合并、不处理审批、不做幂等处理；执行端调用失败直接标记 `failed`，不重试。
- Worker 使用 Inbox 的领取租约与结算事务；调用执行端期间不持有数据库事务。
- 结算提交结果未知时只重试结算，不会再次调用执行端。
- 不处理租约过期、任务过期及崩溃后的自动回收。
- Worker 不直接写 Outbox；Outbox 的生产与投递不在本模块范围内。
- 不实现真实 HTTP 客户端，调用端由 `InvokeAgent` 接口承载。

## 2. 已确认的调用与数据语义

| 项目 | 结论 |
| --- | --- |
| 领取数量 | 通过 `InboxConsumer::claim_one` 每次恰好领取 1 条，不合并；默认构造的 `PgInbox` 也适用 |
| 领取提交结果未知 | 按事件 ID 与租约令牌回查：已落库则恢复登记并交出本次 Claim；确认未落库才返回 `None` 供下一轮重新领取 |
| `eventId` | 使用 Inbox 平台事件实例 ID：`inbox_events.event_id`（`ClaimedEvent.event_id`），转换为十进制字符串 |
| 来源事件 ID | 保留在 `Event.event_id`（来自 `extra_metadata.source_event_id`），不作为 `/invocations` 的 `eventId` |
| `prompt` | 普通消息、@、trigger、审批答复读 `payload.text`；`schedule_fire`、`followup_fire` 读 `payload.callback_event.text`。缺失或不是字符串时不调用执行端，直接标记 `failed` |
| `sessionId` | 普通消息与审批答复必须带非空会话，空白会话直接标记 `failed`；任务类事件使用 `task-{平台事件 ID}`，每次到期独立会话，重放同一事件时不变。`task-` 前缀为保留命名空间：入队拒绝普通会话占用，Worker 执行前兜底拦截 |
| 调用方式 | 同步 `POST /invocations`，非流式 |
| 接口地址 | 已定义路径常量 `/invocations`；完整地址值待联调确认 |
| 领取顺序 | `priority ASC, available_at ASC, event_id ASC`（值越小越优先：到期事件 0、trigger 5、审批 8、用户消息 10） |
| 尝试次数 | 领取时 `attempts` 加一；仅领取 `attempts < max_attempts` 的事件 |
| 最终状态 | 成功写 `done`，失败写 `failed`；两种终态都写 `processed_at` |
| 成功结算 | Worker 开启事务，调用 Inbox `complete` 并提交；`complete` 失败时回滚事务 |
| 结算提交结果未知 | 按事件 ID 与租约令牌核对（`settlement`）：已是 `done` 则结束；仍归本次领取则只重试结算，最多 3 次；租约已失效则返回错误 |
| 运维重放 | `replay` 仅允许 `failed` 且 `attempts < max_attempts` 的事件回到 `pending`；次数耗尽时返回 `BudgetExhausted` 并保持 `failed` |
| Outbox | Worker 不写 Outbox；1 条 Inbox 最多对应 1 条 Outbox 的约束不在本模块实现 |

## 3. 当前代码结构

### `src/worker/mod.rs`

- `Worker<Db, I, A>`：
  - `Db`：LakeBase，用于为 Inbox 成功结算开启事务；
  - `I`：`InboxConsumer`（实际使用 `PgInbox`），负责单条领取、完成、失败结算和归属核对；
  - `A`：`InvokeAgent`，负责同步调用执行端。
- `Worker::run_once(agent_id)`：
  1. 通过 `claim_one` 领取 1 条事件；没有任务时返回 `RunResult::Idle`；
  2. 解析 sessionId 与 prompt；任一不合法时调用 Inbox `fail` 并返回 `RunResult::Failed`；
  3. 构造 `Invocation` 并同步调用执行端；
  4. 调用失败：调用 Inbox `fail` 写入错误原因，返回 `RunResult::Failed`；
  5. 调用成功：结算事件（见下），返回 `RunResult::Done` 或错误。
- 结算（`settle`）：在调用者事务中 `complete` 并提交；失败后调用 `settlement` 核对库中状态，
  只重试结算，不重复调用执行端。
- `RunResult` 取值：`Idle`、`Done`、`Failed`。
- `task_session_id(event_id)`：任务类事件的会话 ID，前缀常量 `TASK_SESSION_PREFIX = "task"`
  （定义在 `crate::inbox`，Worker 重新导出）。普通会话占用 `task-` 前缀时在执行前拒绝。

### `src/worker/invocations.rs`

- `Invocation`：发给执行端的请求字段（`event_id`、`session_id`、`prompt`）。
- `InvokeAgent`：接收 `&Invocation`，同步返回 `Result<(), Error>`。
- `INVOCATIONS_PATH = "/invocations"`。
- 调用客户端需发送 `POST /invocations`、非流式请求：`eventId=invocation.event_id`、
  `sessionId=invocation.session_id`、`prompt=invocation.prompt`。

### `src/worker/tests.rs`

测试使用真实 `PgInbox` + 内存 `FakeDb` + 执行端测试替身，覆盖：

- 队列为空返回 `Idle`；
- 调用成功时标记 `done`，并校验传给执行端的 eventId、sessionId、prompt；
- 默认构造的 Inbox 下，同一会话的连续消息按单条依次处理；
- 任务类事件使用独立会话并读取 `callback_event.text`，且先于普通消息被领取；
- 空白会话、缺少 `text`、定时事件缺少 `callback_event.text` 时不调用执行端，直接标记 `failed`；
- 调用失败时标记 `failed`，写入错误原因与 `processed_at`；
- 结算提交失败时只重试结算并成功；提交已生效但回执丢失时直接结束；两者都不重复调用执行端；
- 结算连续失败达到上限时返回错误，事件保持 `processing`；
- 领取提交回执丢失时回查恢复，同一 Agent 的两条消息各执行一次，后续事件不被阻塞；
- 同一任务事件失败后经运维重放再次执行，会话 ID 保持不变；
- 普通会话占用 `task-` 保留命名空间时在执行前拒绝；
- 仓内 `schedule-fire.json`、`followup-fire.json` 两个样例从入队到调用的完整路径。

### Inbox 对接改动

- `Claim.events` 的元素为 `ClaimedEvent { event_id, event }`，向 Worker 暴露平台事件 ID。
- `InboxConsumer` 新增：
  - `claim_one`：只领取队首一条，不做合并；提交结果未知时按事件 ID 与令牌回查恢复；
  - `settlement`：按事件 ID 与租约令牌核对库中状态，返回 `Settlement::{Owned, Completed, Lost}`。
- `PgInbox` 领取按 `priority ASC, available_at ASC, event_id ASC`，过滤 `attempts < max_attempts`，
  领取时 `attempts` 加一；`claim` 的合并行为不变。
- 入队校验拒绝普通会话占用任务保留命名空间（`task-` 前缀，`is_task_session`）。
- `replay` 增加剩余次数校验，新增 `InboxError::BudgetExhausted`。
- `PgInbox` 保留现有租约、Agent 级单活与事务结算语义。
- LakeBase 侧同步：FakeDb 的排序与重放条件、新查询语句（`inbox.select_settlement`、
  `inbox.select_replay_state`）及其结果列类型登记；FakeDb 新增 `fail_next_commits(n)` 与
  `lose_next_commit_receipt()` 用于演练提交失败和回执丢失。

## 4. 当前限制与待办

- 审批答复事件的样例载荷没有 `text`，在定义审批事件的 prompt 来源之前仍会被标记 `failed`。
- 任务类事件的会话 ID 由平台事件 ID 派生，尚未接入真实会话服务。
- 未实现真实 HTTP 调用；完整 `/invocations` 地址待联调确定。
- Worker 不写 Outbox；当前 Outbox final/approval 消息的生产者不在本模块内。
- 未把 Worker 装配进 `agent-runtime`，也未实现常驻轮询循环。
- 无租约过期和崩溃回收：结算重试耗尽或进程崩溃后，事件停留在 `processing` 不会自动恢复。
- 执行端调用失败不重试；`TASK_SESSION_PREFIX` 仅为派生规则，不是会话服务。

## 5. 验证

在当前代码状态下：

- `cargo test --locked`：153 个测试全部通过。
- `cargo clippy --all-targets --locked -- -D warnings`：通过。
- `cargo fmt --all -- --check`：通过。
