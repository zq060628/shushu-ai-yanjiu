"""Offline retrieval only. Scores order source passages and never establish evidence."""

import re
from threading import Lock
from typing import Any, Dict, List

from . import idea_central as central, semantic_models
from .local_query import structured_query
from .research_index import evidence_catalog
from .source_identity import explicit_identifier

# Keep just one ONNX session live on the CPU, including across workers in this process.
_inference = Lock()
_OPTIONS = dict(local_files_only=True, providers=["CPUExecutionProvider"], threads=3, enable_cpu_mem_arena=False)
_DENSE = "ledger/bge-m3-int8"
_RERANKER = "BAAI/bge-reranker-v2-m3-int8"
MIN_NEW_HIT = 0.5  # Positive cross-encoder logit. Existing lexical matches never need this gate.


def plain(query):
    return bool(query.strip() and not explicit_identifier(query) and not structured_query(query))


def models(settings, row):
    node = row.context["node"]
    scope = " ".join((row.request["message"], node["question"], node["constraints"]))
    if row.context.get("private_branch") or central.private(scope) or re.search(
            r"仅关键词|只用关键词|关闭语义|禁用语义|" + central.NEGATION + r"(?:调用|使用)?(?:本地)?(?:语义|模型)", scope):
        return None
    root = semantic_models.directory(settings)
    return root if semantic_models.installed(root) else None


def _dense(root, texts):
    from fastembed import TextEmbedding
    from fastembed.common.model_description import ModelSource, PoolingType

    if not any(m["model"] == _DENSE for m in TextEmbedding.list_supported_models()):
        TextEmbedding.add_custom_model(model=_DENSE, pooling=PoolingType.CLS, normalization=True,
                                       sources=ModelSource(hf="Xenova/bge-m3"), dim=1024, model_file="model.onnx")
    encoder = TextEmbedding(model_name=_DENSE, specific_model_path=str(root / "bge-m3"), **_OPTIONS)
    encoder.model.tokenizer.enable_truncation(max_length=256)
    return list(encoder.embed(texts, batch_size=4))


def _cross_encoder(root):
    from fastembed.rerank.cross_encoder import TextCrossEncoder

    model = TextCrossEncoder(model_name=_RERANKER, specific_model_path=str(root / "bge-reranker-v2-m3"), **_OPTIONS)
    model.model.tokenizer.enable_truncation(max_length=384)
    return model


def _rerank(model, query, snippets):
    import numpy as np

    # ScholarQA PaperFinderWithReranker.rerank, using the BGE normalized logit.
    passages = [doc["title"] + " " + doc["text"] for doc in snippets]
    logits = list(model.rerank(query, passages, batch_size=4))
    for doc, score in zip(snippets, 1.0 / (1.0 + np.exp(-np.array(logits))), strict=True):
        doc["rerank_score"] = float(score)
    return sorted(snippets, key=lambda x: x["rerank_score"], reverse=True)


# Allen Institute for AI, ScholarQA 403da621, Apache-2.0. Extracted static method,
# logging removed. See RESEARCH_PLANNING_LICENSES.txt for source and license.
def aggregate_snippets_to_papers(snippets_list: List[Dict[str, Any]], paper_metadata: Dict[str, Any]) -> List[
    Dict[str, Any]]:
    paper_snippets = dict()
    for snippet in snippets_list:
        corpus_id = snippet["corpus_id"]
        if corpus_id not in paper_snippets:
            paper_snippets[corpus_id] = paper_metadata[corpus_id]
            paper_snippets[corpus_id]["corpus_id"] = corpus_id
            paper_snippets[corpus_id]["sentences"] = []
        if snippet["stype"] != "public_api":
            paper_snippets[corpus_id]["sentences"].append(snippet)
        if "paperId" in paper_snippets[corpus_id]:
            del paper_snippets[corpus_id]["paperId"]
        paper_snippets[corpus_id]["relevance_judgement"] = max(
            paper_snippets[corpus_id].get("relevance_judgement", -1),
            snippet.get("rerank_score", snippet["score"]))
        if not paper_snippets[corpus_id]["abstract"] and snippet["section_title"] == "abstract":
            paper_snippets[corpus_id]["abstract"] = snippet["text"]
    sorted_ctxs = sorted(paper_snippets.values(), key=lambda x: x["relevance_judgement"], reverse=True)
    return sorted_ctxs


def _snippets(doc, reading):
    text = "" if doc.content.get("provenance", {}).get("metadata_only") else doc.text
    passages = evidence_catalog(text, [{"start": 0, "end": len(text)}])
    if not passages:
        passages = [dict(start=0, end=0, quote="")]
    cap = 32 if reading else 4 if doc.content["text_kind"] == "full_text" else 2
    if len(passages) > cap:
        passages = [passages[i * (len(passages) - 1) // (cap - 1)] for i in range(cap)]
    for p in passages:
        yield dict(corpus_id=doc.id, title=doc.content["title"], text=p["quote"], stype="local",
                   section_title=doc.content["text_kind"] if p["quote"] else "title",
                   start=p["start"], end=p["end"])


def _paperqa_mmr(passages, k=6, mmr_lambda=0.75):
    """PaperQA2 VectorStore.max_marginal_relevance_search over normalized BGE vectors."""
    import numpy as np

    # Docs.retrieve_texts uses fetch_k=2*k. Partition by the exact paper version.
    texts = passages[:2 * k]
    if len(texts) <= k:
        return texts
    embeddings = np.asarray([s["embedding"] for s in texts])
    np_scores = np.asarray([s["score"] for s in texts])
    similarity_matrix = embeddings @ embeddings.T

    selected_indices = [0]

    while len(selected_indices) < k:
        selected_similarities = similarity_matrix[:, selected_indices]
        max_sim_to_selected = selected_similarities.max(axis=1)

        mmr_scores = (
            mmr_lambda * np_scores
            - (1 - mmr_lambda) * max_sim_to_selected
        )
        mmr_scores[selected_indices] = -np.inf  # Exclude already selected documents

        max_mmr_index = mmr_scores.argmax()
        selected_indices.append(max_mmr_index)
    return [texts[i] for i in selected_indices]


def _shortlist(group, lexical, reading):
    by_id = {}
    for s in sorted(group, key=lambda p: -p["score"]):
        by_id.setdefault(s["corpus_id"], []).append(s)
    if reading:
        return [s for passages in by_id.values() for s in _paperqa_mmr(passages)]
    # Keep BM25 leads in the shortlist even when their dense scores are low.
    ids = dict.fromkeys([*list(by_id)[:16], *(d.id for d in lexical[:8])])
    candidates = [by_id[did][0] for did in ids]
    candidates.extend(p[1] for p in list(by_id.values())[:8] if len(p) > 1)
    return candidates


def rank(root, jobs, *, reading=False):
    """Batch queries in one turn. No vectors or source text survive in the result."""
    import numpy as np

    docs = {d.id: d for group, _ in jobs.values() for d in group}
    if not docs:
        return {q: {} for q in jobs}
    snippets = [s for d in docs.values() for s in _snippets(d, reading)]
    with _inference:
        texts = [s["title"] + " " + s["text"] for s in snippets]
        vectors = _dense(root, [*jobs, *texts])
        scores = np.asarray(vectors[:len(jobs)]) @ np.asarray(vectors[len(jobs):]).T
        if reading:
            for s, vector in zip(snippets, vectors[len(jobs):], strict=True):
                s["embedding"] = vector
        model = _cross_encoder(root)
        results = {}
        for (q, (group, lexical)), similarities in zip(jobs.items(), scores, strict=True):
            metadata = {d.id: {"abstract": ""} for d in group}
            hits = [dict(s, score=float(cosine)) for s, cosine in zip(snippets, similarities, strict=True)
                    if s["corpus_id"] in metadata]
            candidates = _shortlist(hits, lexical, reading)
            ranked = _rerank(model, q, candidates) if candidates else []
            papers = aggregate_snippets_to_papers(ranked, metadata)
            results[q] = {}
            for paper in papers:
                best = paper["sentences"][0]
                results[q][paper["corpus_id"]] = dict(
                    dense=round(best["score"], 6), rerank=round(paper["relevance_judgement"], 8),
                    start=best["start"], end=best["end"], section=best["section_title"],
                    passages=len(paper["sentences"]),
                )
                if reading:
                    results[q][paper["corpus_id"]]["contexts"] = [
                        {"start": s["start"], "end": s["end"]} for s in paper["sentences"]
                        if s["rerank_score"] >= MIN_NEW_HIT and s["end"] > s["start"]
                    ]
        del model
    return results


def description():
    return dict(version=semantic_models.VERSION, recall="BGE-M3", reranker="BGE-Reranker-v2-M3",
                aggregation="ScholarQA/max", local=True, min_new_hit=MIN_NEW_HIT)
