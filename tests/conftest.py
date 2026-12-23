"""pytest 公共夹具：全部使用离线 Mock（独立临时 WAL SQLite / 进程内向量库 / MockLLM）。"""
import atexit
import os
import shutil
import tempfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

# 离线契约显式钉死（不用 setdefault）：项目 .env 会被真实评测改为 MODEL_STRICT=true 等，
# 若不覆盖，strict 分支会在夹具内拒绝 mock 组件，全部测试无法离线运行。
# 使用进程独占临时文件 + WAL 模式，彻底避免 SQLite cache=shared 在多线程后台任务下触发 SQLITE_LOCKED。
_TEST_DB_DIR = tempfile.mkdtemp(prefix="opspilot-pytest-")
os.environ["DATABASE_URL"] = f"sqlite:///{(Path(_TEST_DB_DIR) / 'test.db').as_posix()}"
os.environ["EMBEDDING_PROVIDER"] = "mock"
os.environ["LLM_PROVIDER"] = "mock"
os.environ["MODEL_STRICT"] = "false"
os.environ["VECTOR_STORE_BACKEND"] = "memory"
os.environ["RERANK_ENABLED"] = "false"
os.environ["REDIS_URL"] = "redis://127.0.0.1:1/0"  # 不可达 → 缓存退化为进程内
os.environ["AGENT_MODE"] = "rule"
os.environ["METRICS_PROVIDER"] = "mock"
os.environ["CHECKPOINT_PATH"] = ""
os.environ["BUDGET_LEDGER_PATH"] = ""
os.environ["BUDGET_TOKEN_LIMIT"] = "0"
os.environ["BUDGET_MODEL_LIMITS"] = "{}"
os.environ["CHAT_MODEL_CANDIDATES"] = "[]"
os.environ["CHAT_MODEL_EXPIRATIONS"] = "{}"
os.environ["DRILL_ENABLED"] = "false"
os.environ["DRILL_SERVICE"] = "order-service"
os.environ["REMEDIATION_ENABLED"] = "false"
os.environ["MCP_ENABLED"] = "false"
os.environ["RETRIEVAL_SUBAGENT_ENABLED"] = "false"
os.environ["AUTH_RATE_LIMIT_PER_MINUTE"] = "10000"
os.environ["VISITOR_ENABLED"] = "true"

from app.main import app  # noqa: E402


def _cleanup_test_db() -> None:
    try:
        from app.db.base import engine

        engine.dispose()
    except Exception:
        pass
    shutil.rmtree(_TEST_DB_DIR, ignore_errors=True)


atexit.register(_cleanup_test_db)


@pytest.fixture
def enable_drill(monkeypatch):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "drill_enabled", True)


@pytest.fixture(scope="session")
def client():
    from app.services import managed_monitor, website_monitor

    async def idle_monitor(container):
        pass

    # 共享库中有刻意保留的待处理告警。仅在启动时阻止定时扫描抢占诊断名额，
    # 监控用例显式驱动真实调度逻辑，用户请求仍由真实后台队列处理。
    with pytest.MonkeyPatch.context() as startup:
        startup.setattr(managed_monitor, "run_monitor", idle_monitor)
        startup.setattr(website_monitor, "start_worker", lambda container: None)
        with TestClient(app) as c:
            startup.undo()
            yield c


@pytest.fixture(scope="session", autouse=True)
def seeded_docs(client, admin_headers):
    """为诊断链路测试灌入最小知识集（连接池 / 订单服务超时 / Kafka 积压）。"""
    docs = [
        ("ERR_5003 数据库连接池耗尽处理手册", "# 连接池耗尽处理\n\nERR_5003 表示数据库连接池耗尽。处理步骤：检查 maxPoolSize 配置，执行 KILL 清理 Sleep 连接，治理慢 SQL。"),
        ("order-service 接口超时排查 SOP", "# order-service 接口超时排查\n\n接口超时检查下游依赖熔断与连接池；ERR_6001 为下游调用超时，需配置超时与熔断。"),
        ("Kafka 消费积压处理", "# Kafka 消费积压处理\n\n消费组 Lag 持续增长时，扩容消费者实例并优化批量写库，检查毒消息重试。"),
    ]
    for title, content in docs:
        resp = client.post("/api/kb/documents", json={"title": title, "content": content, "source": "test"}, headers=admin_headers)
        assert resp.status_code == 200


def login(client: TestClient, username: str, password: str) -> dict:
    resp = client.post("/auth/login", json={"username": username, "password": password})
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def login_guest(client: TestClient) -> dict:
    response = client.post("/auth/guest")
    assert response.status_code == 200, response.text
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


def register(client: TestClient, username: str, password: str) -> dict:
    """通过服务端建号流程准备独立租户，再按正常入口登录。"""
    from scripts.init_admin import provision_account

    assert provision_account(username, password)
    return login(client, username, password)


def admin_create_user(
    client: TestClient, admin_headers: dict, username: str, password: str, role: str, tenant_id: str = "default"
) -> dict:
    """直接构造旧版同租户身份，验证已有数据在 v2 的兼容行为。"""
    return seed_tenant_admin(client, tenant_id, username, password, role=role)


def seed_tenant_admin(client: TestClient, tenant_id: str, username: str, password: str, *, role="user") -> dict:
    """测试专用，直接播种指定租户的身份。"""
    from app.auth.security import hash_password
    from app.db.base import SessionLocal
    from app.db.models import Tenant, User

    with SessionLocal() as db:
        if not db.get(Tenant, tenant_id):
            db.add(Tenant(id=tenant_id, name=f"测试租户 {tenant_id}"))
        if not db.query(User).filter(User.username == username).first():
            db.add(User(tenant_id=tenant_id, username=username, password_hash=hash_password(password), role=role))
        db.commit()
    return login(client, username, password)


@pytest.fixture(scope="session")
def admin_headers(client) -> dict:
    return seed_tenant_admin(client, "default", "admin", "admin123", role="admin")


@pytest.fixture(autouse=True)
def isolate_shared_chat_quota(admin_headers):
    from sqlalchemy import update

    from app.auth.security import decode_token
    from app.db.base import SessionLocal
    from app.db.models import ChatSession

    user_id = decode_token(admin_headers["Authorization"].removeprefix("Bearer "))["sub"]
    with SessionLocal() as db:
        db.execute(update(ChatSession).where(
            ChatSession.user_id == user_id, ChatSession.first_turn_at.is_not(None),
        ).values(first_turn_at=None))
        db.commit()


@pytest.fixture(scope="session")
def engineer_headers(client, admin_headers) -> dict:
    return admin_create_user(client, admin_headers, "engineer_e2e", "engi123456", role="engineer")


@pytest.fixture(scope="session")
def viewer_headers(client, admin_headers) -> dict:
    return admin_create_user(client, admin_headers, "viewer_e2e", "view123456", role="viewer")


def new_session(client: TestClient, headers: dict, title: str = "测试会话") -> str:
    resp = client.post("/api/sessions", json={"title": title}, headers=headers)
    assert resp.status_code == 200, resp.text
    return resp.json()["id"]
