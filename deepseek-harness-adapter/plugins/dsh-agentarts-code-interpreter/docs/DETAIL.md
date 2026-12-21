# AgentArts 代码解释器

此 bundle 注册 `agentarts_code_interpreter`，由真实 AgentArts SDK 驱动代码解释器沙箱。

支持 Python / TypeScript 执行、沙箱命令、依赖安装、文件上传下载和目录查看。会话按 DSH conversation 隔离并复用，在停止、闲置回收或插件卸载时释放。

部署时由 Adapter 读取 `agent_metadata.code_interpreter_config`。`API_KEY` 资源通过 Agent Identity 的 `credential_provider_name` 取密钥，`IAM` 资源使用 SDK 的 IAM 凭据链。`storage_config` 原样透传，包括 `{}` 和未知扩展键。

文件操作需要用户明确给出沙箱或挂载路径；未给出时应先询问用户。上传下载遵循 SDK 的路径限制，挂载目录可通过代码执行或目录查看访问。
