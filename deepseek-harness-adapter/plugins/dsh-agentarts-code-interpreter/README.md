# @agentarts/dsh-agentarts-code-interpreter

把华为云 AgentArts Code Interpreter 作为独立 DSH 插件接入。生产调用使用 `@huaweicloud/agentarts-sdk` 的 `CodeInterpreter`，不会经过 Playground 专用插件，也不使用 mock。

## 工具与会话

注册 `agentarts_code_interpreter`，支持：

- `execute`：执行 Python / TypeScript，保留或清除代码上下文；
- `command`：运行沙箱命令；`install`：安装 Python 包；
- `upload` / `download`：调用 SDK 上传、读取文件；
- `list`：查看指定目录；`clear`：清除上下文；
- `start` / `status` / `stop`：管理会话。

同一 DSH 会话懒启动并复用一个云端沙箱，工具调用按会话串行；闲置回收和插件卸载都会停止会话。

## 部署配置

Adapter 从 `agent_metadata.code_interpreter_config` 提取 `name`、`endpoint`、`auth_type` 和 `storage_config`。`API_KEY` 类型由 Adapter 使用 `credential_provider_name` 和请求 WAT 向 Agent Identity 换取密钥，再注入子进程；`IAM` 不解析、不注入 API Key。

`storage_config` 是不透明 Map，空对象和未知扩展键都原样保留，并显示在工具说明中供模型了解本地挂载。所有文件读写都必须使用用户给出的明确路径；用户未给出路径时，工具说明要求先询问，不允许猜测。

## 本地环境变量

非 Adapter 场景可直接配置 `DSH_AGENTARTS_CODE_INTERPRETER_NAME`、`DSH_AGENTARTS_CODE_INTERPRETER_DATA_ENDPOINT`、`DSH_AGENTARTS_CODE_INTERPRETER_AUTH_TYPE` 和 `DSH_AGENTARTS_CODE_INTERPRETER_API_KEY`。SDK 原生别名 `AGENTARTS_CODEINTERPRETER_DATA_ENDPOINT`、`HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY` 也可使用。未配置资源名时插件不注册工具。

## 验证

```bash
pnpm --filter @agentarts/dsh-agentarts-code-interpreter test
```

单元测试以 SDK class double 验证方法、参数、会话复用及清理，不是云端成功证明。真实云侧验证需配置上述真实资源和凭据后显式运行：

```bash
pnpm --filter @agentarts/dsh-agentarts-code-interpreter test:integration
```

该脚本真实执行 Python、上传、下载和列出文件；配置不全时输出 `REAL CLOUD TEST NOT RUN`。
