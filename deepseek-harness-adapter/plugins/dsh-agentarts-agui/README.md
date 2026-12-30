# AgentArts AG-UI

[托管数据面 OpenAPI 草案](managedagent-agui-dataplane-api.yaml)描述 PREFIX_MATCH 网关下的公网路径和 AG-UI 请求及 SSE 事件。

普通入口支持提问、按部署策略审批、恢复、取消、模型用量和公开错误码，见 [轮次控制与用量](../../adapter/README.md#ag-ui-轮次控制与用量)。

支持调试的宿主还会注册 `POST /ag-ui/playground`，配置、网关授权和中断恢复见 [Playground 调试](../../adapter/README.md#ag-ui-playground)。

在 AgentArts HTTP 宿主上挂载 `/ag-ui`，把共享 runner 的文本和工具事件转换为 AG-UI SSE。插件依赖宿主提供的 `agentArtsHost` 服务。卸载时调用 SDK 注销路由并等待运行清理。

`/ag-ui` 和 `/ag-ui/playground` 每次 run 默认最多执行 5 分钟（`300000` 毫秒）。启动 Adapter 前可设置 `AGENTARTS_AGUI_EXECUTION_TIMEOUT_MS=600000` 延长到 10 分钟。持续输出和断连续跑均不会延长期限。此设置不影响 A2A，详见 [AG-UI 执行超时](../../adapter/README.md#ag-ui-执行超时)。

`agentarts-adapter prepare-hosted-profile` 将此 bundle 装配到 `agentarts` profile。可以在 profile patch 中对 `dsh-agentarts-agui` 设置 `disabled: true`，或通过 `config.maxRequests` 配置 HTTP 请求上限。挂载需要 SDK 的 `registerProtocol()`。

设置 `AGENTARTS_AGUI_REPLAY_BY_RUN_ID=1`（或 `true`）后，普通 `/ag-ui` 与 `/ag-ui/playground` 都允许通过 `POST` 凭 `threadId`+`runId` 回放已保留的 run 快照，`threadId` 仍必填；启动时记录一条调试警告。该开关不改变认证、平台会话隔离及运行中 run 的 `409` 行为，只应用于排查。

`AGENTARTS_AGUI_DETACH_ON_DISCONNECT=1` 使连接关闭不再取消运行，`AGENTARTS_AGUI_ATTACH_RUNNING=1` 允许同 `threadId`+`runId` 接入活跃 run 并从保留事件续流；两项默认关闭。普通与 Playground 入口还注册 `POST {path}/stop`（默认 `/ag-ui/stop`、`/ag-ui/playground/stop`），按 `{threadId, runId}` 显式取消活跃 run，语义与响应结构见 [断连保活、运行中接入与显式中止](../../adapter/README.md#ag-ui-断连保活运行中接入与显式中止)。
