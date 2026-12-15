# OpsWarden

OpsWarden 是面向小团队的自托管网站运维工作台。值班人员可以从一条告警追到具体业务路由，查看助手读过的探针、日志与容器状态，判断是否批准修复，再用同一路由的复测结果核对恢复情况。

[在线体验](https://47.107.106.89/) · [架构设计](docs/ARCHITECTURE.md) · [接口说明](docs/API.md) · [评测说明](docs/EVAL.md)

## 先用访客看一次排障

在登录页选择 **访客直接进入**，打开 **站点 → 纳管站点**。下表是本版本提供的三组模拟业务记录，各站点的监控图、日志、对话和工单对应同一次事件。在线实例展示其当前部署的版本。

| 站点 | 从哪里看出问题 | 处理进度 |
| --- | --- | --- |
| 山岚户外商城 | 结算 P95 达 2.41 秒，取数据库连接耗时 1.86 秒，SQL 执行 P95 仅 34 毫秒 | 缩短事务后，652 次结算的 P95 降至 286 毫秒 |
| 禾账商户服务台 | 218 行对账单排队 487 秒，实际生成用时 6 秒 | 分开大小报表队列的方案待审批，可查看依据和验收条件 |
| 栖木售后帮助中心 | 保修条款直链能打开，搜索却查不到新版文章 | 索引更新后用两个业务词和一个无关词复测，命中数为 2、3、0 |

在 **Agent 节点管理 → 主机监控** 选择山岚户外商城，在 30 分钟、1 小时、24 小时和 7 天之间切换。点击「AI 解读走势」，对照时间、样本数和峰值查看助手的分析。访客曲线由案例样本和模拟背景采样组成，三个网站使用保留的 `.example` 域名。接入真实节点后，图表按实际采样时间绘制，断采区间留空。

想看节点实际执行过什么，打开 **产品演示 → Docker 实测回放**。这段本地靶站记录保留了订单接口返回 503、人工审批、节点重启目标容器，以及两次 HTTP 200 复测的证据。回放最多覆盖两小时。切到审批前可以先评估风险，再查看当时的执行结果，回放不会向节点下发新操作。

## 接入自己的服务器后

先用普通账号登记网站，为目标服务器配置 Node Agent 和允许操作的容器，确认节点在线。配置业务探针、告警规则及站点策略后，助手可以在无人提问时启动调查。

```mermaid
flowchart LR
    A[业务探针或指标规则触发] --> B[建立告警并收集只读证据]
    B --> C{证据与站点策略支持修复?}
    C -->|待核实| D[保留证据供值班人员跟进]
    C -->|支持| E[提出审批工单]
    E -->|人工批准| F[复查目标状态与操作权限]
    F -->|状态已变化| G[原方案失效]
    F -->|校验通过| H[节点执行受控动作]
    H --> I[业务复测并记录结果]
```

- **自动排查**会按站点策略读取探针、近期变更、可用日志和容器拓扑。用户也可以在助手里指定站点、选择故障快照，或粘贴脱敏日志发起调查。
- **审批与执行**分两步。以重启容器为例，工单绑定站点、动作、目标及状态指纹。批准后系统先复查现场，再由目标节点执行配置范围内的动作。站点静默、全局只读和节点连接状态都会影响流程。
- **恢复核对**保留操作前后的观测。HTTP 故障看同一业务路径的复测，指标类告警等待原指标在后续窗口恢复。执行中断且结果不确定时，工单提示人工核对现场，避免重复执行。

---

## 核心功能

### 1. 智能维护助手（统一入口）
- **自然对话与手册检索**：普通问答中涉及个人系统或手册时，自动从用户已生效的私有手册召回片段并附带可点击「参考片段」溯源。
- **对话流内证据化诊断**：直接粘贴报错日志或点击「诊断」，服务端自动脱敏后在对话流内生成结构化诊断卡片，支持确认检查方案、逐步提交复测结果与查看问题详情。
- **流式交互与后台运行**：SSE 实时推送阶段进度、工具调用与正文增量；支持中途停止生成与断线按事件游标续传。
- **全链路自带模型（BYOK）**：在「模型设置」中可随时切换至自有 OpenAI 兼容网关，与平台模型共用同一套 Agent 工作流（检索、脱敏、复测核对与审批继续由 OpsWarden 管理），且不消耗平台 Token 额度。

### 2. 维护资料库与混合检索（RAG）
- **48 篇排障指南**由项目依据官方资料整理。每篇列出来源、适用版本、排查步骤、常见误判和恢复验收条件，覆盖单组件故障和跨组件连锁反应。
- **18 个 [LLM Wiki 主题](app/knowledge/wiki.json)** 将相关指南串联起来。例如网关返回 504 时，可以同时核对代理超时、应用连接池等待和数据库锁。主题离线整理，检索时只展开当前可见且版本有效的指南原文，引用可回查。私有手册不参与 Wiki 编译。
- **私有手册多版本管理**：支持上传 PDF / Markdown / TXT，持久化异步入库（`uploaded → parsing → chunking → indexing → ready`），支持进度查看、失败重试、文件去重、多版本切换与原文下载。
- **多形态 PDF 解析**：内置 `pypdf` 文本提取、支持配置 **MinerU 在线 API** 自动精准解析复杂版面 PDF，也支持附带离线 `content_list.json` 导入。
- **三路召回**先限定站点、个人手册和官方指南的可见范围，再用向量匹配语义、BM25 匹配关键词、Wiki 补充关联原文。通过加权 RRF 合并相同分块。没有匹配主题时沿用双路召回。
- **可选重排**在多篇官方指南问答中，向量和 BM25 各取最多 8 块，融合后取最多 15 块交给重排模型（返回 3 或 5 条时）。每篇优先取两块，数量不足再按重排顺序补齐。点开引用可以查看匹配片段及上下文。

**动手对比**　在知识库的检索页面选中官方指南，输入「备库下线后 pg_wal 撑爆磁盘，怎么确定是复制槽在留日志？」。切换「Wiki 关联召回」后重新检索，对比命中来源和排名。访客在此页面只使用关键词和可选 Wiki，不调用向量或重排模型。

### 3. 网站中心与问题管理
- **网站档案与依赖视图**：记录环境、业务分组、负责人、技术栈、组件上下游依赖关系与手动发布/配置变更时间线（自动与日志时间窗对照）。
- **只读观测与告警接入**：
  - 主动单次 HTTP 检查与定时巡检（SSRF 防护、固定已校验公网 IP、保留 SNI、禁止跳转），自动绘制 SVG 响应耗时与健康趋势图，连续异常自动建档；
  - 外部告警 Webhook 接入（兼容 Alertmanager、Uptime Kuma 与通用 JSON），自动脱敏并聚合同站点问题。
- **问题全生命周期**：状态流转、严重度与标签管理、维护时间线、同工作区交接复核、Markdown 排障报告导出与批量归档/移除。

### 4. 安全治理与受控故障演练
- **多租户认证与权限**：JWT 登录会话可撤销，普通账号各自拥有独立工作区。服务端拦截访客写操作，Nginx 按 IP 限流。
- **全链路成本与安全防护**：
  - Fail-closed Token 预算账本（支持 PostgreSQL / JSONL，按保守字节上界预留并按实际用量结算，防止死循环或异常调用打穿账单）；
  - 日志脱敏自动遮蔽密码、Token、数据库连接串、API Key 与邮箱，并提示人工核对公网 IP；
  - BYOK 模型网关严格 SSRF 校验（生产环境强制 HTTPS 并拦截私网、回环、云元数据与重定向）；后台运行仅传递加密且带 TTL 的临时配置，恢复失败时终止运行，不回退平台或租户模型。
- **可选故障演练靶场（`DRILL_ENABLED`）**：面向内置演练服务的原生 Function Calling 多工具调查（Prometheus 指标、请求日志、历史故障与知识库）、只读 MCP 工具封装、可选检索子 Agent、LangGraph `interrupt/resume` 人工审批建单与受控复位动作（执行前后自动探针验证，支持四眼原则 `STRICT_FOUR_EYES`）。

---

## 系统架构

```mermaid
flowchart TB
    UI[React 19 + TypeScript + Ant Design 6 工作台<br/>聊天助手 / 网站巡检 / 问题中心 / 资料库 / 演练与审批]
    GW[Nginx 反向代理<br/>HTTPS · SSE 无缓冲 · 按 IP 限流]
    API[FastAPI 应用层<br/>JWT 会话 · RBAC · 访客只读拦截 · BYOK 请求头解析]

    subgraph Core[Agent 编排与确定性治理内核]
        LG[LangGraph 状态图 & 后台任务队列<br/>SSE 游标续传 · 中途取消 · 中断审批]
        DET[确定性校验层<br/>日志脱敏 · 样本恢复核对 · Preflight 预检 · Token 预算账本]
        RAG[混合检索引擎<br/>向量 + BM25 + Wiki 关联召回<br/>RRF 融合、可选重排与原文回查]
        ING[异步文档入库 Worker<br/>pypdf / MinerU 在线解析 / 多版本生效切换]
    end

    subgraph Data[数据与可观测]
        PG[(PostgreSQL 16<br/>业务数据 · Checkpoint · 预算账本)]
        MV[(Milvus 2.5.10<br/>稠密向量与 BM25 索引)]
        RD[(Redis 7<br/>缓存 · 限流 · 版本指纹)]
        OB[Prometheus & 演练靶场<br/>可选开启]
    end

    UI --> GW --> API
    API --> LG
    API --> ING
    LG <--> DET
    LG <--> RAG
    ING --> PG & MV & RD
    RAG --> PG & MV & RD
    LG --> PG & OB
```

### 技术栈

| 层级 | 主要组件 |
| --- | --- |
| **前端** | React 19 · TypeScript · Ant Design 6 · React Router 7 · Vite 8 · Playwright E2E |
| **后端** | Python 3.11+ · FastAPI · SQLAlchemy 2（同步短事务会话）· Alembic · Structlog |
| **Agent 与 RAG** | LangGraph（PostgreSQL / SQLite Checkpoint）· OpenAI 兼容模型接口 · MCP · `pymilvus` · `rank-bm25` + `jieba` · DashScope Rerank · MinerU API |
| **数据与基础设施** | PostgreSQL 16 · Milvus 2.5.10（单容器 `embedEtcd`）· Redis 7 · Prometheus · Nginx · Docker Compose |

### 目录结构

```text
.
├── app/
│   ├── agent/          # LangGraph 状态图、原生工具循环、检索子图、Skill 声明与 LLM 适配
│   ├── api/            # FastAPI 路由（助手、诊断、网站、问题、知识库、演练、工单、评测）
│   ├── auth/           # JWT 服务端会话认证、RBAC 依赖、登录与访客路由
│   ├── db/             # SQLAlchemy 模型、连接池预算、Alembic 迁移配置
│   ├── knowledge/      # 48 篇排障指南、18 个 Wiki 主题与访客演示手册
│   ├── rag/            # 分块、文档解析（pypdf/MinerU）、Milvus/BM25 混合检索、重排与证据组装
│   └── services/       # 后台运行队列、BYOK 临时模型与 SSRF 校验、预算账本、巡检与脱敏核对
├── node_agent/         # 目标服务器上的 Node Agent、动作执行器与安装脚本
├── dev_sandbox/        # 本地 Docker 靶站、探针与故障验收脚本
├── frontend/           # React + TypeScript 工作台源码与 Playwright E2E 测试
├── deploy/nginx/       # 生产 HTTP / HTTPS 与 SSE 反向代理配置
├── scripts/            # 初始化管理员、数据灌入、数据库迁移、在线验收脚本
├── eval/               # 离线检索基准与评测脚本
├── integration/        # 真实基础设施栈（PG / Milvus / Redis）联调检查
└── tests/              # 后端单元测试与集成测试套件
```

---

## 快速开始

### 方式一：本机快速运行（SQLite 与 Mock 模型）

默认使用 SQLite、进程内向量库与 Mock 模型，无需配置 API Key 即可启动完整工作台：

```bash
uv sync --frozen
cp .env.example .env
mkdir -p data
uv run python -m scripts.seed

# 构建前端静态产物（需要 Node 24）
cd frontend && npm ci && npm run build && cd ..

# 启动服务
uv run uvicorn app.main:app --reload
```

启动后可以使用以下入口。

- 工作台：`http://127.0.0.1:8000`。选择「访客直接进入」；需要自己的工作区可运行 `uv run python -m scripts.init_admin operator`，按提示设置密码。
- OpenAPI 文档：`http://127.0.0.1:8000/docs`
- 开发模式前端热更新：在 `frontend/` 下执行 `npm run dev`（自动代理 API 至 `127.0.0.1:8000`）

### 方式二：Docker Compose 完整全栈（PostgreSQL 16 + Milvus + Redis）

在 `.env` 中配置 `POSTGRES_PASSWORD` 与模型参数（参考 `.env.example`），然后一键启动：

```bash
docker compose -f compose.local.yml --profile app --profile observability up -d --build
```

- 健康探针：`/live` 检查进程存活，`/ready` 检查 PostgreSQL、Milvus、Redis 与后台入库线程。
- 基础设施自检：`docker compose -f compose.local.yml exec -T api python -m integration.check_stack`。

### 方式三：生产部署

生产环境启用 `APP_ENV=production` 时会检查 JWT 密钥和依赖配置。工作台账号由部署者在服务端开通。

```bash
# 1. 在 .env 设置 OPSPILOT_IMAGE=opspilot:prod、POSTGRES_PASSWORD 和至少 32 字符的 JWT_SECRET
#    配置凭据主密钥 OPSPILOT_MASTER_KEY、HTTPS 控制台地址 MANAGED_CONSOLE_URL 和模型预算
docker build -t opspilot:prod .

# 2. 启动服务，API 容器启动时执行迁移
docker compose -f compose.demo.yml up -d --wait --wait-timeout 180

# 3. 开通普通账号，按提示设置密码
docker compose -f compose.demo.yml exec api python -m scripts.init_admin operator
```

- **反向代理与 HTTPS**：使用 [deploy/nginx/opspilot.conf](deploy/nginx/opspilot.conf) 或 [deploy/nginx/opspilot-https.conf](deploy/nginx/opspilot-https.conf) 托管前端与 API 同源流量，已内置 SSE 零缓冲（`proxy_buffering off`）、300 秒长连接超时与按 IP 限流；容器以非 root 用户（UID/GID `10001`）运行，请确保挂载的数据目录具备读写权限。
- **双副本扩展（可选）**：需显式开启 `MULTI_REPLICA_ENABLED=true` 与 `DB_REPLICA_BUDGET=2`，共享 PostgreSQL、Milvus、Redis、文档存储目录与 PostgreSQL 预算账本（任务领取采用 `FOR UPDATE SKIP LOCKED` + 心跳租约 + fencing token）。

---

## 关键环境变量说明

完整模板见 [.env.example](.env.example)，常用配置如下：

| 变量 | 说明 |
| --- | --- |
| `APP_ENV` | `development` 或 `production`（生产模式强制安全校验与公网 SSRF 拦截） |
| `DATABASE_URL` | 生产推荐 `postgresql+psycopg://...`，离线开发可用 `sqlite:///...` |
| `VECTOR_STORE_BACKEND` / `MILVUS_URI` | `milvus`（配合 `http://...`）或离线 `memory` |
| `REDIS_URL` | Redis 连接串（不可达时自动降级为进程内缓存） |
| `LLM_PROVIDER` / `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `CHAT_MODEL` | 平台默认对话模型配置（兼容 OpenAI / DashScope 等） |
| `EMBEDDING_PROVIDER` / `EMBEDDING_MODEL` / `RERANK_ENABLED` | 向量嵌入与可选重排模型配置 |
| `PDF_PARSER_MODE` / `MINERU_API_KEY` | `auto` / `pypdf` / `mineru`；配置 Key 后自动调用 MinerU 云端解析复杂 PDF |
| `BUDGET_LEDGER_BACKEND` / `BUDGET_TOKEN_LIMIT` | Token 预算账本后端（`postgres` / `jsonl`）与上限，保护平台模型账单 |
| `VISITOR_ENABLED` | 控制免密访客体验入口 |
| `DRILL_ENABLED` / `REMEDIATION_ENABLED` / `MCP_ENABLED` | 可选故障演练靶场、受控复位审批与只读 MCP 总开关 |

---

## 开发与测试

```bash
# 代码静态检查
uv run ruff check app scripts tests integration eval/investigation_eval.py

# 后端全量自动化测试（离线 Mock，零模型费用）
uv run --group migration pytest -q

# 前端类型检查与生产构建
cd frontend && npm run build && cd ..

# 离线冻结检索基线复查（零模型调用，输出 Recall@5 / MRR@5）
uv run python -m eval.offline_retrieval

# Wiki 对照实验，使用本地哈希向量、BM25 与词面重排，不消耗模型额度
uv run python -m eval.wiki_retrieval
```

### 官方指南检索实测

在 48 篇指南的 671 个分块上，用 Milvus 2.5.10、原生 BM25、`qwen3.7-text-embedding-flash`（1024 维）和 `qwen3.7-text-rerank` 比较两种方案。两组使用相同的候选规模和每篇优先两块的策略。相同输入复用了已计算的真实向量和重排分数。

| 人工标注问题 | 双路 Recall@3 | 三路 Recall@3 | 双路 Recall@5 | 三路 Recall@5 |
| --- | ---: | ---: | ---: | ---: |
| 原 36 题 | 83.33% | 88.89% | 84.72% | 94.44% |
| 另设 8 题 | 87.50% | 93.75% | 93.75% | 100% |

Recall@K 按每题前 K 个片段覆盖的标注指南比例取平均，同篇只计一次。普通问答取前三条，另设的 8 题中有 7 题引用齐了预期指南。DNS 题漏了一篇关联指南，systemd 题还召回了未被引用的 Celery 片段。小样本覆盖率不能代表实际诊断准确率。

[仓库内的评测入口](eval/wiki_retrieval.py) 包含原题中的 24 题和另设的 8 题。上面的离线命令用于比较策略，使用的模型和题集与实测不同。

### 持续集成

GitHub Actions 在 PR 和推送到 `main` 或 `master` 时运行以下作业。

- `test` 运行 Node Agent 测试、前端构建、Ruff 和 Python 自动化测试。
- `integration` 启动 PostgreSQL 16、Milvus 2.5.10 和 Redis 7，执行基础设施联调与 Playwright 浏览器测试。

---

## 使用边界说明

- **节点接入范围**：仅登记网址时可用 HTTP 探针、告警 Webhook 和手动提交的证据。主机指标、容器取证和受控修复需要在目标服务器安装并配置 [Node Agent](node_agent/)。
- **PDF 解析边界**：内置 `pypdf` 仅提取文本型 PDF，不做本地 OCR，也不保证复杂多栏与表格还原；扫描件或复杂排版手册建议启用 MinerU 在线解析或附带 `content_list.json` 导入。
- **密钥安全**：请勿将 `.env`、模型密钥、私钥或真实业务日志提交到仓库。
