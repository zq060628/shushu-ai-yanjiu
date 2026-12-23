"""Stage 4. Real workers and quote binding, isolated SQLite, deterministic model responses."""

from copy import deepcopy
from unittest import TestCase
from unittest.mock import Mock
from uuid import uuid4

import test_idea_identification as stage3
from sqlalchemy import select
from test_idea_retrieval import study

from research_ledger import idea_verification as v
from research_ledger import idea_workspace as idea
from research_ledger.db import (
    Actor,
    Candidate,
    Comparison,
    DiscoveryJob,
    Membership,
    digest,
)
from research_ledger.discovery import DiscoveryRunner
from research_ledger.document_coverage import reading_scope
from research_ledger.research_index import evidence_catalog
from research_ledger.schemas import Facets, PairwiseComparison, VerificationApproval
from research_ledger.services import (
    DomainError,
    candidate_card,
    import_document,
    review_comparison,
)

D31 = stage3.COUNTS
DIM = list(Facets.model_fields)


def criteria(question, dimensions):
    return {
        "question": question,
        "defeat_if": "同一实验实施该对照并测量指标，方向不限。",
        "partial_if": "仅有背景、另一对照或另一分母。",
        "checks": dict(zip(DIM, dimensions, strict=True)),
        "rationale": "接受相同分母的等价评价口径。",
    }


def plan(queries=None):
    return {
        "P1": criteria(
            "是否按物体类型分别统计抓放失败？",
            [
                "抓放",
                "小中大三类",
                "重复抓放",
                "各类型分别统计",
                "各类型有分母",
                "失败次数",
            ],
        ),
        "P2": criteria(
            "构成变化下 B 和 C 的误报与检出有何差异？",
            [
                "定位退化报警",
                "构成变化",
                "分拣回放",
                "B 与 C 直接对照",
                "校准检出率",
                "窗口误报与延迟",
            ],
        ),
        "queries": queries or [],
    }


def joint(tags="SSSSSS", segments=None):
    segments = segments or ["s0"] * 6
    facts = [
        "执行抓放测试。",
        "小中大三类物体。",
        "重复抓放试验。",
        "按物体类型分别记录。",
        "各类型 720 次。",
        "各失败 27、42 和 56 次。",
    ]
    facets = {}
    for i, (key, tag) in enumerate(zip(DIM, tags, strict=True)):
        facets[key] = {
            "verdict": {"S": "supported", "U": "unknown", "D": "different"}[tag],
            "segment_ids": [segments[i]] if tag != "U" else [],
            "reasoning": facts[i]
            if tag == "S"
            else "计数分母为抓放次数。"
            if tag == "D"
            else "无法从当前片段核实。",
        }
    ids = list(dict.fromkeys(s for f in facets.values() for s in f["segment_ids"]))
    return {
        "facets": facets,
        "rationale": "按物体类型分别测量抓放失败。"
        if tags == "SSSSSS"
        else "抓放次数不能代替报警窗口。",
        "effect": "各失败 27、42、56 次。" if tags == "SSSSSS" else "误报与检出未定。",
        "groups": [
            {
                "location": "Fig. 7",
                "sample": "三类物体",
                "baseline": "不同类型",
                "configuration": "各720次",
                "measure": "失败次数",
                "link": "原文同一句报告分组、分母与失败次数。",
                "segment_ids": ids,
            }
        ]
        if ids
        else [],
        "joint": True,
        "original": True,
        "boundary": None,
    }


class VerificationTests(TestCase):
    def setUp(self):
        self.f = f = stage3.IdentificationTests()
        f.setUp()
        self.addCleanup(f.doCleanups)
        self.t, self.h, self.s = f.t, f.h, f.s
        self.queries = ["sorting"]
        self.tags = "UUSUUD"
        self.compare_calls = 0

    def start(self, *papers):
        self.docs = self.f.message(*papers)
        self.turn = self.f.identify()
        self.draft = self.turn.response["identification"]["drafts"][0]
        self.h.answer = self.answer

    def answer(self, content):
        if "query_policy" in content:
            return plan(self.queries if "仅本地" in content["query_policy"] else [])
        self.compare_calls += 1
        return {"P1": joint(), "P2": joint(self.tags), "need": None}

    def draft_request(self, **extra):
        return self.h.enqueue(
            "初核这份草稿，不保存、不改题",
            verification={"draft_version": self.draft["version_id"], **extra},
        )

    def save(self):
        adopted = self.t.edit(
            action="adopt",
            turn_id=self.turn.request_id,
            suggestion_index=0,
            draft_version=self.draft["version_id"],
        )
        saved = self.f.save(adopted["nodes"][-1], self.turn, self.draft, 1)
        self.h.node = saved["nodes"][-1]
        self.cid = self.h.node["candidate_id"]
        self.approval = {"candidate_id": self.cid, "expected_candidate_version": 1}

    def begin(self, **options):
        data = self.h.enqueue("确认正式反查", verification={**self.approval, **options})
        row = self.h.finish(data)
        self.assertEqual(
            row.status, "waiting_check", (row.error, row.response.get("stop_reason"))
        )
        return row

    def run_job(self, row):
        runner = DiscoveryRunner(
            self.t.f.factory,
            self.t.f.settings,
            providers=self.h.provider,
            acquisition=Mock(),
            model_transport=self.h.runner.transport,
        )
        jid = row.response["waiting"]["job_id"]
        self.assertEqual(runner.run_once(), jid)
        self.s.expire_all()
        job = self.s.get(DiscoveryJob, jid)
        self.assertIn(
            job.status,
            ("awaiting_review", "needs_attention"),
            (job.error, job.events[-1]),
        )
        return job

    def receive(self, row):
        self.assertEqual(self.h.runner.run_once(), row.request_id)
        self.s.expire_all()
        return row.response.get("verification")

    def test_public_recheck_requires_original_authorization(self):
        self.start()
        self.save()
        project = self.t.f.project
        project.config = {**project.config, "allow_external_queries": False}
        self.s.commit()
        with self.assertRaisesRegex(DomainError, "idea_verification_scope"):
            self.h.enqueue(
                "确认正式反查",
                verification={**self.approval, "public_queries": ["parcel sorting"]},
            )
        project.config = {**project.config, "allow_external_queries": True}
        self.s.commit()
        self.assertIsNone(self.h.runner.run_once())
        self.assertIsNone(self.s.scalar(select(DiscoveryJob)))
        print("public recheck off->on: jobs=0")

    def test_publication_notices_are_not_method_names(self):
        for title, expected in (
            ("Bias correction for sensor drift", []),
            ("Gripper retraction speed in robotic parcel sorting", []),
            ("Measuring gripper retraction", []),
            ("Correction: A parcel sorting study", ["更正影响待核"]),
            ("Retraction notice to a parcel sorting study", ["撤稿或撤稿通知"]),
        ):
            doc = v.retrieval.snapshot_input(
                self.t.project, study(93, title=title, kind="full_text")
            )
            self.assertEqual(
                v.source_issues(doc, reading_scope(doc), [doc.id]), expected, title
            )
        print("publication notices: genuine=2 false_positives=0")

    def test_openalex_retraction_survives_search_citations_and_parsing(self):
        import json
        from unittest.mock import patch

        import httpx

        from research_ledger.acquisition import Acquisition, parsed_document
        from research_ledger.providers import SearchProviders

        payload = {
            "meta": {"count": 1},
            "results": [
                {
                    "id": "https://openalex.org/W9988",
                    "is_retracted": True,
                    "title": "Parcel sorting study",
                    "publication_date": "2024-02-01",
                    "abstract_inverted_index": {"Parcel": [0], "sorting": [1]},
                }
            ],
        }
        transport = httpx.MockTransport(lambda req: httpx.Response(200, json=payload))
        providers = SearchProviders(self.t.f.settings, transport)
        task = v.retrieval.Request(
            deliverable="records", queries=["parcel"], sources=["openalex"]
        )
        protocol = v.retrieval.protocol_for(task.fixed_search(), "parcel", "discovery")
        search = providers.search("openalex", "parcel", protocol)
        reader = Acquisition(self.t.f.settings)
        with patch.object(
            reader,
            "fetch",
            return_value=(
                json.dumps(payload).encode(),
                "application/json",
                {"http_status": 200},
            ),
        ):
            cited = reader.citations("https://openalex.org/W12345", "references")
        for result in (search, cited):
            source = result.documents[0].model_dump(mode="json")
            body, _ = parsed_document(
                source,
                b"Full experimental results.",
                "text/plain",
                source["url"],
                {"raw_sha256": "0" * 64},
            )
            doc = v.retrieval.snapshot_input(self.t.project, body)
            self.assertIn(
                "撤稿或撤稿通知", v.source_issues(doc, reading_scope(doc), [doc.id])
            )
        print("retracted full texts flagged: search=1 citations=1")

    def test_experiment_labels_override_an_incorrect_joint_group(self):
        for first, last, direct in (
            ("Exp. 1", "Exp. 2", False),
            ("试验一", "试验二", False),
            ("Exp. 1", "Experiment 1", True),
        ):
            text = (
                f"{first} compares with a baseline.".ljust(700)
                + f"{last} reports a result."
            )
            doc = v.retrieval.snapshot_input(
                self.t.project, study(94, text=text, kind="full_text")
            )
            windows = [{"start": 0, "end": len(text)}]
            raw = joint(segments=["s0"] * 5 + ["s1"])
            raw["groups"][0]["location"] = first
            bound, audit = v.inspect(
                v.Joint.model_validate(raw),
                doc,
                evidence_catalog(text, windows),
                windows,
            )
            result = v.record(
                "P2",
                "doc:P2",
                doc,
                reading_scope(doc, windows),
                [doc.id],
                bound,
                audit,
                ["a", "b"],
            )
            self.assertEqual(result["direct"], direct, (first, last))
        print("experiment labels: mixed_en=blocked mixed_zh=blocked same_id=direct")

    def test_resume_only_failed_document_with_original_criteria(self):
        self.start(study(31, kind="full_text", text=D31.ljust(700) + stage3.PLACEMENT),
                   study(32, kind="full_text", text="Companion study. " + D31))
        def fail_second(content):
            value = self.answer(content)
            if self.compare_calls == 2:
                value["P2"]["facets"]["unexpected_verdict"] = "answered"
            return value
        self.h.answer = fail_second
        failed = self.h.finish(self.draft_request())
        self.assertEqual(failed.status, "invalid", failed.error)
        self.assertEqual(len(failed.response["verification_checkpoint"]["compared"]), 1)
        self.h.answer = self.answer
        done = self.h.finish(self.draft_request())
        self.assertEqual(done.status, "answered", done.error)
        self.assertEqual(done.context["verification"]["prior_calls"], 3)
        self.assertEqual(self.f.calls.count("verify_criteria"), 1)
        self.assertEqual(self.compare_calls, 3)
        self.assertEqual(len(done.response["verification"]["comparisons"]), 4)
        self.assertEqual(len(done.calls), 1)
        self.assertEqual(self.f.api.state(), self.f.seed)
        print("verification retry | criteria=1 completed_doc=1 failed_doc=2 retry_calls=1")

    def test_independent_boundary_checked_again_at_review(self):
        from research_ledger.db import Evidence
        self.start()
        self.save()
        def answer(content):
            result = self.answer(content)
            if "criteria" in content:
                result["P2"]["boundary"] = {"segment_ids": ["s1"],
                    "difference": "机械间隙也影响放置失败。", "value": "需区分定位和放置机制。"}
            return result
        self.h.answer = answer
        row = self.begin()
        job = self.run_job(row)
        data = self.receive(row)
        rec = data["comparisons"][1]
        boundary_id = rec["boundary"]["evidence_ids"][0]
        self.assertNotIn(boundary_id, rec["groups"][0]["evidence_ids"])
        self.assertIn(boundary_id, row.response["receipt"]["artifacts"])
        self.s.get(Evidence, boundary_id).quote = "changed quotation"
        self.s.commit()
        reviewer = self.reviewer()
        with self.assertRaisesRegex(DomainError, "evidence_integrity_failed"):
            self.review(job, rec, reviewer, 1)
        print("review | detached_limitation=retained altered_quote=rejected")

    def test_b7_d31_read_only_per_claim_and_replay(self):
        self.start()
        before = self.f.api.state()
        row = self.h.finish(self.draft_request())
        self.assertEqual(
            row.status, "answered", (row.error, row.response.get("stop_reason"))
        )
        result = row.response["verification"]
        self.assertIsNone(result["hypothesis_index"])
        self.assertEqual(
            [c["coverage"] for c in result["claims"]], ["answered", "unresolved"]
        )
        self.assertEqual(result["claims"][1]["same_experiment"], "yes")
        self.assertNotEqual(*[c["strongest"] for c in result["claims"]])
        self.assertIn(D31, row.response["evidence"][0]["quote"])
        self.assertNotIn("hypotheses", str(self.h.messages[-2]))
        self.assertEqual(self.f.api.state(), before)
        self.assertEqual(len(self.t.fetch()["nodes"]), 1)
        self.draft_request()
        self.assertIsNone(self.h.runner.run_once())
        self.h.provider.search.assert_not_called()
        print(
            "B7 D31 |",
            *(c["claim_id"] + "=" + c["coverage"] for c in result["claims"]),
            "H=",
            result["hypothesis_index"],
            "writes=0 queries=0 comparisons=",
            self.compare_calls,
        )

    def test_h2_formal_then_independent_review(self):
        self.start()
        self.save()
        row = self.begin()
        job = self.run_job(row)
        self.assertEqual(
            job.status,
            "awaiting_review",
            (job.error, job.events[-1], job.result.get("queries")),
        )
        data = self.receive(row)
        self.assertEqual(data["hypothesis_index"], 1)
        self.assertEqual(
            [c["coverage"] for c in data["claims"]], ["answered", "unresolved"]
        )
        self.assertIn("H2：", self.h.messages[-1]["hypothesis"])
        self.assertEqual(len(job.attempts), 1)
        self.assertIsNone(self.h.runner.run_once())
        self.h.provider.search.assert_not_called()
        original = deepcopy(row.response["receipt"])
        rec = data["comparisons"][1]
        with self.assertRaisesRegex(DomainError, "independent_reviewer_required"):
            self.review(job, rec, self.t.actor, 1)
        reviewer = self.reviewer()
        self.review(job, rec, reviewer, 1)
        card = candidate_card(self.s, self.t.project, self.cid)
        current = card["verification"]
        self.assertEqual(
            [c["review_complete"] for c in current["claims"]], [False, True]
        )
        self.assertEqual(current["current_version"], 2)
        self.assertFalse(current["claims"][1]["eligible"])
        self.assertEqual(row.response["receipt"], original)
        print(
            "formal H2 | attempts=",
            len(job.attempts),
            "models=",
            len(job.calls),
            "job=",
            job.status,
            "review=",
            current["version_events"][0]["reason"],
            "v1->v2 original_receipt=kept",
        )

    def reviewer(self):
        reviewer = Actor(name="independent", token_hash=digest("review" + str(uuid4())))
        self.s.add(reviewer)
        self.s.flush()
        self.s.add(
            Membership(project_id=self.t.project, actor_id=reviewer.id, role="reviewer")
        )
        self.s.commit()
        return reviewer.id

    def review(self, job, rec, actor, version):
        comparison = self.s.get(Comparison, rec["comparison_id"])
        return review_comparison(
            self.s,
            self.t.project,
            self.cid,
            actor,
            version,
            PairwiseComparison.model_validate(comparison.content),
            verification=VerificationApproval(
                job_id=job.id,
                comparison_id=comparison.id,
                claims=["P2"],
                reason="核对了原始计数与报警窗口的分母差异。",
            ),
        )

    def test_empty_local_plan_uses_candidate_terms_once(self):
        self.start()
        self.save()
        self.queries = []
        row = self.begin()
        job = self.run_job(row)
        self.receive(row)
        self.assertEqual(job.result["verification_query_source"], "candidate_local")
        self.assertEqual(job.result["queries"], self.draft["check"]["counter_queries"])
        self.assertTrue(all(a["source"] == "local" and not a["request_sent"] for a in job.attempts))
        self.h.provider.search.assert_not_called()
        print("empty local plan | saved_terms=2 extra_plans=0 public_calls=0")

    def test_no_hits_no_gap_and_explicit_scope(self):
        self.start()
        self.save()
        with self.assertRaisesRegex(DomainError, "idea_verification_scope"):
            self.h.enqueue(
                "仅限本地",
                verification={**self.approval, "public_queries": ["sorting"]},
            )
        self.queries = ["no_such_measure_841"]
        row = self.begin()
        job = self.run_job(row)
        self.assertEqual(job.error, "no_comparisons_available")
        data = self.receive(row)
        self.assertEqual(
            [c["coverage"] for c in data["claims"]], ["unresolved", "unresolved"]
        )
        self.assertFalse(row.response["receipt"]["resolved"])
        self.assertEqual(self.compare_calls, 0)

    def test_new_related_version_stays_pending_without_retry(self):
        self.start()
        self.save()
        row = self.begin()
        job = self.run_job(row)
        new = import_document(
            self.s,
            self.t.project,
            study(31, kind="abstract", text="A different version"),
        )
        self.s.commit()
        self.s.expire_all()
        data = self.receive(row)
        self.assertEqual(data["version_events"][0]["reason"], "new_evidence")
        self.assertIn(new.id, data["pending_document_ids"])
        self.assertEqual(data["current_version"], 2)
        self.assertFalse(any(c["eligible"] for c in data["claims"]))
        self.assertEqual(row.response["receipt"]["status"], "partial")
        self.assertEqual(job.id, data["job_id"])
        self.assertIsNone(self.h.runner.run_once())
        print(
            "new_evidence | v1->v2 pending=",
            len(data["pending_document_ids"]),
            "eligible=False requeue=0",
        )

    def test_late_revision_duplicate_and_cancel(self):
        from fastapi.testclient import TestClient

        from research_ledger.api import create_app

        self.start()
        self.save()
        row = self.begin()
        self.h.enqueue("再次确认反查", verification=self.approval)
        self.assertIsNone(self.h.runner.run_once())
        self.assertEqual(len(self.s.scalars(select(DiscoveryJob)).all()), 1)
        with TestClient(create_app(self.t.f.settings)) as client:
            url = f"/api/projects/{self.t.project}/idea-workspaces/{self.t.root_id}/stop/{row.request_id}"
            self.assertEqual(
                client.post(
                    url, headers={"Authorization": "Bearer test-token"}
                ).status_code,
                200,
            )
        self.s.expire_all()
        job = self.s.scalar(select(DiscoveryJob))
        self.assertTrue(job.cancel_requested)
        worker = DiscoveryRunner(
            self.t.f.factory, self.t.f.settings, model_transport=self.h.runner.transport
        )
        worker.run_once()
        self.s.expire_all()
        self.assertEqual(row.status, "cancelled")
        self.assertEqual(job.calls, [])
        self.assertEqual(job.attempts, [])
        late = self.begin()
        old = self.run_job(late)
        idea.edit(
            self.s,
            self.t.project,
            self.t.actor,
            self.t.root_id,
            idea.Edit(
                request_id=uuid4(),
                node_id=self.h.node["id"],
                revision=1,
                action="revise",
                question="新的构成变化是否仍需要相同规则？",
            ),
        )
        self.assertIsNone(self.receive(late))
        self.assertEqual(late.status, "interrupted")
        self.assertEqual(late.response["job_id"], old.id)
        self.assertIsNone(self.t.fetch()["nodes"][-1]["candidate_id"])
        print("duplicate=0 cancelled_calls=0 old_revision=history_only")

    def test_formal_verification_has_no_quota_and_stops_on_unknown_usage(self):
        import json

        import httpx

        self.start()
        self.save()
        row = self.begin()
        job = self.s.scalar(select(DiscoveryJob))
        self.assertIsNone(job.request["max_usd"])
        self.assertIsNone(job.request["max_model_calls"])
        self.h.runner.transport = httpx.MockTransport(
            lambda request: httpx.Response(
                200,
                json={
                    "choices": [
                        {
                            "finish_reason": "stop",
                            "message": {"content": json.dumps(plan(["sorting"]))},
                        }
                    ]
                },
            )
        )
        job = self.run_job(row)
        self.assertEqual(len(job.calls), 1)
        self.assertIsNone(self.receive(row))
        self.assertEqual(row.status, "unknown")
        self.assertEqual(job.attempts, [])
        with self.assertRaisesRegex(DomainError, "idea_unsettled_call"):
            self.h.enqueue("确认正式反查", verification=self.approval)
        print("formal | cost_cap=None call_cap=None unknown_charge_followups=0")

    def test_two_comparisons_one_review_is_not_approval(self):
        self.start()
        import_document(
            self.s,
            self.t.project,
            study(
                72,
                kind="full_text",
                title="Sorting alternative",
                text="Experiment A evaluated parcel sorting across sizes. Only total failures were counted.",
            ),
        )
        self.s.commit()
        self.save()
        self.tags = "SSSDSS"

        def answer(content):
            response = self.answer(content)
            if "P2" in response and "groups" in response["P2"]:
                response["P2"]["boundary"] = {
                    "segment_ids": ["s0"],
                    "difference": "只测了总失败次数。",
                    "value": "区分报警分母是否改变判断。",
                }
            return response

        self.h.answer = answer
        row = self.begin()
        job = self.run_job(row)
        data = self.receive(row)
        core = [r for r in data["comparisons"] if r["claim_id"] == "P2"]
        self.assertEqual(len(core), 2)
        self.assertEqual(data["claims"][1]["coverage"], "bounded_gap")
        actor = self.reviewer()
        self.review(job, core[0], actor, 1)
        card = candidate_card(self.s, self.t.project, self.cid)["verification"]
        self.assertFalse(card["claims"][1]["eligible"])
        self.assertEqual(len(card["claims"][1]["reviews"]), 1)
        self.review(job, core[1], actor, 2)
        full = candidate_card(self.s, self.t.project, self.cid)["verification"]
        self.assertEqual(full["current_version"], 3)
        self.assertTrue(full["claims"][1]["eligible"])
        self.assertFalse(full["claims"][0]["review_complete"])
        print(
            "P2 review | 1/2 eligible=False 2/2 eligible=True current=v3 P1=unreviewed"
        )

    def test_only_selected_stage2_records_and_not_a_formal_job(self):
        self.start()
        remote = study(87, title="Sorting demonstration", kind="abstract")
        from research_ledger.providers import SearchResult

        self.h.provider.search.return_value = SearchResult(
            "succeeded", documents=[remote]
        )
        selected = self.f.api.send(
            "按词查公开题录",
            retrieval={
                "deliverable": "records",
                "queries": ["sorting"],
                "sources": ["openalex"],
            },
        )
        did = selected.response["retrieval"]["records"][0]["id"]
        row = self.h.finish(
            self.h.enqueue(
                "只读指定版本",
                document_ids=[did],
                verification={
                    "draft_version": self.draft["version_id"],
                    "records_turn": selected.request_id,
                },
            )
        )
        self.assertEqual(row.status, "answered", row.error)
        data = row.response["verification"]
        self.assertEqual(data["scope"]["sources"], [did])
        self.assertFalse(any(r["direct"] for r in data["comparisons"]))
        self.assertEqual(self.f.api.state(), self.f.seed)
        self.h.provider.search.assert_called_once()
        print("records->verify | temporary_abstract=1 imports=0 added_queries=0")

    def test_fixed_followup_consumes_only_pending_document(self):
        self.fixed_followup(False)

    def test_segmented_reuses_frozen_question_and_audits_the_final_experiment(self):
        self.fixed_followup(True)

    def fixed_followup(self, segmented):
        self.start()
        for i in range(3):
            import_document(
                self.s,
                self.t.project,
                study(
                    90 + i,
                    kind="full_text",
                    title="Sorting study " + str(i),
                    text=f"Experiment {i} tested robotic sorting. Failure counts recorded.",
                ),
            )
        self.s.commit()
        self.save()
        row = self.begin()
        job = self.run_job(row)
        data = self.receive(row)
        scope = data["obligations"]["obligations"]["pairwise_comparison"][
            "material_scope"
        ]
        pending = scope["pending_document_ids"]
        self.assertEqual(len(pending), 1)
        selection = {
            "document_ids": pending,
            "expected_candidate_version": 1,
            "source_job_id": job.id,
        }
        if segmented:
            from research_ledger.discovery import enqueue_discovery

            request = v.formal_input(
                v.Request(**self.approval, comparison_selection=selection, comparison_reading="segmented"),
                self.s.get(Candidate, self.cid),
            )
            self.assertEqual(request.comparison_reading, "segmented")
            follow = enqueue_discovery(
                self.s, self.t.f.settings, self.t.project, self.t.actor, request
            )

            def answer(content):
                if "criteria" in content:
                    return self.answer(content)
                raw = joint(self.tags)
                return {"facets": raw["facets"], "rationale": raw["rationale"]}

            self.h.answer = answer
            worker = DiscoveryRunner(
                self.t.f.factory,
                self.t.f.settings,
                model_transport=self.h.runner.transport,
            )
            worker.run_once()
            self.s.expire_all()
            self.assertEqual(
                follow.status, "awaiting_review", (follow.error, follow.events[-1])
            )
            result = v.formal_report(follow)
            self.assertEqual(len(result["comparisons"]), 2)
            self.assertEqual(len(follow.calls), 2)
            self.assertEqual(follow.attempts, [])
            print("segmented | part=1 assessment=1 searches=0")
            return
        next_row = self.begin(comparison_selection=selection)
        follow = self.run_job(next_row)
        data = self.receive(next_row)
        self.assertEqual(follow.status, "awaiting_review", follow.error)
        self.assertEqual(follow.attempts, [])
        self.assertEqual(len(follow.calls), 1)
        self.assertEqual(
            {r["document"]["id"] for r in data["comparisons"]}, set(pending)
        )
        print("selected_materials | pending=1 compared=1 searches=0 calls=1")

    def test_formal_revision_is_linked_and_stops_at_one_draft(self):
        self.start()
        self.save()
        self.tags = "SSSDSS"

        def answer(content):
            if content.get("task") == "generate":
                self.assertEqual(content["revision"]["hypothesis_index"], 1)
                self.assertIn(D31, content["revision"]["must_keep"][0]["quote"])
                draft = deepcopy(self.f.example["draft"])
                node = draft["result"]["branches"][0]["node"]
                node["question"] = "只改变稀有物体在每窗的件数时，报警延迟如何变化？"
                node["experiment"]["intervention"] = (
                    "固定退化强度，逐步减小稀有物体每窗的件数。"
                )
                node["hypotheses"][0]["prediction"] = (
                    "小件少于三件时，分层监测的检出延迟开始增大。"
                )
                return draft
            result = self.answer(content)
            if "criteria" in content:
                result["P2"]["boundary"] = {
                    "segment_ids": ["s0"],
                    "difference": "抓放计数不能还原不同构成下的报警窗口。",
                    "value": "确认稀有分组的件数是否改变报警延迟。",
                }
            return result

        self.h.answer = answer
        row = self.begin()
        job = self.run_job(row)
        check = self.receive(row)
        self.assertTrue(check["can_revise"])
        self.assertIsNone(self.h.runner.run_once())
        request = self.h.enqueue(
            "允许另拟草稿，保留原假设与反例",
            identification={"verification_turn": row.request_id},
        )
        draft = self.h.finish(request)
        self.assertEqual(draft.status, "answered", draft.error)
        result = draft.response["identification"]
        self.assertEqual(result["revision"]["draft_version"], self.draft["version_id"])
        self.assertEqual(len(result["drafts"]), 1)
        self.assertEqual(len(draft.calls), 1)
        self.assertIsNone(self.h.runner.run_once())
        self.assertEqual(self.t.fetch()["nodes"][-1]["candidate_id"], self.cid)
        self.assertEqual(self.s.scalar(select(DiscoveryJob)).id, job.id)
        self.assertEqual(len(self.s.scalars(select(DiscoveryJob)).all()), 1)
        print(
            "verify->identify | authorized=1 new_drafts=1 original=H2 saved_again=0 rechecks=0"
        )

    def test_unapproved_revision_and_title_only(self):
        self.start()
        self.tags = "SSSDSS"

        def answer(content):
            if content.get("task") == "generate":
                self.assertIn("revision", content)
                draft = deepcopy(self.f.example["draft"])
                draft["result"]["branches"][0]["node"]["question"] = (
                    "改个标题仍然比较相同问题可以吗？"
                )
                return draft
            result = self.answer(content)
            if content["task"] == "verify_compare":
                result["P2"]["boundary"] = {
                    "segment_ids": ["s0"],
                    "difference": "总次数与窗口分母不同。",
                    "value": "确定何时需要不同报警规则。",
                }
            return result

        self.h.answer = answer
        row = self.h.finish(self.draft_request())
        self.assertTrue(row.response["verification"]["can_revise"])
        self.assertIsNone(row.response["verification"]["revision"])
        self.assertIsNone(self.h.runner.run_once())
        request = {"verification_turn": row.request_id}
        with self.assertRaisesRegex(DomainError, "idea_selection_expired"):
            self.h.enqueue("不改题", identification=request)
        response = self.h.finish(
            self.h.enqueue("另拟一份新草稿", identification=request)
        )
        self.assertEqual(response.status, "answered", response.error)
        self.assertFalse(response.response["identification"]["drafts"])
        self.assertEqual(response.response["identification"]["state"], "zero")
        self.assertEqual(len(response.calls), 1)
        self.assertEqual(self.f.api.state(), self.f.seed)

    def test_review_only_p1_never_supersedes_p2(self):
        from fastapi.testclient import TestClient

        from research_ledger.api import create_app

        self.start()
        self.save()
        row = self.begin()
        job = self.run_job(row)
        data = self.receive(row)
        first, core = data["comparisons"]
        reviewer = self.reviewer()
        self.s.get(Actor, reviewer).token_hash = digest("independent-token")
        self.s.commit()
        url = f"/api/projects/{self.t.project}/candidates/{self.cid}/reviews"
        body = {
            "expected_candidate_version": 1,
            "verification": {
                "job_id": job.id,
                "comparison_id": first["comparison_id"],
                "claims": ["P1"],
                "reason": "已核对图 7 的分组与原文计数。",
            },
            "comparison": {
                "document_id": first["document"]["id"],
                "facets": first["facets"],
                "rationale": first["rationale"],
            },
        }
        with TestClient(create_app(self.t.f.settings)) as client:
            res = client.post(
                url, json=body, headers={"Authorization": "Bearer independent-token"}
            )
            self.assertEqual(res.status_code, 201, res.text)
            duplicate = client.post(
                url, json=body, headers={"Authorization": "Bearer independent-token"}
            )
            self.assertEqual(duplicate.status_code, 409)
        self.s.expire_all()
        card = candidate_card(self.s, self.t.project, self.cid)
        self.assertEqual(len(card["comparisons"]), 1)
        self.assertTrue(card["pending_assessment"])
        self.assertEqual(
            [c["review_complete"] for c in card["verification"]["claims"]],
            [True, False],
        )
        self.review(job, core, reviewer, 2)
        full = candidate_card(self.s, self.t.project, self.cid)["verification"]
        self.assertEqual([c["review_complete"] for c in full["claims"]], [True, True])
        print("review API | P1_only=201 repeated_v1=409 P2=pending P1+P2=v3")

    def test_new_criteria_keep_the_drafts_cited_windows(self):
        text = (D31.ljust(700) + stage3.PLACEMENT).ljust(12000) + "calibration ".ljust(3000) * 4
        self.start(study(111, title="Sorting", text=text, kind="full_text"))

        def answer(content):
            result = self.answer(content)
            if "query_policy" in content:
                result["P1"]["question"] = "Which calibration was measured?"
            return result

        self.h.answer = answer
        row = self.h.finish(self.draft_request())
        self.assertEqual(row.status, "answered")
        paper = self.h.messages[-1]["document"]
        self.assertTrue(any(D31 in p["quote"] for p in paper["evidence_catalog"]))
        self.assertLessEqual(paper["reading_scope"]["provided_characters"], 12000)
        self.assertNotIn(D31, str(self.h.messages[-2]))
        print("initial check: cited_counts=kept blind_criteria=clean characters<=12000")

    def test_one_supplement_for_original_p2_only(self):
        text = (D31.ljust(700) + stage3.PLACEMENT).ljust(
            12000
        ) + "batch description: batches each used one size."
        self.start(study(101, title="Sorting", text=text, kind="full_text"))

        def answer(content):
            if content["task"] == "verify_supplement":
                self.assertEqual(content["need"]["claim_id"], "P2")
                segment = next(
                    p["segment_id"]
                    for p in content["evidence_catalog"]
                    if "batch description" in p["quote"]
                )
                return joint("UDSUUD", ["s0", segment, "s0", "s0", "s0", "s0"])
            raw = self.answer(content)
            if content["task"] == "verify_compare":
                raw["need"] = {
                    "claim_id": "P2",
                    "facet": "population_data",
                    "question": "batch description for size groups?",
                }
            return raw

        self.h.answer = answer
        row = self.h.finish(self.draft_request(allow_supplement=True))
        self.assertEqual(
            row.status, "answered", (row.error, row.response.get("stop_reason"))
        )
        data = row.response["verification"]
        self.assertEqual([h["claim_id"] for h in data["handoffs"]], ["P2"])
        link = data["handoffs"][0]
        self.assertEqual(link["parent"], row.response["receipt"]["receipt"])
        self.assertEqual(link["target"], self.draft["version_id"])
        self.assertEqual(
            data["comparisons"][1]["facets"]["population_data"]["verdict"], "different"
        )
        self.assertEqual(data["claims"][0]["coverage"], "answered")
        self.draft_request(allow_supplement=True)
        self.assertIsNone(self.h.runner.run_once())
        self.assertEqual(self.f.calls.count("verify_supplement"), 1)
        self.assertEqual(self.f.api.state(), self.f.seed)
        print(
            "single supplement | retrieve->verify P2.population_data only=1 P1=answered duplicate=0"
        )

    def test_direct_positive_beats_incomplete_public_round(self):
        from research_ledger.providers import SearchResult

        # Positive control is the size-specific measurement itself, never B7's alarm contrast.
        self.docs = self.f.message()
        draft = self.f.example["draft"]
        node = draft["result"]["branches"][0]["node"]
        node.update(
            question="同样多次重复抓放时，大件的失败次数是否更少？",
            population="小中大三种物体",
            setting="同一套装置执行重复抓放实验。",
        )
        node["experiment"].update(
            intervention="改变抓放对象的尺寸类别。",
            control="每类保持相同的抓放尝试次数。",
            measurement="按物体尺寸分别统计各组抓放失败次数。",
        )
        for h, sign in zip(node["hypotheses"], ["更多", "更少"], strict=True):
            h.update(
                explanation=f"按物体类型分组时，大件的抓放失败次数可能{sign}。",
                prediction=f"重复次数相同时，大件比小件失败{sign}。",
            )
        draft["checks"][0].update(
            outcomes=["大件失败更多", "大件失败更少"],
            overturning_evidence="同一次试验已经报告三类物体的重复次数与失败次数。",
        )
        self.turn = self.f.identify()
        self.draft = self.turn.response["identification"]["drafts"][0]
        self.save()

        def answer(content):
            result = plan()
            if "query_policy" in content:
                result["P2"] = result["P1"]
                result["P1"] = {**result["P2"], "question": "是否统计过抓放失败？"}
                return result
            self.assertIn("更少", content["hypothesis"])
            return {"P1": joint(), "P2": joint(), "need": None}

        self.h.answer = answer
        self.h.provider.search.return_value = SearchResult(
            "failed", details={"reason": "fixture_unavailable"}
        )
        row = self.begin(public_queries=["sorting"])
        job = self.run_job(row)
        data = self.receive(row)
        self.assertEqual(job.status, "awaiting_review", (job.status, job.error))
        self.assertEqual(data["claims"][1]["coverage"], "answered")
        self.assertIn(D31, row.response["evidence"][0]["quote"])
        self.assertFalse(data["planned_complete"])
        self.assertEqual(
            job.result["opportunities"][0]["counter_stop_reason"],
            "direct_coverage_found",
        )
        self.h.provider.search.assert_called_once()
        self.assertEqual(self.h.provider.search.call_args.args[1], "sorting")
        from datetime import datetime

        elapsed = (
            datetime.fromisoformat(job.updated_at)
            - datetime.fromisoformat(job.created_at)
        ).total_seconds()
        print(
            "direct D31 | public=failed allowed_query=sorting calls=1 P2=answered coverage=partial"
        )
        print(
            f"fixture | decisive_found=1/1 quote_checked=1/1 elapsed={elapsed:.3f}s ledger_usd={job.reserved_usd:.8f}"
        )

    def test_mixed_experiments_do_not_trigger_direct_stop(self):
        mixed = "Experiment 1. ".ljust(25) + D31
        self.start(
            study(
                97,
                title="Sorting",
                kind="full_text",
                text=mixed.ljust(700) + "Experiment 2. " + stage3.PLACEMENT,
            )
        )
        self.save()

        def answer(content):
            if "query_policy" in content:
                return plan(self.queries)
            return {"P1": joint(), "P2": joint(segments=["s0"] * 3 + ["s1"] * 3)}

        self.h.answer = answer
        row = self.begin()
        job = self.run_job(row)
        data = self.receive(row)
        self.assertEqual(data["raw_aggregate"], "contradicted")
        self.assertEqual(data["claims"][1]["coverage"], "unresolved")
        item = job.result["opportunities"][0]
        self.assertNotEqual(item["counter_stop_reason"], "direct_coverage_found")
        self.assertNotEqual(item["update_suggestion"]["action"], "consider_withdrawal")
        with self.assertRaisesRegex(DomainError, "verification_evidence_incomplete"):
            self.review(job, data["comparisons"][1], self.reviewer(), 1)
        print(
            "mixed source | legacy=contradicted P2=unresolved stop="
            + item["counter_stop_reason"]
        )

    def test_old_gap_parent_keeps_versioned_review(self):
        import test_gap_exploration as old

        from research_ledger.db import LedgerEvent

        case = old.GapTests()
        case.setUp()
        self.addCleanup(case.tearDown)
        prior = case.check(case.generated())
        case.finish_check(prior)
        candidate = case.session.get(
            Candidate, prior["data"]["checks"][0]["candidate_id"]
        )
        candidate.version += 1
        case.session.add(
            LedgerEvent(
                project_id=candidate.project_id,
                candidate_id=candidate.id,
                actor_id="system:source-update",
                kind="new_evidence_review_needed",
                payload={"after_version": 2, "document_id": case.doc.id},
            )
        )
        case.session.commit()
        case.run_job()
        result = case.result(prior)
        self.assertEqual(
            result["data"]["branches"][0]["state"], "uncertain", result.get("error")
        )
        saved = result["data"]["branches"][0]["reviews"][0]["check_result"]
        self.assertEqual(
            saved["version_events"][0]["kind"], "new_evidence_review_needed"
        )
        self.assertEqual(len(saved["comparisons"]), 1)
        self.assertEqual(case.sent, 2)


class EvidenceTests(TestCase):
    def compare(self, raw, doc, ref="M1", versions=None):
        ranges = [{"start": 0, "end": len(doc.text)}]
        catalog = evidence_catalog(doc.text, ranges)
        bound, audit = v.inspect(v.Joint.model_validate(raw), doc, catalog, ranges)
        return v.record(
            "P2",
            ref,
            doc,
            reading_scope(doc, ranges),
            versions or [doc.id],
            bound,
            audit,
            [f"{ref}:{i}" for i in range(len(bound.evidence))],
        )

    def doc(self, key=31, text=D31, kind="full_text", title="Sorting by size"):
        return v.retrieval.snapshot_input("test", study(key, title, text, kind))

    def test_only_same_metadata_snapshot_collapses_abstract(self):
        doc, abstract = self.doc(), self.doc(kind="abstract")
        doc.content["provenance"] = {"retrieved_metadata_at": "snapshot-1", "parser": "pdf"}
        abstract.content["provenance"] = {"retrieved_metadata_at": "snapshot-1"}
        self.assertEqual(v.versions_for(doc, [doc, abstract]), [doc.id])
        abstract.content["provenance"]["is_retracted"] = True
        self.assertEqual(len(v.versions_for(doc, [doc, abstract])), 2)
        abstract.content["provenance"] = {"retrieved_metadata_at": "snapshot-2"}
        self.assertEqual(len(v.versions_for(doc, [doc, abstract])), 2)
        self.assertEqual(len(v.versions_for(doc, [doc, self.doc(text="New body")])), 2)
        print("versions | same_snapshot=1 new_snapshot=2 notice=2 distinct_bodies=2")

    def test_arxiv_revision_and_snapshot_must_both_match(self):
        doc, abstract = self.doc(), self.doc(kind="abstract")
        for item in (doc, abstract):
            item.external_id = "arxiv:2405.08614"
            item.content.update(arxiv_id="2405.08614v1", doi=None, url="https://arxiv.org/abs/2405.08614v1",
                                full_text_url="https://arxiv.org/pdf/2405.08614v1",
                                provenance={"source":"arxiv", "metadata_sha256":"a"*64, "retrieved_at":item.id})
        abstract.version = "2405.08614v1"
        self.assertEqual(v.versions_for(doc, [doc, abstract]), [doc.id])
        abstract.content["provenance"]["metadata_sha256"] = "b"*64
        self.assertEqual(len(v.versions_for(doc, [doc, abstract])), 2)
        abstract.content["provenance"]["metadata_sha256"] = "a"*64
        abstract.version = "2405.08614v2"
        self.assertEqual(len(v.versions_for(doc, [doc, abstract])), 2)

    def test_experiment_facets_bind_only_their_own_passages(self):
        doc = self.doc(text="Experiment 1. Sample and baseline.".ljust(700) + "Experiment 1. Scores.")
        raw = joint(segments=["s0"] * 5 + ["s1"])
        group = raw["groups"][0]
        group.pop("segment_ids")
        group["facet_names"] = DIM
        record = self.compare(raw, doc)
        self.assertEqual(record["groups"][0]["evidence_ids"], ["M1:0", "M1:1"])
        self.assertTrue(record["direct"])
        group["facet_names"] = DIM[:-1]
        self.assertFalse(self.compare(raw, doc)["direct"])
        group["segment_ids"] = ["s1"]
        with self.assertRaisesRegex(ValueError, "unbound_experiment_anchor"):
            self.compare(raw, doc)
        group.pop("segment_ids")
        group["facet_names"] = DIM
        mixed = self.doc(text=doc.text.replace("Experiment 1. Scores", "Experiment 2. Scores"))
        self.assertFalse(self.compare(raw, mixed)["direct"])
        print("experiment facets: complete=direct omitted=unresolved mismatch=rejected mixed=unresolved")

    def test_two_tables_context_does_not_create_one_experiment(self):
        doc = self.doc(text="CW20 baseline.".ljust(700) + "CW10 methods.".ljust(700) + "CW10 results.")
        payload = joint(segments=["s0"] * 5 + ["s2"])
        payload["facets"]["target_outcome"]["segment_ids"] = ["2"]
        first = payload["groups"][0]
        first.update(location="Table 1", facet_names=DIM, segment_ids=["s0"])
        payload["groups"].append({**first, "location": "Table 14", "segment_ids": ["s1", "s2"]})
        result = self.compare(payload, doc)
        self.assertFalse(result["direct"])
        self.assertEqual(result["same_experiment"], "no")
        self.assertEqual(result["groups"][1]["facet_names"], ["target_outcome"])
        payload["groups"][1]["segment_ids"] = ["s2", "s99"]
        with self.assertRaisesRegex(ValueError, "model_unknown_source_segment"):
            self.compare(payload, doc)
        print("CW10 + CW20 | context retained joint=no forged anchor rejected")

    def test_segmented_assessment_keeps_only_exact_version_matrix_passages(self):
        from research_ledger.config import Settings
        from research_ledger.schemas import Protocol
        from research_ledger.segmented_reading import assessment_input

        doc = self.doc(text="CW20. The known task identity is required.")
        cfg = Settings(_env_file=None, llm_model="test", llm_api_key="test",
                       llm_base_url="https://model.example", llm_input_usd_per_million=1,
                       llm_output_usd_per_million=1)
        cited = {key: getattr(doc, key) for key in ("version", "parse_hash", "text_hash")}
        cited["ranges"] = [[6, len(doc.text)]]
        protocol = Protocol(queries=["CW20"], date_from="2021-01-01", date_to="2026-12-22")

        def passages():
            return assessment_input(cfg, {"facets": {}}, doc, protocol, [], cited)["evidence_catalog"]

        self.assertEqual(passages()[0]["quote"], doc.text[6:])
        cited["parse_hash"] = "changed"
        self.assertFalse(passages())
        print("segmented final | original matrix retained=1 changed parse retained=0")

    def test_common_experiment_and_separate_limitation_evidence(self):
        doc = self.doc(text=D31.ljust(700) + "Lab conditions.".ljust(700) + "Limitations in other settings.")
        raw = joint()
        raw["facets"]["setting"]["segment_ids"].append("s1")
        raw["boundary"] = {"segment_ids": ["s2"], "difference": "仅验证实验室条件。",
                           "value": "还需要验证外部环境。"}
        record = self.compare(raw, doc)
        self.assertTrue(record["direct"])
        self.assertEqual(record["boundary"]["evidence_ids"], ["M1:2"])
        self.assertEqual(record["groups"][0]["evidence_ids"], ["M1:0"])
        raw["facets"]["setting"]["segment_ids"] = ["s1"]
        self.assertFalse(self.compare(raw, doc)["direct"])
        raw["boundary"]["segment_ids"] = ["s99"]
        with self.assertRaisesRegex(ValueError, "model_unknown_source_segment"):
            self.compare(raw, doc)
        print("common table=direct separate_limitation=kept detached_setting=unresolved fake_ref=rejected")

    def test_each_facet_has_an_anchor_notes_do_not_add_verdicts(self):
        doc = self.doc(text="Experiment 1. Methods.".ljust(700) + "Experiment 1. Data.".ljust(700)
                       + "Experiment 1. Results.")
        raw = joint(segments=["s0"] * 3 + ["s2"] * 3)
        raw["facets"]["setting"]["segment_ids"].append("s1")
        raw["facets"]["target_outcome_note"] = None
        self.assertEqual(len(self.compare(raw, doc)["facets"]), 6)
        raw["facets"]["target_outcome_note"] = "仍需核对置信区间。"
        rec = self.compare(raw, doc)
        self.assertTrue(rec["direct"])
        self.assertIn("置信区间",rec["facets"]["target_outcome"]["reasoning"])
        raw["groups"][0]["facet_names"] = DIM[:-1]
        self.assertFalse(self.compare(raw, doc)["direct"])
        raw["facets"]["made_up"] = "extra verdict"
        with self.assertRaises(ValueError):
            self.compare(raw, doc)
        print("six facets | distributed=direct omitted_facet=held note=kept extra_verdict=rejected")

    def test_recover_extra_closer_before_p2_rationale_and_null_note(self):
        import json
        value = {"P1": joint(), "P2": joint("UUUUUU"), "need": None}
        value["P2"]["facets"]["target_outcome_note"] = None
        raw = json.dumps(value, ensure_ascii=False)
        prefix, key, suffix = raw.rpartition(', "rationale"')
        malformed = prefix + "}" + key + suffix
        fixed = v.parse_output(v.Assessment, malformed)
        self.assertEqual(fixed.model_dump(), v.Assessment.model_validate(value).model_dump())
        self.assertEqual(fixed.P2.facets.target_outcome.verdict, "unknown")
        misplaced = raw.replace(', "need":', '}, "need":')
        self.assertEqual(v.parse_output(v.Assessment, misplaced).model_dump(), fixed.model_dump())
        with self.assertRaises(ValueError):
            v.parse_output(v.Assessment, misplaced.replace('"need": null', '"need": null, "need": null'))
        with self.assertRaises(ValueError):
            v.parse_output(v.Assessment, malformed.replace('"verdict": "unknown"', '"verdict": "invented"'))
        print("B7 | one misplaced brace repaired null_note=ignored invalid_verdict=rejected")

    def test_json_repair_never_invents_a_missing_criterion(self):
        import json
        data = json.dumps(plan())
        self.assertEqual(v.parse_output(v.Frame, data+"}").model_dump(), plan())
        with self.assertRaises(ValueError):
            v.parse_output(v.Frame, data[:-1])

    def test_real_quote_opposite_null_mixed_mosaic_and_unknown(self):
        doc = self.doc()
        self.assertIn("27 failures", doc.text)
        questions = plan()
        questions["P2"] = questions["P1"]

        def outcome(*records, complete=True):
            return v.adjudicate(questions, records, complete, formal=True)[1][
                "coverage"
            ]

        self.assertEqual(outcome(complete=True), "unresolved")
        real = self.compare(joint(), doc)
        self.assertEqual(outcome(real, complete=False), "answered")
        direct = [real]
        for effect in ("C 的误报更高。", "结果无显著差异，精度未定。"):
            raw = joint()
            raw["effect"] = effect
            direct.append(
                self.compare(
                    raw,
                    self.doc(
                        text="Experiment 1. Calibrated B and C on the same stream. "
                        + effect
                    ),
                )
            )
        mixed = self.doc(
            text="Experiment A: conveyor, group and sample.".ljust(700)
            + "Experiment B: baseline, constraints and score."
        )
        raw = joint(segments=["s0"] * 3 + ["s1"] * 3)
        one = deepcopy(raw["groups"][0])
        raw["groups"] = [
            dict(one, location="Experiment " + letter, segment_ids=["s" + str(i)])
            for i, letter in enumerate("AB")
        ]
        split = self.compare(raw, mixed)
        self.assertEqual(split["same_experiment"], "no")
        self.assertEqual(split["experiment_labels"], ["a", "b"])
        raw["groups"] = [one]
        dishonest = self.compare(raw, mixed)
        self.assertEqual(dishonest["same_experiment"], "no")
        a = self.compare(joint("SSSUUU"), self.doc(32), "M2")
        b = self.compare(joint("UUUSSS"), self.doc(33), "M3")
        partial = [(split,), (dishonest,), (a, b)]
        self.assertEqual([outcome(r) for r in direct], ["answered"] * 3)
        self.assertEqual([outcome(*rs) for rs in partial], ["unresolved"] * 3)
        self.assertEqual(outcome(self.compare(joint("SSSDSS"), doc)), "unresolved")
        with self.assertRaisesRegex(ValueError, "model_unknown_source_segment"):
            self.compare(joint(segments=["s99"] * 6), doc)
        false_gap = sum(outcome(r) == "bounded_gap" for r in direct)
        false_answer = sum(outcome(*rs) == "answered" for rs in partial)
        print(
            f"paired | prior_as_gap={false_gap}/{len(direct)} partial_as_answer={false_answer}/{len(partial)} "
            "D31=answered opposite=answered null=answered"
        )

    def test_abstract_missing_pages_versions_correction_retraction_unlinked(self):
        page = self.doc()
        page.content["provenance"] = {"text_coverage": {"pages_requiring_review": [5]}}
        docs = [
            self.doc(kind="abstract"),
            page,
            self.doc(),
            self.doc(title="Correction: sorting"),
            self.doc(title="Retracted: sorting"),
        ]
        records = [
            self.compare(joint(), d, versions=["v1", "v2"] if i == 2 else None)
            for i, d in enumerate(docs)
        ]
        self.assertEqual(len({r["issues"][0] for r in records}), 5)
        loose = joint()
        loose["groups"] = []
        records.append(self.compare(loose, self.doc()))
        self.assertFalse(any(r["direct"] for r in records))
        print(
            "deferred |",
            len(records),
            "/",
            len(records),
            [r["issues"] for r in records[:-1]],
        )

    def test_blind_input_independent_of_predicted_winner(self):
        import json

        node = json.loads(stage3.EXAMPLE)["draft"]["result"]["branches"][0]["node"]
        neutral = v.neutral(node, "", {})
        node["hypotheses"][0]["prediction"] = "总体更好"
        node["question"] = "是总体更好吗？"
        self.assertEqual(neutral, v.neutral(node, "", {}))
