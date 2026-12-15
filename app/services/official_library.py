"""固定官方来源的整理语料；共享只读，与租户私有文档及演练语料分开。"""
import hashlib
import json
from pathlib import Path

from app.db.models import Document, Tenant
from app.services.kb_service import ingest_document
from app.services.scenario_rules import SCENARIOS

OFFICIAL_TENANT = "__opspilot_official__"
KNOWLEDGE_DIR = Path(__file__).resolve().parents[1] / "knowledge"
CATALOG = json.loads((KNOWLEDGE_DIR / "official.json").read_text(encoding="utf-8"))
for item in CATALOG:
    body_path = KNOWLEDGE_DIR / "official" / f"{item['id']}.md"
    if body_path.is_file() or "content" not in item:
        item["content"] = body_path.read_text(encoding="utf-8").strip()

for guide in SCENARIOS:
    item = next(item for item in CATALOG if "official-" + item["id"] == guide["doc_id"])
    sections = [f"\n\n## 场景指南：{guide['title']}", guide["description"], "常见现象：" + "；".join(guide["symptoms"])]
    for step in guide["checks"]:
        sections.extend([f"### {step['where']}（{step['risk']}）", step["action"], "正常：" + step["normal"], "异常：" + step["abnormal"]])
    sections.extend(["修改与回退：" + guide["change_guidance"], "恢复核对：" + guide["verification"],
                     "以下仅为教学样例，不是用户网站的运行证据。", "处理前样例：\n" + guide["sample_before"], "处理后样例：\n" + guide["sample_after"]])
    item["content"] += "\n".join(sections)
    item["scenario_id"] = guide["id"]
BY_ID = {"official-" + item["id"]: item for item in CATALOG}


def guide_content(item):
    return (f"# {item['title']}\n\n适用版本：{item['applicable_version']}\n"
            f"核对日期：{item['checked_at']}\n资料性质：OpsWarden 依据官方资料整理，不是官方原文。\n"
            f"官方出处：{item['url']}\n\n{item['content']}")


def ensure_library(db, container):
    if not db.get(Tenant, OFFICIAL_TENANT):
        db.add(Tenant(id=OFFICIAL_TENANT, name="平台官方来源知识库"))
        db.commit()
    for doc_id, item in BY_ID.items():
        content = guide_content(item)
        previous = db.get(Document, doc_id)
        if previous and previous.content == content and previous.active_version_id is None:
            continue
        doc = previous or Document(id=doc_id, tenant_id=OFFICIAL_TENANT, title=item["title"],
                                   source=item["url"], content=content, created_by="platform")
        doc.title, doc.source = item["title"], item["url"]
        doc.content = content
        doc.active_version_id = None
        ingest_document(db, container, doc, structured=True)


def catalog():
    return [{"doc_id": doc_id, **item,
             "content_hash": hashlib.sha256(item["content"].encode()).hexdigest(),
             "source_kind": "official", "source_label": "平台整理 · 官方资料来源"}
            for doc_id, item in BY_ID.items()]
