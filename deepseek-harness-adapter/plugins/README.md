# plugins

插件目录：每个插件独占一个子目录，由插件开发者自行创建，例如 `plugins/my-plugin/`。

子目录内部结构（src、test 等）由各插件自行约定，仓库不预置公共骨架。

当前插件：

| 目录 | 包名 | 职责 |
| --- | --- | --- |
| `dsh-agentarts-memory/` | `@agentarts/dsh-agentarts-memory` | AgentArts 记忆：召回、工具、自动采集 |
| `dsh-skill-obs/` | `@agentarts/dsh-skill-obs` | OBS 技能下载到 `<AGENTRUN_DIR>/skills` |
| `dsh-agentarts-tool-policy/` | `@agentarts/dsh-agentarts-tool-policy` | 按 `agent_metadata.allowed_tools` 收窄工具白名单 |

`agentarts-instrumentation-dsh`（AgentArts 可观测 / APM-AOM）不在此目录：它作为 **npm 依赖**
声明在 `profile/package.json`，由 `materializeProfile` 在生成 profile 时从 registry 安装。

挂载：`adapter/src/patch.ts` 的 `HOST_PLUGINS` 把每个自有插件的运行文件复制到 profile 的
`vendor/` 与 `node_modules/`，并登记进 `profile/package.json` 的 `dsh.profile.bundles`；
`NPM_BUNDLES` 中的插件（如 `agentarts-instrumentation-dsh`）只登记 bundle，由 npm 安装。
