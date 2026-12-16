"""个人手册复用现有tenant过滤，使用服务器派生的独立命名空间。"""
import hashlib
import json

from app.db.models import Document


def personal_namespace(user_id: str) -> str:
    return "personal-" + hashlib.sha256(user_id.encode()).hexdigest()[:32]


def readable_namespaces(user):
    return (user.tenant_id, *personal_read_namespaces(user))


def personal_read_namespaces(user):
    if user.is_guest:
        from app.services.visitor_service import VISITOR_ID

        return (personal_namespace(user.user_id), personal_namespace(VISITOR_ID))
    return (personal_namespace(user.user_id),)


def kb_summary(db, user):
    from app.services.official_library import BY_ID, OFFICIAL_TENANT

    rows = db.query(Document.id, Document.active_version_id).filter(
        Document.deleted_at.is_(None),
        (Document.tenant_id == OFFICIAL_TENANT)
        | (Document.tenant_id.in_(readable_namespaces(user)) & (Document.created_by == user.user_id)
           & Document.active_version_id.is_not(None)),
    ).order_by(Document.id).all()
    payload = json.dumps([(doc_id, version or hashlib.sha256(BY_ID.get(doc_id, {}).get(
        "content", "").encode()).hexdigest()) for doc_id, version in rows], separators=(",", ":"))
    return {"version": hashlib.sha256(payload.encode()).hexdigest()[:8], "doc_count": len(rows)}


def kb_fingerprint(db, user):
    return kb_summary(db, user)["version"]
