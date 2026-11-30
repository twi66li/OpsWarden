"""站点备份存放于控制面数据卷，恢复演练使用单独的数据库文件。"""

import hashlib
import json
import sqlite3
from contextlib import closing
from datetime import timedelta
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

from app.config import get_settings
from app.db.base import SessionLocal
from app.db.models import (
    Document,
    DocumentVersion,
    Incident,
    IncidentEvidence,
    SiteObservation,
    SiteOperationRun,
    WebsiteProfile,
    _now,
)
from app.services.backup_connectors import archive_oss, export_mysql
from app.services.knowledge_access import personal_namespace
from app.services.maintenance_timeline import event_at
from app.services.site_history import observation_dict

BACKUP_FORMAT = 1
DATASETS = ("observations", "incidents", "documents")


def _site_dir(site_id):
    root = Path(get_settings().operations_backup_path).resolve()
    folder = (root / site_id).resolve()
    if folder.parent != root:
        raise ValueError("站点备份路径无效")
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    return folder


def _sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _write_rows(bundle, name, rows):
    count = 0
    with bundle.open(name + ".jsonl", "w", force_zip64=True) as stream:
        for row in rows:
            stream.write((json.dumps(row, ensure_ascii=False) + "\n").encode())
            count += 1
    return count


def _incidents(db, site_id):
    rows = db.query(Incident, IncidentEvidence).outerjoin(
        IncidentEvidence, IncidentEvidence.incident_id == Incident.id,
    ).filter(Incident.site_id == site_id).yield_per(150)
    for row, evidence in rows:
        yield {"id": row.id, "kind": row.kind, "name": row.data.get("rule_name"), "status": row.status,
               "severity": row.severity, "opened_at": event_at(None, row.opened_at),
               "snapshot": evidence.data if evidence else None}


def _document_rows(db, site, bundle):
    root = Path(get_settings().kb_storage_path).resolve()
    documents = db.query(Document).filter(
        Document.tenant_id == personal_namespace(site.user_id), Document.created_by == site.user_id,
        Document.id.in_(site.data.get("doc_ids", [])), Document.deleted_at.is_(None),
    ).all()
    for doc in documents:
        versions = db.query(DocumentVersion).filter_by(doc_id=doc.id, tenant_id=doc.tenant_id).all()
        for version in versions:
            original = Path(version.original_path).resolve()
            entry = None
            if version.original_path and original.is_relative_to(root) and original.is_file():
                entry = f"files/{version.id}"
                bundle.write(original, entry)
            yield {"id": version.id, "document_id": doc.id, "title": doc.title, "number": version.number,
                   "filename": version.filename, "active": version.id == doc.active_version_id,
                   "entry": entry, "sha256": version.content_hash}


def export_site(site_id, run_id):
    folder = _site_dir(site_id)
    final = folder / (run_id + ".zip")
    temp = final.with_suffix(".part")
    with SessionLocal() as db, ZipFile(temp, "w", compression=ZIP_DEFLATED) as bundle:
        site = db.get(WebsiteProfile, site_id)
        if not site or site.deleted_at:
            raise ValueError("站点不可用")
        if db.get_bind().dialect.name == "postgresql":
            from sqlalchemy import text

            # 此连接早于数据查询开启一致性快照。
            db.rollback()
            db.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
            site = db.get(WebsiteProfile, site_id)
        data = db.query(SiteObservation).filter_by(site_id=site_id).yield_per(300)
        documents = list(_document_rows(db, site, bundle))
        counts = {
            "observations": _write_rows(bundle, "observations", (observation_dict(row) for row in data)),
            "incidents": _write_rows(bundle, "incidents", _incidents(db, site_id)),
            "documents": _write_rows(bundle, "documents", documents),
        }
        mysql = export_mysql(site_id, bundle)
        bundle.writestr("manifest.json", json.dumps({
            "format": BACKUP_FORMAT, "site_id": site.id, "site_name": site.data.get("name", "站点"),
            "created_at": event_at(None, _now()), "counts": counts, "mysql": mysql,
        }, ensure_ascii=False))
    temp.replace(final)
    result = {"backup_id": run_id, "sha256": _sha(final), "bytes": final.stat().st_size, "counts": counts}
    if mysql:
        result["mysql_export_bytes"] = mysql["bytes"]
    try:
        destination = archive_oss(site_id, final)
        if destination:
            result["oss_status"] = destination
    except ValueError as error:
        result["oss_status"] = "failed"
        result["oss_error"] = str(error)
    return result


def get_archive(db, site_id, backup_id):
    row = db.get(SiteOperationRun, backup_id)
    if not row or row.site_id != site_id or row.data.get("skill") != "backup" or row.status != "succeeded":
        raise ValueError("备份不存在或未完成")
    path = _site_dir(site_id) / (row.id + ".zip")
    if path.is_symlink() or not path.is_file():
        raise ValueError("备份文件已过期或不可用")
    return path, row.result["sha256"]


def rehearse(site_id, backup_id, run_id):
    with SessionLocal() as db:
        path, checksum = get_archive(db, site_id, backup_id)
    if _sha(path) != checksum:
        raise ValueError("备份校验失败")
    final = _site_dir(site_id) / (run_id + ".sqlite")
    temp = final.with_suffix(".part")
    with ZipFile(path) as bundle, closing(sqlite3.connect(temp)) as scratch:
        manifest = json.loads(bundle.read("manifest.json"))
        if manifest["site_id"] != site_id or manifest["format"] != BACKUP_FORMAT:
            raise ValueError("备份格式或站点不匹配")
        if mysql := manifest.get("mysql"):
            with bundle.open("mysql.sql") as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != mysql["sha256"]:
                    raise ValueError("MySQL 导出件校验失败")
        scratch.execute("CREATE TABLE IF NOT EXISTS restored (dataset TEXT, id TEXT, payload TEXT, original BLOB,"
                        " PRIMARY KEY(dataset, id))")
        scratch.execute("CREATE TABLE IF NOT EXISTS manifest (value TEXT)")
        scratch.execute("DELETE FROM manifest")
        scratch.execute("INSERT INTO manifest VALUES (?)", (json.dumps(manifest, ensure_ascii=False),))
        for dataset in DATASETS:
            with bundle.open(dataset + ".jsonl") as stream:
                for line in stream:
                    record = json.loads(line)
                    entry = record.get("entry") if dataset == "documents" else None
                    original = bundle.read(entry) if entry else None
                    if original is not None and hashlib.sha256(original).hexdigest() != record["sha256"]:
                        raise ValueError("手册原件校验失败")
                    scratch.execute("INSERT OR REPLACE INTO restored VALUES (?, ?, ?, ?)",
                                    (dataset, record["id"], line.decode(), original))
        counts = dict(scratch.execute("SELECT dataset, count(*) FROM restored GROUP BY dataset"))
        counts = {name: counts.get(name, 0) for name in DATASETS}
        if counts != manifest["counts"]:
            raise ValueError("隔离恢复后的记录数与备份清单不符")
        scratch.commit()
    temp.replace(final)
    result = {"backup_id": backup_id, "counts": counts, "verified": True, "scope": "isolated_sqlite"}
    if mysql:
        result["mysql_export_verified"] = True
    return result


def expire_one(now):
    with SessionLocal() as db:
        rows = db.query(SiteOperationRun, WebsiteProfile).join(
            WebsiteProfile, WebsiteProfile.id == SiteOperationRun.site_id,
        ).filter(
            SiteOperationRun.data["skill"].as_string().in_(("backup", "restore_check")),
            SiteOperationRun.status == "succeeded",
            SiteOperationRun.finished_at < now - timedelta(days=1),
        ).order_by(SiteOperationRun.finished_at).limit(100).all()
        for row, site in rows:
            retention = site.data.get("backup_retention_days", 14)
            if row.finished_at > now - timedelta(days=retention):
                continue
            suffix = ".zip" if row.data["skill"] == "backup" else ".sqlite"
            path = _site_dir(site.id) / (row.id + suffix)
            if not path.is_symlink():
                path.unlink(missing_ok=True)
            row.status = "expired"
            db.commit()
            return
