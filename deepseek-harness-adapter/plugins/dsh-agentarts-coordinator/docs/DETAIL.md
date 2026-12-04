# DETAIL — dsh-agentarts-coordinator

## 1. 定位

adapter 把本 Agent 发布成 A2A **worker**（`createA2aService`，见
`adapter/src/handlers/sdk-protocols.ts`）。本插件补的是反方向：让本 Agent 作为
**coordinator** 调用别的 A2A Agent。

两者不冲突：同一个 Agent 可以既接收任务又委派任务。插件只在 DSH 进程内运行，
不修改 adapter 的 A2A 服务端。

## 2. 数据流

```
模型 → a2a_delegate(agent, message)
  → A2AClient.endpoint(agent)
      ├─ agent.endpoint 显式指定 → 直接用
      └─ 否则 GET /.well-known/agent-card.json → supportedInterfaces 中 JSONRPC 一项
  → POST {endpoint}  {"method":"SendMessage","params":{message, configuration:{returnImmediately:true}}}
  → 结果 {task} 或 {message}
      ├─ message → 直接返回文本
      └─ task   → GetTask 轮询（pollIntervalMs，上限 delegateWaitMs）
                   → 终态：COMPLETED / FAILED / CANCELED / REJECTED
                   → 需要输入：INPUT_REQUIRED / AUTH_REQUIRED（提前返回 needs_input）
```

## 3. 配置

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关闭时完全不注册 |
| `agents` | `[]` | 下游 Agent 白名单；为空则插件惰性 |
| `requestTimeoutMs` | `30000` | 单次 HTTP（含卡片）超时，1000–300000 |
| `delegateWaitMs` | `15000` | `a2a_delegate` 等待上限，0–300000 |
| `pollIntervalMs` | `1000` | `GetTask` 间隔，100–60000 |
| `maxMessageChars` | `20000` | 单次委派消息上限，200–200000 |
| `maxArtifactChars` | `8000` | 单个 artifact 文本截断，200–100000 |
| `maxInFlight` | `4` | 进程内并发远端调用，1–32 |
| `cardCacheMs` | `300000` | 卡片缓存，0 关闭 |

agent 条目：

| 键 | 必填 | 说明 |
| --- | --- | --- |
| `name` | 是 | 模型可见的标识，`[a-z][a-z0-9_-]{0,31}` |
| `url` | 是 | 基础地址；只允许 https，回环地址允许 http |
| `tokenEnv` | 否 | 环境变量名，每次调用时读取（支持轮换） |
| `token` | 否 | 内联令牌，仅本地调试；与 `tokenEnv` 互斥 |
| `cardUrl` | 否 | 卡片完整地址，默认 `{url}/.well-known/agent-card.json` |
| `endpoint` | 否 | JSON-RPC 完整地址，指定后跳过发现 |
| `description` | 否 | 给模型的路由提示，截断 300 字符 |

环境变量优先于 patch 行：`AGENTARTS_A2A_ENABLED`、`AGENTARTS_A2A_AGENTS`。
`AGENTARTS_A2A_AGENTS` 是整体替换，不是合并——避免"删了一条却仍然生效"。

## 4. 协议范围

只实现 A2A 1.0 JSON-RPC 绑定（与 adapter 暴露的一致）：

- `SendMessage`：proto-JSON，`role: ROLE_USER`，`configuration.returnImmediately`
- `GetTask` / `CancelTask`：按 `params.id`
- 错误：JSON-RPC `error` 原样映射为可读消息
- 不实现 gRPC、A2A 0.3 文本 profile、流式 `SendStreamingMessage`

轮询而非流式，是为了不把一条 SSE 连接和 DSH 的工具调用生命周期绑在一起。

## 5. 安全

- **白名单即边界**：模型只能引用配置里的 name，不能传 URL。
- **卡片地址也校验**：卡片里声明的 interface URL 必须是 https（或回环 http），
  防止恶意卡片把请求引向内网明文端点。
- **不下载 artifact**：`url` / `raw` 只做描述，文本按 `maxArtifactChars` 截断。
- **令牌不进 patch**：`tokenEnv` 指向环境变量；adapter 只转发 `AGENTARTS_A2A_*`。
- **取消语义**：父回合取消只中止本地等待；远端任务需显式 `a2a_cancel`，
  这与 A2A 的 CancelTask 语义一致。

## 6. 验证

```sh
node --test "test/*.test.mjs"
```

- `config.test.mjs`：默认值、env 覆盖、非法条目跳过、URL 规则、数值钳制
- `client.test.mjs`：本地 JSON-RPC 服务器上的卡片鉴权/缓存、报文形状、
  `GetTask`/`CancelTask`、错误映射、超时、非 JSONRPC 绑定
- `tools.test.mjs`：消息直返、任务轮询、`wait_ms` 语义、失败/待输入状态、
  截断、未知 Agent、并发上限

已额外做过的联调（未固化成测试）：用 adapter 依赖里的真实
`createA2aService` 起一个本地 worker，插件客户端完成卡片发现 → `SendMessage`
→ `GetTask` → 取回 artifact 文本，报文与状态机一致。

未覆盖：真实跨部署 A2A 端到端（需要第二个 AgentArts 部署），以及 ACP 子进程内
`AGENTARTS_A2A_*` 透传的实机验证（adapter 的转发逻辑有单测）。
