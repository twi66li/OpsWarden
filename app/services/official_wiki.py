"""官方指南的离线知识页。线上只展开已授权原文，不把生成的结论当作证据。"""
import hashlib
import json
import logging
import re
from dataclasses import replace
from functools import lru_cache

from pydantic import BaseModel, ConfigDict, Field

from app.db.models import Document
from app.rag.vector_store import RetrievedChunk
from app.services.kb_service import structured_chunk_doc
from app.services.official_library import BY_ID, KNOWLEDGE_DIR, OFFICIAL_TENANT, guide_content

WIKI_FILE = KNOWLEDGE_DIR / "wiki.json"


class Synthesis(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    title: str = Field(min_length=3, max_length=60)
    signals: list[str] = Field(min_length=2, max_length=16)
    summary: str = Field(min_length=10, max_length=400)
    exclude: str = Field(min_length=8, max_length=300)


class Topic(Synthesis):
    id: str = Field(pattern=r"^[a-z0-9-]+$")
    sources: list[str] = Field(min_length=2, max_length=6)


def versions():
    return {key: hashlib.sha256(guide_content(item).encode()).hexdigest() for key, item in BY_ID.items()}


def validate_bundle(data):
    pages = [Topic.model_validate(row) for row in data["pages"]]
    if len({p.id for p in pages}) != len(pages):
        raise ValueError("Wiki 主题编号重复")
    active = versions()
    current = []
    for page in pages:
        if len(set(page.sources)) != len(page.sources) or any(not 2 <= len(s) <= 64 for s in page.signals):
            raise ValueError(f"检查来源或检索词 {page.id}")
        if all(key in active and active[key] == data["versions"].get(key) for key in page.sources):
            current.append(page)
    return current


@lru_cache(maxsize=1)
def topics():
    try:
        return validate_bundle(json.loads(WIKI_FILE.read_text(encoding="utf-8")))
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        logging.getLogger(__name__).exception("官方 Wiki 无效，回退到原有检索")
        return []


@lru_cache(maxsize=64)
def _fingerprint(doc_id):
    item = BY_ID[doc_id]
    doc = Document(id=doc_id, title=item["title"], source=item["url"], content=guide_content(item))
    _, chunks = structured_chunk_doc(doc)
    # 与官方指南入库使用同一分块算法，避免编造片段 ID。
    row = next((c for c in chunks if c["content_type"] == "text" and c["heading_path"]
                and c["heading_path"][-1].startswith("1. ")), None)
    if not row:
        return None
    return RetrievedChunk(tenant_id=OFFICIAL_TENANT,
                          **{k: row[k] for k in ("chunk_id", "doc_id", "doc_title", "text", "source")},
                          extra={k: row[k] for k in ("parent_id", "heading_path", "content_type", "parser")})


def current_sources(db, keys):
    # 官方静态指南没有 version_id，部署切换期间同时核对实际入库正文。
    rows = db.query(Document.id, Document.content).filter(
        Document.tenant_id == OFFICIAL_TENANT, Document.deleted_at.is_(None),
        Document.active_version_id.is_(None), Document.id.in_(keys))
    return {key for key, content in rows if content == guide_content(BY_ID[key])}


def wiki_route(query, active, *, db=None):
    if not active:
        return []
    text = query.casefold()
    ranked = []
    for page in topics():
        # 跨文档推理需要整个主题在当前授权集合内。官方静态文档的版本号为 None。
        if not all(key in active and active[key] is None for key in page.sources):
            continue
        matches = [s for s in page.signals if s.casefold() in text and
                   (not s.isascii() or re.search(r"(?<![a-z0-9])" + re.escape(s.casefold()) + r"(?![a-z0-9])", text))]
        if matches:
            ranked.append((sum(len(s) for s in matches), page, matches))
    ranked.sort(key=lambda pair: -pair[0])
    if not ranked:
        return []
    if db is not None:
        keys = {key for _, page, _ in ranked for key in page.sources}
        valid = current_sources(db, keys)
        ranked = [entry for entry in ranked if valid.issuperset(entry[1].sources)]
    hits = []
    seen = set()
    for _, page, signals in ranked[:2]:
        sources = page.sources
        if signals in (["502"], ["504"]):
            sources = [key for key in sources if key == "official-nginx-upstream"]
        for doc_id in sources:
            if doc_id in seen:
                continue
            seen.add(doc_id)
            if hit := _fingerprint(doc_id):
                hits.append(replace(hit, extra={**hit.extra, "wiki_topic": page.title, "wiki_signals": signals}))
            if len(hits) == 5:
                return hits
    return hits
