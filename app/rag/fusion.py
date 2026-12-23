"""RRF（Reciprocal Rank Fusion）多路检索融合。"""
from copy import copy


def rrf_fuse(result_lists: list[list], k: int = 60, top_k: int = 5, *, wiki=None) -> list:
    """输入多路已排序的检索结果，输出 RRF 融合后的 Top-K（不原地修改输入分块分数）。

    score(d) = Σ weight_i / (k + rank_i(d))。多个线索共同命中时 Wiki 与其他路等权。
    """
    fused: dict[str, dict] = {}
    routes = [(results, 1.0) for results in result_lists]
    if wiki:
        routes.append((wiki, None))
    for results, weight in routes:
        for rank, chunk in enumerate(results, start=1):
            entry = fused.setdefault(chunk.chunk_id, {"chunk": chunk, "score": 0.0})
            vote = weight if weight is not None else (1.0 if len(chunk.extra["wiki_signals"]) >= 2 else 0.7)
            entry["score"] += vote / (k + rank)
    ranked = sorted(fused.values(), key=lambda e: e["score"], reverse=True)[:top_k]
    out = []
    for entry in ranked:
        cloned = copy(entry["chunk"])
        if hasattr(cloned, "extra") and isinstance(cloned.extra, dict):
            cloned.extra = dict(cloned.extra)
        cloned.score = entry["score"]
        out.append(cloned)
    return out
