# AgentArts 托管 adapter

默认入口为 `node adapter/dist/main.js`。服务为 DSH 创建一个 ACP runtime，Managed Chat、WebSocket、A2A 和 AG-UI 共享该实例。通用协议层依赖 `HarnessRunner`。接入其他 harness 时实现 `start`、`ready`、`runTurn` 和 `dispose`，并在启动入口选择对应实现。同一会话的执行顺序、事件流、最终结果和取消清理由 runner 保证。

## 启动和调用

使用项目支持的 Node 版本和 DSH CLI `0.2.2-rc.3`。

```sh
pnpm install --frozen-lockfile
pnpm run build
AGENT_SERVER_PORT=18092 node adapter/dist/main.js
```

- `GET /ping` 反映 ACP 握手、恢复和 SDK 容量状态。部署凭证待解析时，`Healthy` 表示已可接收首个推理请求。全局准入上限由 `AGENTRUN_MAX_CONCURRENCY` 设置，默认 15。WS 按在途轮次占用名额。
- Managed Chat 提供 `POST /v1/chat/completions`、`POST /v1/chat/playground`、`POST /v1/chat/interrupt` 和 `GET /v1/chat/history`。这些接口使用 `X-Hw-Agentarts-Session-Id` 定位会话。
- `/ws` 支持同一连接多轮。文本增量使用 `delta`，工具事件使用 `tool_call` 和 `tool_result`。成功时 `final.text` 是校正后的完整正文，失败时返回一条 `error`。连接断开会取消该连接的当前轮次。
- 排队期限由 `DSH_ACP_QUEUE_TIMEOUT_MS` 设置，默认 60 秒。执行期限由 `DSH_ACP_PROMPT_TIMEOUT_MS` 设置，默认 10 分钟。取消通知发出 5 秒后仍无回复时，runtime 尝试关闭对应 ACP 会话。关闭 RPC 使用 `DSH_ACP_REQUEST_TIMEOUT_MS`。无法确认关闭时隔离该会话，直到显式关闭成功或 ACP 进程更换。
- 每轮待拉取的 ACP 事件缓冲最多 1024 条、4 MiB。等待中的消费者可直接接收大事件。持续积压达到上限时取消该轮。

通过 AgentArts 网关调用时使用 `PREFIX_MATCH`，公网基址为
`https://{gateway_domain}/runtimes/{runtime_name}/invocations`。调用和恢复示例见 [Managed Chat 对接指南](../docs/DSH-Adapter-Invocation-对接指南.md)。

### 协议鉴权模式

| `AGENTARTS_PROTOCOL_AUTH_MODE` | 部署配置 |
|---|---|
| `bearer_token`（默认） | 设置 `AGENTARTS_PROTOCOL_TOKEN`，客户端向 Adapter 发送匹配的 Bearer。适用于本地直连和由 Adapter 校验共享令牌的部署。 |
| `trusted_gateway` | 仅用于部署方已确认 Managed Chat、A2A 和 AG-UI 容器路由只能收到网关已鉴权的请求的场景。客户端按网关配置提交凭据，Adapter 使用部署身份处理会话，无需设置 `AGENTARTS_PROTOCOL_TOKEN`。 |

`trusted_gateway` 下，同一部署的所有请求共享一个身份，适用于单一调用身份。调用方提供的 `X-Hw-Agentgateway-User-Id` 不参与身份判定。容器路由可被客户端直连的部署应使用 `bearer_token`。显式配置的 `AGENTARTS_MANAGED_CHAT_AUTH_MODE` 仍可单独覆盖 Managed Chat。

仓库根目录的 AgentArts 托管 Dockerfile 默认设置 `AGENTARTS_PROTOCOL_AUTH_MODE=trusted_gateway`。直接运行该镜像进行本地调用时，设置 `AGENTARTS_PROTOCOL_AUTH_MODE=bearer_token` 和 `AGENTARTS_PROTOCOL_TOKEN`。

当前 Adapter 的 Managed Chat 路由要求网关转发原始 `Authorization` 头。A2A 和 AG-UI 在 `trusted_gateway` 模式下可以接收网关省略原始 `Authorization` 的请求。

### 携带 Agent Identity 凭证

部署配置通过 `credential_provider_name` 引用模型、记忆或 MCP 凭证时，首个推理轮次通过 `POST /v1/chat/completions` 请求头或 `/ws` 握手头提供 `X-HW-AgentGateway-Workload-Access-Token`。Adapter 使用该 WAT 向 Agent Identity 换取凭证，再启动 ACP 子进程。同一实例复用已解析的部署凭证。取证默认超时为 10 秒，可通过 `AGENTRUN_DSH_TIMEOUT_MS` 调整。

凭证尚待解析时，缺少 WAT 的 Managed Chat 推理请求返回 HTTP 401。取证失败后可用新的推理请求重试。使用已配置凭证的部署可直接调用。云端调用仍需按运行时的鉴权配置提供 IAM 签名或 `Authorization`。

```js
import { IdentityClient } from '@huaweicloud/agentarts-sdk'

const identity = new IdentityClient(region)
const workloadAccessToken = await identity.createWorkloadAccessToken(workloadIdentityName)
const response = await fetch('http://127.0.0.1:18092/v1/chat/completions', {
    method: 'POST',
    headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.AGENTARTS_PROTOCOL_TOKEN}`,
        'X-Hw-Agentarts-Session-Id': 'demo-session',
        'X-HW-AgentGateway-Workload-Access-Token': workloadAccessToken,
    },
    body: JSON.stringify({ query: '你好' }),
})
```

### Playground 调试

Adapter 使用 Managed Chat 协议包 `0.1.9` 注册 `POST /v1/chat/playground`。SDK 通过 `playgroundErrorMessages` 返回 Adapter 注册的业务码和公开文案。Playground 的 HTTP 回归测试随 Adapter 的默认测试套件运行。

请求支持 `query`、`system_prompt`、`allowed_tools`、技能和插件的 OBS 下载地址、`model_config`，以及 `tools` 中的 MCP 网关、浏览器和代码解释器。每个调试轮次使用独立的 ACP 子进程。未传的配置继承部署默认值，仅解析本轮实际继承的部署凭证。显式传入 `mcp_config: []` 会取消使用默认 MCP 网关。

技能的 `skills[].obs.obs_url` 已包含签名时，Adapter 原样下载。未包含签名时，Adapter 在容器内为华为云 OBS 桶域名下的 HTTPS 对象生成短期 GET 签名。容器身份需要该技能包的 OBS 对象读取权限。签名仅用于本次下载。

插件使用扁平的 `plugins[]` 对象，示例见下方 AG-UI 请求。每项必填无签名、无凭据的 HTTPS 直链 `obs_url` 和真实包名 `name`（支持 `@scope/package`）。可选字段包括普通字符串 `id`、开放字符串 `type` 和 `description`。名称与提供的 ID 各自唯一。插件包根目录或单层包装目录（如 `npm pack` 生成的 `package/`）应包含可直接加载的 DSH 插件，入口为 `package.json` 的 `main` 或默认 `index.mjs`、`index.js`、`index.cjs`。依赖需要随包提供，不执行安装脚本。插件在本轮 ACP 子进程内执行，有权访问该进程的文件、环境变量与凭据。网关必须校验插件来源、版本和执行权限，只放行可信代码。调试结束后删除解压目录。

Playground 的技能和插件均支持 ZIP、TAR 和 gzip 压缩的 TAR（`.tgz`、`.tar.gz`）。Adapter 根据下载内容识别格式，OBS 对象名无需特定后缀。技能包内须包含 `SKILL.md`，其中的 `name` 应与请求一致。每包下载上限为 32 MiB，最多 500 个文件和目录，单个文件上限为 32 MiB，解压后文件总大小上限为 128 MiB。TAR 只允许普通文件和目录，不接受软链接、硬链接或特殊文件。

两类压缩包共用 OBS 下载逻辑。连接重置、临时 DNS 错误、传输超时及 HTTP 408、429、500、502、503、504 最多尝试三次，指数退避并加入随机延迟。日志仅输出阶段、尝试次数、状态码、已知错误码和重试决定。标准 OBS 对象按桶、解码后的对象键和 `versionId` 在进程内缓存已验证的压缩包，最多 64 项、64 MiB。指定版本缓存 5 分钟，未指定或 null 版本缓存 30 秒。签名变化不影响命中，每次请求仍须通过网关授权。更新同名对象时建议传入新版本 ID。

#### 网关资源授权

Managed Chat Playground 复用 Managed Chat 的鉴权模式。启动时优先读取 `AGENTARTS_MANAGED_CHAT_AUTH_MODE`，未设置时继承 `AGENTARTS_PROTOCOL_AUTH_MODE`。客户端不能通过请求头或请求体切换模式。

| 生效模式 | 本轮资源配置 |
| --- | --- |
| `trusted_gateway` | 网关完成授权后，可传入模型、MCP、浏览器、代码解释器、技能和插件。沿用现有 `Authorization` 转发方式，无需额外的 Playground JWT、公钥或受众配置。 |
| `bearer_token`（默认） | 可使用部署默认资源，也可传 `skills: []` 或 `tools.mcp_config: []` 停用对应资源。指定模型、浏览器、代码解释器或传入非空 MCP、技能或插件列表时，Adapter 在取证和下载前返回 HTTP `403`，业务码为 `playground_gateway_authorization_required`。 |

启用 `trusted_gateway` 前，部署方须保证容器路由仅对可信网关开放。网关须在转发前校验调用者对所选资源、实际访问端点和出站身份的权限，包括技能下载地址及允许容器补签的 OBS 对象。Adapter 信任网关的授权结果，继续校验 URL 格式、技能名称和包内容。使用 `credential_provider_name` 时，仍须转发本次请求的 WAT，缺失时返回 HTTP `401`。

技能下载或准备失败时整轮返回 HTTP `502`。响应的 `error_code` 区分下载被拒绝、对象不存在、超时及包格式错误，`error_msg` 使用固定公开文案。

Playground 的工具白名单受部署白名单约束，可以用 `skill` 允许运行时按需加载配置的技能。

未传 `tools.code_interpreter` 时，Playground 与 Chat 使用相同的部署解释器插件，继承 `code_interpreter_config` 的鉴权和存储挂载。单独修改 `system_prompt` 或 `tools.browser` 不影响解释器。部署未配置解释器时，默认不注册该工具。

显式传入 `tools.code_interpreter` 时，本轮改用仅支持执行 Python 和 TypeScript 的专用插件，不继承部署解释器的密钥和挂载。同一轮的调用共享一个会话，轮次正常结束或取消后由 Adapter 释放。

收到 `chat.ask_user_question` 后，使用同一会话头向 `POST /v1/chat/completions` 提交回答。取消、暂停和继续使用 `POST /v1/chat/interrupt`。

#### Playground 资源上限和工具事件

两个 Playground 入口都在启动时加载以下配置。使用非负整数，0 表示禁止非空列表。修改配置并重启实例即可，无需重新发包。

| 环境变量 | 默认值 |
|---|---:|
| AGENTARTS_PLAYGROUND_MAX_PLUGINS | 10 |
| AGENTARTS_PLAYGROUND_MAX_SKILLS | 50 |
| AGENTARTS_PLAYGROUND_MAX_MCP_SERVERS | 50 |
| AGENTARTS_PLAYGROUND_MAX_ALLOWED_TOOLS | 100 |

OBS 下载对瞬态网络故障、超时及 HTTP 408、429、500、502、503、504 最多尝试三次。进程内以桶、对象键和 versionId 缓存通过校验的压缩包，版本化对象缓存 5 分钟，未指定版本时缓存 30 秒。解压目录按轮次隔离。

MCP 与插件工具按调用 ID 关联调用、进度和结果。Managed Chat 使用 chat.tool_call、chat.tool_update、chat.tool_result，历史保留调用与结果。AG-UI Playground 通过 CUSTOM 事件 chat.tool_update 表示执行进度。动态工具没有统一公开字段契约，仅传递布尔标志 ok、success、isError、dryRun 和整数 count、limit、offset 以及终态，省略原始载荷。事件展示不授予工具执行权限。

#### Playground 思考事件与诊断

使用 `model_config.credential_provider_name` 时，网关传递的工作负载令牌和 Runtime 执行身份都要可用。
若 Managed Chat 在输出正文前返回 502 且 AG-UI 直接出现 `RUN_ERROR`，先核对执行委托及其读取目标凭据的权限。
在使用标准执行委托的部署中，可检查 `execution_agency_name` 是否为 `DefaultAgentArtsRuntimeAgency`。
只有工作负载令牌时，SDK 仍可能无法取得签名所需的身份凭据。请勿把云账号 AK/SK 写入镜像或请求。

Managed Chat 通过 `chat.reasoning` 返回模型公开的思考文本。AG-UI Playground 使用独立的
`REASONING_START`、`REASONING_MESSAGE_START/CONTENT/END` 和 `REASONING_END` 事件。
模型未返回思考文本时不产生这些事件。Adapter 保留上游的思考开关和强度默认值。

两个 Playground 入口收到 ACP 预览增量后立即发送正文和思考。部署需启用 stream 插件并保持
`DSH_ACP_TOKEN_STREAM` 开启。上游只发提交块时仍可返回完整内容。预览与提交相同时仅发送一次，
提交只增加后缀时补发后缀。模型重试或校正时，已显示的预览可能撤回。

- Managed Chat 按本轮请求分别维护 `chat.reasoning` 和 `chat.delta` 的文本。
  收到 `data.replace === true` 时，用 `content` 覆盖该通道本轮的已有文本，空串表示清空。
  其余帧继续追加。只做追加的旧客户端在重试时可能保留过期预览。Python 客户端可以这样处理：

  ```python
  if event in ("chat.reasoning", "chat.delta"):
      previous = "" if data.get("replace") else buffers.get(event, "")
      buffers[event] = previous + data["content"]
  ```

- AG-UI 使用 `MESSAGES_SNAPSHOT` 校正消息。收到快照后按快照刷新，
  包括清空已撤回的 reasoning 内容，再继续接收新消息增量。审批或提问前先对齐已提交内容。
  为给 SDK 的事件窗口留出空间，输入消息序列化后超过 128 KiB 时只推送已提交内容。
  多次重试的校正快照累计达到 128 KiB  时，保留已显示前缀，后续文本在中断或结束时发送。

显式指定 Playground 模型时，独立的 ACP 子进程仅对该模型的 Chat Completions SSE 处理
`delta.reasoning_token_text`，以及缺少 delta 的 chat.completion.chunk 中的
`message.reasoning_token_text`。标准字段优先。不解析不透明状态、工具参数或加密内容。

设置 `AGENTARTS_REASONING_DIAGNOSTICS=true` 后启动测试实例，按
`[reasoning-diagnostics]` 筛选日志。默认关闭。请求引用凭据时，credentials 只记录工作负载令牌是否存在、请求和成功解析的凭据数量以及是否超时。使用显式模型配置时，model 记录标准思考块数和长度、
兼容字段块数及正文长度。dsh 记录思考增量长度，acp 区分预览和提交事件，managed-chat 或 agui
在成功结束时输出单行 JSON，包含最终思考和正文长度（chars、messageChars），
以及 thought 和 message 各自的预览块数 previewChunks、增量长度 streamedChars（含后来撤回的内容）、
补发长度 fallbackChars、替换次数 replacements、重试或放弃时的撤回次数 resets。
firstDeltaMs 从 Adapter 开始消费该轮事件计至首个增量，未收到增量时为 null。
长度按 UTF-16 代码单元统计，预览与提交不能相加。使用部署默认模型时
不拦截模型 HTTP，缺少 model 记录不代表没有思考。建议在隔离实例上单请求复现，排查完关闭开关。
日志不包含消息内容、地址、请求标识、工具输入输出或认证材料。

#### AG-UI 轮次控制与用量

普通 `POST /ag-ui` 复用部署会话，忽略 `forwardedProps.playground`。两个 AG-UI 入口均支持下文的中断和恢复协议、公开思考和正文增量、重试校正、工具进度及 `AGENTARTS_REASONING_DIAGNOSTICS` 脱敏诊断。普通入口仅在部署的 `DSH_ACP_PERMISSION_MODE=allow` 下向客户端请求交互确认。reject、cancel、callback 和回退策略由部署处理。用户提问独立于工具审批。中断后在同一实例和线程上用新的 runId 继续，取消时传 `resume: [{ interruptId, status: "cancelled" }]`。过期后只能取消。

每次有效模型调用发送 `CUSTOM` 事件 `chat.usage_metadata`。终态 `RUN_FINISHED` 或 `RUN_ERROR` 的可选 `usage` 数组按调用顺序提供 inputTokens、outputTokens 和 totalTokens，输入含缓存读写。上下文窗口占用不计入消耗。恢复只计新增调用，重放只返回原终态统计，不再发逐次统计，调用方应按线程和 runId 去重。
收到 `CUSTOM` 事件 `chat.event_dropped` 表示单个运行时事件超过缓冲区。错误码包括 PROMPT_TIMEOUT、PERMISSION_DENIED、INVALID_INPUT、SESSION_CONFLICT、AGENT_UNAVAILABLE、EXECUTION_FAILED。未知异常仅返回固定公开提示。

#### AG-UI 执行超时

`POST /ag-ui` 和 `POST /ag-ui/playground` 的单次 run 默认最多执行 **5 分钟**。例如，在启动 Adapter 前设置 `AGENTARTS_AGUI_EXECUTION_TIMEOUT_MS=600000` 可将期限改为 10 分钟。此配置只影响 AG-UI，A2A 仍使用 SDK 默认的 120 秒。

从 `RUN_STARTED` 附近开始计时，排队、资源准备和模型执行都占用这段时间。持续输出 SSE 事件、断连后继续运行或重新接入均不会重置计时器。到期后 SDK 发起取消，执行器完成清理后通常返回 `RUN_FINISHED`，其中 `outcome.type` 为 `cancelled`。断连取消和显式停止也可能产生相同终态。

ACP 的 `DSH_ACP_PROMPT_TIMEOUT_MS` 独立控制 prompt 执行时间，默认 10 分钟。要让 ACP 先报告 `PROMPT_TIMEOUT`，可将 AG-UI 期限设得更长，为排队、初始化和清理留出时间。

#### AG-UI 断连保活、运行中接入与显式中止

默认行为不变：连接关闭会取消运行，活跃 run 返回 `409 RUN_ALREADY_ACTIVE`（响应包含该 run 的 `threadId` 和 `runId`）。设置 `AGENTARTS_AGUI_DETACH_ON_DISCONNECT=1` 后，连接关闭只结束当前 SSE 订阅，harness 继续执行并按真实终态落盘；执行槽位保持到 run 真正结束。设置 `AGENTARTS_AGUI_ATTACH_RUNNING=1` 后，同 `threadId`+同 `runId` 的请求可以接入正在执行的 run，从 `RUN_STARTED` 开始补发已保留事件并继续接收后续事件，不会再次调用 harness。完整 AG-UI 输入必须通过原指纹校验；同时开启 `AGENTARTS_AGUI_REPLAY_BY_RUN_ID` 时允许仅凭 `threadId`+`runId` 接入并放宽指纹比较。事件窗口默认最多保留 8192 条、字节上限为 `maxOutputBytes` 与 512 KiB 的较大值；超出时接入流会收到 `RUN_ERROR`，错误码 `HISTORY_LOST`。`executionTimeoutMs` 仍是硬超时。活跃 run 状态只在进程内维护，多副本部署需要按平台会话粘性路由或共享活跃状态；进程崩溃留下的 `running` 记录不会自动恢复，需要宿主清理存储或使用新的 runId。

显式中止入口为 `POST /ag-ui/stop`（Playground 为 `POST /ag-ui/playground/stop`），仅支持取消：

```http
POST /runtimes/{runtime}/invocations/ag-ui/stop
Authorization: Bearer <api key>
X-Hw-Agentarts-Session-Id: <session>
Content-Type: application/json

{ "threadId": "t-1", "runId": "r-1" }
```

活跃 run 被取消并等待落盘后返回 `200`：`{"request_id":"…","ok":true,"data":{"result":{"event_type":"agui.stop_result","threadId":"t-1","runId":"r-1","success":true,"outcome":{"type":"cancelled"}}}}`。run 已结束但记录存在时返回 `200`、`ok:false`、`message:"No active run"`；runId 不存在返回 `404 RUN_NOT_FOUND`。接口复用运行入口的认证与平台会话解析，不引入 `intent`，也不负责取消已经以 interrupt 结束、等待 resume 的暂停轮次。

#### AG-UI Playground

网关入口为 `POST /runtimes/{runtime}/invocations/ag-ui/playground`，容器路由为 `POST /ag-ui/playground`。使用 `AGENTARTS_PROTOCOL_AUTH_MODE`。网关需要对 `forwardedProps.playground` 执行与 Managed Chat 相同的资源授权。普通 `/ag-ui` 忽略调试配置。最后一条用户文本作为 query，省略配置时使用部署默认值。调试请求与普通 AG-UI 各自保存运行记录。

```json
{
  "threadId": "debug-1",
  "runId": "run-1",
  "messages": [{ "id": "u1", "role": "user", "content": "检查代码" }],
  "forwardedProps": {
    "playground": {
      "allowed_tools": ["code-linter"],
      "plugins": [{
        "obs_url": "https://agentarts-studio.obs.dualstack.cn-southwest-301.beta.myhuaweicloud.com:443/{domain_id}/{project_id}/plugins/3f2b8a1c-1234-5678-9abc-def012345678/{version}/code-linter.zip",
        "name": "code-linter",
        "id": "3f2b8a1c-1234-5678-9abc-def012345678",
        "description": "代码检查插件",
        "type": "tool"
      }]
    }
  }
}
```

返回 AG-UI SSE。遇到 `RUN_FINISHED.outcome.type = interrupt` 时读取 `outcome.interrupts[0]` 的 `id` 和 `metadata.questions`。在同一实例、同一线程使用新的 runId 恢复，payload 沿用 Managed Chat 的 answers 数组。等待最长 5 分钟，进程重启后不能恢复。流开始后的执行错误通过 `RUN_ERROR` 返回。

```json
{"threadId":"debug-1","runId":"run-2","messages":[],"resume":[{"interruptId":"<id>","status":"resolved","payload":[{"selected_options":["Allow once"]}]}]}
```

## A2A 与 AG-UI

独立 HTTP 入口中的 A2A 和 AG-UI 可通过 `trusted_gateway` 启用。本地直连可设置至少 32 字节的 `AGENTARTS_PROTOCOL_TOKEN`，由 Adapter 校验共享令牌。一个令牌代表一个部署身份。

| 设置 | 用途 |
|---|---|
| `AGENT_SERVER_PORT`，默认 18092 | Managed Chat、A2A、AG-UI、WebSocket 和健康检查共用的端口（兼容旧名 `PORT`） |
| `AGENT_SERVER_HOST`，默认 127.0.0.1 | 监听地址。容器对外提供 A2A 时显式设为可达地址（兼容旧名 `AGENTARTS_BIND_IP`/`HOST`，下个版本移除）|
| `AGENTARTS_PROTOCOL_PUBLIC_ORIGIN` | Agent Card 中发布的 A2A 基址。经网关部署时包含运行时的 `/invocations` 前缀。本地默认对应回环端口 |
| `AGENTARTS_PROTOCOL_STORAGE_DIR` | SDK 任务和线程存储目录，默认 .agentarts-protocol，每个目录由单一服务进程使用 |
| `AGENTARTS_PROTOCOL_STORAGE_KEY` | 可选的 64 位十六进制存储加密密钥 |
| `AGENTARTS_PROTOCOL_ORIGINS` | 浏览器跨域请求允许的来源，以逗号分隔 |
| `AGENTARTS_AGUI_EXECUTION_TIMEOUT_MS` | 普通和 Playground 两个 AG-UI 入口的单次执行期限，单位为毫秒。未设置或为空时使用 `300000`（5 分钟）。仅接受 `1` 到 `2147483647` 的十进制整数，非法值会导致协议初始化失败 |
| `AGENTARTS_AGUI_REPLAY_BY_RUN_ID` | 调试开关，默认关闭。设为 `1` 或 `true` 后，AG-UI 可按 `threadId`+`runId` 回放已保留的 run 快照，不再要求原请求指纹一致；仍按认证身份与平台会话隔离，只用于排查 |
| `AGENTARTS_AGUI_DETACH_ON_DISCONNECT` | 默认关闭。设为 `1` 或 `true` 后，AG-UI 连接关闭只停止当前 SSE 订阅，不取消 harness 执行；run 继续运行并按终态落盘 |
| `AGENTARTS_AGUI_ATTACH_RUNNING` | 默认关闭。设为 `1` 或 `true` 后，同 `threadId`、同 `runId` 的请求可接入活跃 run，从已保留事件补发并续流；完整输入需指纹一致，开启 `AGENTARTS_AGUI_REPLAY_BY_RUN_ID` 后可用最小请求体 |

A2A 的会话使用认证身份与 contextId 定位。断开订阅后可查询或重新订阅任务，显式 CancelTask 会取消执行。AG-UI 使用认证身份与 threadId 定位会话，支持文本、工具调用和工具结果；默认断连会取消运行，开启 `AGENTARTS_AGUI_DETACH_ON_DISCONNECT` 后改为继续执行，开启 `AGENTARTS_AGUI_ATTACH_RUNNING` 后可用同 `threadId`+`runId` 接入续流。两个入口目前接收文本输入。ACP 工具授权走 DSH permission 策略或回调。

### 会话 ID 与重启续聊

Managed Chat 使用 `x-hw-agentarts-session-id` 作为 DSH 存档 ID。A2A 和 AG-UI 带此头时也使用原值。调用方应当在同一会话中持续发送相同的头，并为独立会话分配不同的 ID。网关负责校验平台会话的归属。

独立宿主可向 `startHostedHarness` 传入 `platformSessions`。启用后，`owns(principal, id, signal)` 必须通过可信服务校验会话归属。当前内置认证使用部署级主体，多用户部署还需由网关校验真实用户身份和会话归属。请为每个独立的 DSH 存档分配唯一的平台 ID。相同平台 ID 会指向同一个 DSH 存档。

默认仅由网关注入会话头。需要浏览器直传时，将 `platformSessions.allowBrowserHeader` 设为 `true` 并配置 `AGENTARTS_PROTOCOL_ORIGINS`。未配置 `platformSessions` 时保留原有行为。

A2A 和 AG-UI 省略该头时，Adapter 对以下数组做 `JSON.stringify`，按 UTF-8 计算 SHA-256，使用小写十六进制摘要作为 DSH ID。

| 协议 | 摘要输入 |
| --- | --- |
| A2A | `["a2a", tenantId, subject, contextId]` |
| AG-UI | `["agui", tenantId, subject, threadId]` |

续聊时复用 A2A 返回的 `contextId` 或 AG-UI 的 `threadId`。每轮的消息 ID、任务 ID 和运行 ID 不参与计算。默认鉴权使用部署级身份，同一部署下多个用户需要使用互不重复的会话 ID。切换是否传头可能指向另一份存档，运行中的同一会话键更换 ID 会返回冲突。

Adapter 直接按 DSH ID 查询存档，不再读写旧版随机 ACP ID 的本地映射。请保留 DSH 会话存储、协议历史与任务记录。Managed Chat 续聊省略 `project_dir` 时从存档恢复目录并校验工作区范围。

### 通过 DSH profile 独立加载协议插件

`agentarts` profile 由 DSH 启动 HTTP 宿主。`@agentarts/dsh-agentarts-a2a` 和 `@agentarts/dsh-agentarts-agui` 是各自独立的 bundle，共享宿主的监听端口、runner、鉴权和存储。HTTP 宿主继续通过已准备的 `acp` profile 启动 agent 子进程。协议插件使用 AgentArts SDK `0.0.21` 与同版本的 A2A、AG-UI 协议包，通过 `mountA2aHttp()` 和 `registerProtocol()` 分别挂载和注销路由。

```sh
# 使用同一个 DSH_HOME，并按上文设置适用的鉴权模式。
agentarts-adapter prepare-profile
agentarts-adapter prepare-hosted-profile
dsh --profile agentarts
```

在 `$DSH_HOME/profiles/agentarts/cordis.patch.yml` 添加 `id: dsh-agentarts-a2a` 或 `id: dsh-agentarts-agui` 的覆盖项并设置 `disabled: true`，即可单独关闭对应协议。再次执行 `prepare-hosted-profile` 会保留现有配置。两套协议的路径均使用 `AGENT_SERVER_PORT`，A2A Agent Card 的默认地址也使用该端口。协议条目的 `config.maxRequests` 可设置各自的 HTTP 请求额度，两者继续共享 `AGENTRUN_MAX_CONCURRENCY`。

## 平台重试和配置

WebSocket 请求携带 `eventId` 时，adapter 对同一 sessionId 和 eventId 做原子认领。成功结果和不可重试失败会重放终态。已结算的 502、503、504（包括 runner 的结果 Promise 拒绝）只允许更高的 `attempt` 重新认领，同一次和更早的 attempt 重放已有终态。在途请求或崩溃后结果不确定的事件返回 `event_pending`，同一会话内只按 eventId 判重，忽略正文、请求参数和 assignedSessionId 的变化。满足重试条件时使用新投递的请求执行。不同业务消息请使用不同 eventId，调用方应保证 sessionId 在存储范围内唯一。上层只应在可接受重做轮次时增加 attempt。设置 `AGENTARTS_EVENT_STORAGE_DIR` 将记录保存在持久化目录，默认 .agentarts-events。单一进程独占目录，存储保留周期需要覆盖平台的重试窗口。

配置可由 `agent_metadata`、`AGENT_METADATA`、`AGENT_METADATA_FILE` 或 `AGENTRUN_CONFIG_FILE` 提供，支持直接对象或 `agent_metadata` 包装。默认 ACP 入口读取模型、system prompt、多个 MCP gateway、记忆、技能、`browser_config` 和 `code_interpreter_config`。浏览器与代码解释器的 `API_KEY` 均由 `credential_provider_name` 经 Agent Identity 换取，真实 SDK 调用由各自的独立插件完成；`storage_config` 原样透传。显式 `DSH_ACP_MODEL_PROVIDER` 会限定模型路由。默认优先匹配 ACP profile 提供的 `agentarts-model`。

创建会话时合并请求级 MCP、单网关配置和部署级 MCP。部署级 MCP 优先于同名请求配置，请求改用其他网关目标时使用请求自身凭据。子进程仅接收部署白名单和 `DSH_ACP_CHILD_ENV` 的显式覆盖，OBS 使用仅含 skills 和 user_bucket 的 metadata。`DSH_ACP_CHILD_ENV` 接受 JSON 对象中的字符串值，JSON 格式错误时启动会报告该变量名。

使用记忆和 OBS 技能前按 [ACP 集成说明](../docs/ACP-INTEGRATION.md) 生成部署 profile。Managed Chat 的记忆 `actor_id` 按以下顺序确定：显式 `AGENTARTS_MEMORY_USER_ID`（含 `DSH_ACP_CHILD_ENV` 覆盖）→ trusted gateway 当前请求的 `X-HW-AgentGateway-User-Id` → `memory_config.memory_user_id` → 记忆插件 patch 的 `actorId` → `dsh-user`。召回、工具检索/保存和会话结束采集使用同一 Session 绑定的 actor，召回缓存按 actor 隔离。`userId` 只用于记忆，不改变 Chat session-id、history、active turn 或 DSH 会话边界；`bearer_token` 模式忽略请求级 `userId`，trusted gateway 必须由网关核验并覆盖该 Header。未配置记忆时完全沿用原有会话行为。显式设置全局环境变量会覆盖所有请求的用户 Header，相当于强制共享一个 actor。`allowed_tools` 会经 `AGENTARTS_ALLOWED_TOOLS` 透传给 `dsh-agentarts-tool-policy` 插件，在 DSH 进程内以 `tools.restrict({ allow })` 强制执行工具白名单。

## 验证

```sh
pnpm test
node scripts/smoke.mjs
node scripts/smoke-acp.mjs /path/to/@deepseek-ai/dsh/lib/bin.js
# 验证 DSH profile 同端口接入。
node scripts/smoke.mjs --hosted-profile /path/to/@deepseek-ai/dsh/lib/bin.js
```

第一条烟测启动编译产物和模拟 ACP 子进程，经真实 HTTP/WS 验证 SDK 端点、重试和取消。第二条使用真实 DSH CLI、随包插件和回环模型服务，验证握手、模型选择、token、system prompt 注入及会话复用。
