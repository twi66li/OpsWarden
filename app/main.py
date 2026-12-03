"""FastAPI 应用入口：uvicorn app.main:app --reload"""

import asyncio
import logging
import time
import uuid
from contextlib import asynccontextmanager, nullcontext
from pathlib import Path

import structlog
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException

from app.api import (
    router_agent,
    router_eval,
    router_health,
    router_kb,
    router_maintenance,
    router_managed,
    router_node,
    router_remediation,
    router_session,
    router_site_operations,
    router_support,
    router_ticket,
    router_workspace,
)
from app.auth.router import router as auth_router
from app.config import get_settings
from app.db.base import SessionLocal, init_db, postgres_lock
from app.db.models import RemediationRequest, Tenant
from app.services import kb_service
from app.services.logging_setup import configure_logging

configure_logging()


@asynccontextmanager
async def lifespan(_: FastAPI):
    from app.container import get_container, reset_container
    from app.services import background_runs, website_monitor

    managed_tasks = []
    try:
        init_db()
        lock = postgres_lock("opspilot:bootstrap") if get_settings().multi_replica_enabled else nullcontext()
        with lock:
            bootstrap()
        from app.services.ingestion_service import start_worker

        start_worker()
        container = get_container()
        background_runs.start_worker(container)
        website_monitor.start_worker(container)
        from app.services.incident_notifications import run_notifications
        from app.services.managed_monitor import run_monitor
        from app.services.site_automation import run_operations
        from app.services.site_history import collect_forever

        managed_tasks = [asyncio.create_task(run_monitor(container)),
                         asyncio.create_task(run_notifications(container.settings)),
                         asyncio.create_task(collect_forever()), asyncio.create_task(run_operations())]
        yield
    finally:
        for task in managed_tasks:
            task.cancel()
        await asyncio.gather(*managed_tasks, return_exceptions=True)
        from app.services.ingestion_service import stop_worker

        website_monitor.stop_worker()
        background_runs.stop_worker()
        stop_worker()
        reset_container()


def bootstrap() -> None:
    """初始化演练租户并根据当前数据库中的文档重建 BM25 索引。"""
    settings = get_settings()
    with SessionLocal() as db:
        if not db.get(Tenant, "default"):
            db.add(Tenant(id="default", name="默认租户"))
            db.commit()
        from app.db.models import AgentRun

        if not settings.multi_replica_enabled:
            db.query(AgentRun).filter(
                AgentRun.status.in_(["running", "cancel_requested"]),
                AgentRun.data["background"].as_boolean().is_not(True),
            ).update({"status": "interrupted"}, synchronize_session=False)
            db.query(RemediationRequest).filter_by(status="running").update(
                {"status": "interrupted", "result": {"message": "服务重启中断了执行，外部最终状态需重新调查核对"}},
                synchronize_session=False,
            )
        db.commit()
        container = _build_container()
        kb_service.warm_indexes(db, container)
        from app.services.official_library import ensure_library

        ensure_library(db, container)
        if settings.visitor_enabled:
            from app.services.visitor_service import ensure_visitor

            ensure_visitor(db)
        chunk_total = container.vector_store.count()
        logging.getLogger(__name__).info("启动完成：索引已就绪，共 %d 个分块", chunk_total)


def _build_container():
    from app.container import get_container

    return get_container()


app = FastAPI(
    title="AIOps 智能故障诊断 Agent",
    description="混合检索（Milvus + BM25 + RRF + 重排）× LangGraph 诊断工作流 × 租户隔离 × SSE 流式 × 人工审批",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=get_settings().cors_origins,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def request_logging(request: Request, call_next):
    request_id = uuid.uuid4().hex
    structlog.contextvars.bind_contextvars(request_id=request_id)
    started = time.perf_counter()
    try:
        response = await call_next(request)
        if request.url.path in ("/", "/index.html"):
            response.headers["Cache-Control"] = "no-store"
        response.headers["X-Request-ID"] = request_id
        structlog.get_logger("http").info(
            "response_started",
            method=request.method,
            path=request.url.path,
            status=response.status_code,
            elapsed_ms=round((time.perf_counter() - started) * 1000, 1),
        )
        return response
    finally:
        structlog.contextvars.clear_contextvars()


app.include_router(router_maintenance.router)
app.include_router(router_workspace.router)
app.include_router(auth_router)
app.include_router(router_health.router)
app.include_router(router_kb.router)
app.include_router(router_session.router)
app.include_router(router_session.assistant_router)
app.include_router(router_agent.router)
app.include_router(router_eval.router)
app.include_router(router_ticket.router)
app.include_router(router_remediation.router)
app.include_router(router_support.router)
app.include_router(router_managed.router)
app.include_router(router_site_operations.router)
app.include_router(router_node.router)


@app.get("/health")
def health():
    return {"status": "ok", "app": get_settings().app_name}


class WorkspaceFiles(StaticFiles):
    async def get_response(self, path, scope):
        try:
            response = await super().get_response(path, scope)
            if response.status_code != 404:
                return response
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
        if scope["path"].strip("/").split("/")[0] not in {
            "home",
            "websites",
            "managed",
            "issues",
            "support",
            "knowledge",
            "investigation",
            "demo",
            "operations",
            "evaluation",
            "aiops",
            "observability",
            "events",
            "nodes",
            "alerts",
            "backups",
        }:
            raise HTTPException(status_code=404)
        response = await super().get_response("index.html", scope)
        response.headers["Cache-Control"] = "no-store"
        return response


# 诊断工作台单页（同源挂载）。必须最后注册：通配 mount 会吞掉其后定义的所有路由。
_FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend" / "dist"
if _FRONTEND_DIR.is_dir():
    app.mount("/", WorkspaceFiles(directory=_FRONTEND_DIR, html=True), name="frontend")
else:

    @app.get("/", response_class=HTMLResponse, status_code=503, include_in_schema=False)
    def frontend_not_built():
        return '<html lang="zh-CN"><h1>OpsPilot</h1><p>请在frontend目录执行 npm ci 和 npm run build，随后重启API。</p></html>'
