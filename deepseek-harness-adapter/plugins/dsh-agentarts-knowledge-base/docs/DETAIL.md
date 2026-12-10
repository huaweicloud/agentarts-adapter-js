# dsh-agentarts-knowledge-base 详细说明

## 1. 平台下发的知识库清单

平台在 `agent_metadata.knowledge_config` 里下发知识库清单，适配器原样以 `DSH_KNOWLEDGE_BASE_CONFIG`
（JSON 数组）转发给 DSH 子进程，插件按同一格式解析：

```json
[{ "id": "123", "name": "旅游指导手册", "auth_type": "IAM",
   "endpoint": "https://agentarts.cn-north-4.myhuaweicloud.com",
   "search_config": { "top_k": 5, "min_score": 0.5, "rerank": false } }]
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 知识库 ID，进请求路径 `knowledge_base_id` |
| `name` | string | 名称，写进工具描述 |
| `auth_type` | string | 鉴权类型，平台当前只支持 `IAM` |
| `endpoint` | string | 该 region 的控制面地址（同一 region 所有用户相同） |
| `search_config.top_k` | integer | 该知识库的默认返回条数（1-1000） |
| `search_config.min_score` | number | 该知识库的默认相似度阈值（0-1） |
| `search_config.rerank` | boolean | 该知识库是否默认开启重排序 |

缺 `id` 的条目会被丢弃；`name` 缺省取 `id`；`search_config` 缺省时用内置默认值
（`top_k` 5、`min_score` 0.5、`rerank` false）；`top_k` / `min_score` 会被夹到接口允许的区间。

## 2. 配置来源

1. 环境变量 `DSH_KNOWLEDGE_BASE_CONFIG`（平台经适配器转发；本地运行可直接导出）
2. bundle patch 行的 `knowledgeBases`

知识库清单整份取用，不做逐条合并。`DSH_KNOWLEDGE_BASE_ENABLED` 与 `DSH_KNOWLEDGE_BASE_TIMEOUT_MS` 各来源独立生效。

## 3. IAM 鉴权能力

`src/iam-auth.js` 是知识库控制面的鉴权入口：

- 委托信息来自环境变量：`DSH_AGENTARTS_WORKLOAD_ACCESS_TOKEN`（WAT）、
  `DSH_AGENTARTS_IAM_CREDENTIAL_PROVIDER`（凭据提供方）、可选的
  `DSH_AGENTARTS_IAM_AGENCY_SESSION`（委托会话）。这一组变量是**部署级**的，适配器统一下发，
  任何需要 IAM 委托的组件都从同一处读取；
- **每次调用都换一次委托凭据**：用 WAT 到 identity 服务换 STS 凭据，签完这一个请求即丢弃——
  委托凭据不落盘、不进环境变量、不进其它进程；
- `authorize(request)` 用 AgentArts SDK 的签名器（`@huaweicloud/agentarts-sdk/sdk/utils/signer`）
  产出请求头，签名与平台自身一致，插件不实现签名算法；
- 请求头包含 `Authorization`（`SDK-HMAC-SHA256 Access=…, SignedHeaders=…, Signature=…`）、
  `X-Sdk-Date`、`X-Sdk-Content-Sha256`、`X-Security-Token`、`X-Client-Request-ID`；
- 委托不完整或换证失败时，调用以 `GatewayError('auth')` 失败，插件保持挂载。

换证用 AgentArts SDK 的 `IdentityClient.getResourceStsToken({providerName, workloadAccessToken,
agencySessionName})`，区域取自 SDK 的 `getRegion()`（环境变量链）。

## 4. 工具

插件注册**一个**工具 `knowledge_query`，检索哪个知识库由参数 `knowledge_base` 指定：

| 参数 | 必填 | 说明 |
|---|---|---|
| `knowledge_base` | 是 | 知识库 id，取值被限制在平台下发的 id 集合内 |
| `query` | 是 | 检索内容，1-2048 字符 |
| `top_k` / `min_score` / `rerank` | 否 | 不填时用该知识库在平台配置的默认值 |

工具描述里列出可检索的知识库（id 与名称），模型据此选择。执行时按 id 找到对应的控制面客户端，
并套用该知识库的搜索默认值；id 不在清单里时调用以明确的错误失败。

工具列表不随知识库数量增长，系统提示里的工具指引因此始终指向真实存在的工具名。

## 5. 对接的 API 接口

| 项目 | 值 |
| --- | --- |
| 接口路径 | `POST /v1/core/knowledge-bases/{knowledge_base_id}/search` |
| 操作 ID | `SearchCoreKnowledgeBase` |
| 鉴权 | IAM 委托凭据：SDK-HMAC-SHA256 签名 + `X-Security-Token` |
| Content-Type | `application/json` |

请求体：

| 字段 | 类型 | 必填 | 来源 | 说明 |
|---|---|---|---|---|
| `query` | string | 是 | 模型传入 | 自然语言检索内容，1-2048 字符 |
| `top_k` | integer | 否 | 模型传入或该知识库的 `search_config.top_k` | 返回前 K 个结果（1-1000） |
| `min_score` | number | 否 | 模型传入或该知识库的 `search_config.min_score` | 最小相似度阈值（0-1） |
| `rerank` | boolean | 否 | 模型传入或该知识库的 `search_config.rerank` | 是否开启重排序 |

响应体：

| 字段 | 类型 | 说明 |
|---|---|---|
| `total` | integer | 命中结果总数（0-65535） |
| `search_result_list` | array | 命中文档列表 |

每条文档（`CoreKnowledgeBaseChatReferenceInfo`）：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `doc_id` | string | 是 | 文档 ID（1-64 字符） |
| `chunk_id` | string | 是 | 分片 ID |
| `title` | string | 是 | 文档标题 |
| `chunk_text` | string | 是 | 文本内容 |
| `score` | number | 是 | 相似度评分（ES 打分，0-10000） |
| `subtitle` | string | 否 | 文档子标题 |
| `category` | string | 否 | 文档目录（叶子节点） |
| `tags` | string[] | 否 | 文档标签列表（最多 250 个） |
| `doc_type` | string | 否 | 文档类型：`doc`（文档）或 `faq`（问答） |
| `update_date_time` | string | 否 | 更新时间 |
| `file_path` | string | 否 | 文档归档路径 |
| `repo_id` | string | 否 | 知识库标识 |
| `image_ids` | string[] | 否 | 切片中图片 ID 列表（最多 100 个） |
| `image_paths` | string[] | 否 | 切片中图片访问路径列表（最多 100 个） |

错误响应：

| HTTP 状态码 | 错误码 | 说明 |
|---|---|---|
| 400 | `AgentArts.05010001` | 请求参数错误 |
| 401 | `AgentArts.05010002` | 鉴权失败 |
| 403 | `AgentArts.05010002` | 权限不足（响应体带 IAM5 的 `coded_authorization_message`） |
| 404 | `AgentArts.05010003` | 资源不存在 |
| 500 | `AgentArts.05010005` | 服务内部错误 |

## 6. 已知限制

- **WAT 必须覆盖整个会话**：插件每次调用都用适配器下发的 WAT 换证，WAT 取自会话的第一次
  推理请求。平台已确认该 WAT 在会话期间有效；若平台改为按轮次下发 WAT，会话中途的换证会失败，
  此时需重启会话重新取得 WAT（子进程的环境变量在启动时固定，运行中的子进程拿不到新的 WAT）。
  换证被拒时，工具错误会直接指出这一点。
- 委托信息**只来自部署环境变量**：`AGENTRUN_IAM_CREDENTIAL_PROVIDER`（凭据提供方）与
  可选的 `AGENTRUN_IAM_AGENCY_SESSION`（委托会话）。平台下发的知识库清单里没有这两个字段。委托会话可选：没配时换证不带该参数。
- 凭据提供方与委托会话按**同一对**使用：会话只对它被创建的那个提供方有意义，所以两者始终成对
  出现，不会出现"一个提供方配上另一个提供方的会话"。
- 每次知识库调用多一次 identity 服务往返；如需降频，可在本能力内加一层按到期时间续用的内存缓存
  （凭据仍只存在于内存）。
- 换证与检索共用同一个时限：超时或取消时工具立即返回，不会继续发出检索请求。
- 接口只支持单个知识库 ID；一次调用只检索一个知识库。
- 检索结果不含图片内容本身：`image_ids` 与 `image_paths` 仅随结果返回，插件不做下载。
- `min_score` 由服务端在 `top_k` 截断之后应用，因此高 `top_k` 与高 `min_score` 组合的实际命中数可能少于 `top_k`。
- `score` 的取值范围在接口文档中记为 0-10000（ES 打分），而响应示例为 0.95；
  插件按原样透传并展示该值，`min_score` 的实际过滤效果以服务端返回为准。
