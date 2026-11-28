"""本地靶机的健康检查与订单接口。"""

import asyncio
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import JSONResponse

app = FastAPI()


@app.get("/health")
def health():
    forced = Path("/app/data/health-status")
    if forced.exists() and forced.read_text().strip() == "503":
        return JSONResponse({"status": "unavailable"}, status_code=503)
    return {"status": "ok"}


@app.get("/orders")
async def orders():
    delay_file = Path("/app/data/slow.sec")
    if delay_file.exists():
        await asyncio.sleep(min(5, float(delay_file.read_text())))
    return {"orders": []}
