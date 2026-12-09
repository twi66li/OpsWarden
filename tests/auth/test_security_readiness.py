from base64 import urlsafe_b64encode
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from pydantic import ValidationError
from sqlalchemy import create_engine, inspect, text

from app.config import Settings, get_settings
from tests.conftest import register


def test_production_rejects_defaults():
    with pytest.raises(ValidationError):
        Settings(_env_file=None, app_env="production")
    settings = Settings(
        _env_file=None,
        app_env="production",
        jwt_secret="x" * 40,
        admin_password="",
        database_url="postgresql+psycopg://opspilot:password@postgres:5432/opspilot",
        vector_store_backend="milvus",
        llm_provider="openai",
        embedding_provider="openai",
    )
    assert settings.cors_origins == []


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("database_url", "sqlite:///./data/app.db"),
        ("vector_store_backend", "memory"),
        ("milvus_uri", "./data/milvus.db"),
        ("llm_provider", "mock"),
        ("embedding_provider", "mock"),
    ],
)
def test_production_rejects_temporary_dependencies(field, value):
    overrides = {
        "database_url": "postgresql+psycopg://opspilot:password@postgres:5432/opspilot",
        "vector_store_backend": "milvus",
        "llm_provider": "openai",
        "embedding_provider": "openai",
        field: value,
    }
    with pytest.raises(ValidationError):
        Settings(
            _env_file=None,
            app_env="production",
            jwt_secret="x" * 40,
            admin_password="long-unique-password",
            **overrides,
        )


def test_public_registration_is_unavailable(client, monkeypatch):
    monkeypatch.setenv("REGISTRATION_ENABLED", "true")
    assert "registration_enabled" not in Settings(_env_file=None).model_dump()
    assert client.get("/auth/options").json()["registration_enabled"] is False
    body = {"username": "not_allowed", "password": "pass123456"}
    assert "/auth/register" not in client.get("/openapi.json").json()["paths"]
    assert client.post("/auth/register", json=body).status_code in (404, 405)
    assert client.post("/auth/login", json=body).status_code == 401


def test_v2_master_key_and_sandbox_configuration():
    key = urlsafe_b64encode(b"x" * 32).decode()
    values = {"_env_file": None, "app_env": "development", "opspilot_master_key": key}
    settings = Settings(**values, sandbox_probe_allowlist=["target-nginx", "10.23.0.2"])
    assert key not in repr(settings)
    with pytest.raises(ValidationError, match="OPSPILOT_MASTER_KEY"):
        Settings(**{**values, "opspilot_master_key": "invalid"})
    with pytest.raises(ValidationError, match="SANDBOX_PROBE_ALLOWLIST"):
        Settings(**values, sandbox_probe_allowlist=["*.example.test"])
    with pytest.raises(ValidationError, match="开发环境"):
        Settings(**{**values, "app_env": "demo"}, sandbox_probe_allowlist=["target-nginx"])


def test_revocation_and_password_change(client):
    headers = register(client, "security_sessions", "pass123456")
    other = client.post("/auth/login", json={"username": "security_sessions", "password": "pass123456"}).json()
    assert client.post("/auth/logout", headers=headers).status_code == 200
    assert client.get("/auth/me", headers=headers).status_code == 401
    headers = {"Authorization": "Bearer " + other["access_token"]}
    assert (
        client.post(
            "/auth/password", headers=headers, json={"current_password": "wrong", "new_password": "newpass123456"}
        ).status_code
        == 400
    )
    assert (
        client.post(
            "/auth/password", headers=headers, json={"current_password": "pass123456", "new_password": "newpass123456"}
        ).status_code
        == 200
    )
    assert client.get("/auth/me", headers=headers).status_code == 401
    assert (
        client.post("/auth/login", json={"username": "security_sessions", "password": "newpass123456"}).status_code
        == 200
    )


def test_login_has_its_own_rate_limit(client, monkeypatch):
    from app.auth import router
    from app.services.cache import InMemoryCache

    cache = InMemoryCache()
    monkeypatch.setattr(router, "get_cache", lambda settings: cache)
    monkeypatch.setattr(get_settings(), "auth_rate_limit_per_minute", 1)
    assert client.post("/auth/login", json={"username": "not_exist", "password": "wrong"}).status_code == 401
    response = client.post("/auth/login", json={"username": "not_exist", "password": "wrong"})
    assert response.status_code == 429 and response.headers["Retry-After"] == "60"


def test_liveness_and_readiness_are_distinct(client, monkeypatch):
    from app.services import ingestion_service

    assert client.get("/live").status_code == 200
    assert client.get("/ready").status_code == 200
    monkeypatch.setattr(ingestion_service, "worker_ready", lambda: False)
    assert client.get("/ready").status_code == 503
    assert client.get("/live").status_code == 200


def test_migration_adopts_old_database_without_resetting_data(tmp_path):
    engine = create_engine("sqlite:///" + str(tmp_path / "legacy.db"))
    config = Config(str(Path(__file__).resolve().parents[2] / "alembic.ini"))
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE tenants (id VARCHAR(64) PRIMARY KEY, name VARCHAR(128) NOT NULL, created_at DATETIME NOT NULL)"
            )
        )
        conn.execute(text("INSERT INTO tenants VALUES ('kept', 'existing', CURRENT_TIMESTAMP)"))
        config.attributes["connection"] = conn
        command.upgrade(config, "head")
        assert conn.scalar(text("SELECT name FROM tenants WHERE id='kept'")) == "existing"
        assert "login_sessions" in inspect(conn).get_table_names()
        assert "budget_ledgers" in inspect(conn).get_table_names()
        expected_head = ScriptDirectory.from_config(config).get_current_head()
        assert conn.scalar(text("SELECT version_num FROM alembic_version")) == expected_head
        command.upgrade(config, "head")
