"""按租户和用途封装密钥。每条凭据使用独立数据密钥。"""

import base64
import json
import os

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import HTTPException
from sqlalchemy import update

from app.config import get_settings
from app.db.models import EncryptedCredential, Tenant

LLM_CREDENTIAL = "llm_api_key"
SMTP_CREDENTIAL = "smtp"
SITE_CREDENTIAL = "site_secret"


def _master():
    value = get_settings().opspilot_master_key.get_secret_value()
    if not value:
        raise HTTPException(503, "请先在控制面配置 OPSPILOT_MASTER_KEY")
    return AESGCM(base64.urlsafe_b64decode(value))


def _context(tenant_id, kind, scope):
    return json.dumps([tenant_id, kind, scope], separators=(",", ":")).encode()


def save_credential(db, tenant_id, kind, value, scope=""):
    master = _master()
    context = _context(tenant_id, kind, scope)
    nonce, wrap_nonce = os.urandom(12), os.urandom(12)
    data_key = AESGCM.generate_key(256)
    # 同一租户的首次写入也串行，避免并发创建同一凭据。
    db.execute(update(Tenant).where(Tenant.id == tenant_id).values(id=Tenant.id))
    row = db.get(EncryptedCredential, (tenant_id, kind, scope))
    if row is None:
        row = EncryptedCredential(tenant_id=tenant_id, kind=kind, scope=scope)
        db.add(row)
    row.nonce = nonce
    row.ciphertext = AESGCM(data_key).encrypt(nonce, json.dumps(value).encode(), b"data:" + context)
    row.wrapped_key = wrap_nonce + master.encrypt(wrap_nonce, data_key, b"key:" + context)
    row.key_version = 1
    return row


def read_credential(db, tenant_id, kind, scope=""):
    row = db.get(EncryptedCredential, (tenant_id, kind, scope))
    if row is None:
        return None
    if row.key_version != 1:
        raise HTTPException(503, "当前凭据密钥版本不可用")
    context = _context(tenant_id, kind, scope)
    try:
        key = _master().decrypt(row.wrapped_key[:12], row.wrapped_key[12:], b"key:" + context)
        return json.loads(AESGCM(key).decrypt(row.nonce, row.ciphertext, b"data:" + context))
    except (InvalidTag, ValueError):
        raise HTTPException(503, "无法解密租户凭据，请核对主密钥") from None
