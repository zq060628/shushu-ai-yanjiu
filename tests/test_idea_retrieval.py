"""Stage 2 acceptance on isolated SQLite, fixture provider responses and mock chat completions."""

from datetime import date, datetime
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock
from uuid import uuid4

import test_idea_workspace as fixtures
from sqlalchemy import func, select
from test_paper_full_text import paper

from research_ledger import idea_workspace as idea
from research_ledger.counter_obligations import candidate_attempts
from research_ledger.db import Evidence, LedgerEvent
from research_ledger.discovery import DiscoveryRunner
from research_ledger.discovery_schemas import DiscoveryInput
from research_ledger.providers import SearchResult
from research_ledger.services import DomainError, import_document


def study(
    key,
    title="Robotic parcel sorting",
    text="Parcel sorting experiment: 720 trials.",
    kind="abstract",
):
    return paper(key, kind).model_copy(
        update={"title": title, "text": text, "published_on": date(2024, 3, 2)}
    )


def extract(content):
    notes, screened = [], []
    for source in content["papers"]:
        did = source["document_id"]
        note = {
            "document_id": did,
            "task": "包裹分拣",
            "data": "相同预算",
            "method": "比较 A 与 B",
            "finding": "两者成功率相同，B 的单次更新耗时更长。",
            "limitation": "未知",
            "quotes": [{"document_id": did, "segment_id": "s0"}],
        }
        support = {k: [0] for k in ("task", "method", "data", "finding")}
        notes.append(note)
        screened.append(
            {
                "document_id": did,
                "relevance": "direct",
                "reason": "同一试验的预算、对照和结果。",
                "support": support,
            }
        )
    themes = [
        {
            "name": "在线更新",
            "description": "等预算下的耗时对照",
            "document_ids": [n["document_id"] for n in notes],
        }
    ]
    return {
        "synthesis": {
            "summary": "按同一实验和计时口径整理了文献记录。",
            "work_notes": notes,
            "themes": themes if content["task"] == "matrix" else [],
            "caveats": ["仅限所选论文。"],
        },
        "screening": screened,
    }


class RetrievalTests(TestCase):
    def setUp(self):
        self.h = h = fixtures.CentralTests()
        h.setUp()
        self.addCleanup(h.doCleanups)
        self.t, self.s = h.t, h.s
        self.t.f.project.config = {
            "allow_external_queries": True,
            "allow_model_egress": True,
        }
        self.s.commit()
        h.answer = extract

    def state(self):
        self.s.expire_all()
        return (
            self.h.counts(),
            self.t.f.candidate.version,
            self.t.f.candidate.freshness,
            *(
                self.s.scalar(select(func.count()).select_from(m))
                for m in (LedgerEvent, Evidence)
            ),
        )

    def send(self, message, **kw):
        before = self.state()
        data = self.h.enqueue(message, **kw)
        row = self.h.finish(data)
        self.assertEqual(row.status, "answered", (row.error, row.response))
        self.assertEqual(row.response["receipt"]["parent"], row.request_id)
        self.assertEqual(
            row.response["receipt"]["receipt"], row.context["retrieval"]["id"]
        )
        self.assertEqual(row.context["decision"]["next"], "retrieve")
        self.assertEqual(row.response["decision"]["next"], "answer")
        self.assertEqual(self.state(), before)
        self.h.runner.acquisition.full_text.assert_not_called()
        self.h.runner.execute_tool.assert_not_called()
        return row

    def select(self, *papers):
        t = self.t
        docs = [import_document(t.s, t.project, v) for v in papers]
        root = idea.create(
            t.s,
            t.project,
            t.actor,
            idea.Start(
                request_id=uuid4(),
                question="比较相同预算的在线更新策略",
                document_ids=[d.id for d in docs],
            ),
        )
        t.root_id = root["id"]
        self.h.node = t.n = root["nodes"][0]
        return docs

    def test_records_no_import_noise_versions_and_duplicate_queries(self):
        one = study(1)
        another = one.model_copy(
            update={"version": "journal", "external_id": "other:1"}
        )
        self.h.provider.search.side_effect = [
            SearchResult("succeeded", [one, study(2, "Neural spike sorting")]),
            SearchResult("succeeded", [another, study(3)]),
        ]
        task = {
            "deliverable": "records",
            "queries": ["parcel sorting", "parcel sorting"],
            "sources": ["openalex", "arxiv"],
        }
        first = self.send("只查题录", retrieval=task)
        data = first.response["retrieval"]
        self.assertEqual((len(data["records"]), data["work_count"]), (4, 3))
        self.assertEqual([r["work"] for r in data["records"]], [1, 1, 2, 3])
        self.assertTrue(data["records"][0]["same_title_unconfirmed"])
        self.assertEqual(data["records"][2]["match"], "check_topic")
        repeat = self.send("只查题录", retrieval=task)
        self.assertEqual(
            repeat.response["retrieval"]["reused_receipt"],
            first.response["receipt"]["receipt"],
        )
        self.assertEqual(self.h.provider.search.call_count, 2)
        self.assertFalse(self.h.messages)
        self.assertFalse(first.calls)
        self.assertEqual(repeat.response["retrieval"]["new_requests"], 0)
        print(
            "records: hits=4 works=3 providers=2 repeated=0 models=0 downloads=0 ledger_writes=0"
        )

    def test_openalex_doi_uses_exact_filter_and_keeps_date_window(self):
        import httpx
        from research_ledger.providers import SearchProviders

        doi = "10.3390/jmmp8050218"
        seen = []

        def serve(request):
            seen.append(request.url.params)
            return httpx.Response(200, json={"meta": {"count": 1}, "results": [{
                "id": "https://openalex.org/W4402983377", "doi": "https://doi.org/" + doi,
                "title": "Conveyor belts", "publication_date": "2024-10-08",
                "abstract_inverted_index": {"Test": [0]},
            }]})

        self.h.runner.providers = SearchProviders(self.t.f.settings, httpx.MockTransport(serve))
        task = {"deliverable": "records", "sources": ["openalex"], "date_to": "2025-12-31",
                "queries": [doi, "https://doi.org/" + doi.upper()]}
        result = self.send("只查题录", retrieval=task).response["retrieval"]
        self.assertEqual(len(seen), 1)
        self.assertNotIn("search", seen[0])
        self.assertIn("doi:https://doi.org/" + doi, seen[0]["filter"])
        self.assertIn("to_publication_date:2025-12-31", seen[0]["filter"])
        self.assertEqual(result["work_count"], 1)
        self.assertEqual(result["attempts"][0]["details"]["excluded_identifier_mismatch"], 0)
        self.send("只查题录", retrieval={**task, "queries": ["conveyor belts"]})
        self.assertEqual(seen[1]["search"], "conveyor belts")
        print("OpenAlex: DOI aliases=2 exact_requests=1 title_search=preserved")

    def test_fields_bind_to_local_segments_without_model_indices(self):
        text = "".join(f"Segment {i} with a recorded observation.".ljust(700) for i in range(9))
        doc, = self.select(study(102, kind="full_text", text=text))

        def answer(content):
            value = extract(content)
            note = value["synthesis"]["work_notes"][0]
            note.pop("quotes")
            value["screening"][0].pop("support")
            for field, ids in {"task": [0, 1], "method": [2, 3], "data": [4, 5],
                               "finding": [6, 7, 8], "limitation": []}.items():
                note[field] = {"value": note[field] if ids else "未知（未明确说明）。",
                               "segment_ids": [str(i) if i == 7 else f"s{i}" for i in ids]}
            return value

        self.h.answer = answer
        row = self.send("只做证据矩阵")
        result = row.response["retrieval"]["rows"][0]
        self.assertEqual(result["fields"]["limitation"], "未知")
        self.assertEqual(result["refs"]["finding"], ["S1.P7", "S1.P8", "S1.P9"])
        self.assertEqual(len(row.response["evidence"]), 9)
        self.assertEqual(len(row.response["reply"]["citations"]), 8)
        for e in row.response["evidence"]:
            self.assertEqual(e["quote"], doc.text[e["start"]:e["end"]])
        print("matrix: original_spans=9 summary_citations=8 unknown_without_quote=kept")

    def test_manual_excerpt_can_support_counts_but_not_full_text_coverage(self):
        quote = fixtures.BASELINE["D31"]["quote"]
        self.select(study(103, kind="manual_excerpt", text=quote))

        def excerpt(content):
            schema = idea.retrieval.reading_schema(content["papers"])
            self.assertNotIn("direct", schema["$defs"]["Screening"]["properties"]["relevance"]["enum"])
            value = extract(content)
            value["screening"][0]["relevance"] = "method"
            value["synthesis"]["work_notes"][0]["finding"] = "各 720 次，失败 27、42、56 次。"
            return value

        self.h.answer = excerpt
        row = self.send("请整理证据矩阵")
        self.assertEqual(row.response["receipt"]["status"], "partial")
        self.assertIn("手工节选", row.response["reply"]["message"])
        self.assertEqual(row.response["evidence"][0]["quote"], quote)
        print("D31 excerpt: counts=retained coverage=partial direct=disabled")

    def test_unbound_excerpt_claim_cannot_erase_or_inherit_counts(self):
        self.select(study(104, kind="manual_excerpt", text=fixtures.BASELINE["D31"]["quote"]))
        def answer(content):
            response = extract(content)
            note = response["synthesis"]["work_notes"][0]
            note.pop("quotes")
            response["screening"][0].pop("support")
            for field in idea.retrieval.FIELDS:
                note[field] = {"value": "未知", "segment_ids": []}
            note["finding"] = {"value": "各 720 次，失败 27、42、56 次。", "segment_ids": ["s0"]}
            note["method"] = {"value": "定位模型退化导致失败。", "segment_ids": []}
            note["limitation"] = {"value": "未知", "segment_ids": ["s0"]}
            return response
        self.h.answer = answer
        row = self.send("整理这份节选的证据矩阵")
        entry = row.response["retrieval"]["rows"][0]
        self.assertEqual(row.response["receipt"]["status"], "partial")
        self.assertEqual(entry["refs"], {"finding": ["S1.P1"]})
        self.assertEqual(entry["fields"]["method"], "未知")
        self.assertNotIn("定位模型退化导致失败", str(row.response["retrieval"]))
        self.assertNotEqual(entry["relevance"], "direct")
        print("D31 | counts=kept ungrounded_method=unknown direct=0")

    def test_doi_recovery_does_not_erase_zero_hits(self):
        d = study(4).model_copy(update={"published_on": date(2017, 8, 28)})
        import_document(self.s, self.t.project, d)
        task = {
            "deliverable": "records",
            "queries": ["unrelatedmissing", d.doi],
            "sources": ["local"],
        }
        row = self.send("只列题录", retrieval=task)
        attempts = row.response["retrieval"]["attempts"]
        self.assertEqual([len(a["document_ids"]) for a in attempts], [0, 1])
        self.assertEqual(attempts[1]["details"]["matching"], "identifier")
        self.assertEqual(attempts[1]["date_from"], "1900-01-01")
        self.assertEqual(
            self.send("只在本地找近五年包裹分拣论文").context["retrieval"]["request"][
                "date_from"
            ][:4],
            str(datetime.now().astimezone().year - 5),
        )
        self.h.provider.search.assert_not_called()

    def test_selected_matrix_and_single_evidence_no_library_expansion(self):
        d, other = self.select(
            study(
                5,
                text="包裹分拣中，在相同预算下比较 A 与 B。两者成功率相同，B 的单次更新耗时更长。",
                kind="full_text",
            ),
            study(6),
        )
        row = self.send("只把这几篇做成对照表", document_ids=[d.id])
        matrix = row.response["retrieval"]
        self.assertEqual(matrix["deliverable"], "matrix")
        self.assertFalse(matrix["opportunities"])
        self.assertEqual(matrix["themes"][0]["document_ids"], [d.id])
        self.assertEqual(matrix["rows"][0]["refs"]["finding"], ["S1.P1"])
        self.assertIn("更长", matrix["rows"][0]["fields"]["finding"])
        self.assertEqual(row.response["evidence"][0]["quote"], d.text)
        self.assertEqual(row.response["evidence"][0]["parse_hash"], d.parse_hash)
        self.assertNotIn(other.id, str(self.h.messages))
        self.assertEqual(self.h.messages[0]["tools_allowed"], [])
        self.send("只把这几篇做成对照表", document_ids=[d.id])
        recap = self.h.finish(self.h.enqueue("只总结刚才的证据矩阵"))
        self.assertEqual(recap.status, "answered")
        self.assertFalse(recap.calls)
        self.assertIn("更新耗时更长", recap.response["reply"]["message"])
        self.assertEqual(recap.response["evidence"][0]["source_id"], d.id)
        self.assertEqual(len(self.h.messages), 1)
        single = self.send("只查这篇是否测过更新耗时", document_ids=[d.id])
        self.assertEqual(single.response["retrieval"]["deliverable"], "evidence")
        self.assertFalse(single.response["retrieval"]["themes"])
        self.assertEqual(len(single.response["receipt"]["resolved"]), 1)
        self.h.provider.search.assert_not_called()
        print(
            f"matrix: selected=1 model=1 repeat=0 sources=1 citations={len(row.response['evidence'])} candidates=0 | evidence: resolved=1 searches=0"
        )

    def test_same_s0_foreign_quote_and_bad_index_fail_closed(self):
        d, other = self.select(study(7, kind="full_text"), study(8, kind="full_text"))
        for fault in ("other_doc", "index", "unsupported", "candidate", "quote"):

            def faulty(content, fault=fault):
                value = extract(content)
                note = value["synthesis"]["work_notes"][0]
                if fault == "other_doc":
                    note["quotes"][0]["document_id"] = other.id
                if fault == "index":
                    value["screening"][0]["support"]["method"] = [2]
                if fault == "unsupported":
                    value["screening"][0]["support"].pop("finding")
                if fault == "candidate":
                    value["synthesis"]["opportunities"] = [{}]
                if fault == "quote":
                    note["quotes"][0]["quote"] = "unrelated quote"
                return value

            self.h.answer = faulty
            row = self.h.finish(
                self.h.enqueue("证据矩阵", document_ids=[d.id, other.id])
            )
            self.assertEqual(row.status, "invalid", fault)
            self.assertEqual(row.response["receipt"]["status"], "blocked")
            self.assertNotIn("retrieval", row.response)
        self.assertEqual(len(self.h.messages), 5)
        print(
            "rejected: wrong_document bad_index missing_support candidate fabricated_quote"
        )

    def test_abstract_from_read_only_results_stays_unknown(self):
        self.h.provider.search.return_value = SearchResult(
            "succeeded",
            [
                study(12, text="Only inference took 4 ms."),
                study(13, text="The parameter count is 5,000."),
            ],
        )
        row = self.send(
            "只查题录",
            retrieval={
                "deliverable": "records",
                "sources": ["openalex"],
                "queries": ["parcel"],
            },
        )
        refs = [r["id"] for r in row.response["retrieval"]["records"]]
        task = {"deliverable": "evidence", "records_turn": row.request_id}
        with self.assertRaisesRegex(DomainError, "idea_material_changed"):
            self.h.enqueue("单项补证", retrieval=task, document_ids=[uuid4()])

        def partial(content):
            value = extract(content)
            for n, s in zip(value["synthesis"]["work_notes"], value["screening"]):
                n.update(
                    method="未知",
                    finding="未知",
                    data="未知",
                    task="仅测推理时延"
                    if n["document_id"] == refs[0]
                    else "仅报告参数量",
                )
                s.update(
                    relevance="method",
                    support={"task": [0]},
                    reason="无法确定更新耗时。",
                )
            return value

        self.h.answer = partial
        result = self.send("单项补证：更新耗时", retrieval=task, document_ids=refs)
        self.assertEqual(result.response["receipt"]["status"], "partial")
        self.assertEqual(result.response["receipt"]["resolved"], [])
        self.assertEqual(len(self.h.messages), 1)
        self.assertEqual(self.h.provider.search.call_count, 1)
        self.assertEqual(
            [r["fields"]["finding"] for r in result.response["retrieval"]["rows"]],
            ["未知", "未知"],
        )
        self.assertEqual(len(result.response["evidence"]), 2)
        replay = self.send("单项补证：更新耗时", retrieval=task, document_ids=refs)
        self.assertEqual(
            replay.response["retrieval"]["reused_receipt"],
            result.response["receipt"]["receipt"],
        )
        self.assertEqual(len(self.h.messages), 1)
        print(
            "abstracts: inference_time + parameters -> update_time=unknown status=partial imports=0"
        )

    def test_denials_truncation_and_zero_results(self):
        request = {
            "deliverable": "records",
            "queries": ["parcel", "package"],
            "sources": ["openalex", "arxiv"],
        }
        self.h.provider.search.side_effect = [
            SearchResult("rate_limited"),
            SearchResult(
                "succeeded", details={"missing_abstract_count": 1, "truncated": True}
            ),
            SearchResult("succeeded"),
        ]
        blocked = self.send("禁止联网，只查题录", retrieval=request)
        self.assertEqual(blocked.response["receipt"]["status"], "blocked")
        self.h.provider.search.assert_not_called()
        denied = self.send("不要检索", retrieval=request)
        self.assertEqual(denied.response["receipt"]["status"], "blocked")
        self.h.provider.search.assert_not_called()
        partial = self.send("只查题录", retrieval=request)
        self.assertEqual(partial.response["receipt"]["status"], "partial")
        self.assertIn("缺摘要", partial.response["reply"]["message"])
        self.assertIn("结果截断", partial.response["reply"]["message"])
        self.assertEqual(self.h.provider.search.call_count, 3)
        self.assertFalse(partial.response["retrieval"]["attempts"][2]["request_sent"])
        zero = self.send("只查本地，找论文：unmatchedtopic")
        self.assertEqual(zero.response["receipt"]["status"], "completed")
        self.assertEqual(zero.response["retrieval"]["work_count"], 0)
        self.assertFalse(self.h.messages)
        print(
            "scope: denied=0 outbound | rate_limit=stopped | truncated=partial | zero=completed"
        )

    def test_inferred_search_uses_public_sources_unless_restricted(self):
        self.h.provider.search.return_value = SearchResult("succeeded")
        row = self.send("找论文：spiking robot grasping")
        self.assertEqual([a["source"] for a in row.response["retrieval"]["attempts"]],
                         ["local", "openalex", "arxiv"])
        self.assertEqual(self.h.provider.search.call_count, 2)
        for text in ("只查本地，找论文：spiking robot grasping", "禁止联网，查文献：robot grasping"):
            local = self.send(text)
            self.assertEqual(local.context["retrieval"]["request"]["sources"], ["local"])
        self.assertEqual(self.h.provider.search.call_count, 2)
        print("records | default=local+openalex+arxiv explicit_local_extra_requests=0")

    def test_explicit_network_and_model_restrictions(self):
        self.select(study(19, kind="full_text"))
        task = {"deliverable": "records", "queries": ["parcel"], "sources": ["openalex"]}
        offline = self.send("请勿联网，只查题录", retrieval=task)
        private = self.send("请勿外发，整理成对照表")
        self.assertEqual(offline.response["receipt"]["status"], "blocked")
        self.assertEqual(private.response["receipt"]["status"], "blocked")
        self.h.provider.search.assert_not_called()
        self.assertFalse(self.h.messages)
        print("explicit restrictions: public_requests=0 model_calls=0")
        self.h.provider.search.return_value = SearchResult("succeeded")
        metadata = self.send("只核对题录，不下载全文。", retrieval=task)
        self.assertEqual(metadata.response["receipt"]["status"], "completed")
        self.h.provider.search.assert_called_once()
        self.h.runner.acquisition.full_text.assert_not_called()
        print("metadata only | no network=0 | no download=1 query, full_text=0")

    def test_public_search_needs_permission_at_enqueue_and_execution(self):
        task = {"deliverable": "records", "queries": ["parcel"], "sources": ["openalex"]}
        project = self.t.f.project
        self.h.provider.search.return_value = SearchResult("succeeded")
        for before, after in ((False, True), (True, False)):
            project.config = {**project.config, "allow_external_queries": before}
            self.s.commit()
            data = self.h.enqueue("只查题录", retrieval=task)
            project.config = {**project.config, "allow_external_queries": after}
            self.s.commit()
            row = self.h.finish(data)
            self.assertEqual(row.response["receipt"]["status"], "blocked")
            self.assertEqual(row.response["retrieval"]["new_requests"], 0)
        self.h.provider.search.assert_not_called()
        print("queued public search: off->on=0 on->off=0")

    def test_no_selection_and_private_reading_do_not_trigger_tools(self):
        empty = self.send("只找论文")
        self.assertEqual(empty.response["receipt"]["status"], "blocked")
        self.assertIn("检索词", empty.response["reply"]["message"])
        self.select()
        row = self.send("把这几篇做成对照表")
        self.assertEqual(row.response["receipt"]["status"], "blocked")
        self.select(study(20))
        row = self.send("不要外发，只做证据矩阵")
        self.assertEqual(row.response["receipt"]["status"], "blocked")
        self.assertFalse(self.h.messages)
        self.h.provider.search.assert_not_called()

    def test_cancel_in_flight_and_late_revision(self):
        self.select(study(22, kind="full_text"))

        def cancel(_source, _query, _protocol):
            with self.t.f.factory() as session:
                turn = idea.owned(
                    session, self.t.project, self.t.actor, data.request_id, idea.TURN
                )
                turn.context = {**turn.context, "cancel_requested": True}
                session.commit()
            return SearchResult("succeeded", [study(23)])

        self.h.provider.search.side_effect = cancel
        data = self.h.enqueue(
            "只查题录",
            retrieval={
                "deliverable": "records",
                "sources": ["openalex", "arxiv"],
                "queries": ["parcel"],
            },
        )
        row = self.h.finish(data)
        self.assertEqual(row.response["receipt"]["status"], "cancelled")
        self.assertNotIn("retrieval", row.response)
        self.assertEqual(self.h.provider.search.call_count, 1)

        def revise(content):
            self.t.edit(action="revise", question="原问题已更改，如何核对新版？")
            return extract(content)

        self.h.answer = revise
        row = self.h.finish(self.h.enqueue("证据矩阵"))
        self.assertEqual(row.status, "interrupted")
        self.assertNotIn("retrieval", row.response)
        self.assertIsNone(self.h.scheduler.run_once())

    def test_new_version_and_different_window_are_not_old_hits(self):
        first = study(35)
        import_document(self.s, self.t.project, first)
        task = {"deliverable": "records", "queries": [first.doi], "sources": ["local"]}
        original = self.send("只查题录", retrieval=task)
        second = first.model_copy(
            update={
                "external_id": "preprint-35",
                "version": "preprint",
                "published_on": date(2023, 1, 2),
                "text": "Earlier version of the experiment.",
            }
        )
        import_document(self.s, self.t.project, second)
        refreshed = self.send("只查题录", retrieval=task)
        self.assertEqual(len(refreshed.response["retrieval"]["records"]), 2)
        self.assertEqual(refreshed.response["retrieval"]["work_count"], 1)
        self.assertEqual(len(original.response["retrieval"]["records"]), 1)
        filtered = self.send("只查题录", retrieval={**task, "date_to": "2023-12-31"})
        self.assertEqual(
            [r["version"] for r in filtered.response["retrieval"]["records"]],
            ["preprint"],
        )
        self.assertNotIn("reused_receipt", refreshed.response["retrieval"])
        print("version: 1->2 versions / 1 work | 2023 window=preprint only")

    def test_unsettled_reading_cannot_be_replayed_with_new_request_id(self):
        import httpx

        self.select(study(25, kind="full_text"))

        def timeout(_request):
            raise httpx.ReadTimeout("no outcome")

        self.h.runner.transport = httpx.MockTransport(timeout)
        old = self.h.finish(self.h.enqueue("证据矩阵"))
        self.assertEqual(old.status, "unknown")
        new = self.h.finish(self.h.enqueue("证据矩阵"))
        self.assertEqual(new.response["receipt"]["status"], "blocked")
        self.assertFalse(new.calls)
        self.assertEqual(len(old.calls), 1)
        print("unknown reading: original=1 repeated=0")

    def test_xml_cutoff_uses_actual_arxiv_adapter(self):
        import httpx

        from research_ledger.providers import SearchProviders

        def partial_feed(request):
            return httpx.Response(200, content=b"<feed><entry><id>broken")

        self.h.runner.providers = SearchProviders(
            self.t.f.settings, httpx.MockTransport(partial_feed)
        )
        row = self.send(
            "只查题录",
            retrieval={
                "deliverable": "records",
                "sources": ["arxiv"],
                "queries": ["parcel sorting"],
            },
        )
        self.assertEqual(row.response["receipt"]["status"], "blocked")
        self.assertEqual(
            row.response["retrieval"]["attempts"][0]["status"], "invalid_response"
        )
        self.assertIn("XML", row.response["reply"]["message"])

    def test_recheck_same_window_reuses_actual_search(self):
        t = self.t
        for year, expected in ((1900, 2), (2020, 4)):
            request = DiscoveryInput(
                question="parcel sorting",
                mode="discover",
                sources=["local", "openalex", "arxiv"],
                date_from=date(year, 1, 1),
                date_to=date(2026, 12, 22),
                max_results=3,
                counter_date_from=date(1900, 1, 1) if year == 1900 else None,
                read_full_text=False,
                max_requests=6,
            )
            runner = DiscoveryRunner(
                t.f.factory, t.f.settings, providers=self.h.provider
            )
            runner.request, runner.session = request, t.s
            runner.job = SimpleNamespace(result={}, attempts=[], project_id=t.project)
            runner.check_cancel = Mock()
            self.h.provider.reset_mock()
            self.h.provider.search.return_value = SearchResult("succeeded")
            runner.search("parcel sorting", "discovery")
            runner.search("parcel sorting", "counter:C")
            attempts, linked = candidate_attempts(runner.job, "C")
            actual = self.h.provider.search.call_count
            self.assertEqual(actual, expected)
            self.assertEqual(len(attempts), 3)
            self.assertEqual(len(linked), 3 if year == 1900 else 0)
            self.assertEqual(
                sum(a["request_sent"] for a in runner.job.attempts), actual
            )
            print(f"counter: start={year} provider_calls={actual} reused={len(linked)}")


class ToolDedupTests(TestCase):
    def test_changing_only_the_reason_does_not_spend_another_round(self):
        import test_gap_exploration as gaps

        fixture = gaps.GapTests()
        fixture.setUp()
        self.addCleanup(fixture.tearDown)
        first = fixture.diagnosis(True, "search_local")
        second = fixture.diagnosis(True, "search_local")
        second["next_action"]["reason"] = "用另一种说法核对完全相同的研究条件。"
        fixture.replies = [first, second]
        run = fixture.enqueue()
        fixture.run_job()
        result = fixture.result(run)["data"]
        self.assertEqual(len(result["actions"]), 1)
        self.assertEqual(result["stop_reason"], "duplicate_tool")
        print("same tool + changed rationale: executions=1")
