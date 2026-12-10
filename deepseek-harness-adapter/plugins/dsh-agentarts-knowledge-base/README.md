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

清单里**没有** IAM 委托信息：委托由部署侧用环境变量给出。

### 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `AGENTRUN_IAM_CREDENTIAL_PROVIDER` | 是 | 委托的凭据提供方名称（部署侧配置） |
| `AGENTRUN_IAM_AGENCY_SESSION` | 否 | 要扮演的 IAM 委托会话（部署侧配置） |
| `DSH_KNOWLEDGE_BASE_CONFIG` | 是 | 平台下发的知识库清单（JSON 数组） |
| `DSH_KNOWLEDGE_BASE_ENABLED` | 否 | 总开关（`true`/`false`，默认 `true`） |
| `DSH_KNOWLEDGE_BASE_TIMEOUT_MS` | 否 | 请求超时（毫秒，正整数，默认 `15000`） |
| `DSH_AGENTARTS_WORKLOAD_ACCESS_TOKEN` | 是 | IAM 委托的工作负载访问令牌（WAT），适配器下发 |
| `DSH_AGENTARTS_IAM_CREDENTIAL_PROVIDER` | 是 | 委托的凭据提供方名称 |
| `DSH_AGENTARTS_IAM_AGENCY_SESSION` | 否 | 要扮演的 IAM 委托会话 |

委托是**部署级**能力，不绑定插件：适配器把委托信息统一下发给子进程，任何需要 IAM 委托的组件都从
`DSH_AGENTARTS_*` 这一组变量读取。

### 本地运行

本地运行（不经过平台下发）时，把同样的结构放进环境变量：

```bash
export DSH_KNOWLEDGE_BASE_CONFIG='[{"id":"123","name":"旅游指导手册","auth_type":"IAM","endpoint":"https://agentarts.cn-north-4.myhuaweicloud.com","search_config":{"top_k":5,"min_score":0.5,"rerank":false}}]'
```

### 配置优先级

`DSH_KNOWLEDGE_BASE_CONFIG`（平台或环境变量）> bundle patch 行。知识库清单是整份取用，不做逐条合并。

### 工具

插件注册**一个**工具 `knowledge_query`，检索哪个知识库由参数 `knowledge_base` 指定：

| 参数 | 必填 | 说明 |
|---|---|---|
| `knowledge_base` | 是 | 知识库 id（取值来自平台下发的清单） |
| `query` | 是 | 检索内容，1-2048 字符 |
| `top_k` / `min_score` / `rerank` | 否 | 不填时用该知识库在平台配置的默认值 |

工具描述里列出可检索的知识库（id 与名称），模型据此选择；参数取值被限制在平台下发的 id 集合内，
模型不会拿到一个不存在的知识库。工具列表不随知识库数量增长。

### IAM 鉴权

知识库控制面是 IAM 保护的：部署持有 **IAM 委托**（工作负载访问令牌 WAT + 凭据提供方名称 +
可选的委托会话），换取的**委托凭据**只用于给单个请求签名。

- **凭据不落盘、不进环境变量**：每次知识库调用都现查一次 STS——用 WAT 到 identity 服务换取
  委托凭据，签完这一个请求即丢弃。委托凭据不会出现在文件、环境变量或任何其它进程里。
- **永远是最新的**：每次调用都换一次，不存在"用着过期凭据"的窗口期；会话再长也不受委托凭据
  有效期影响。
- **WAT 的前提**：WAT 由适配器在会话第一次推理时下发，平台已确认它在会话期间有效。若它失效，
  工具错误会指出这一点，重启会话即可重新取得（运行中的子进程拿不到新的 WAT）。
- **签名实现**：直接用 AgentArts SDK 的签名器（`@huaweicloud/agentarts-sdk/sdk/utils/signer`），
  产出的签名与平台自身一致，插件不重复实现签名算法。
- **未配置时**：插件保持挂载但不注册工具，日志说明缺少哪个变量。
- **时限**：换证与检索共用同一个时限（`DSH_KNOWLEDGE_BASE_TIMEOUT_MS`），超时或取消立即返回。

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
│   ├── config.js           # 配置解析（环境变量 > bundle patch 行 > 默认值）
│   ├── iam-auth.js         # IAM 鉴权能力（委托凭据 + SDK 签名）
│   ├── gateway.js          # HTTP 客户端（AgentArts OpenAPI）
│   ├── tools.js            # 工具注册（一个工具，按参数选知识库）
│   └── log.js              # 日志工具
├── cordis.patch.yml        # DSH bundle 补丁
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
    │                 { knowledge_base, query, top_k, min_score, rerank }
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
