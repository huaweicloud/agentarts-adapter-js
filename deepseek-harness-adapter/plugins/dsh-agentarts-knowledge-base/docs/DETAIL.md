# dsh-agentarts-knowledge-base 详细说明

本页补充 [README](../README.md) 未展开的部分：数据面接口契约、配置来源优先级与已知限制。

## 数据面接口契约

插件自带数据面客户端（`src/gateway.js`），不依赖官方 SDK。

| 项目 | 值 |
| --- | --- |
| 接口路径 | `POST /v1/core/knowledge-bases/{knowledge_base_id}/search` |
| 操作 ID | `SearchCoreKnowledgeBase` |
| 鉴权 | `Authorization: Bearer <api token>` |
| Content-Type | `application/json` |

请求体：

| 字段 | 类型 | 必填 | 约束 | 默认值 |
| --- | --- | --- | --- | --- |
| `query` | string | 是 | 长度 1-2048 | — |
| `top_k` | integer | 否 | 1-1000 | 服务端默认 |
| `min_score` | number | 否 | 0-1 | 服务端默认（0） |
| `rerank` | boolean | 否 | true/false | 服务端默认（false） |

响应体：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `total` | integer | 命中结果总数（0-65535） |
| `search_result_list` | array | 命中文档列表，最多 1000 条 |

`search_result_list` 元素字段：`doc_id`、`chunk_id`、`title`、`chunk_text`、
`update_date_time`、`doc_type`、`file_path`、`category`、`tags`、`score`、
`subtitle`、`repo_id`、`image_ids`、`image_paths`。其中 `doc_id`、`chunk_id`、
`title`、`chunk_text`、`score` 是每条命中恒有的字段，工具的输出契约据此声明必填；
其余字段按命中内容可能缺省。

错误响应（`error_code` / `error_msg`）：

| HTTP 状态码 | 错误码 | 说明 |
| --- | --- | --- |
| 400 | `AgentArts.05010001` | 请求参数错误 |
| 401 | `AgentArts.05010002` | 鉴权失败 |
| 403 | `AgentArts.05010002` | 禁止访问（认证后权限不足） |
| 404 | `AgentArts.05010003` | 找不到资源 |
| 500 | `AgentArts.05010005` | 服务内部错误 |

## 配置来源优先级

`resolveConfig()` 按以下顺序取值，先命中者生效：

1. 环境变量（`DSH_KB_*`）
2. 运行时配置文件 `$DSH_HOME/plugins/dsh-agentarts-knowledge-base/config.json`（JSONC，支持 `//` 与 `/* */` 注释）
3. bundle patch 行的 `config`（`cordis.patch.yml`）
4. 内置默认值

配置文件不存在时静默跳过；存在但解析失败时按告警处理并继续使用其余来源，不阻断会话。

## 已知限制

- `DSH_KB_API_TOKEN` 在适配器部署中可由 `HUAWEICLOUD_SDK_MEMORY_API_KEY` 回退填充：
  二者是同一平台签发的凭据，但知识库接口是控制面、记忆接口是数据面，若平台侧不通用，
  显式设置 `DSH_KB_API_TOKEN` 即可覆盖该回退。
- 接口只支持单个知识库 ID；批量检索需由调用方逐个发起。
- 检索结果不含图片内容本身：`image_ids` 与 `image_paths` 仅随结果返回，插件不做下载。
- `min_score` 由服务端在 `top_k` 截断之后应用，因此高 `top_k` 与高 `min_score` 组合的实际命中数可能少于 `top_k`。
- `score` 的取值范围在接口文档中记为 0-10000（ES 打分），而响应示例为 0.95；
  插件按原样透传并展示该值，`min_score` 的实际过滤效果以服务端返回为准。
