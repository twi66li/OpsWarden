"""本地靶机的健康检查与订单接口。"""

import asyncio
import time
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import JSONResponse

app = FastAPI()
STARTED_AT = time.time()


@app.get("/health")
def health():
    forced = Path("/app/data/health-status")
    if forced.exists() and forced.read_text().strip() == "503":
        return JSONResponse({"status": "unavailable"}, status_code=503)
    return {"status": "ok"}


@app.get("/orders")
async def orders():
    forced = Path("/app/data/orders-status")
    if forced.exists() and forced.stat().st_mtime >= STARTED_AT and forced.read_text().strip() == "503":
        return JSONResponse({"status": "unavailable"}, status_code=503)
    delay_file = Path("/app/data/slow.sec")
    if delay_file.exists():
        await asyncio.sleep(min(5, float(delay_file.read_text())))
    return {"orders": []}
