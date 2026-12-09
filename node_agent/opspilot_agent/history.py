"""按持久化游标回传白名单日志，收到控制面确认后才推进。"""

import json
import os
from pathlib import Path
from uuid import uuid4

from .security import redact

MAX_LINE = 2048
BATCH_LINES = 768
BATCH_BYTES = 72_000


def _identity(stat):
    return [stat.st_dev, stat.st_ino]


def _write(state_path, state):
    tmp = state_path.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    tmp.replace(state_path)


def _read_batch(path, cursor, rotated=None):
    records = []
    size = 0
    with path.open("rb") as stream:
        stat = os.fstat(stream.fileno())
        identity = _identity(stat)
        offset, discard = cursor.get("offset", 0), cursor.get("discard", False)
        if not cursor:
            offset = max(0, stat.st_size - 65_536)
            if offset:
                records.append({"gap": "首次接入从文件末尾 64 KiB 开始"})
                discard = True
        elif cursor["file"] != identity or offset > stat.st_size:
            if rotated and cursor["file"] == _identity(rotated.stat()):
                rows, previous = _read_batch(rotated, cursor)
                if previous["offset"] < rotated.stat().st_size and not rows:
                    records.append({"gap": "轮转文件末尾存在未完成的日志行"})
                elif rows:
                    return rows, previous
            else:
                records.append({"gap": "旧文件已轮转或截断，未读取部分不可用"})
            offset, discard = 0, False
        stream.seek(offset)
        for _ in range(BATCH_LINES):
            if size > BATCH_BYTES - 150:
                break
            position = stream.tell()
            raw = stream.readline(MAX_LINE + 1)
            if not raw:
                break
            if not raw.endswith(b"\n") and len(raw) <= MAX_LINE and not discard:
                stream.seek(position)
                break
            if discard:
                discard = not raw.endswith(b"\n")
                continue
            if len(raw) > MAX_LINE:
                records.append({"gap": "单行日志超过 2 KiB，已跳过"})
                size += 80
                discard = not raw.endswith(b"\n")
                continue
            row = {"text": redact(raw.decode(errors="replace").rstrip("\r\n"))}
            length = len(json.dumps(row, ensure_ascii=False).encode()) + 2
            if size + length > BATCH_BYTES:
                stream.seek(position)
                break
            records.append(row)
            size += length
        return records, {"file": identity, "offset": stream.tell(), "discard": discard}


def collect(config, source, acknowledgement):
    path = config.log_path(source)
    config.state_dir.mkdir(parents=True, exist_ok=True)
    state_path = config.state_dir / f"history-{source}.json"
    state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.exists() else {}
    pending = state.get("pending")
    if pending and pending["batch"] != acknowledgement:
        return pending
    if pending:
        state = {"cursor": state["next"]}
    rotated = Path(str(path) + ".1")
    rotated = config.checked_path(rotated) if rotated.is_file() and not rotated.is_symlink() else None
    rows, cursor = _read_batch(path, state.get("cursor", {}), rotated)
    if rows:
        pending = {"batch": uuid4().hex, "records": rows}
        _write(state_path, {**state, "pending": pending, "next": cursor})
        return pending
    if cursor != state.get("cursor") or pending:
        _write(state_path, {"cursor": cursor})
    return {"records": []}
