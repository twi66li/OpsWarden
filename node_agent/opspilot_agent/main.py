"""站点主动连接、心跳和受限 RPC。"""

import argparse
import asyncio
import json
import logging
import random
import time
import uuid
from pathlib import Path

from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException

from .actions import containers, execute, host_metrics
from .config import check_permissions, load_config

logger = logging.getLogger(__name__)


def next_delay(attempt):
    return min(60.0, (2 ** min(attempt, 6)) + random.uniform(0, 0.5))


async def heartbeat(socket, config):
    previous = {}
    while True:
        try:
            state = await asyncio.to_thread(containers, config)
        except (OSError, TimeoutError):
            state = []
        metrics = await asyncio.to_thread(host_metrics)
        await socket.send(json.dumps({"type": "heartbeat", "ts": int(time.time()), "metrics": metrics, "containers": state}))
        changed = {row["name"]: (row["status"], row.get("restarts", 0)) for row in state}
        for row in state:
            name = row["name"]
            if row["status"] in ("exited", "dead", "restarting") and previous.get(name) != changed[name]:
                await send_event(socket, "container_oom" if row.get("oom_killed") else "container_exited", name, row)
        disk_high = metrics["disk_pct"] >= 90
        if disk_high and not previous.get("disk_high"):
            await send_event(socket, "disk_high", "host", {"disk_pct": metrics["disk_pct"]})
        previous = {**changed, "disk_high": disk_high}
        await asyncio.sleep(10)


async def send_event(socket, kind, target, detail):
    await socket.send(json.dumps({"type": "event", "event_id": uuid.uuid4().hex,
                                  "kind": kind, "target": target, "detail": detail}))


async def handle_rpc(socket, config):
    async for raw in socket:
        frame = json.loads(raw)
        if not isinstance(frame, dict) or frame.get("type") != "rpc_request":
            continue
        request_id, action, params = frame.get("req_id"), frame.get("action"), frame.get("params")
        if not isinstance(request_id, str) or not isinstance(action, str) or not isinstance(params, dict):
            continue
        try:
            data = await asyncio.to_thread(execute, config, action, params, frame.get("approval"))
            reply = {"ok": True, "data": data}
        except Exception as exc:
            logger.info("动作 %s 已拒绝或失败（%s）", action, type(exc).__name__)
            reply = {"ok": False, "error": type(exc).__name__}
        await socket.send(json.dumps({"type": "rpc_response", "req_id": request_id, **reply}, ensure_ascii=False))


async def run(config):
    attempt = 0
    while True:
        started = time.monotonic()
        try:
            async with connect(config.control_plane_url, max_size=96_000, open_timeout=10, proxy=None,
                               additional_headers={"Authorization": "Bearer " + config.site_token}) as socket:
                tasks = [asyncio.create_task(heartbeat(socket, config)), asyncio.create_task(handle_rpc(socket, config))]
                try:
                    finished, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                    for task in finished:
                        task.result()
                finally:
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
        except (OSError, TimeoutError, WebSocketException, ValueError) as exc:
            logger.warning("站点连接中断（%s）", type(exc).__name__)
        if time.monotonic() - started >= 10:
            attempt = 0
        await asyncio.sleep(next_delay(attempt))
        attempt += 1


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", type=Path, default=Path("/etc/opspilot-agent/agent.yaml"))
    parser.add_argument("--check-config", action="store_true")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO)
    config = load_config(args.config)
    if args.check_config:
        try:
            check_permissions(config)
        except PermissionError as exc:
            parser.exit(1, str(exc) + "\n")
        return
    asyncio.run(run(config))


if __name__ == "__main__":
    main()
