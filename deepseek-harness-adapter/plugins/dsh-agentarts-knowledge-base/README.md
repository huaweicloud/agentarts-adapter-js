# @agentarts/dsh-agentarts-knowledge-base

DSH（DeepSeek Harness）知识库检索插件：按平台下发的知识库清单注册 `knowledge_query` 工具，模型按需检索华为云 **AgentArts** 知识库。

## 功能

- 模型按需调用，通过自然语言检索知识库文档
- 平台下发多个知识库时，每个知识库注册一个工具，描述里带知识库名称
- 支持相似度过滤（`min_score`）、结果数量控制（`top_k`）、重排序（`rerank`），默认值按知识库下发
- 注册系统提示引导，告知模型何时使用知识库
- 配置优先级：环境变量 > 运行时配置文件 > bundle patch 行 > 内置默认值
- 优雅降级：没有配置知识库时插件保持挂载但不注册任何工具，不阻塞会话

## 特性

- **零依赖运行时**：纯 JavaScript，无需 TypeScript 编译；只依赖 AgentArts SDK（签名）
- **自包含控制面客户端**：直接调用 AgentArts OpenAPI，不依赖官方 SDK 的客户端
- **平台格式即事实来源**：适配器把 `agent_metadata.knowledge_config` 原样转发，插件按同一格式解析

## 安装

适配器部署会自动 vendor 本插件，无需单独安装：`adapter/src/patch.ts` 的 `HOST_PLUGINS`
把它复制进 profile 的 `vendor/` 与 `node_modules/`，并登记进 profile 的 bundle 列表。

独立安装 DSH 时，在 **Plugins → Add plugin** 里选择本目录
（`deepseek-harness-adapter/plugins/dsh-agentarts-knowledge-base`）即可，无需构建步骤。

## 配置

### 平台下发格式

平台在 `agent_metadata.knowledge_config` 里下发知识库清单，适配器原样以 `DSH_KNOWLEDGE_BASE_CONFIG`
（JSON 数组）转发给子进程，插件按同一格式解析：

```json
[{ "id": "123", "name": "旅游指导手册", "auth_type": "IAM",
   "endpoint": "https://agentarts.cn-north-4.myhuaweicloud.com",
   "search_config": { "top_k": 5, "min_score": 0.5, "rerank": false } }]
```

| 字段 | 说明 |
|---|---|
| `id` | 知识库 ID，进请求路径 `knowledge_base_id` |
| `name` | 名称，写进工具描述，模型据此区分知识库 |
| `auth_type` | 鉴权类型，平台当前只支持 `IAM` |
| `endpoint` | 该 region 的控制面地址（同一 region 所有用户相同） |
| `search_config` | 该知识库的检索默认值（`top_k` / `min_score` / `rerank`） |

### 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `DSH_KNOWLEDGE_BASE_CONFIG` | 是 | 平台下发的知识库清单（JSON 数组） |
| `DSH_KNOWLEDGE_BASE_ENABLED` | 否 | 总开关（`true`/`false`，默认 `true`） |
| `DSH_KNOWLEDGE_BASE_TIMEOUT_MS` | 否 | 请求超时（毫秒，正整数，默认 `15000`） |
| `DSH_KNOWLEDGE_BASE_AK` | 是 | 委托凭据的 access key（适配器注入） |
| `DSH_KNOWLEDGE_BASE_SK` | 是 | 委托凭据的 secret key（适配器注入） |
| `DSH_KNOWLEDGE_BASE_SECURITY_TOKEN` | 否 | 委托会话令牌（适配器注入） |

### 运行时配置文件

本地运行（不经过平台下发）时，可以把同样的结构写进
`$DSH_HOME/plugins/dsh-agentarts-knowledge-base/config.json`（JSONC，支持 `//` 与 `/* */` 注释）：

```jsonc
{
  "enabled": true,
  "knowledgeBases": [
    {
      "id": "123",
      "name": "旅游指导手册",
      "auth_type": "IAM",
      "endpoint": "https://agentarts.cn-north-4.myhuaweicloud.com",
      "search_config": { "top_k": 5, "min_score": 0.5, "rerank": false }
    }
  ],
  "timeoutMs": 15000
}
```

文件缺失是正常情况（静默跳过）；文件存在但解析失败时，插件按告警处理并继续使用其余来源。

### 配置优先级

`DSH_KNOWLEDGE_BASE_CONFIG`（平台）> 运行时配置文件 > bundle patch 行。知识库清单是整份取用，不做逐条合并。

### 工具命名

| 知识库数量 | 工具名 |
|---|---|
| 1 个 | `knowledge_query` |
| 多个 | `knowledge_query_<id>`（`<id>` 里的非字母数字字符替换为 `_`） |

## IAM 鉴权

知识库控制面是 IAM 保护的：部署使用**委托凭据**（access key、secret key、委托会话令牌），
对每个请求做 SDK-HMAC-SHA256 签名，并带上 `X-Security-Token`。

- **凭据来源**：适配器用推理请求里的 WAT 向 Agent Identity 服务换取委托凭据，以
  `DSH_KNOWLEDGE_BASE_AK` / `DSH_KNOWLEDGE_BASE_SK` / `DSH_KNOWLEDGE_BASE_SECURITY_TOKEN` 注入子进程；插件在**每次调用时**读取，
  轮换凭据无需重启插件。
- **签名实现**：直接用 AgentArts SDK 的签名器（`@huaweicloud/agentarts-sdk/sdk/utils/signer`），
  产出的签名与平台自身一致，插件不重复实现签名算法。
- **只认委托凭据**：不回退到部署自身的 AK/SK——那会绕过委托划定的权限范围。需要用自己的
  AK/SK 时，显式导出 `DSH_KNOWLEDGE_BASE_AK` / `DSH_KNOWLEDGE_BASE_SK` 即可。
- **未配置时**：插件保持挂载但不注册工具，日志说明缺少哪个变量。

请求头（由 SDK 签名器产出）：`Authorization`（`SDK-HMAC-SHA256 Access=…, SignedHeaders=…,
Signature=…`）、`X-Sdk-Date`、`X-Sdk-Content-Sha256`、`X-Security-Token`、`X-Client-Request-ID`。

## 接口对接

本插件对接华为云 AgentArts 知识库检索接口：

- **接口路径**: `POST /v1/core/knowledge-bases/{knowledge_base_id}/search`
- **操作 ID**: `SearchCoreKnowledgeBase`
- **鉴权**: IAM 委托凭据 + SDK-HMAC-SHA256 签名

请求体与响应字段的完整说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## 仓库结构

```
├── index.js                # 插件入口
├── src/
│   ├── config.js           # 配置解析（环境变量 > 配置文件 > 行内配置 > 默认值）
│   ├── file-config.js      # 运行时配置文件读取（JSONC）
│   ├── iam-auth.js         # IAM 鉴权能力（委托凭据 + SDK 签名）
│   ├── gateway.js          # HTTP 客户端（AgentArts OpenAPI）
│   ├── tools.js            # 工具注册（每个知识库一个）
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
