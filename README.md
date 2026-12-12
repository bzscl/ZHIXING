# Pi Chat

基于 Pi Agent Core 的高校制度问答工作台。Cordis 装配模型、检索和任务服务，Python RAG 提供制度证据，SQLite 保存任务、审核、反馈和 Skill 发布记录。需要 Node.js 24 或更新版本。

[架构、权限配置与任务接口](docs/architecture.md) · [Pi 执行入口](src/model/pi-runtime.ts) · [工作流](src/workflow/run-harness.ts)

[![ZHIXING 高校制度问答工作台的 Pi Agent 核心层架构](docs/zhixing-architecture.png)](docs/zhixing-architecture.png)

[4K 高清图](docs/zhixing-architecture.png) · [可编辑 SVG](docs/zhixing-architecture.svg)

默认仅供本地单用户开发。设置 `PI_ACCESS_JSON` 后，成员按项目提交任务，审核人核对制度原文并决定是否交付。生产模式要求显式配置授权。

## 启动

在本目录运行以下 PowerShell 命令。

```powershell
npm ci
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

编辑 `.env`，填入 `DEEPSEEK_API_KEY`。默认模型是 `deepseek-flash`，可用 `PI_MODEL` 覆盖。已有本地配置时直接启动。

```powershell
npm start
```

浏览器打开 [http://127.0.0.1:3000](http://127.0.0.1:3000)。开发时可用 `npm run dev` 监听后端文件变化。

## 项目结构

| 目录或文件 | 职责 |
|---|---|
| `public/` | 浏览器聊天界面、反馈交互和轨迹展示 |
| `src/application.ts` | Cordis 插件注册、依赖注入与释放 |
| `src/identity/`、`src/tasks/` | 访问令牌、项目身份、审核与可见性、已审核的检索提示 |
| `src/execution/` | 并发限制、时限、取消与模型调用预算 |
| `src/server.ts`、`src/http/` | 组装服务、监听端口、HTTP 路由和请求校验 |
| `src/chat/` | 读取历史、选择本轮 Skill、执行问答并保存结果 |
| `src/workflow/` | 主链路、失败重跑、节点实现和 Trace 类型 |
| `src/model/`、`src/retrieval/` | Pi 模型适配、输出解析、Python 检索适配和证据类型 |
| `src/skills/`、`skills/campus-policy/` | 前者校验、加载并执行策略，后者保存各版本 JSON |
| `src/feedback/`、`src/evolution/` | 前者保存问答和反馈，后者负责归因、回放、发布和回滚 |
| `src/config/`、`src/storage/` | 项目路径、工作流版本指纹和 SQLite 连接与事务 |
| `rag/` | `service.py` 提供命令行，`indexing.py` 负责入库，`retrieval.py` 负责检索，`storage.py` 管理表和向量集合 |
| `evals/`、`tests/` | 前者包含 RAGAS 评测和冻结基线，后者用可控输入做离线回归 |
| `scripts/` | 学校制度文档采集脚本 |

TypeScript 和浏览器 JavaScript 文件使用小写字母和连字符，Python 文件使用小写字母和下划线，回归测试使用 `*.test.ts`。在项目根目录运行 `npm.cmd test` 可验证本地行为。

## 问答编排

1. `Intent` 和 `Rewrite` 结合 Pi 会话上下文与当前 Skill 确认问题和检索范围。
2. 制度问题由同一个 `Agent` 完成 `Retrieval → Answer`。Pi 校验并调用只读工具 `search_campus_policy`，将证据作为工具消息交回模型，再生成含证据 ID 的候选回答。普通聊天不注册工具。
3. `Verify` 使用独立上下文复核。应用校验引用是否存在、数量是否足够。未通过时由 `Diagnose` 选择从意图、查询或回答开始返工，最多三次。知识缺口直接结束，生成错误复用本次证据。
4. 多用户模式下，通过复核的制度回答进入审核队列。成员只能在批准后读取答案。对话进度通过 SSE 推送，网页可取消运行、查看任务和反馈。

运行 `npm.cmd run typecheck` 做严格类型检查，运行 `npm.cmd test` 做离线回归。测试使用模拟模型接口，无须真实密钥。

## RAG 知识库

参考 `D:/deepsearch-agents-main/app/knowledge`。解析器和切片器直接复用该项目的实现。Python 入库将内容向量写入 Milvus，并通过 SQLAlchemy 保存正文、章节和页码。在线检索用查询向量过滤部门、召回片段，再按 ID 回查证据供 Pi 生成和复核。

### 安装与入库

```powershell
uv venv --python 3.10 .venv
uv pip install --python .venv/Scripts/python.exe -r rag/requirements.txt
.\.venv\Scripts\python.exe -m rag.service ingest
npm.cmd start
```

文档按部门放在 `rag/documents/academic`、`finance`、`student` 或 `graduate`，支持 Markdown、TXT、可提取文本的 PDF 和 DOCX。目录中附带了几份虚构制度供学习。增删或修改文档后，先停掉聊天服务，再重新运行入库命令；成功后会切换到新版本的索引。可用 `ingest --documents D:\your-docs` 指定另一个包含部门子目录的文档根目录。

默认使用本地 Milvus Lite、SQLite 元数据和 multilingual-e5-small 的 INT8 ONNX 版本。首次入库会下载模型，数据与缓存保存在 `rag/.local`。可通过以下环境变量接入已有服务，切换后重新入库。

| 环境变量 | 用途 |
|---|---|
| `RAG_MILVUS_URI` | 独立 Milvus 地址，例如 `http://127.0.0.1:19530` |
| `RAG_MILVUS_TOKEN` | 独立 Milvus 认证信息 |
| `RAG_DATABASE_URL` | SQLAlchemy 连接地址，例如 `postgresql+psycopg://user:password@localhost:5432/harness` |
| `RAG_EMBEDDING_BASE_URL` | 参考项目的 E5 TEI 服务，例如 `http://127.0.0.1:8180` |
| `RAG_DATA_DIR` | 本地索引、元数据和模型缓存目录 |

可用「我怎么申请缓考？」验证文档引用，用「学校图书馆周末几点闭馆？」观察证据不足的归因。在页面的 Harness 轨迹中，Retrieval 会显示召回分数、文档路径和章节。

## 问答与反馈记录

每次问答分配一个 `runId`，数据默认保存在 `.local/observe.sqlite`。页面在每条回复下提供点赞、点踩、复制和纠错操作。选中同一条助手回复手动复制也会记录复制事件。当前会话的下一条消息自动关联上一条回复，记录为追问信号。每次 Verify 都记录，包括重跑前的失败。对同一回答连续点同一种评分只记一次，切换评分时保留变更历史。

- `runs` 保存原问题、上下文、回复、模型、工作流版本、运行状态和父问答 ID。
- `run_steps` 保存每次执行的节点输出和耗时，包含实际召回的证据、索引版本及失败归因。
- `feedback_events` 保存六类事件及时间。复制事件记录操作来源。
- `GET /api/runs/<runId>` 返回当前身份可见的单次问答记录。本地模式包含完整轨迹和事件。展开网页执行轨迹后可用「查看本轮记录」打开。

对话和反馈会在聊天服务重启后保留。网页历史来自 SQLite；模型上下文由 Pi SessionManager 从 `.local/pi-sessions` 的会话文件恢复，已有对话会在首次继续提问时从 SQLite 补进会话。历史估算超过 6000 token 时，Pi 尝试将旧消息压缩成摘要，默认保留约 3000 token 的最近历史。可用 `PI_SESSION_DIR` 和 `PI_HISTORY_COMPACT_TOKENS` 调整。可以通过 `OBSERVE_DB_PATH` 指定其他 SQLite 文件。下一轮同一会话消息属于追问信号，是否存在质量问题需结合内容判断。

## 可执行 Skill Workflow

`skills/campus-policy/` 有两版制度问答策略。默认用 `v2`，它在教务问题里把「推迟考试」「考试延期」等表达补充为「缓考申请」「缓考证明」。`v1` 使用相同的模板和复核要求，查询扩展规则为空。

- `rewrite.expansions` 由 Rewrite 节点执行，轨迹记录原查询、最终查询和实际应用的规则。
- `retrieval.topK` 传给 Milvus 的检索限额，实际返回数量取决于索引中的候选片段。
- `answer.sections` 指导 Pi 按相关且有证据的栏目组织答案。
- `verify.criteria` 给 Pi 复核标准，`verify.minimumCitations` 由代码硬校验不同且有效的引用数。

每轮问答和其重跑使用同一份 Skill。展开 Harness 轨迹可以看到版本，本地模式下单轮记录包含完整配置快照。功能上线前的历史记录仍可查看，Skill 快照显示为空。

要用基线版，在 PowerShell 设置 `$env:PI_SKILL_VERSION = 'v1'` 后启动服务。代码里也可把 `{ skill: loadSkillWorkflow('v1') }` 传给 `runHarness()` 指定版本，供后续回放比较。

## RAGAS 离线评测

`evals/datasets/scau-policy-100.jsonl` 收录华南农业大学制度问答 100 条。教务、学工、财务和研究生院各 25 条，包含事实查询、办理流程、条件判断、情景题和跨文档题。每条样本保留问题、参考答案、参考原文、学校来源链接、PDF 实际页码或 Markdown 行号，以及源文件 SHA-256。

先按上面的步骤安装 RAG 环境并在 `.env` 配置 DeepSeek，然后在项目根目录运行。

```powershell
uv venv --python 3.10 .venv-eval
uv pip install --python .venv-eval/Scripts/python.exe -r evals/requirements.txt
.\.venv-eval\Scripts\python.exe -m evals.run --skill v2
```

首次运行根据 `rag/corpus/scau/sources.json` 构建独立的评测索引。当前纳入 35 份可提取文本的制度材料，排除 4 份待 OCR 的扫描件、1 份待转换的旧格式 DOC 和 1 份已被后续学籍规定替代的 2010 年版本。索引保存在 `rag/.local/scau-eval`。整个流程直接调用 Harness，无须启动网页或占用 3000 端口。

- 默认跑全部 100 条。可用 `--id academic-04 --id graduate-06` 指定样本、`--limit 4` 取前四条，或用 `--skill v1` 对比旧版 Skill。请依次运行不同版本，Milvus Lite 的索引由一个检索进程独占打开。
- `--replay-only` 仅收集问答 Trace。针对已保存的 Trace，可用 `.\.venv-eval\Scripts\python.exe -m evals.evaluate <trace.jsonl 的路径>` 单独评分。评分请求出现错误时，在同一条评分命令后追加 --retry-errors 重算失败项。需要重建快照时用 `--reindex`。
- 默认用项目中的 DeepSeek 模型评分。可设置 `RAGAS_JUDGE_MODEL` 指定评审模型。自定义 OpenAI 兼容地址时，同时配置 `RAGAS_JUDGE_BASE_URL` 和 `RAGAS_JUDGE_API_KEY`。

每条题以独立会话重新执行真实链路。参考答案只在评分时读取。系统根据最后一次实际提供给 Answer 的证据，按检索顺序计算有参考答案的 Context Recall、Context Precision 和 Faithfulness。Faithfulness 评估通过 Verify 的制度回答是否由证据支撑，答案是否完整要结合参考答案人工复核。无检索证据的可回答样本，前两项按 0 计。执行异常、评审请求失败、未获采纳答案等情形下，无法计算的指标保留为空，并在汇总中单列有效分母和错误数。

每次运行输出到 `.local/evals/<运行目录>/`。

| 文件 | 内容 |
|---|---|
| `summary.json` | 指标均值、有效分母、执行异常、复核通过数及坏例分类计数 |
| `scores.jsonl` | 逐题指标、部门路由、实际答案、参考答案和来源命中情况 |
| `bad-cases.jsonl` | 标记为意图问题、检索遗漏、检索排序噪声、生成问题、复核失败或运行与评分异常的样本 |
| `trace.jsonl` | Pi 各节点、每次重跑、实际证据全文和复核结果 |
| `configuration.json` | 数据集、语料清单、索引构建、Skill 的哈希和工作流版本指纹 |

坏例阈值默认 0.8，同一题可以有多个标签。低 Recall 优先核查证据覆盖，低 Precision 核查相关片段排序，低 Faithfulness 检查回答中缺少依据的事实及其引用。源文件是否命中提供定位线索，制度原文也可能被收录在另一份手册中。

## 反馈自进化

冻结基线保存在 `evals/baselines/2026-12-01-v2/`。该目录保留 100 条数据、原始 Trace、逐题得分、坏例、运行配置和 Skill 快照。Context Recall 为 0.8800，Context Precision 为 0.7375，Faithfulness 为 0.8912。前两项各有 100 个有效分数，Faithfulness 有 97 个。后续用 `compare` 查看同题配对差值和有效样本数。

| 阶段 | 执行内容 |
|---|---|
| Execute | 线上问答从生效版本读取 Skill 快照，整轮问答和复核重跑使用同一个版本。 |
| Observe | SQLite 记录点赞、点踩、纠错、追问、复制、每次 Verify 结果和 Trace。 |
| Reflect | 从新出现的负向信号和追问中取样，结合 Trace 归因为 `retrieval`、`intent`、`generation` 或 `knowledge-gap`。正常追问可以归为空。 |
| Adapt | 回放反馈原问和两条同模型、同索引的历史通过问答。候选在每题上连续两次通过 Verify 且在反馈原问上实际生效后，着手同题评测。 |
| Deploy | 比较当前父版本和候选的 100 题 RAGAS 原始结果。门槛通过后切换生效版本并记录发布事件。下一轮问答读取新版本。 |

候选是受限配置。Skill 在 Rewrite 为匹配词补充检索词，Hook 在 Intent 后把匹配事项改路由到正确部门，Rule 为匹配事项附加预设的答案约束。`knowledge-gap` 保留补充资料的人工复核线索。配置候选只使用真实问答反馈和 Trace 生成，冻结评测题用于比较。

在 `D:\pi-harness` 执行。

```powershell
npm.cmd run evolve -- cycle
```

`cycle` 先比较已发布版本的线上表现，再消费尚未处理的反馈，选择一个待评测候选。候选首次评测会让父版本和候选各回放完整 100 题。门槛要求执行和评分无异常，Verify 通过数不下降，Context Recall 和 Context Precision 各有 100 对，Faithfulness 至少有 80 对。任何配对均分降幅不得超过 0.02，至少一项提升 0.01，才可以发布。

```powershell
npm.cmd run evolve -- status
npm.cmd run evolve -- reflect --limit 10
npm.cmd run evolve -- show <候选ID>
npm.cmd run evolve -- adapt <候选ID>
npm.cmd run evolve -- deploy <候选ID>
npm.cmd run evolve -- monitor --rollback
npm.cmd run evolve -- rollback
npm.cmd run evolve -- compare <评测结果目录>
npm.cmd test
```

`status` 显示候选、归因、当前版本和发布历史。`adapt` 输出历史重放、与父版本的比较、与冻结基线的比较及门槛结果，存放在 `.local/evolution/` 对应候选的运行目录。候选原问或对照不足时会保存未通过理由，收集更多历史记录后可重新执行 `adapt`。发布和回滚状态留在 `.local/evolution.sqlite`。

`monitor` 比较发布前后同模型、同工作流、同索引的线上制度问答，每边至少 20 条，最多取最近 50 条。Verify 通过率下降至少 10 个百分点、点踩或纠错率上升至少 15 个百分点、执行错误率上升至少 10 个百分点，或 P95 超过原来的 1.5 倍且增加至少 1 秒，都会标记退化。`cycle` 和 `monitor --rollback` 检测到退化后恢复父版本。运行 `monitor` 可单独查看指标。

离线回放和检查命令直接调用 Harness。采集真实互动时使用现有网页聊天服务。
