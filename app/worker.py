"""独立后台进程入口：python -m app.worker"""

import asyncio
import json
import logging
import os
import signal
import time
from contextlib import ExitStack, asynccontextmanager
from threading import current_thread, main_thread

from redis.exceptions import RedisError

from app.config import get_settings

WORKER_HEARTBEAT_KEY = "opspilot:worker:heartbeat"
logger = logging.getLogger(__name__)


async def _heartbeat(cache):
    while True:
        value = json.dumps({"pid": os.getpid(), "timestamp": time.time()})
        try:
            await asyncio.to_thread(cache.set, WORKER_HEARTBEAT_KEY, value, ttl=30)
        except RedisError:
            logger.warning("worker_heartbeat_redis_unavailable")
        await asyncio.sleep(10)


@asynccontextmanager
async def background_services(container, *, heartbeat=False):
    from app.services import background_runs, ingestion_service, website_monitor
    from app.services.incident_notifications import run_notifications
    from app.services.managed_approval import run_approvals
    from app.services.managed_monitor import run_monitor
    from app.services.site_automation import run_operations
    from app.services.site_history import collect_forever

    threads = ExitStack()
    tasks = []
    try:
        threads.callback(ingestion_service.stop_worker)
        ingestion_service.start_worker()
        threads.callback(background_runs.stop_worker)
        background_runs.start_worker(container)
        threads.callback(website_monitor.stop_worker)
        website_monitor.start_worker(container)

        tasks = [
            asyncio.create_task(run_monitor(container)),
            asyncio.create_task(run_approvals(container)),
            asyncio.create_task(run_notifications(container.settings)),
            asyncio.create_task(collect_forever()),
            asyncio.create_task(run_operations()),
        ]
        if heartbeat:
            tasks.append(asyncio.create_task(_heartbeat(container.cache)))
        yield
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await asyncio.to_thread(threads.close)


async def run_worker(stop_event: asyncio.Event | None = None):
    from app.container import get_container, reset_container
    from app.executor.wss import executor
    from app.main import initialize_runtime

    settings = get_settings()
    if settings.runtime_role != "worker":
        raise RuntimeError("独立 Worker 入口要求 RUNTIME_ROLE=worker")

    with ExitStack() as signal_handlers:
        if stop_event is None:
            stop_event = asyncio.Event()
            if current_thread() is main_thread():
                loop = asyncio.get_running_loop()

                def request_stop(*_):
                    loop.call_soon_threadsafe(stop_event.set)

                for signum in (signal.SIGINT, signal.SIGTERM):
                    previous = signal.signal(signum, request_stop)
                    signal_handlers.callback(signal.signal, signum, previous)
        try:
            initialize_runtime(settings)
            container = get_container()
            await executor.start_relay(settings.redis_url, consume=False, required=True)
            async with background_services(container, heartbeat=True):
                await stop_event.wait()
        finally:
            try:
                await executor.stop_relay()
            finally:
                reset_container()


if __name__ == "__main__":
    os.environ.setdefault("RUNTIME_ROLE", "worker")
    asyncio.run(run_worker())
