# Pi Agent 问答工作台

工作台向用户交付可核验的制度回答和来源。多用户模式下，制度回答通过独立审核后才会写入会话。问答工具只读检索制度，无需代码修改、命令执行或 Git 推送权限。

![ZHIXING · Pi Agent 核心层架构](zhixing-architecture.png)

[查看 4K 原图](zhixing-architecture.png) · [下载可编辑 SVG](zhixing-architecture.svg)

## 请求与数据流

```mermaid
flowchart TD
  Web[用户工作台 · 对话 / 任务 / 审核] --> API[HTTP 与 SSE]
  API --> Access[认证 · 项目与角色]
  Access --> Task[任务准备 · 运行控制 · 状态]
  Task --> Context[Pi SessionManager 与原生压缩]
  Context --> Plan[意图 · 改写 · Skill 路由]
  subgraph Runtime[Cordis 装配的执行服务]
    Plan --> Agent[Pi Agent Core]
    Agent <--> Model[Pi ModelRuntime / pi-ai]
    Agent -->|只读工具| Search[search_campus_policy]
    Search --> RAG[Python / Milvus / SQL]
    RAG -->|toolResult| Agent
  end
  Agent --> Check[独立复核与引用校验]
  Check -->|失败且可重试| Plan
  Check -->|制度回答 · 多用户| Review[同项目独立审核]
  Review -->|批准| Delivery[交付会话]
  Check -->|普通聊天或本地模式| Delivery
  Task <--> Store[(SQLite 任务 / 轨迹 / 审核)]
  Review --> Store
  Store -->|已审核的查询提示| Plan
```

## 代码边界

| 入口 | 职责 |
| --- | --- |
| [application.ts](../src/application.ts) | 组装 Cordis，注入推理和检索能力。停止插件时取消在线任务并释放定时器。 |
| [pi-runtime.ts](../src/model/pi-runtime.ts) | 原生 Agent 管理消息、工具参数校验、调度、回填、继续推理、事件和中断。Pi ModelRuntime 处理模型目录、鉴权及协议。 |
| [pi-retrieval.ts](../src/retrieval/pi-retrieval.ts) | 将检索适配为 Pi AgentTool。只开放当前任务绑定的一次查询，工具不接收模型指定的路径、命令或部门。 |
| [pi-conversation.ts](../src/chat/pi-conversation.ts) | 用 Pi SessionManager 重建已交付对话，根据 Pi 的估算触发 AgentSession.compact。SQLite 可补齐未同步的消息。 |
| [chat-service.ts](../src/chat/chat-service.ts) | 创建运行记录、固定 Skill 版本、关联上轮任务、管理执行资源与交付。 |
| [run-harness.ts](../src/workflow/run-harness.ts) | 组织业务步骤和返工边界。在线、评测与策略回放共用此入口。 |
| [task-store.ts](../src/tasks/task-store.ts) | 按身份读取任务，原子更新审核结论，召回用户历史上已批准的同题查询。 |

长时记忆只在项目、用户和原始问题完全相同时提供最近一次已审核的检索提示。Pi 仍需检索当前索引并校验引用。模型无法调用审批、反馈、发布或写库接口。

## 启动与身份

本地执行 `npm ci`、配置模型和知识库后运行 `npm start`。默认只监听 127.0.0.1。未配置授权的开发模式共享一个本地身份，保留历史记录并自动交付通过复核的结果，勿暴露给其他用户。

多用户模式使用独立随机 Bearer 令牌。为每个成员和审核人分别运行一次以下本地命令，第一行是应交给该用户的令牌，第二行是用于配置的摘要。不要把输出提交到版本库。

```powershell
node -e "const c=require('node:crypto'),t=c.randomBytes(32).toString('base64url'); console.log(t); console.log(c.createHash('sha256').update(t).digest('hex'))"
```

将两个不同的摘要替换到下面的占位符中，写入不受版本控制的 `.env` 或由部署环境注入。更改授权后重启服务。

```dotenv
NODE_ENV=production
PI_ACCESS_JSON=[{"project":"campus","subject":"alice","role":"member","sha256":"<成员摘要>"},{"project":"campus","subject":"bob","role":"reviewer","sha256":"<审核人摘要>"}]
```

- 项目与用户 ID 只允许 1 至 64 个字母、数字、下划线或连字符。`local` 项目保留给历史数据。每个成员必须有同项目的另一位审核人。
- 浏览器按身份登录，令牌只存在当前页面内存中。接口请求使用 `Authorization: Bearer <token>`。身份只从服务端授权表解析。
- 成员只能访问自己的任务、对话和反馈。审核人只能查看本项目其他成员待审的问题、候选结果和检索证据。审核后保留审核人、时间和理由。二次提交不会覆盖已做出的决定。
- 生产模式缺少授权时启动失败。多用户模式下，模型判断为普通聊天并通过复核的内容会直接返回。分类仍可能出错，不能将分类模型视为强制覆盖所有业务风险的审批系统。

## 任务接口

所有 POST 使用 JSON，请求体上限 32 KiB。消息最长 4000 个字符。

| 请求 | 说明 |
| --- | --- |
| GET /api/status | 当前用户、项目、模型配置状态 |
| POST /api/chat | 提交 `{"message":"缓考需要什么材料？"}`，可带 conversationId。同步返回 200，待审返回 202 和编号。 |
| GET /api/tasks | 成员最近任务或审核队列，待审优先，最多 100 条 |
| GET /api/runs/{id} | 任务详情。待审、运行中、已驳回的草稿对成员隐藏。 |
| POST /api/runs/{id}/cancel | 提交 `{}` 请求取消本进程运行中的任务 |
| POST /api/runs/{id}/review | 提交 `{"decision":"approve","note":"已核对原文"}` 或使用 reject。理由必填，最多 1000 字符。 |
| GET /api/conversation?id=… | 恢复已交付回答和未通过时的提示 |
| POST /api/feedback | 为已交付的回答提交评分、纠错或复制事件 |

`Accept: text/event-stream` 启用 SSE。首个 task 事件包含 runId 和 conversationId，随后是 node、tool，最后是 result 或 error。流已开始时 HTTP 状态为 200，业务状态在最后事件的 status 中。断开连接会请求取消。

```mermaid
stateDiagram-v2
  [*] --> running
  running --> verified: 允许直接交付
  running --> pending_review: 复核通过且需要独立审核
  pending_review --> verified: 批准
  pending_review --> rejected: 驳回
  running --> unverified: 无法核实
  running --> error: 执行异常
  running --> cancelled: 主动停止或断线
  running --> timed_out: 超过时限
  running --> budget_exceeded: 超过调用预算
```

## 运维边界

- 默认每个进程同时执行 8 个任务，单任务 180 秒、24 次模型调用。通过 `PI_MAX_CONCURRENT`、`PI_TIMEOUT_MS`、`PI_MAX_MODEL_CALLS` 调整。按 Pi 推理轮和压缩操作计数，不等同于提供商的计费或底层 HTTP 重试次数。
- 同一会话有执行中或待审核任务时返回 409，达到并发上限返回 429。审批等待不占执行槽。运行中进程异常退出后，启动及定时清理会将超过截止时间和 5 秒宽限期的任务标为超时，不自动重放。
- 适合单实例部署。SQLite、Pi 会话目录、Milvus Lite 使用本地磁盘。备份数据库与会话目录并限制读写权限。首次启动自动增加任务列和索引。现有本地数据不分配给新项目。
- 每个实例共享校园制度索引和已发布的 Skill。项目隔离覆盖用户数据、任务与审核。不同保密范围的制度库需分别部署。离线反思和自动发布监控只采集本地工作区数据。
- 上线前需按实际环境配置 TLS、访问令牌轮换、日志与数据库保留期限、外部模型的数据使用范围。当前未接入企业 SSO 或跨实例任务调度。
