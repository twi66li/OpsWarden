"""用户自带模型（BYOK）运行注入与 SSRF 校验；凭据绝不落库、不进日志。"""

from __future__ import annotations

import asyncio
import base64
import ipaddress
import json
import os
import time
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

import httpcore
import httpx
from cryptography.exceptions import InvalidTag
from fastapi import HTTPException, Request

from app.services.credentials import _master
from app.services.http_probe import _resolve_host

HEADER_ENDPOINT = "X-OpsPilot-Model-Endpoint"
HEADER_MODEL = "X-OpsPilot-Model-Id"
HEADER_KEY = "X-OpsPilot-Model-Key"
_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}
_RUN_TTL_SECONDS = 86400

_active_custom_llm: ContextVar[Any | None] = ContextVar("opspilot_custom_llm", default=None)


@dataclass(frozen=True)
class CustomModelConfig:
    endpoint: str
    model: str
    api_key: str = field(default="", repr=False)
    fallback: CustomModelConfig | None = field(default=None, repr=False)
    require_public_ip: bool = False


def resolve_public_ip(host: str, port: int) -> str:
    """建连前复检目标地址，返回确定性公网 IP 以消除 DNS Rebinding（TOCTOU）窗口。"""
    clean = (host or "").strip().strip("[]").lower()
    try:
        literal = ipaddress.ip_address(clean)
    except ValueError:
        literal = None
    if literal is not None:
        if not literal.is_global or literal.is_multicast:
            raise httpcore.ConnectError("模型网关目标非公网地址，已拒绝连接")
        return str(literal)
    try:
        ascii_host = clean.encode("idna").decode("ascii")
        addresses = _resolve_host(ascii_host, port)
    except (UnicodeError, ValueError, OSError) as exc:
        raise httpcore.ConnectError("模型网关域名解析失败，已拒绝连接") from exc
    if not addresses or any(
        not ipaddress.ip_address(ip).is_global or ipaddress.ip_address(ip).is_multicast
        for ip in addresses
    ):
        raise httpcore.ConnectError("模型网关域名解析到非公网地址，已拒绝连接")
    return sorted(addresses)[0]


class _PublicOnlySyncBackend(httpcore.SyncBackend):
    def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        ip = resolve_public_ip(host, port)
        return super().connect_tcp(
            ip, port, timeout=timeout, local_address=local_address, socket_options=socket_options
        )


class _PublicOnlyAsyncBackend(httpcore.AnyIOBackend):
    async def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        ip = await asyncio.to_thread(resolve_public_ip, host, port)
        return await super().connect_tcp(
            ip, port, timeout=timeout, local_address=local_address, socket_options=socket_options
        )


def make_byok_http_client(timeout: float, trust_env: bool, *, require_public_ip: bool = False) -> httpx.Client:
    client = httpx.Client(follow_redirects=False, timeout=timeout, trust_env=trust_env)
    if require_public_ip and hasattr(client._transport, "_pool"):
        client._transport._pool._network_backend = _PublicOnlySyncBackend()
    return client


def make_byok_async_http_client(
    timeout: float, trust_env: bool, *, require_public_ip: bool = False
) -> httpx.AsyncClient:
    client = httpx.AsyncClient(follow_redirects=False, timeout=timeout, trust_env=trust_env)
    if require_public_ip and hasattr(client._transport, "_pool"):
        client._transport._pool._network_backend = _PublicOnlyAsyncBackend()
    return client


def _is_loopback_host(host: str) -> bool:
    if host in _LOOPBACK_HOSTS:
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def validate_custom_model_endpoint(endpoint: str, *, allow_loopback: bool = False) -> str:
    raw = (endpoint or "").strip()
    parsed = urlsplit(raw)
    if (
        not raw
        or parsed.scheme not in ("http", "https")
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("请输入不含账号密码、查询参数或锚点的模型网关地址")

    host = parsed.hostname.lower().strip("[]")
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError as exc:
        raise ValueError("模型网关端口无效") from exc
    if not (1 <= port <= 65535):
        raise ValueError("模型网关端口无效")

    is_loopback = _is_loopback_host(host)
    if parsed.scheme == "http":
        if not (allow_loopback and is_loopback):
            raise ValueError("模型网关必须使用 HTTPS 地址")
    elif is_loopback and not allow_loopback:
        raise ValueError("生产环境禁止将模型网关指向本机回环地址")

    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None

    if literal is not None:
        if not is_loopback and (not literal.is_global or literal.is_multicast):
            raise ValueError("禁止将模型网关指向内网、链路本地或保留地址")
    elif not is_loopback:
        try:
            ascii_host = host.encode("idna").decode("ascii")
        except UnicodeError as exc:
            raise ValueError("模型网关域名格式无效") from exc
        if not allow_loopback:
            try:
                addresses = _resolve_host(ascii_host, port)
            except ValueError:
                raise
            except OSError as exc:
                raise ValueError("模型网关域名无法解析，请检查 Base URL") from exc
            if not addresses or any(
                not ipaddress.ip_address(ip).is_global or ipaddress.ip_address(ip).is_multicast
                for ip in addresses
            ):
                raise ValueError("模型网关域名解析到非公网地址，已拒绝连接")

    return raw.rstrip("/")


def parse_custom_model_headers(request: Request, *, allow_loopback: bool) -> CustomModelConfig | None:
    endpoint = (request.headers.get(HEADER_ENDPOINT) or "").strip()
    model = (request.headers.get(HEADER_MODEL) or "").strip()
    api_key = (request.headers.get(HEADER_KEY) or "").strip()
    if not endpoint and not model and not api_key:
        return None
    if not endpoint or not model:
        raise HTTPException(400, "自带模型配置不完整，请填写 Base URL 与模型 ID")
    if len(endpoint) > 512 or len(model) > 128 or len(api_key) > 512:
        raise HTTPException(400, "自带模型配置字段超出长度限制")
    try:
        normalized = validate_custom_model_endpoint(endpoint, allow_loopback=allow_loopback)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    host = (urlsplit(normalized).hostname or "").lower().strip("[]")
    if not api_key and not (allow_loopback and _is_loopback_host(host)):
        raise HTTPException(400, "非本机模型网关需要填写 API Key")
    return CustomModelConfig(
        endpoint=normalized, model=model, api_key=api_key, require_public_ip=not allow_loopback
    )


def build_custom_llm(config: CustomModelConfig):
    from app.agent.llm import OpenAIChatLLM

    llm = OpenAIChatLLM(
        api_key=config.api_key or "sk-local-custom-model",
        base_url=config.endpoint,
        model=config.model,
        strict=True,
        skip_budget=True,
        allow_model_switch=False,
        follow_redirects=False,
        require_public_ip=config.require_public_ip,
    )
    if config.fallback:
        llm._api = FallbackAPI(llm._api, build_custom_llm(config.fallback)._api)
    return llm


class FallbackAPI:
    def __init__(self, primary, fallback):
        self.primary = primary
        self.fallback = fallback
        self.active = primary

    def _call(self, name, *args, **kwargs):
        from app.services.model_api import _is_provider_transient
        from app.services.run_service import emit

        try:
            return getattr(self.active, name)(*args, **kwargs)
        except Exception as exc:
            if self.active is self.fallback or not _is_provider_transient(exc):
                raise
            self.active = self.fallback
            emit("model_switch", {"from": self.primary.model, "to": self.fallback.model,
                                  "cause": type(exc).__name__})
            return getattr(self.fallback, name)(*args, **kwargs)

    def chat(self, *args, **kwargs):
        return self._call("chat", *args, **kwargs)

    def tool_turn(self, *args, **kwargs):
        return self._call("tool_turn", *args, **kwargs)


MODEL_SCOPES = {"primary": "", "fallback": "fallback", "fast": "fast"}


def load_tenant_model(db, tenant_id: str, role="primary", *, include_fallback=True) -> CustomModelConfig | None:
    from app.config import get_settings
    from app.services.credentials import LLM_CREDENTIAL, read_credential

    settings = read_credential(db, tenant_id, LLM_CREDENTIAL, MODEL_SCOPES[role])
    if settings is None:
        return None
    allow_loopback = get_settings().app_env == "development"
    try:
        endpoint = validate_custom_model_endpoint(settings["endpoint"], allow_loopback=allow_loopback)
    except (ValueError, OSError):
        raise HTTPException(503, "租户模型网关暂不可用") from None
    fallback = None
    if role == "primary" and include_fallback:
        try:
            fallback = load_tenant_model(db, tenant_id, "fallback")
        except HTTPException as exc:
            if exc.status_code != 503:
                raise
    return CustomModelConfig(
        endpoint, settings["model"], settings["api_key"], fallback, require_public_ip=not allow_loopback
    )


def self_check(config):
    from app.services.model_api import ChatAPI

    api = ChatAPI(config.api_key, config.endpoint, config.model, skip_budget=True,
                  allow_model_switch=False, follow_redirects=False,
                  require_public_ip=config.require_public_ip, timeout=12)
    tool = {"type": "function", "function": {"name": "opspilot_check", "description": "Connection test",
                                            "parameters": {"type": "object", "properties": {}}}}
    started = time.perf_counter()
    try:
        reply = api.tool_turn([{"role": "user", "content": "Call opspilot_check once with empty arguments."}],
                              [tool], output_cap=64, stream=True)
        supported = any(call.get("function", {}).get("name") == "opspilot_check"
                        for call in reply.get("tool_calls", []))
        return {"connected": True, "tool_calling": supported,
                "latency_ms": round((time.perf_counter() - started) * 1000)}
    except Exception as exc:
        return {"connected": False, "tool_calling": False,
                "latency_ms": round((time.perf_counter() - started) * 1000), "error": type(exc).__name__}
    finally:
        api.client.close()


@contextmanager
def custom_llm_context(config: CustomModelConfig | None):
    if config is None:
        yield
        return
    token = _active_custom_llm.set(build_custom_llm(config))
    try:
        yield
    finally:
        _active_custom_llm.reset(token)


def active_llm(container):
    return _active_custom_llm.get() or getattr(container, "llm", None)


def has_custom_llm() -> bool:
    return _active_custom_llm.get() is not None


def _run_cache_key(run_id: str) -> str:
    return f"byok:run:{run_id}"


def bind_run_custom_model(container, run_id: str, config: CustomModelConfig | None) -> None:
    if config is None:
        return
    nonce = os.urandom(12)
    payload = json.dumps({
        "endpoint": config.endpoint,
        "model": config.model,
        "api_key": config.api_key,
        "require_public_ip": config.require_public_ip,
    }).encode()
    try:
        encrypted = _master().encrypt(nonce, payload, run_id.encode())
        container.cache.set(_run_cache_key(run_id), base64.b64encode(nonce + encrypted).decode(), ttl=_RUN_TTL_SECONDS)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(503, "自带模型后台运行暂不可用，请检查加密与共享缓存配置") from exc


def load_run_custom_model(container, run_id: str, *, required: bool = False) -> CustomModelConfig | None:
    from app.config import get_settings

    try:
        value = container.cache.get(_run_cache_key(run_id))
    except Exception as exc:
        raise HTTPException(503, "自带模型配置暂时无法读取") from exc
    if value is None:
        if required:
            raise HTTPException(503, "自带模型配置已过期，请重新发起请求")
        return None
    try:
        raw = base64.b64decode(value, validate=True)
        payload = _master().decrypt(raw[:12], raw[12:], run_id.encode())
        config = json.loads(payload)
        require_public_ip = bool(config.get("require_public_ip", get_settings().app_env != "development"))
        return CustomModelConfig(
            config["endpoint"], config["model"], config["api_key"], require_public_ip=require_public_ip
        )
    except (InvalidTag, ValueError, KeyError, TypeError, HTTPException) as exc:
        if isinstance(exc, HTTPException):
            raise
        raise HTTPException(503, "自带模型配置无法恢复，请重新发起请求") from None


def clear_run_custom_model(container, run_id: str) -> None:
    try:
        container.cache.set(_run_cache_key(run_id), "", ttl=0)
    except Exception as exc:
        raise HTTPException(503, "自带模型配置暂时无法清理") from exc
