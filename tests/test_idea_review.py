"""Stage 5 and the five-role handoff. Every write is confined to the fixture database."""

from copy import deepcopy
from unittest import TestCase
from unittest.mock import patch
from uuid import uuid4

import test_idea_verification as upstream
import test_idea_workspace as workspace
from test_idea_workspace import BASELINE

from research_ledger import idea_review as review
from research_ledger.db import Candidate, digest
from research_ledger.services import DomainError


def author(content):
    if content["task"] == "check_review":
        return {"checked": [s["id"] for s in content["sentences"]], "issues": [], "omitted": [], "need": None}
    texts = [
        "每类物体各执行 720 次抓放，三类分别失败 27、42、56 次。",
        "本次核对的分尺寸抓放计数不能回答在来料构成变化下分层报警能否减少误报。",
        "监测团队可以据此决定是否投入额外的分层监测。",
        "在检出率和延迟满足要求时，对同一日志比较总体定位和分层定位的误报率。",
        "若分层后仍有稳定收益，就不能只以放置故障解释误报。",
    ]
    return {"sentences": [{"id": slot["id"], "text": texts[int(slot["id"][1:]) - 1],
                           "refs": slot["allowed"]} for slot in content["outline"]], "missing": [], "need": None}


class ReviewFlow(TestCase):
    def setUp(self):
        self.v = v = upstream.VerificationTests()
        v.setUp()
        self.addCleanup(v.doCleanups)
        self.h, self.s = v.h, v.s
        v.start()

    def compare(self, *, approve=True, direct=False):
        v = self.v
        v.save()
        v.tags = "SSSSSS" if direct else "SSSDSS"

        def answer(content):
            result = v.answer(content)
            if not direct and "groups" in result.get("P2", {}):
                result["P2"]["boundary"] = {
                    "segment_ids": ["s0"], "difference": "仅比较抓放计数，未比较报警。",
                    "value": "决定分层监测是否值得投入。",
                }
            return result

        self.h.answer = answer
        self.source = source = v.begin()
        job = v.run_job(source)
        data = v.receive(source)
        self.assertEqual(data["claims"][1]["coverage"], "answered" if direct else "bounded_gap")
        if approve:
            v.review(job, data["comparisons"][1], v.reviewer(), 1)
        self.h.answer = author
        return job, data

    def write(self, message="仅基于已核材料写正式综述，不再查。", **kwargs):
        return self.h.finish(self.h.enqueue(message, **kwargs))

    def test_b7_progress_only(self):
        self.h.finish(self.v.draft_request())
        before = self.v.f.api.state()
        row = self.write("不要再查，把 B7 的缺口正式写出来。")
        self.assertEqual(row.response["decision"]["intent"], "write_review")
        self.assertEqual(row.response["receipt"]["status"], "partial")
        self.assertIn("只读初核", row.response["reply"]["message"])
        self.assertIn(upstream.D31, row.response["evidence"][0]["quote"])
        self.assertEqual(row.calls, [])
        self.assertEqual(self.v.f.api.state(), before)
        self.h.provider.search.assert_not_called()
        print("B7 | P1 evidence=1 P2 unresolved formal=0 models=0 searches=0")

    def test_review_rechecks_latest_independent_approval_and_reuses(self):
        job, data = self.compare(approve=False)
        denied = self.write()
        self.assertFalse(denied.calls)
        self.assertIn("0/1", denied.response["reply"]["message"])
        self.v.review(job, data["comparisons"][1], self.v.reviewer(), 1)
        before = self.v.f.api.state()
        request = {"verification_turn": self.source.request_id, "expected_candidate_version": 2}
        for altered in ({"expected_candidate_version": 1}, {"verification_turn": uuid4()}):
            with self.assertRaisesRegex(DomainError, "candidate_version_conflict"):
                self.h.enqueue("写正式综述", review={**request, **altered})
        row = self.write(review=request)
        self.assertEqual(row.response["receipt"]["status"], "completed", row.response)
        doc = row.response["review"]
        self.assertEqual(doc["target"], self.v.cid + "@2")
        self.assertEqual([s["heading"] for s in doc["paragraphs"]], list(review.SECTIONS.values()))
        self.assertEqual(doc["plan_id"], "H2")
        self.assertEqual(len(doc["references"]), 1)
        self.assertEqual(len(doc["reviews"]), 1)
        self.assertEqual(doc["audit"]["checked"], ["T1", "T2", "T3", "T4", "T5"])
        self.assertEqual([c["stage"] for c in row.calls], ["idea_review", "idea_review_check"])
        self.assertTrue(all(not m["tools_allowed"] for m in self.h.messages[-2:]))
        repeat = self.write("生成已复核候选的正式综述。")
        self.assertEqual(repeat.calls, [])
        self.assertEqual(repeat.response["review"], doc)
        self.assertEqual(self.v.f.api.state(), before)
        self.h.provider.search.assert_not_called()
        self.assertEqual(self.v.t.fetch()["turns"][-1]["review"]["state"], "current")
        print("matrix -> identify -> H2 -> formal -> independent v2 -> review | paragraphs=3 checked=5 works=1 repeat_calls=0")

    def test_source_change_between_draft_and_check(self):
        self.compare()

        def change(content):
            self.v.docs[0].parse_hash = digest("reparsed")
            self.s.commit()
            return author(content)

        self.h.answer = change
        row = self.write()
        self.assertEqual(row.status, "interrupted")
        self.assertEqual(len(row.calls), 1)
        self.assertNotIn("review", row.response)
        print("changed parse after draft | audit_calls=0 delivered=0")

    def test_reviewed_baseline_is_separate_from_formal_gap(self):
        job, data = self.compare(approve=False)
        request = {"verification_turn": self.source.request_id, "expected_candidate_version": 1,
                   "scope": "baseline"}
        self.assertFalse(self.write("只说明实验边界。", review=request).calls)
        rec = data["comparisons"][0]
        self.assertEqual(rec["claim_id"], "P1")
        upstream.review_comparison(
            self.s, self.v.t.project, self.v.cid, self.v.reviewer(), 1,
            upstream.PairwiseComparison(document_id=rec["document"]["id"], facets=rec["facets"],
                                        rationale=rec["rationale"]),
            verification=upstream.VerificationApproval(job_id=job.id, comparison_id=rec["comparison_id"],
                                                       claims=["P1"], reason="只核对基线与分组分母。"),
        )
        request["expected_candidate_version"] = 2
        completed = self.write("只说明实验边界。", review=request)
        doc = completed.response["review"]
        self.assertEqual(doc["judgment"]["claim_id"], "P1")
        self.assertEqual([p["heading"] for p in doc["paragraphs"]], ["基线结果", "适用边界", "待验证方案"])
        self.assertEqual(completed.response["receipt"]["resolved"][0]["item"], "P1")
        self.assertNotIn("研究缺口", completed.response["reply"]["message"])
        blocked = self.write()
        self.assertFalse(blocked.calls)
        self.assertEqual(blocked.response["receipt"]["status"], "blocked")
        self.assertFalse(self.write("再次查看实验边界。", review=request).calls)
        print("approved P1 -> baseline-only note | P2 gap=blocked reuse=0 calls")

    def test_approval_revoked_after_delivery(self):
        self.compare()
        row = self.write()
        saved = deepcopy(row.response["review"])
        self.s.get(Candidate, self.v.cid).lifecycle = "withdrawn"
        self.s.commit()
        historical = self.v.t.fetch()["turns"][-1]
        self.assertNotEqual(historical["review"]["state"], "current")
        self.assertIn("历史综述", historical["reply"]["message"])
        self.assertEqual(row.response["review"], saved)
        self.assertFalse(self.write().calls)
        print("withdrawn candidate | original=kept current=0 new_calls=0")

    def test_no_unreviewed_or_unsupported_release(self):
        self.compare()
        blocked = self.write("不要调用模型，写正式综述")
        self.assertFalse(blocked.calls)
        self.assertIn("未启动写作", blocked.response["reply"]["message"])

        def bad(content):
            reply = author(content)
            if content["task"] == "check_review":
                reply.update(issues=["T1 将失败率误写成误报率。"], omitted=["漏写了相反结果。"])
            return reply

        self.h.answer = bad
        result = self.write()
        self.assertEqual(result.response["receipt"]["status"], "blocked")
        self.assertNotIn("sentences", result.response["review"])
        self.assertEqual(len(result.response["receipt"]["missing"]), 2)
        print("egress denied=0 calls | semantic error + omitted counterexample -> blocked")

    def test_missing_appendix_does_not_dispatch_or_repeat(self):
        self.compare()
        self.h.answer = lambda content: {
            "sentences": [], "missing": ["关键附表未获核实。"],
            "need": {"reason": "judgment", "affected": ["T2"], "question": "附表是否报告分层误报？",
                     "stop_when": "确认同一实验中的报警分母。"},
        }
        held = self.write()
        self.assertEqual(held.response["review"]["need"]["affected"], ["T2"])
        self.assertEqual(len(held.calls), 1)
        repeated = self.write("重新写正式综述")
        self.assertFalse(repeated.calls)
        self.assertEqual(repeated.response["review"], held.response["review"])
        self.h.provider.search.assert_not_called()
        print("missing appendix | need=judgment affected=T2 search=0 repeat_calls=0")

    def test_counterexample_blocks_writing(self):
        self.compare(direct=True)
        row = self.write()
        self.assertFalse(row.calls)
        self.assertTrue(row.response["review"]["withdrawn"])
        self.assertIn("直接回答", row.response["reply"]["message"])
        self.assertTrue(row.response["evidence"])
        print("direct prior | withdrawn=True evidence=1 write_calls=0")

    def test_unknown_billing_cannot_use_a_new_request_id(self):
        import httpx

        self.compare()
        self.h.runner.transport = httpx.MockTransport(lambda req: httpx.Response(200, json={
            "choices": [{"finish_reason": "stop", "message": {"content": '{"sentences":[],"missing":["待核"],"need":null}'}}]
        }))
        row = self.write()
        self.assertEqual(row.status, "unknown")
        self.assertEqual(len(row.calls), 1)
        with self.assertRaisesRegex(DomainError, "idea_unsettled_call"):
            self.h.enqueue("请再写一份正式综述")
        self.assertIsNone(self.h.runner.run_once())
        print("unknown billing | attempts=1 redispatch=0")

    def test_cancel_review_before_dispatch(self):
        from fastapi.testclient import TestClient

        from research_ledger.api import create_app

        self.compare()
        request = self.h.enqueue("请写正式综述")
        with TestClient(create_app(self.v.t.f.settings)) as client:
            url = f"/api/projects/{self.v.t.project}/idea-workspaces/{self.v.t.root_id}/stop/{request.request_id}"
            response = client.post(url, headers={"Authorization": "Bearer test-token"})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["turns"][-1]["receipt"]["status"], "cancelled")
        self.assertIsNone(self.h.runner.run_once())
        print("cancelled | model=0")


def z1_snapshot():
    """Frozen §13.8 handshake, used only with the review gate stubbed out in isolated tests."""
    z = BASELINE["Z1"]
    snapshot = {
        "target": "Z1@4", "turn": "V12", "job": "J12",
        "scope": {"analysis_strategy": "selected_materials", "date_to": "2026-12-20"},
        "queries": [], "reviews": [{"event_id": "fixture-approval"}],
        "judgment": {"claim_id": "P2", "question": "语料更新时查询重复率降低会否使缓存失去延迟收益？",
                     "basis": "更新条件下未跨重复率比较。", "coverage": "bounded_gap"},
        "plan_id": "H1",
        "plan": {"significance": "决定哪些负载保留缓存。", "hypothesis": "低重复率时缓存可能失去延迟收益。",
                 "falsification": "逐档降低重复率后缓存始终降低延迟且满足正确率要求。",
                 "experiment": "固定更新节奏与正确率要求，逐档降低查询重复率，对比有无缓存的 P95 延迟。"
                               "若始终降低延迟且满足正确率要求，就不支持收益消失的解释。",
                 "limits": "模拟材料，尚未开展实际实验。"},
        "comparisons": [], "evidence": [], "books": {},
    }
    for i, (key, quote) in enumerate(z["materials"].items()):
        did = "AB"[i]
        title = "模拟材料" + "甲乙"[i]
        snapshot["evidence"].append({"passage_id": key, "source_id": did, "quote": quote,
                                     "explanation": title, "start": 0, "end": len(quote),
                                     "title": title, "parse_hash": key, "version": "1"})
        snapshot["books"][did] = {"id": did, "version": "1", "title": title, "work": did, "authors": []}
        snapshot["comparisons"].append({
            "ref": key, "document": did, "effect": quote, "strongest": i == 1,
            "boundary": {"evidence_ids": [key], "difference": ["限固定语料。", "更新时只测了一档重复率。"][i]},
        })
    return snapshot


class RevisionTests(TestCase):
    def test_z1_only_rewrite_affected_sentences(self):
        h = workspace.CentralTests()
        h.setUp()
        self.addCleanup(h.doCleanups)
        snapshot = z1_snapshot()
        z1 = BASELINE["Z1"]

        def answer(content):
            if content["task"] == "check_review":
                return author(content)
            return {"sentences": [{"id": s["id"], "text": z1["draft"][int(s["id"][1:]) - 1]["text"],
                                   "refs": s["allowed"]} for s in content["outline"]], "missing": [], "need": None}

        h.answer = answer
        with patch.object(review, "current", return_value=snapshot) as current:
            first = h.finish(h.enqueue("请写正式综述"))
            doc = deepcopy(first.response["review"])
            self.assertEqual(first.response["receipt"]["status"], "completed", first.response["receipt"])
            current.return_value = {"reason": "材料乙已更正。", "changed": ["B"]}
            past = h.t.fetch()["turns"][-1]["review"]
            self.assertEqual(past["state"], "pending")
            self.assertEqual(past["affected"], z1["expected"]["hold"])
            pending = h.finish(h.enqueue("请写正式综述"))
            self.assertFalse(pending.calls)
            next_version = deepcopy(snapshot)
            next_version["target"] = "Z1@5"
            next_version["books"]["B"]["version"] = "2"
            next_version["evidence"][1].update(version="2", parse_hash="new", passage_id="E102b")
            next_version["comparisons"][1]["boundary"]["evidence_ids"] = ["E102b"]
            current.return_value = next_version
            second = h.finish(h.enqueue("更新上一版综述"))
            self.assertEqual(second.response["receipt"]["status"], "completed", second.response["receipt"])
            revised = second.response["review"]
            self.assertEqual(revised["rewritten"], z1["expected"]["hold"])
            self.assertEqual(revised["sentences"][0], doc["sentences"][0])
            self.assertEqual(revised["version"], 2)
            self.assertEqual(h.messages[-2]["kept"], [doc["sentences"][0]])
            self.assertEqual([s["id"] for s in h.messages[-1]["sentences"]], z1["expected"]["hold"])
            self.assertEqual(first.response["review"], doc)
            self.assertFalse(h.finish(h.enqueue("再写正式综述")).calls)
            current.return_value = {"reason": "已找到直接先例。", "withdrawn": True}
            self.assertEqual(h.t.fetch()["turns"][-1]["review"]["state"], "withdrawn")
            self.assertFalse(h.finish(h.enqueue("请写正式综述")).calls)
            print("Z1 v1 -> hold -> v2 | kept=T1 rewritten=6 repeat=0 direct=withdrawn original=kept")


class SentenceTests(TestCase):
    def setUp(self):
        z = BASELINE["Z1"]
        self.sentences = deepcopy(z["draft"])
        self.content = {"cutoff": "2026-12-20", "evidence": z["materials"],
                        "cases": [{"evidence": ["E101"], "strongest": False},
                                  {"evidence": ["E102"], "strongest": True, "boundary_refs": ["E102"]}],
                        "H1": "在固定的更新节奏下比较 P95 延迟。"}

    def test_z1_binding_and_local_update(self):
        self.assertEqual(review.check_sentences(self.sentences, self.content, "H1"), "")
        hold = review.affected(self.sentences, {"E102"})
        self.assertEqual(hold, BASELINE["Z1"]["expected"]["hold"])
        entries = {"E101": {"source_id": "a"}, "E102": {"source_id": "b"}}
        books = {"a": {"work": "A"}, "b": {"work": "B"}, "c": {"work": "unread"}}
        scope = {"analysis_strategy": "selected_materials", "date_to": "2026-12-20"}
        rendered = review.assemble(self.sentences, books, entries, scope, "H1")
        self.assertEqual(len(rendered["references"]), 2)
        self.assertEqual(len(rendered["paragraphs"]), 3)
        books["b"] = {"work": "A", "version": "second"}
        grouped = review.assemble(self.sentences, books, entries, scope, "H1")["references"]
        self.assertEqual(len(grouped), 1)
        self.assertEqual(len(grouped[0]["versions"]), 2)
        print("Z1 | 3 sections 7 sentences 2 cited works unused=0 E102 ->", ",".join(hold), "kept=T1")

    def test_ref_number_dependency_and_denominator(self):
        for index, change in [(0, {"refs": ["E404"]}), (1, {"refs": []}), (0, {"depends_on": ["T3"]}),
                              (1, {"text": "P99 延迟更低。"}), (3, {"refs": ["J1", "E101"]}),
                              (2, {"refs": ["E101"]}), (5, {"refs": ["E101"]}),
                              (6, {"text": "研究表明高重复率下的结论不受影响。"})]:
            sentences = deepcopy(self.sentences)
            sentences[index].update(change)
            self.assertTrue(review.check_sentences(sentences, self.content, "H1"), change)
        self.content["evidence"] = {**self.content["evidence"], "E101": upstream.D31}
        self.sentences[0]["text"] = "三组总计 720 次。"
        self.assertIn("分组次数", review.check_sentences(self.sentences, self.content, "H1"))
        self.assertIn("720", review.numbers(upstream.D31))
        print("wrong/missing refs, cycles, metric, boundary, synthesis, proposal, denominator | held=9/9")
