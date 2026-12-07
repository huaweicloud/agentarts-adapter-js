# @agentarts/dsh-agentarts-knowledge-base

DSH（DeepSeek Harness）知识库检索插件：注册 `knowledge_query` 工具，模型按需检索华为云 **AgentArts** 知识库。

## 功能

- 模型按需调用，通过自然语言检索知识库文档
- 支持相似度过滤（`min_score`）、结果数量控制（`top_k`）、重排序（`rerank`）
- 注册系统提示引导，告知模型何时使用知识库
- 配置优先级：环境变量 > 运行时配置文件 > bundle patch 行 > 内置默认值
- 注册进 DSH 工具注册表，走完整的工具管线（参数边界、输出契约、渲染）

## 特性

- **零依赖**：纯 JavaScript，无需 TypeScript 编译，无外部依赖
- **自包含数据面客户端**：直接调用 AgentArts OpenAPI，不依赖官方 SDK
- **优雅降级**：配置缺失时插件保持挂载但不注册任何工具，不阻塞会话

## 安装

适配器部署会自动 vendor 本插件，无需单独安装：`adapter/src/patch.ts` 的 `HOST_PLUGINS`
把它复制进 profile 的 `vendor/` 与 `node_modules/`，并登记进 profile 的 bundle 列表。

独立安装 DSH 时，在 **Plugins → Add plugin** 里选择本目录
（`deepseek-harness-adapter/plugins/dsh-agentarts-knowledge-base`）即可，无需构建步骤。

## 配置

**优先级：环境变量 > 运行时配置文件 > bundle patch 行 > 内置默认值。**

### 环境变量（推荐）

适合容器化部署，所有配置通过环境变量注入：

```bash
export DSH_KB_BASE_URL="https://agentarts.cn-north-4.myhuaweicloud.com"
export DSH_KB_KNOWLEDGE_BASE_ID="your-kb-id"
export DSH_KB_API_TOKEN="your-iam-token"
export DSH_KB_TOP_K="5"
export DSH_KB_MIN_SCORE="0.5"
export DSH_KB_RERANK="false"
```

### 运行时配置文件

位于 `$DSH_HOME/plugins/dsh-agentarts-knowledge-base/config.json`（`DSH_HOME` 未设置时为
`~/.dsh/plugins/dsh-agentarts-knowledge-base/config.json`），支持 `//` 与 `/* */` 注释：

```jsonc
{
  "enabled": true,
  "baseUrl": "https://agentarts.cn-north-4.myhuaweicloud.com",
  "knowledgeBaseId": "your-knowledge-base-id",
  "apiToken": "your-iam-token",
  "timeoutMs": 15000,
  "defaults": {
    "topK": 5,
    "minScore": 0.5,
    "rerank": false
  },
  "injectPromptGuidance": true
}
```

文件缺失是正常情况（静默跳过）；文件存在但解析失败时，插件按告警处理并继续使用其余来源。

### 配置字段与环境变量对照

| 字段 | 环境变量 | 类型 | 默认值 | 说明 |
|------|---------|------|--------|------|
| `enabled` | `DSH_KB_ENABLED` | boolean | `true` | 总开关（`true`/`false`） |
| `baseUrl` | `DSH_KB_BASE_URL` | string | - | AgentArts OpenAPI 基础 URL（必填） |
| `knowledgeBaseId` | `DSH_KB_KNOWLEDGE_BASE_ID` | string | - | 知识库 ID（路径参数，必填） |
| `apiToken` | `DSH_KB_API_TOKEN` | string | - | IAM Bearer Token |
| `timeoutMs` | `DSH_KB_TIMEOUT_MS` | number | `15000` | 请求超时（毫秒，正整数） |
| `defaults.topK` | `DSH_KB_TOP_K` | number | `5` | 返回前 K 个结果（1-1000） |
| `defaults.minScore` | `DSH_KB_MIN_SCORE` | number | `0.5` | 最小相似度阈值（0-1 浮点数） |
| `defaults.rerank` | `DSH_KB_RERANK` | boolean | `false` | 是否开启重排序 |
| `injectPromptGuidance` | `DSH_KB_INJECT_PROMPT_GUIDANCE` | boolean | `true` | 是否在系统提示中注入使用引导 |

### 适配器部署的 token 回退

适配器在未显式导出 `DSH_KB_API_TOKEN` 时，用 AgentArts 平台密钥
（`HUAWEICLOUD_SDK_MEMORY_API_KEY`）填充知识库 token：知识库控制面与记忆数据面
都是 AgentArts API，平台签发的密钥可同时使用。平台不通用时显式设置
`DSH_KB_API_TOKEN` 即可覆盖该回退。

## 接口对接

本插件对接华为云 AgentArts 知识库检索接口：

- **接口路径**: `POST /v1/core/knowledge-bases/{knowledge_base_id}/search`
- **操作 ID**: `SearchCoreKnowledgeBase`
- **鉴权**: `Authorization: Bearer <api token>`

请求体与响应字段的完整说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## 仓库结构

```
├── index.js                # 插件入口
├── src/
│   ├── config.js           # 配置解析（环境变量 > 配置文件 > 行内配置 > 默认值）
│   ├── file-config.js      # 运行时配置文件读取（JSONC）
│   ├── gateway.js          # HTTP 客户端（AgentArts OpenAPI）
│   ├── tools.js            # 工具注册（knowledge_query）
│   └── log.js              # 日志工具
├── cordis.patch.yml        # DSH bundle 补丁
├── config.example.json     # 配置模板
├── docs/DETAIL.md          # 接口契约与已知限制
├── locale/{en,zh}.json     # 插件管理器元数据
├── icon.svg                # 插件图标
└── package.json
```

## 数据流

```
模型决定调用 knowledge_query
    │
    ▼
DSH 工具管线 (pre-execute → execute → post-execute)
    │
    ▼
插件 execute() → POST /v1/core/knowledge-bases/{id}/search
    │                 { query, top_k, min_score, rerank }
    ▼
知识库 API 返回 search_result_list
    │
    ▼
output.render() → 格式化文本 → 模型接收
```

## 隐私

本插件会把模型查询的 `query` 文本和知识库返回的文档内容通过 DSH 工具管线传递。如果会话中可能包含敏感信息，请注意查询内容的敏感性。

## License

MIT
