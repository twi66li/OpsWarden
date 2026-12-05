"""本地证据出口。"""

import hashlib
import hmac
import json
import re
import sqlite3
import time
from contextlib import closing

_PRIVATE_KEY = re.compile(r"-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?-----END [^-\n]*PRIVATE KEY-----")
_VALUE = re.compile(
    r"(?i)([\"']?(?:password|passwd|secret|token|api[_-]?key|authorization)[\"']?\s*[:=]\s*)"
    r"(?:\"[^\"]*\"|'[^']*'|[^\s,;&}]+)"
)
_BEARER = re.compile(r"(?i)(Bearer\s+)[A-Za-z0-9._~+/=-]+")
_URL_PASSWORD = re.compile(r"(\w+://[^\s/:]+:)[^\s@]+(@)")


def redact(text):
    text = _PRIVATE_KEY.sub(lambda match: "[已脱敏]" + "\n" * match[0].count("\n"), text)
    text = _BEARER.sub(r"\1[已脱敏]", text)
    text = _VALUE.sub(r"\1[已脱敏]", text)
    return _URL_PASSWORD.sub(r"\1[已脱敏]\2", text)


def check_approval(config, action, params, approval):
    if not isinstance(approval, dict):
        raise ValueError("必须提供审批")
    ticket, expected, expires, signature = (approval.get(key) for key in
                                             ("ticket_id", "expected_state_hash", "expires_at", "signature"))
    if not isinstance(ticket, str) or not re.fullmatch(r"[a-z0-9]{16,64}", ticket):
        raise ValueError("审批编号无效")
    if not isinstance(expected, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", expected):
        raise ValueError("审批状态版本无效")
    if type(expires) is not int or not 0 < expires - int(time.time()) <= 600:
        raise ValueError("审批已过期或时间无效")
    if not isinstance(signature, str) or not re.fullmatch(r"[0-9a-f]{64}", signature):
        raise ValueError("审批签名无效")
    payload = "|".join((ticket, config.site_id, action,
                        json.dumps(params, ensure_ascii=False, sort_keys=True, separators=(",", ":")),
                        expected, str(expires)))
    signed = hmac.new(config.site_secret.encode(), payload.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(signature, signed):
        raise ValueError("审批签名无效")
    return ticket, expected, expires


def consume_approval(config, ticket, expires):
    config.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    database = config.state_dir / "approvals.sqlite3"
    with closing(sqlite3.connect(database)) as connection:
        with connection:
            connection.execute("CREATE TABLE IF NOT EXISTS used (ticket TEXT PRIMARY KEY, expires INTEGER NOT NULL)")
            connection.execute("DELETE FROM used WHERE expires <= ?", (int(time.time()),))
            used = connection.execute("INSERT OR IGNORE INTO used VALUES (?, ?)", (ticket, expires))
            if used.rowcount != 1:
                raise ValueError("审批已使用")
