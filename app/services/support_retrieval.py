"""个人排障资料混合检索与只读查询工具辅助函数。"""

import hashlib
import json
import re

from sqlalchemy import tuple_

from app.db.models import ChatSession, Document, DocumentParent, SupportCase, WebsiteProfile
from app.rag.embeddings import tokenize
from app.rag.fusion import rrf_fuse
from app.rag.hybrid import parent_window
from app.rag.rerank import rerank_guides
from app.services.case_service import case_status, is_archived
from app.services.knowledge_access import personal_namespace
from app.services.official_library import BY_ID, OFFICIAL_TENANT
from app.services.official_wiki import wiki_route


def official_request(question):
    """按目录精确解析原文入口，用户改写问题后仍按实际文意选择范围。"""
    for doc_id, guide in BY_ID.items():
        if f"「{guide['title']}」" in question:
            return {"official_only": True, "official_id": doc_id}
    if re.search(r"(?:内置|官方)(?:官方)?(?:排障|运维)?(?:手册|指南|资料|知识库)", question):
        return {"official_only": True}
    return {}


def retrieve_for_case(container, tenant_id, user_id, context, query, top_k, *, stats=None,
                      lexical_only=False, guest_user_id=None):
    """先过滤授权文档和有效版本，再召回；两个知识域共享一次query embedding及重排。

    已绑定网站或显式指定 doc_ids 时，仅检索所选文档以保持站点隔离；
    未绑定网站且未指定 doc_ids 时，默认检索本人全部已生效私有手册。
    """
    with container.db_session() as db:
        profile = context.get("profile") or {}
        explicit_doc_ids = profile.get("doc_ids")
        site_bound = bool(context.get("site_id"))
        private_query = db.query(Document).filter(
            Document.tenant_id.in_((tenant_id, personal_namespace(user_id))),
            Document.created_by == user_id,
            Document.deleted_at.is_(None),
        )
        if site_bound or explicit_doc_ids:
            private_query = private_query.filter(Document.id.in_(explicit_doc_ids or []))
        else:
            private_query = private_query.filter(Document.active_version_id.is_not(None))
        private = [] if context.get("official_only") else private_query.all()
        if guest_user_id and not context.get("official_only"):
            uploads = db.query(Document).filter_by(tenant_id=personal_namespace(guest_user_id),
                                                   created_by=guest_user_id, deleted_at=None).filter(
                Document.active_version_id.is_not(None))
            if explicit_doc_ids and not site_bound:
                uploads = uploads.filter(Document.id.in_(explicit_doc_ids))
            private.extend(uploads.all())
        official_query = db.query(Document).filter_by(tenant_id=OFFICIAL_TENANT, deleted_at=None)
        if context.get("official_id"):
            official_query = official_query.filter_by(id=context["official_id"])
        official = [] if context.get("exclude_official") else official_query.all()
        if not private and not official:
            return []
        vector = None if lexical_only else container.embedder.embed([query])[0]
        routes, names = [], []
        scopes = {}
        for doc in (*official, *private):
            scopes.setdefault(doc.tenant_id, {})[doc.id] = doc.active_version_id
        native_bm25 = getattr(container.vector_store, "supports_native_bm25", False) is True
        wiki = wiki_route(query, scopes.get(OFFICIAL_TENANT), db=db) if context.get("include_wiki", True) else []
        reranker = None if lexical_only else container.reranker
        # 多篇指南启用重排时，双路和三路都按每路 8 块融合，避免原生混合提前截断到 8 块。
        split_routes = bool(wiki) or (reranker is not None and len(official) > 1)
        for scope, active in scopes.items():
            if native_bm25 and not split_routes:
                if lexical_only:
                    names.append("bm25")
                    routes.append(container.vector_store.search_bm25(scope, query, top_k=8, active_versions=active))
                else:
                    names.append("hybrid")
                    routes.append(container.vector_store.search_hybrid(scope, query, vector, top_k=8, rrf_k=60,
                                                                       active_versions=active))
            else:
                if vector is not None:
                    names.append("dense")
                    routes.append(container.vector_store.search(scope, vector, top_k=8, active_versions=active))
                names.append("bm25")
                search = container.vector_store.search_bm25 if native_bm25 else container.bm25.search
                routes.append(search(scope, query, top_k=8, active_versions=active))
    candidate_k = max(top_k * 3, 15) if reranker else max(top_k, 8)
    candidates = rrf_fuse(routes, k=60, top_k=candidate_k, wiki=wiki)
    if reranker and official:
        hits = rerank_guides(reranker, query, candidates, top_k)
    else:
        hits = reranker.rerank(query, candidates, top_k=top_k) if reranker else candidates[:top_k]
    if stats is not None:
        if wiki:
            names.append("wiki")
            routes.append(wiki)
        ranks = {}
        for name, route in zip(names, routes, strict=True):
            for rank, hit in enumerate(route, 1):
                ranks.setdefault(hit.chunk_id, {})[name] = rank
        stats.update(recalled=len(ranks), routes=list(dict.fromkeys(names)),
                     ranks={hit.chunk_id: ranks[hit.chunk_id] for hit in hits})
    parent_keys = {(hit.tenant_id, hit.extra["parent_id"]) for hit in hits if hit.extra.get("parent_id")}
    parents = {}
    if parent_keys:
        with container.db_session() as db:
            parents = {
                (parent.tenant_id, parent.id): parent.text
                for parent in db.query(DocumentParent)
                .filter(tuple_(DocumentParent.tenant_id, DocumentParent.id).in_(parent_keys))
            }
    output = []
    for hit in hits:
        item = hit.to_dict()
        parent = parents.get((hit.tenant_id, item.get("parent_id")))
        if hit.doc_id in BY_ID:
            source = BY_ID[hit.doc_id]
            item.update(
                source_kind="official", applicable_version=source["applicable_version"], checked_at=source["checked_at"]
            )
            if parent is not None:
                item["matched_text"] = item["text"]
                item["text"] = parent_window(parent, item["matched_text"], limit=1800)
                item["parent_text"] = parent
            else:
                item["parent_text"] = source["content"]
            item["content_hash"] = hashlib.sha256(source["content"].encode()).hexdigest()
        else:
            item["source_kind"] = "private"
            if parent is not None:
                item.setdefault("parent_text", parent)
        output.append(item)
    return output


def read_evidence_lines(evidence, visible, evidence_id, line_start, line_end):
    item = evidence.get(evidence_id)
    lines = item["text"].splitlines() if item else []
    if not 1 <= line_start <= line_end <= len(lines) or line_end - line_start >= 12:
        return {"status": "no_data", "summary": "请指定本次证据中连续且实际存在的1至12行"}
    visible[evidence_id].update(range(line_start, line_end + 1))
    return {
        "status": "ok",
        "evidence_id": item["id"],
        "summary": f"已读取原文 L{line_start}–L{line_end}",
        "lines": [{"line": number, "text": lines[number - 1]} for number in range(line_start, line_end + 1)],
    }


def get_site_overview(container, state, context):
    with container.db_session() as db:
        site = (
            db.query(WebsiteProfile)
            .filter_by(
                id=context.get("site_id"),
                tenant_id=state["tenant_id"],
                user_id=state["user_id"],
                deleted_at=None,
            )
            .first()
        )
        rows = (
            db.query(SupportCase)
            .join(ChatSession)
            .filter(
                SupportCase.site_id == context.get("site_id"),
                SupportCase.tenant_id == state["tenant_id"],
                SupportCase.user_id == state["user_id"],
                ChatSession.deleted_at.is_(None),
            )
            .all()
        )
        return {
            "status": "ok" if site else "no_data",
            "profile": site.data if site else {},
            "session_profile_snapshot": context.get("profile", {}),
            "problem_count": sum(r.data.get("kind", "problem") == "problem" for r in rows) if site else 0,
            "summary": "读取已保存的网站信息；不包含网站实时运行状态" if site else "尚未关联网站，可继续基础咨询",
        }


def search_saved_cases(container, state, context, query, top_k):
    with container.db_session() as db:
        rows = (
            db.query(SupportCase)
            .join(ChatSession)
            .filter(
                SupportCase.tenant_id == state["tenant_id"],
                SupportCase.user_id == state["user_id"],
                SupportCase.site_id == context.get("site_id"),
                ChatSession.deleted_at.is_(None),
            )
            .all()
        )
    terms = [token for token in tokenize(query) if len(token) > 1]
    matches = [
        r
        for r in rows
        if (is_archived(r) or case_status(r) == "user_resolved")
        and r.data.get("kind", "problem") == "problem"
        and r.session_id != state["session_id"]
        and any(term in json.dumps(r.data, ensure_ascii=False).lower() for term in terms)
    ]
    return {
        "status": "ok" if matches else "no_data",
        "summary": "仅返回本人在同一网站确认保存的案例；不能证明本次根因",
        "cases": [
            {
                "session_id": r.session_id,
                "solution": r.data.get("solution"),
                "previous_report": r.data.get("report"),
                "profile": r.data.get("profile"),
                "outcome": case_status(r),
                "archived": is_archived(r),
            }
            for r in matches[:top_k]
        ],
    }
