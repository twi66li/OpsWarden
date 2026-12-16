"""全局配置：全部通过环境变量 / .env 覆盖，默认值支持零依赖离线运行。"""

import base64
import re
from dataclasses import asdict, dataclass
from functools import lru_cache
from typing import Literal
from urllib.parse import urlsplit

from pydantic import Field, SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


@dataclass(frozen=True)
class DbConnectionBudget:
    """PostgreSQL 连接池配额核算结果（按多副本上限 + 管理预留合并核定）。"""

    pg_max_connections: int
    replicas: int
    admin_reserved: int
    app_pool_size: int
    app_max_overflow: int
    app_pool_max: int
    checkpoint_pool_min: int
    checkpoint_pool_max: int
    per_replica_max: int
    total_app_max: int
    total_budget: int
    headroom: int
    fits: bool

    def to_dict(self) -> dict[str, int | bool]:
        return asdict(self)


def calculate_db_connection_budget(settings: "Settings | None" = None) -> DbConnectionBudget:
    """合并核算业务连接池 + LangGraph 检查点连接池 + 管理预留连接。"""
    cfg = settings or get_settings()
    pg_max = int(cfg.db_max_connections)
    replicas = int(cfg.db_replica_budget)
    admin_reserved = int(cfg.db_admin_reserved_connections)
    app_pool_size = int(cfg.db_pool_size)
    app_max_overflow = int(cfg.db_max_overflow)
    checkpoint_min = int(cfg.checkpoint_pool_min_size)
    checkpoint_max = int(cfg.checkpoint_pool_max_size)

    if pg_max < 1:
        raise ValueError("DB_MAX_CONNECTIONS 必须 >= 1")
    if replicas < 1:
        raise ValueError("DB_REPLICA_BUDGET 必须 >= 1")
    if admin_reserved < 1:
        raise ValueError("DB_ADMIN_RESERVED_CONNECTIONS 必须 >= 1")
    if app_pool_size < 1 or app_max_overflow < 0:
        raise ValueError("DB_POOL_SIZE 必须 >= 1 且 DB_MAX_OVERFLOW 必须 >= 0")
    if checkpoint_min < 1 or checkpoint_max < checkpoint_min:
        raise ValueError("CHECKPOINT_POOL_MIN_SIZE 必须 >= 1 且 CHECKPOINT_POOL_MAX_SIZE >= MIN_SIZE")
    if int(cfg.db_pool_timeout) < 1:
        raise ValueError("DB_POOL_TIMEOUT 必须 >= 1")

    app_pool_max = app_pool_size + app_max_overflow
    per_replica_max = app_pool_max + checkpoint_max
    total_app_max = per_replica_max * replicas
    total_budget = total_app_max + admin_reserved
    headroom = pg_max - total_app_max
    return DbConnectionBudget(
        pg_max_connections=pg_max,
        replicas=replicas,
        admin_reserved=admin_reserved,
        app_pool_size=app_pool_size,
        app_max_overflow=app_max_overflow,
        app_pool_max=app_pool_max,
        checkpoint_pool_min=checkpoint_min,
        checkpoint_pool_max=checkpoint_max,
        per_replica_max=per_replica_max,
        total_app_max=total_app_max,
        total_budget=total_budget,
        headroom=headroom,
        fits=total_budget <= pg_max,
    )


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env", env_file_encoding="utf-8", extra="ignore", hide_input_in_errors=True
    )

    app_name: str = "aiops-diagnosis-agent"
    app_env: Literal["development", "demo", "production"] = "development"
    visitor_enabled: bool = False
    cors_origins: list[str] = []
    auth_rate_limit_per_minute: int = 30

    # ---- 存储 ----
    database_url: str = "sqlite:///./data/app.db"
    # PostgreSQL 连接池配额（默认按 max_connections=30、双副本核算：单副本 5+3+4=12，双副本 24，管理预留 6）
    db_max_connections: int = 30
    db_replica_budget: int = 2
    multi_replica_enabled: bool = False
    runtime_role: Literal["all", "api", "worker"] = "all"
    db_admin_reserved_connections: int = 6
    db_pool_size: int = 5
    db_max_overflow: int = 3
    db_pool_timeout: int = 30
    checkpoint_pool_min_size: int = 1
    checkpoint_pool_max_size: int = 4
    kb_storage_path: str = "./data/knowledge"
    operations_backup_path: str = "./data/operations-backups"
    operations_mysql_site_id: str = ""
    operations_mysql_database: str = ""
    operations_mysql_option_file: str = ""
    operations_oss_site_id: str = ""
    operations_oss_prefix: str = ""
    operations_mcp_site_id: str = ""
    operations_mcp_url: str = ""
    operations_mcp_tool: str = ""
    pdf_parser_mode: Literal["auto", "pypdf", "mineru"] = "auto"
    mineru_api_key: SecretStr = SecretStr("")
    mineru_api_base: str = "https://mineru.net/api/v4"
    mineru_timeout_seconds: float = Field(default=180, gt=0)

    # ---- 认证 ----
    jwt_secret: str = "dev-secret-change-me"
    jwt_algorithm: str = "HS256"
    access_token_expire_minutes: int = 60
    opspilot_master_key: SecretStr = SecretStr("")
    demo_source_password: SecretStr = SecretStr("")
    sandbox_probe_allowlist: list[str] = Field(default_factory=list)
    managed_console_url: str = ""
    managed_retest_wait_seconds: int = Field(default=5, ge=5, le=15)

    # ---- 向量库 ----
    vector_store_backend: Literal["milvus", "memory"] = "milvus"
    milvus_uri: str = "http://127.0.0.1:19531"
    milvus_token: str = ""
    milvus_db_name: str = "default"
    milvus_collection: str = "opspilot_chunks"
    milvus_bm25_enabled: bool = True
    milvus_index_type: Literal["HNSW", "FLAT"] = "HNSW"
    milvus_consistency_level: Literal["Strong", "Bounded", "Session"] = "Strong"

    # 旧向量迁移的源配置
    qdrant_url: str = "http://localhost:6333"
    qdrant_collection: str = "kb_chunks"

    # ---- Embedding / LLM ----
    embedding_provider: str = "mock"  # mock | openai
    embedding_dim: int = 256
    llm_provider: str = "mock"  # mock | openai
    model_strict: bool = False  # 真实评测失败直接报错，不回退 Mock
    openai_api_key: str = ""
    openai_base_url: str = "https://api.openai.com/v1"
    chat_api_key: SecretStr = SecretStr("")
    chat_base_url: str = ""
    chat_model: str = "qwen3.8-max"
    chat_model_candidates: list[str] = []
    chat_model_expirations: dict[str, str] = {}
    embedding_model: str = "text-embedding-3-small"

    # ---- 检索 ----
    retrieval_mode: str = "hybrid"  # dense | bm25 | hybrid
    dense_top_k: int = 5
    bm25_top_k: int = 5
    top_k: int = 5
    rrf_k: int = 60
    # 送入模型与裁判的证据摘录上界（字符）。截断在行边界处收口，绝不把一行日志从中间切断；
    # 评测记录与裁判看到的就是生成器实际收到的摘录。历史批次（night20261031）为硬 [:500] 截断。
    evidence_excerpt_chars: int = 500
    # 行范围完整摘录的防御上限（字符）：BGL 35 行窗口 ≈5,300 字符、最大 61 行窗口 ≈9,200 字符，
    # 完整计数类问题必须整窗可见；超限整行截断并在 range_assembly 报告 targets_dropped_by_budget。
    evidence_range_chars: int = 12000
    rerank_enabled: bool = False
    rerank_provider: str = "heuristic"  # heuristic | cross_encoder | dashscope
    rerank_model: str = "cross-encoder/ms-marco-MiniLM-L-6-v2"

    # ---- Redis ----
    redis_url: str = "redis://localhost:6379/0"
    rate_limit_per_minute: int = 60
    retrieval_cache_ttl: int = 120

    # ---- 测试服务监控 ----
    metrics_provider: str = "mock"  # 离线测试显式 Mock；Compose 使用 prometheus
    prometheus_url: str = "http://localhost:19090"
    prometheus_timeout_seconds: float = 3.0

    checkpoint_path: str = ""  # 离线测试为空；单进程 Compose 使用持久卷中的 SQLite 文件
    agent_mode: str = "rule"  # rule | native；离线测试保留规则链
    tool_timeout_seconds: float = 8.0
    max_tool_calls: int = 5
    max_concurrent_runs: int = 1
    logs_url: str = "http://localhost:18081"
    drill_enabled: bool = False
    drill_service: str = Field(default="order-service", max_length=64, pattern=r"^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-service$")
    remediation_enabled: bool = False
    strict_four_eyes: bool = False  # 生产/企业可开启：禁止同一账号自提自批工单或演练修复
    mcp_enabled: bool = False
    retrieval_subagent_enabled: bool = False
    retrieval_subagent_timeout_seconds: float = 120.0

    # ---- Langfuse ----
    langfuse_public_key: str = ""
    langfuse_secret_key: str = ""
    langfuse_host: str = "https://cloud.langfuse.com"

    # ---- 预算门控（真实模型调用统一入口；路径留空=不启用，仅离线 Mock 使用）----
    budget_ledger_backend: Literal["auto", "jsonl", "db"] = "auto"  # auto: PG 走 db，其余按 path 走 jsonl
    budget_ledger_scope: str = "default"
    budget_ledger_path: str = ""
    budget_token_limit: int = 0
    budget_model_limits: dict[str, int] = {}  # 按 budget.json p1 列的分模型授权；未授权模型一律拒绝

    # ---- 后台任务租约队列 ----
    task_lease_seconds: float = 30.0
    task_heartbeat_interval_seconds: float = 10.0
    task_poll_interval_seconds: float = 0.5

    @property
    def drill_remediation_enabled(self) -> bool:
        return self.drill_enabled and self.remediation_enabled

    @property
    def drill_mcp_enabled(self) -> bool:
        return self.drill_enabled and self.mcp_enabled

    @property
    def chat_api_credentials(self) -> tuple[str, str]:
        if api_key := self.chat_api_key.get_secret_value():
            return api_key, self.chat_base_url
        return self.openai_api_key, self.openai_base_url

    @property
    def needs_wss_relay(self) -> bool:
        return self.multi_replica_enabled or self.runtime_role != "all"

    @model_validator(mode="after")
    def validate_connection_budget(self):
        budget = calculate_db_connection_budget(self)
        if self.multi_replica_enabled or (self.app_env == "production" and self.runtime_role != "all"):
            if not self.database_url.startswith("postgresql") or self.vector_store_backend != "milvus":
                raise ValueError("多副本需要共享 PostgreSQL 和 Milvus")
            if budget.app_pool_max < 2:
                raise ValueError("多副本每个业务连接池需至少两条连接")
            if budget.replicas < 2 or self.budget_ledger_backend == "jsonl":
                raise ValueError("多副本需要至少两份连接配额和 PostgreSQL 预算账本")
        if not budget.fits:
            raise ValueError(
                f"PostgreSQL 连接池总配额超限：单副本上限 {budget.per_replica_max} "
                f"(业务 {budget.app_pool_size}+{budget.app_max_overflow} + 检查点 {budget.checkpoint_pool_max}) "
                f"× {budget.replicas} 副本 + 管理预留 {budget.admin_reserved} = {budget.total_budget} "
                f"> max_connections={budget.pg_max_connections}"
            )
        return self

    @model_validator(mode="after")
    def production_security(self):
        if bool(self.chat_api_key.get_secret_value()) != bool(self.chat_base_url):
            raise ValueError("CHAT_API_KEY 与 CHAT_BASE_URL 需要同时配置")
        if self.app_env == "production":
            if self.jwt_secret == "dev-secret-change-me" or len(self.jwt_secret) < 32:
                raise ValueError("生产环境 JWT_SECRET 必须使用至少32字符的独立随机密钥")
            if "*" in self.cors_origins:
                raise ValueError("生产环境 CORS_ORIGINS 必须指定明确来源")
            if self.database_url.startswith("sqlite"):
                raise ValueError("生产环境 DATABASE_URL 必须使用持久化数据库")
            if self.vector_store_backend != "milvus" or not self.milvus_uri.startswith(("http://", "https://")):
                raise ValueError("生产环境需要 Milvus 服务，请配置 VECTOR_STORE_BACKEND=milvus 和 MILVUS_URI")
            if self.llm_provider == "mock" or self.embedding_provider == "mock":
                raise ValueError("生产环境 LLM_PROVIDER 和 EMBEDDING_PROVIDER 不能使用 mock")
        return self

    @model_validator(mode="after")
    def validate_v2_config(self):
        key = self.opspilot_master_key.get_secret_value()
        console = self.managed_console_url.rstrip("/")
        if console or (self.app_env == "production" and key):
            origin = urlsplit(console)
            schemes = ("https",) if self.app_env == "production" else ("http", "https")
            if (origin.scheme not in schemes or not origin.hostname or origin.username or origin.password
                    or origin.path or origin.query or origin.fragment):
                raise ValueError("MANAGED_CONSOLE_URL 必须为有效的控制台地址，生产环境仅支持 HTTPS")
        if key:
            try:
                if len(base64.b64decode(key, altchars=b"-_", validate=True)) != 32:
                    raise ValueError
            except ValueError:
                raise ValueError("OPSPILOT_MASTER_KEY 必须为 32 字节密钥的 Base64 编码") from None
        if self.sandbox_probe_allowlist:
            if self.app_env != "development":
                raise ValueError("SANDBOX_PROBE_ALLOWLIST 仅可在开发环境配置")
            if any(not re.fullmatch(r"[a-z0-9]+(?:[.-][a-z0-9]+)*", host) for host in self.sandbox_probe_allowlist):
                raise ValueError("SANDBOX_PROBE_ALLOWLIST 仅接受明确的主机名或 IPv4 地址")
        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()
