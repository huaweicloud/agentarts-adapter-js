# 记忆库「项目」支持 — 实施任务清单（方案 A）

> 状态：已实现（记忆库 + 知识库），SDK 已升级至 `0.0.14`；2026-12-26 按 PR 检视意见完成隔离、超时、跨 region 签名及日志脱敏修订。
> 所有契约以 2026-12-23 / 12-24 与需求方确认结论为准；最终架构以「评审修订」为准。

## 一、背景与已确认契约（决策记录）

- **语义**：agent 绑定「项目」后，只用项目关联的记忆库（1 个）+ 知识库（多个），agent 自身的记忆/知识不再适用。
- **单项目**：一个 agent 运行时同一时刻只会出现一个 `project-id`。
- **认证**：三个控制面详情接口（`ShowCoreAgentProject`/`ShowCoreSpace`/`ShowCoreKnowledgeBase`）用 **SDK-HMAC-SHA256** 签名；记忆库/知识库**数据面**（search/save）用 **V11-HMAC-SHA256** 签名，均不涉及 api key。
- **header 透传（方案 A）**：升级 `@huaweicloud/agentarts-sdk`，`AgentArtsRuntimeContext` 新增 `getProjectId()/getWorkspaceId()/getChannelId()`；adapter 消费这三个 getter（A2A/AG-UI 同样可拿）。
- **region**：复用现有 `resolveRegion()` 链。
- **控制面 base URL**：`https://agentarts.{region}.myhuaweicloud.com`。
- **记忆库 IAM 端点**：`ShowCoreSpace` 的 `private_access.domain_name`（私网优先）→ `public_access.domain_name`；路径仍是 `/v1/core/spaces/{space_id}/memories/search` 等，鉴权从 `Bearer <api_key>` 换成 V11 签名。
- **知识库**：`ShowCoreKnowledgeBase` 返回什么用什么（`id`/`name` + `private_access`/`public_access.domain_name`）；`search_config` 用插件内置默认。
- **回退语义**：project 404/解析失败 → **整请求失败**；无 `project-id` header → **保持现状**（用 agent 自身 `memory_config`/`knowledge_config`）。
- **actor_id**：沿用现有优先级（环境变量 → 请求 gateway user id → `memory_config.memory_user_id` → `dsh-user`），项目空间不改变 actor 语义。
- **Playground**：调试 Playground 不走项目作用域（`ensureProject` 只接 `runTurn`/`runManagedTurn`）。

## 二、数据流

```
请求带 x-hw-agentarts-project-id
  → SDK _buildRequestContext 读头 → AgentArtsRuntimeContext.setProjectId()
  → adapter 首次 runTurn（子进程 spawn 前）getProjectId()
  → GET /v1/core/agent-projects/{project_id}   → memory_ids[0]
  → GET /v1/core/spaces/{space_id}             → { id, name, private_access/public_access.domain_name, auth_type }
  → MemorySettings { spaceId, name, endpoint, authType:'iam' }
  → 覆盖 agent memory_config，重建 child env 注入
  → 记忆插件按 authType=iam 用 V11 签名 search/save
```

## 三、任务拆解

### T0（依赖，平台侧）升级 `@huaweicloud/agentarts-sdk`

- `sdk/runtime/model.js`：新增常量
  `PROJECT_ID_HEADER='x-hw-agentarts-project-id'`、`WORKSPACE_ID_HEADER='x-hw-agentarts-workspace-id'`、`CHANNEL_ID_HEADER='x-hw-agentarts-channel-id'`。
- `sdk/runtime/app.js` `_buildRequestContext`：读三个头并 `AgentArtsRuntimeContext.setProjectId()/setWorkspaceId()/setChannelId()`。
- `sdk/runtime/context.js` + `context.d.ts`：加对应 `get/set` 与 `clear()`。
- adapter `package.json` 升 SDK 版本号（待平台给出）。
- 验收：adapter 里 `AgentArtsRuntimeContext.getProjectId()` 能取到 `x-hw-agentarts-project-id`。

### T1 adapter 控制面客户端（IAM V11）

- 新增 `adapter/src/project-client.ts`（或 `control-plane.ts`）：
  - `showAgentProject(projectId)` → `GET /v1/core/agent-projects/{project_id}`，取 `memory_ids[0]`。
  - `showCoreSpace(spaceId)` → `GET /v1/core/spaces/{space_id}`，取 `{ id, name, private_access/public_access.domain_name, auth_type }`。
- 签名复用 SDK `createCredential()` + `signRequest()`（即 V11）；base URL 用 `resolveRegion()`。
- 验收：mock fetch 单测覆盖 200 / 404 / 非 2xx / 超时。

### T2 项目记忆库解析 + 覆盖

- 新增 `resolveProjectMemory(projectId)`：`showAgentProject` → `memory_ids[0]` → `showCoreSpace` → `MemorySettings { spaceId, name, endpoint(private>public), authType:'iam' }`。
- 覆盖点：项目解析结果取代 `config.memory`，重建 child env：
  - `AGENTARTS_MEMORY_SPACE_ID` = spaceId
  - `AGENTARTS_MEMORY_DATA_ENDPOINT` = endpoint（ShowCoreSpace 的 domain_name）
  - `AGENTARTS_MEMORY_AUTH_TYPE` = `iam`（新增开关，见 T4）
  - 不设 `HUAWEICLOUD_SDK_MEMORY_API_KEY`
- 回退：无 project-id → 现状；project 404/解析失败 → `RuntimeError`（502，错误码 `project_unavailable`）。
- 验收：单测覆盖「有/无 project-id」「404→整请求失败」。

### T3 懒解析时机（DshRunner 新钩子）

- 新增 `ensureProjectMemory(signal)`，在 `runManagedTurn`/`runTurn` 里、`runtime.runTurn`（进而 child spawn）之前调用：
  - `getProjectId()` 为空 → 跳过（保持 agent 配置）。
  - 非空 → 一次性解析 + 缓存，`Object.assign(runtime.config, { acpEnv })` 重建 child env。
- 必须**独立于** `prepareCredentials`（不能 gated 在 `needsDeploymentCredentials` 上，否则内联凭据的部署拿不到项目记忆）。
- 验收：首次请求解析一次、后续复用缓存；child env 在 spawn 前已含项目 memory。

### T4 记忆插件 IAM 鉴权

- `plugins/dsh-agentarts-memory`：
  - `src/config.js`：新增 `authType`（`iam` | `api_key`，默认 `api_key` 兼容现状），iam 时 `checkReady` 不再要求 `HUAWEICLOUD_SDK_MEMORY_API_KEY`。
  - `src/gateway.js`：iam 模式改用 V11 签名（新增/复用 `iam-auth.js`），api_key 模式保持 `Bearer`。
- 说明：记忆插件原本刻意「零依赖」，引入 IAM 后需 SDK 的 `createCredential`/`signRequest`（照知识库插件 `iam-auth.js` 模式，由 adapter 的 `HOST_PLUGINS`/vendor 机制提供 SDK）。
- env：adapter 注入 `AGENTARTS_MEMORY_DATA_ENDPOINT` + `AGENTARTS_MEMORY_AUTH_TYPE`。
- 验收：`node --test` 覆盖 iam / api_key 两种模式。

### T5 测试与文档

- adapter 单测：`project-client`、`resolveProjectMemory`、覆盖/回退、懒解析。
- 插件测试：iam 模式。
- 文档：更新 `docs/design.md`、记忆插件 `README.md`，本计划归档。

## 四、2026-12-26 评审修订（最终实现）

- **部署/项目配置隔离**：保留部署级 `DshRunner.runtime`，项目请求使用独立 `AcpRuntime` 与 child env；Playground 永远从部署级配置派生。项目 id 发生变化时返回 409；待查询任务也绑定项目 id，异 ID 不共享，失败时清理临时绑定。
- **统一懒启动**：有/无内联凭据都在首个请求才启动 ACP，避免预热后无法注入项目资源与监控上下文。
- **凭据裁剪**：项目请求先解析项目，再只解析仍使用的模型/MCP 凭据；项目替代 agent 记忆库后不解析其 `credential_provider_name`，无其他凭据需求时也不需要 WAT。
- **记忆用户隔离**：按项目实际绑定的记忆库决定是否绑定 trusted-gateway 用户，agent 无记忆库而项目有库时也可按用户隔离。
- **非 IAM 直接失败**：`ShowCoreSpace.auth_type` 非 `iam` 或资源详情缺可用 endpoint 时抛 `ProjectError`，不静默停用记忆/知识库；合法空绑定仍被接受。
- **响应与超时校验**：控制面 200 非 JSON、数组、非法 ID 列表均视为协议错误；等待 SDK 凭据/签名也受同一 deadline 约束，慢成功/慢失败都不阻塞后续重试。
- **跨 region 签名**：记忆数据面 V11 签名 region 从实际 endpoint host 推导，host 不含 region 才回退部署 region。
- **监控按轮绑定**：project/workspace/user/channel 随每轮 `prepare` 经 turn-control 安装，轮次结束恢复，不再只取首个请求；首个子进程 spawn 也携带该轮上下文。带监控值的轮次在子进程内互斥，避免并发会话覆盖全局 process env。
- **跨块日志脱敏**：stderr 先经 `StringDecoder` 跨块组行，整行脱敏后再 forward/capture；超长行丢弃或遮盖至换行，丢弃期间只扫描当前块中的换行，不累积 pending，末行在关闭时安全 flush。

## 五、风险 / 待定

- **SDK 新版本号未定**：T0 是平台侧动作，adapter 侧代码可先按「getter 已存在」编写，等版本号发布再升依赖。
- **V11 签名两处**：adapter（TS）与记忆插件（JS）各一份签名逻辑，是否抽到 shared 可后议，先各写一份（插件侧参照知识库插件）。
- **项目 id 运行时变化**：按「单项目稳定」处理，若运行中变化暂不处理（需 child 重启），记为已知限制。
- **记忆插件失去「零依赖」属性**：见 T4，需在插件 README 注明 SDK 由 adapter vendor。
