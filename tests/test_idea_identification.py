"""Independent stage 3 checks, using the stage 0 excerpts and the real workspace worker."""

import json
from copy import deepcopy
from pathlib import Path
from unittest import TestCase
from uuid import uuid4

import httpx
import test_idea_retrieval as materials
from sqlalchemy import func, select
from test_idea_workspace import BASELINE

from research_ledger import exploration
from research_ledger import idea_workspace as idea
from research_ledger.db import Candidate, DiscoveryJob, LedgerEvent, digest
from research_ledger.services import DomainError

EXAMPLE = Path(__file__).with_name("idea_stage3.json").read_text(encoding="utf-8")
COUNTS = BASELINE["D31"]["quote"]
PLACEMENT = "Fixture: larger objects failed more often at placement because of mechanical clearance."


class IdentificationTests(TestCase):
    def setUp(self):
        self.api = materials.RetrievalTests()
        self.api.setUp()
        self.addCleanup(self.api.doCleanups)
        self.h, self.t, self.s = self.api.h, self.api.t, self.api.s
        self.h.answer = self.mock_answer
        self.blind = False
        self.supplement = True
        self.off_topic = False
        self.example = json.loads(EXAMPLE)
        self.status = "verified"

    def message(self, *papers):
        if not papers:
            text = (
                PLACEMENT.ljust(700) + COUNTS
                if self.blind
                else COUNTS.ljust(700) + PLACEMENT
            )
            papers = [
                materials.study(
                    31, title="Sorting and pick-and-place", text=text, kind="full_text"
                )
            ]
        self.docs = self.api.select(*papers)
        self.seed = self.api.state()
        self.example = json.loads(EXAMPLE.replace("D31", self.docs[0].id))
        return self.docs

    def matrix(self):
        return self.api.send("只把这些文献整理成证据矩阵")

    @property
    def calls(self):
        return [m["task"] for m in self.h.messages]

    def mock_answer(self, content):
        task = content["task"]
        if task == "audit_design":
            return {"checked": [key for case in content["cases"] for key in case["hypotheses"]], "issues": [],
                    "orders": {"B1.H1": "A<C≈B", "B1.H2": "C≈A≈B"}}
        if task in {"matrix", "evidence"}:
            result = materials.extract(content)
            for n, s, source in zip(
                result["synthesis"]["work_notes"],
                result["screening"],
                content["papers"],
                strict=True,
            ):
                n.update(
                    task="三类物体的传送带抓放",
                    method="按尺寸统计失败",
                    data="未知",
                    finding="大件放置间隙会影响失败率。",
                )
                s["support"].pop("data")
                if (
                    task == "matrix"
                    and not self.blind
                    and len(source["evidence_catalog"]) > 1
                ):
                    n["quotes"].append(
                        {"document_id": n["document_id"], "segment_id": "s1"}
                    )
                    n["data"] = "每类共 720 次。"
                    s["support"].update(data=[0], finding=[0, 1])
                if task == "evidence":
                    n["finding"] = (
                        "各 720 次，三组各失败 27、42、56 次。"
                        if self.supplement
                        else "未知"
                    )
                    if not self.supplement:
                        s["support"].pop("finding")
                if self.off_topic or task == "evidence":
                    s["relevance"] = "off_topic" if self.off_topic else "method"
            return result
        if task == "diagnose":
            return self.example["diagnosis"]
        if task == "generate":
            return self.example["draft"]
        if task == "reassess_condition":
            return {
                "status": self.status,
                "reason": "图 7 的原始计数提供了所问的分母与失败次数。",
                "passage_ids": [content["passages"][0]["passage_id"]],
            }
        raise AssertionError(task)

    def identify(self, message="从这份矩阵找一个研究方向，不保存", **kw):
        data = self.h.enqueue(message, **kw)
        row = self.h.finish(data)
        self.assertEqual(
            row.status,
            "answered",
            (
                row.error,
                row.response.get("stop_reason"),
                row.calls[-1].get("validation_issues") if row.calls else None,
            ),
        )
        self.assertEqual(self.api.state(), self.seed)
        self.assertEqual(row.response["decision"]["next"], "answer")
        self.assertIn("identification", row.response)
        self.h.runner.execute_tool.assert_not_called()
        self.h.provider.search.assert_not_called()
        self.assertTrue(all(not c["tools_allowed"] for c in self.h.messages))
        self.assertEqual(
            self.s.scalar(select(func.count()).select_from(DiscoveryJob)), 0
        )
        return row

    def save(self, node, turn, draft, index):
        return idea.edit(
            self.s,
            self.t.project,
            self.t.actor,
            self.t.root_id,
            idea.Edit(
                request_id=uuid4(),
                node_id=node["id"],
                revision=node["revision"],
                action="save",
                turn_id=turn.request_id,
                draft_version=draft["version_id"],
                hypothesis_index=index,
            ),
        )

    def test_matrix_reused_adopt_and_confirm_h2_twice(self):
        self.message()
        matrix = self.matrix()
        self.assertEqual(self.calls, ["matrix"])
        row = self.identify(identification={"matrix_turn": matrix.request_id})
        info = row.response["identification"]
        self.assertEqual(self.calls, ["matrix", "diagnose", "generate"])
        self.assertTrue(info["handoffs"][0]["reused"])
        self.assertEqual(info["state"], "draft")
        self.assertEqual(len(info["drafts"]), 1)
        draft = info["drafts"][0]
        self.assertEqual(len(self.t.fetch()["nodes"]), 1)
        with self.assertRaisesRegex(DomainError, "idea_adopt_first"):
            self.save(self.t.n, row, draft, 1)
        with self.assertRaisesRegex(DomainError, "idea_confirmation_required"):
            exploration.promote(
                self.s,
                self.t.project,
                self.t.actor,
                draft["version_id"],
                exploration.PromoteInput(node_index=0, hypothesis_index=1),
            )
        self.s.rollback()
        adopted = self.t.edit(
            action="adopt",
            turn_id=row.request_id,
            suggestion_index=draft["suggestion_index"],
            draft_version=draft["version_id"],
        )
        node = adopted["nodes"][-1]
        self.assertEqual(node["question"], draft["idea"]["node"]["question"])
        with self.assertRaisesRegex(DomainError, "idea_hypothesis_required"):
            self.save(node, row, draft, None)
        self.assertEqual(self.api.state(), self.seed)
        for _ in range(2):
            view = self.save(node, row, draft, 1)
        self.assertEqual(self.h.counts()[1], self.seed[0][1] + 1)
        candidate = self.s.get(Candidate, view["nodes"][-1]["candidate_id"])
        self.assertTrue(candidate.content["hypothesis"].startswith("H2"))
        self.assertEqual(
            candidate.content["overturning_evidence"],
            draft["check"]["overturning_evidence"],
        )
        self.assertEqual(
            candidate.content["facets"]["target_outcome"],
            draft["idea"]["node"]["hypotheses"][1]["prediction"],
        )
        self.assertEqual(candidate.novelty, "unassessed")
        self.assertEqual(
            self.s.scalar(select(func.count()).select_from(DiscoveryJob)), 0
        )
        self.assertEqual(
            self.s.scalar(
                select(func.count())
                .select_from(LedgerEvent)
                .where(LedgerEvent.candidate_id == candidate.id)
            ),
            1,
        )
        self.assertEqual(len(self.calls), 3)
        print(
            "matrix reuse=1 diagnosis=1 generation=1 drafts=1 before_save=0 H2_submits=2 candidates_added=1 checks=0"
        )

    def missing(self):
        self.blind = True
        self.message()
        diagnosis = self.example["diagnosis"]
        diagnosis["paper_facts"] = [
            {
                "dimension": "finding",
                "statement": "大件放置可能受机械间隙影响。",
                "passage_ids": ["S1.P1"],
            }
        ]
        clue = diagnosis["clues"][0]
        clue["conditions"][0].update(
            status="unknown", source_ids=[], reason="当前矩阵没有各尺寸尝试次数。"
        )
        clue["status"] = "material_missing"
        diagnosis.update(clue_key="C1", condition_index=0)
        other = deepcopy(clue)
        other.update(key="C2", status="dismissed")
        other["conditions"][0].update(
            status="invalidates", source_ids=[self.docs[0].id]
        )
        diagnosis["clues"].append(other)

    def test_proposed_experiment_and_single_document_attribution(self):
        self.message()
        conditions = self.example["diagnosis"]["clues"][0]["conditions"]
        for condition, kind in zip(conditions, ("required_fact", "proposed_test"), strict=True):
            condition.pop("blocking")
            condition["kind"] = kind
        conditions[1]["question"] = "未来仿真中两种报警能否区分构成变化？"
        self.example["draft"]["result"]["branches"][0]["node"].pop("source_ids")
        result = self.identify().response["identification"]
        self.assertFalse(result["diagnosis"]["clues"][0]["conditions"][1]["blocking"])
        self.assertEqual(result["drafts"][0]["idea"]["node"]["source_ids"], [self.docs[0].id])
        self.assertNotIn("evidence", self.calls)
        print("future test: blocking=false inferred_sources=1 supplements=0")

    def test_multi_paper_draft_without_attribution_is_rejected(self):
        self.message(*(materials.study(i, text=COUNTS.ljust(700) + PLACEMENT, kind="full_text")
                       for i in (61, 62)))
        self.example["draft"]["result"]["branches"][0]["node"].pop("source_ids")
        row = self.h.finish(self.h.enqueue("请识别候选缺口"))
        self.assertEqual(row.status, "invalid")
        self.assertEqual(row.calls[-1]["validation_issues"][0]["type"], "unobserved_source")
        self.assertEqual([p["id"] for p in self.h.messages[-1]["supplied_sources"]], [self.docs[0].id])
        self.assertEqual({f["document_id"] for f in self.h.messages[-1]["matrix"]}, {self.docs[0].id})

    def test_one_supplement_returns_only_to_original_condition(self):
        self.missing()
        row = self.identify()
        info = row.response["identification"]
        self.assertEqual(
            self.calls,
            ["matrix", "diagnose", "evidence", "reassess_condition", "generate"],
        )
        self.assertEqual(info["diagnosis_number"], 2)
        self.assertEqual(
            info["before_update"]["clues"][1], info["diagnosis"]["clues"][1]
        )
        handoff = info["handoffs"][-1]
        self.assertEqual(handoff["parent"], row.response["receipt"]["receipt"])
        self.assertEqual((handoff["clue_key"], handoff["condition_index"]), ("C1", 0))
        self.assertNotIn(PLACEMENT, str(self.h.messages[2]))
        self.assertIn("Seven hundred and twenty", str(self.h.messages[3]["passages"]))
        self.h.enqueue(row.request["message"])
        self.assertIsNone(self.h.scheduler.run_once())
        self.assertEqual(self.calls.count("generate"), 1)
        print(
            "I4 -> R9 -> I4: supplement=1 changed=C1[0] C2=preserved duplicate_generation=0"
        )

    def test_single_missing_premise_without_model_pointer(self):
        self.missing()
        self.example["diagnosis"].update(clue_key=None, condition_index=None)
        result = self.identify().response["identification"]
        self.assertEqual(result["diagnosis_number"], 2)
        self.assertEqual(self.calls.count("evidence"), 1)

    def test_independent_order_mismatch_even_when_reviewer_lists_no_issue(self):
        self.message()
        draft = self.example["draft"]
        check = draft["checks"][0]
        check.pop("outcomes")
        check.update(primary_metric="重构误差", arm_names=["穷举基线", "近似解"])
        for h, scores in zip(draft["result"]["branches"][0]["node"]["hypotheses"], [[1,2],[2,1]], strict=True):
            h.pop("prediction")
            h["outcome"] = scores
        def review(content):
            if content["task"] == "audit_design":
                self.assertNotIn("interpretation", content["cases"][0]["experiment"])
                self.assertNotIn("prediction", str(content))
                return {"checked":["B1.H1", "B1.H2"], "orders":{"B1.H1":"A≈B","B1.H2":"A<B"}, "issues":[]}
            return self.mock_answer(content)
        self.h.answer = review
        info = self.identify().response["identification"]
        self.assertEqual((info["state"], len(info["design_audit"]["issues"])), ("zero", 2))
        print("independent order | hidden predictions=2 mismatches=2 drafts=0")

    def test_replication_preserves_measured_source_and_marks_partial_target(self):
        self.message()
        matrix = self.matrix()
        diagnostic = self.example["diagnosis"]
        clue = diagnostic.pop("clues")[0]
        diagnostic.update(clue=clue, observations=self.example["draft"]["result"]["observations"])
        diagnostic.pop("paper_facts")
        conditions = clue["conditions"]
        conditions.append(deepcopy(conditions[1]))
        for cond, kind in zip(conditions, ("required_fact", "prior_art", "proposed_test"), strict=True):
            cond.pop("source_ids")
            cond.pop("blocking")
            cond["kind"] = kind
        draft = self.example["draft"]
        draft["checks"][0].pop("outcomes")
        draft["checks"][0]["primary_metric"] = "误报率"
        for hyp, change in zip(draft["result"]["branches"][0]["node"]["hypotheses"],
                               ("lower","equivalent"), strict=True):
            hyp.pop("prediction")
            hyp["change"] = change
        def respond(content):
            if content["task"] == "audit_scope":
                return {"calculations":[], "blockers":[], "targets":[
                    {"target":content["question"][:2],"measurement":content["experiment"]["measurement"]},
                    {"target":content["question"][-2:],"measurement":""}]}
            if content["task"] == "audit_design":
                return {"checked":["B1.H1","B1.H2"],"issues":[],"orders":{"B1.H1":"B<A","B1.H2":"A≈B"}}
            return self.mock_answer(content)
        self.h.answer = respond
        row = self.identify(identification={"matrix_turn":matrix.request_id,"replication":True})
        info = row.response["identification"]
        self.assertTrue(info["drafts"][0]["replication"])
        self.assertEqual(info["drafts"][0]["check"]["outcomes"], ["B<A","A≈B"])
        self.assertEqual(row.response["receipt"]["status"], "partial")
        self.assertIn("局部复现未覆盖",row.response["reply"]["message"])
        print("replication | direct measurement retained, uncovered outcome=partial, independent orders matched")

    def test_missing_denominator_stops_without_retry(self):
        self.missing()
        self.supplement = False
        info = self.identify().response["identification"]
        self.assertEqual(info["state"], "zero")
        self.assertEqual(info["diagnosis"]["clues"][0]["status"], "material_missing")
        self.assertEqual(self.calls, ["matrix", "diagnose", "evidence"])
        self.assertTrue(info["missing"])
        print("missing denominator: material_missing supplements=1 drafts=0")

    def test_empty_or_noncomparable_materials_never_generate(self):
        self.off_topic = True
        self.message(
            *(
                materials.study(i, text=a["quote"], title=a["title"])
                for i, a in enumerate(BASELINE["sorting"]["materials"], start=80)
            )
        )
        row = self.identify()
        self.assertEqual(row.response["identification"]["state"], "zero")
        self.assertIn("偏题", row.response["reply"]["message"])
        self.assertEqual(self.calls, ["matrix"])
        self.off_topic = False
        self.message()
        self.example["diagnosis"].update(
            clues=[], summary="所给片段没有提及耗时，不能据此推断已有研究完全缺失。"
        )
        row = self.identify()
        self.assertEqual(row.response["identification"]["state"], "zero")
        self.assertEqual(self.calls.count("generate"), 0)
        print("off_topic=3 -> 0 drafts | empty clues -> generation_calls=0")

    def test_multi_goal_waits_for_bound_choice(self):
        self.message()
        second = deepcopy(self.example["diagnosis"]["clues"][0])
        second.update(key="C2", title="比较不同尺寸的放置故障发生时点")
        self.example["diagnosis"]["clues"].append(second)
        initial = self.identify()
        self.assertEqual(initial.response["identification"]["choices"], ["C1", "C2"])
        self.assertEqual(self.calls, ["matrix", "diagnose"])
        choice = {
            "selection_turn": initial.request_id,
            "clue_key": "C2",
            "diagnosis_number": 1,
        }
        with self.assertRaisesRegex(DomainError, "idea_selection_expired"):
            self.h.enqueue("选择线索", identification={**choice, "diagnosis_number": 2})
        row = self.identify("选择线索 C2 生成草稿", identification=choice)
        self.assertEqual(self.h.messages[-1]["selected_clue"]["key"], "C2")
        self.assertEqual(row.response["identification"]["state"], "draft")
        self.h.enqueue("重复选择 C2", identification=choice)
        self.assertIsNone(self.h.scheduler.run_once())
        self.assertEqual(self.calls, ["matrix", "diagnose", "generate"])
        print("two goals: paused=1 selected=C2 repeated_diagnosis=0 generated=1")

    def test_cw20_prose_and_incomplete_arm_order_stop(self):
        self.message()
        self.example["draft"]["checks"][0]["outcomes"] = [
            "C 的 forgetting 显著低于 B 且接近 0，B 与 A 接近",
            "B 的 forgetting 接近 A 且远高于 C",
        ]
        self.assertEqual(self.identify().response["identification"]["state"], "zero")
        for values, expected in ((["A<B", "C<B"], "zero"), (["A<B", "A<B<B"], "zero"),
                                 (["C<B≈A", "C<B<A"], "draft")):
            self.message()
            draft = self.example["draft"]
            draft["checks"][0].pop("outcomes")
            draft["checks"][0].pop("branch_index")
            for h, outcome in zip(draft["result"]["branches"][0]["node"]["hypotheses"], values, strict=True):
                h["outcome"] = outcome
            row = self.identify()
            self.assertEqual(row.response["identification"]["state"], expected)
        print("CW20 | prose=held inconsistent_arms=held repeated_arm=held distinct_order=draft")

    def test_one_structured_prediction_drives_sorted_arms_and_text(self):
        self.message()
        draft = self.example["draft"]
        check = draft["checks"][0]
        check.pop("outcomes")
        check.pop("branch_index")
        check.update(primary_metric="序列结束时的遗忘率", arm_names=["标准组", "关闭路由", "随机路由"])
        for h, groups in zip(draft["result"]["branches"][0]["node"]["hypotheses"],
                             [[["A"], ["C", "B"]], [["C", "B", "A"]]], strict=True):
            h.pop("prediction")
            h["outcome"] = groups
        result = self.identify().response["identification"]["drafts"][0]
        self.assertEqual(result["check"]["outcomes"], ["A<B≈C", "A≈B≈C"])
        self.assertIn("A（标准组） < B（关闭路由） ≈ C（随机路由）",
                      result["idea"]["node"]["hypotheses"][0]["prediction"])
        print("prediction | text and rank from one value: A<B≈C vs A≈B≈C")

    def test_metric_direction_and_falsification_share_the_same_contrast(self):
        from research_ledger import idea_identification as agent

        check = {"arm_names": ["A 均正确", "B 仅掩码错", "C 仅头错", "D 同时错"], "primary_metric": "末次成功率"}
        hypotheses = [{"outcome": [4, 2, 3, 1]}, {"outcome": [4, 3, 2, 1]}]
        agent.bind_predictions(check, hypotheses)
        rules = agent.contrast_rules(check["outcomes"], hypotheses, factorial_2x2=True)
        self.assertEqual(check["outcomes"], ["D<B<C<A", "D<C<B<A"])
        self.assertIn("H1 预期 B−C<0", rules)
        self.assertIn("H2 预期 B−C>0", rules)
        self.assertIn("交互对比为 D−B−C+A", rules)
        self.assertNotIn("D−B−C+A", agent.contrast_rules(check["outcomes"], hypotheses))
        self.assertIn("B−C的区间整体高于零", hypotheses[0]["falsification"])
        self.assertIn("B−C的区间整体低于零", hypotheses[1]["falsification"])
        two = [{}, {}]
        threshold = agent.contrast_rules(["A≈B", "B<A"], two)
        self.assertIn("H2 预期 A−B>δ", threshold)
        self.assertIn("低于δ", two[1]["falsification"])
        with self.assertRaisesRegex(ValueError, "invalid_prediction_arms"):
            agent.contrast_rules(["A≈B", "B<A"], two, factorial_2x2=True)
        print("CW20 success | H1 B-C<0 H2 B-C>0 reversed falsifiers=2/2")

    def test_reversed_rank_review_stops_before_preview(self):
        self.message()
        draft = self.example["draft"]
        check = draft["checks"][0]
        check.pop("outcomes")
        check.update(primary_metric="末次评估误报率", arm_names=["总报警", "分层报警"])
        for h, scores in zip(draft["result"]["branches"][0]["node"]["hypotheses"],
                             [[1, 2], [1, 1]], strict=True):
            h.pop("prediction")
            h["outcome"] = scores

        def review(content):
            if content["task"] == "audit_design":
                return {"checked": ["B1.H1", "B1.H2"], "issues": ["H1 的误报率方向与解释相反。"]}
            return self.mock_answer(content)

        self.h.answer = review
        row = self.identify()
        self.assertEqual(row.response["identification"]["state"], "zero")
        self.assertIn("方向与解释相反", row.response["reply"]["message"])
        self.assertFalse(row.response["identification"]["drafts"])
        self.assertEqual(self.calls.count("generate"), 1)
        print("opposite prediction flagged | preview=0 retry=0")

    def test_background_label_requires_measured_and_limited_baseline(self):
        from research_ledger import idea_identification as agent

        self.message()
        doc = self.docs[0]
        refs = {k: ["S1.P1"] for k in ("task", "method", "finding", "limitation")}
        row = {"document_id": doc.id, "relevance": "background", "refs": refs}
        self.assertIn(doc.id, agent.scope_docs({doc.id: doc}, [row]))
        refs.pop("limitation")
        self.assertFalse(agent.scope_docs({doc.id: doc}, [row]))
        print("background | measured baseline + cited limitation admitted | unsupported held")

    def test_unknown_prior_art_does_not_block_a_verified_observation(self):
        self.message()
        clue = self.example["diagnosis"]["clues"][0]
        clue["status"] = "material_missing"
        for cond, kind in zip(clue["conditions"], ["required_fact", "prior_art"], strict=True):
            cond.pop("blocking")
            cond["kind"] = kind
        row = self.identify()
        self.assertEqual(row.response["identification"]["state"], "draft")
        self.assertNotIn("evidence", self.calls)
        print("verified count + prior art pending | draft=1 supplement=0")

    def test_outcomes_stay_with_their_hypotheses(self):
        self.message()
        draft = self.example["draft"]
        draft["checks"][0].pop("outcomes")
        hypotheses = draft["result"]["branches"][0]["node"]["hypotheses"]
        for item, value in zip(hypotheses, ["A<B", "A≈B"], strict=True):
            item["outcome"] = value
        result = self.identify().response["identification"]
        self.assertEqual(result["drafts"][0]["check"]["outcomes"], ["A<B", "A≈B"])
        self.message()
        draft = self.example["draft"]
        draft["checks"][0].pop("outcomes")
        for item in draft["result"]["branches"][0]["node"]["hypotheses"]:
            item["outcome"] = "A≈B"
        self.assertEqual(self.identify().response["identification"]["state"], "zero")
        print("hypotheses=2 outcomes=2 duplicate_outcomes=blocked")

    def test_reverse_order_and_tied_groups_are_the_same_prediction(self):
        self.message()
        self.example["draft"]["checks"][0]["outcomes"] = ["C < B ≈ A", "A≈B>C"]
        result = self.identify().response["identification"]
        self.assertEqual(result["state"], "zero")
        self.assertFalse(result["drafts"])
        self.assertNotEqual(idea.identification.outcome("C < B ≈ A"), idea.identification.outcome("C < B < A"))
        print("CW20: C<B≈A and A≈B>C duplicate=blocked C<B<A distinct=kept")

    def test_null_generation_and_reworded_predictions_stop(self):
        for case in ("null", "identical", "paraphrase", "same_effect"):
            self.message()
            generation = self.example["draft"]
            hs = generation["result"]["branches"][0]["node"]["hypotheses"]
            if case == "null":
                generation.update(
                    result=None,
                    checks=[],
                    stop_reason="缺少能够区分两种解释的共同观测。",
                )
            if case == "identical":
                hs[1]["prediction"] = hs[0]["prediction"]
            if case == "paraphrase":
                hs[0]["prediction"] = "移动更新时机后，窗口超时率将会下降。"
                hs[1]["prediction"] = "移动更新时机后，窗口超时率将会降低。"
            if case == "same_effect":
                generation["checks"][0]["outcomes"] = ["降低", "下降"]
            row = self.identify()
            self.assertEqual(row.response["identification"]["state"], "zero", case)
            self.assertEqual(row.response["identification"]["drafts"], [])
            self.assertEqual(len(row.calls), 3)
            self.assertIsNone(self.h.scheduler.run_once())
        print("null + identical + paraphrase + same effect: 4/4 zero, retries=0")

    def test_chinese_opposite_predictions_and_three_pairwise_checks(self):
        self.message()
        output = self.example["draft"]["result"]
        node = output["branches"][0]["node"]
        node["hypotheses"][0]["prediction"] = "移动更新时机后，同等负载下超时率下降。"
        node["hypotheses"][1]["prediction"] = (
            "移动更新时机后，同等负载下超时率保持原样。"
        )
        self.example["draft"]["checks"][0]["outcomes"] = ["下降", "不变"]
        for i in (1, 2):
            branch = deepcopy(output["branches"][0])
            branch["node"]["question"] = f"变体{i}的标题不同，能否避免误报？"
            if i == 2:
                branch["node"]["assumption"] = (
                    "另一个前提要求每批样本有可靠的时间标记。"
                )
            output["branches"].append(branch)
            self.example["draft"]["checks"].append(
                {**self.example["draft"]["checks"][0], "branch_index": i}
            )
        output["comparisons"] = [
            {
                "left": i,
                "right": j,
                "relation": "distinct",
                "reason": "只改变题名时仍需程序判断是否存在实质差异。",
            }
            for i, j in ((0, 1), (0, 2), (1, 2))
        ]
        row = self.identify("请生成三个候选草稿")
        data = row.response["identification"]
        self.assertEqual(len(data["comparisons"]), 3)
        self.assertEqual(data["drafts"][1]["duplicate_of"], 0)
        self.assertEqual(data["comparisons"][0]["relation"], "same")
        self.assertEqual(len(row.response["receipt"]["resolved"]), 2)
        self.assertEqual(len(row.response["reply"]["suggestions"]), 2)
        print(
            "Chinese opposite outcomes=retained branches=3 pairs=3 title_duplicates=1"
        )

    def test_conflict_requires_independent_aligned_opposite_results(self):
        for case in (
            "version",
            "baseline",
            "timepoint",
            "denominator",
            "direction",
            "comparable",
        ):
            a = materials.study(55, kind="full_text", title="First experiment")
            b = materials.study(56, kind="full_text", title="Second experiment")
            if case == "version":
                b = b.model_copy(update={"url": a.url, "doi": a.doi, "version": "v2"})
            docs = self.message(a, b)
            d = self.example["diagnosis"]
            d["paper_facts"] = [
                {
                    "statement": "论文报告了各自设置中的对照结果。",
                    "passage_ids": [f"S{i}.P1"],
                    "dimension": "finding",
                }
                for i in [1, 2]
            ]
            d["clues"][0].update(
                basis="conflicting_results", source_ids=[doc.id for doc in docs]
            )
            arms = [
                {
                    "document_id": doc.id,
                    "passage_ids": [f"S{i}.P1"],
                    "baseline": "B",
                    "population": "包裹",
                    "metric": "误报率",
                    "denominator": "正常期窗口",
                    "timepoint": "24小时",
                    "direction": direction,
                    "uncertainty_checked": True,
                }
                for i, (doc, direction) in enumerate(zip(docs, ["lower", "higher"]), 1)
            ]
            if case in ("timepoint", "baseline", "denominator"):
                arms[1][case] = "其他口径"
            if case == "direction":
                arms[1]["direction"] = "lower"
            d["conflicts"] = [{"clue_key": "C1", "arms": arms}]
            self.example["draft"]["result"]["observations"] = d["observations"] = [
                {
                    "passage_id": f"S{i}.P1",
                    "observation": "已记录两个设置下的结果方向。",
                }
                for i in [1, 2]
            ]
            self.example["draft"]["result"]["branches"][0]["node"]["source_ids"] = [
                doc.id for doc in docs
            ]
            row = self.identify()
            self.assertEqual(
                row.response["identification"]["state"],
                "draft" if case == "comparable" else "zero",
                case,
            )
        self.assertEqual(self.calls.count("generate"), 1)
        print(
            "conflict: same_work/baseline/time/denominator/direction held=5/5 comparable_opposite=1/1"
        )

    def test_no_new_path_or_forbidden_supplement_stops(self):
        self.missing()
        row = self.identify("找一个研究方向，只看矩阵，不补读")
        self.assertEqual(row.response["identification"]["state"], "zero")
        self.assertEqual(self.calls, ["matrix", "diagnose"])

    def test_no_search_prevents_supplement_after_matrix(self):
        self.missing()
        matrix = self.matrix()
        row = self.identify("从这份矩阵找一个方向，禁止补证",
                            identification={"matrix_turn": matrix.request_id})
        self.assertIn("no_search", row.context["decision"]["limits"])
        self.assertEqual(self.calls, ["matrix", "diagnose"])
        info = row.response["identification"]
        self.assertEqual(info["state"], "zero")
        self.assertEqual(info["diagnosis"]["clues"][0]["status"], "material_missing")
        print("no supplement: diagnosis=1 extra_reads=0 drafts=0 status=material_missing")

    def test_explicit_limitation_and_tool_injection(self):
        self.message()
        self.example["diagnosis"]["clues"][0]["basis"] = "explicit_limitation"
        info = self.identify().response["identification"]
        self.assertEqual(info["state"], "zero")
        self.message()
        self.example["diagnosis"]["next_action"]["action"] = "search_public"
        row = self.h.finish(self.h.enqueue("请识别候选缺口"))
        self.assertEqual(row.status, "invalid")
        self.assertEqual(row.response["receipt"]["status"], "blocked")
        self.h.provider.search.assert_not_called()
        self.assertEqual(self.api.state(), self.seed)

    def test_original_topic_selected_hypothesis_and_stale_source(self):
        for stale in (False, True):
            self.message()
            self.example["draft"]["result"]["branches"][0]["node"]["question"] = (
                self.t.n["question"]
            )
            row = self.identify()
            draft = row.response["identification"]["drafts"][0]
            self.assertIsNone(draft["suggestion_index"])
            if stale:
                self.docs[0].parse_hash = digest("new parser")
                self.s.commit()
                with self.assertRaisesRegex(DomainError, "idea_material_changed"):
                    self.save(self.t.n, row, draft, 1)
                self.assertEqual(self.api.state(), self.seed)
            else:
                saved = self.save(self.t.n, row, draft, 0)
                self.assertEqual(
                    saved["nodes"][0]["saved_choice"]["hypothesis_index"], 0
                )
                with self.assertRaisesRegex(
                    DomainError, "idea_candidate_already_saved"
                ):
                    self.save(self.t.n, row, draft, 1)
        print(
            "original topic: explicit choice=1 stale_save=0 changed_hypothesis_after_save=blocked"
        )

    def test_late_result_cannot_change_tree(self):
        self.message()

        def change(content):
            if content["task"] == "generate":
                self.t.edit(action="revise", question="问题已重新选定，应当如何比较？")
            return self.mock_answer(content)

        self.h.answer = change
        row = self.h.finish(self.h.enqueue("帮我提出一个研究问题"))
        self.assertEqual(row.status, "interrupted")
        self.assertEqual(row.response["receipt"]["status"], "blocked")
        self.assertNotIn("identification", row.response)
        self.assertEqual(self.api.state(), self.seed)

    def test_retry_generation_restores_only_settled_diagnosis(self):
        self.message()
        matrix = self.matrix()
        request = {"matrix_turn": matrix.request_id}
        message = "从这份矩阵找一个研究方向"
        self.example["draft"]["checks"][0]["branch_index"] = 1
        failed = self.h.finish(self.h.enqueue(message, identification=request))
        self.assertEqual(failed.status, "invalid")
        self.assertIn("generation_checkpoint", failed.response)
        self.example["draft"]["checks"][0]["branch_index"] = 0
        resumed = self.identify(message, identification=request)
        self.assertEqual(self.calls, ["matrix", "diagnose", "generate", "generate"])
        self.assertEqual(resumed.context["identification"]["prior_calls"], 2)
        self.assertEqual(resumed.context["identification"]["prior_cost"], failed.reserved_usd)
        self.assertEqual(resumed.response["identification"]["resumed_from"], failed.request_id)
        self.assertEqual(resumed.response["identification"]["state"], "draft")
        self.assertNotIn("generation_checkpoint", resumed.response)
        self.assertEqual(len(resumed.calls), 1)
        self.h.enqueue(message, identification=request)
        self.assertIsNone(self.h.runner.run_once())
        print("draft retry | matrix=1 diagnose=1 generate=2 retry_calls=1 prior_cost=kept")

    def test_retry_accepts_settled_usage_but_not_unknown_charge(self):
        self.message()
        self.example["draft"]["checks"][0]["branch_index"] = 1
        message = "从这份矩阵找一个研究方向"
        failed = self.h.finish(self.h.enqueue(message))
        self.assertEqual(failed.status, "invalid")
        failed.reserved_usd = idea.base.AgentInput.model_fields["max_usd"].default
        self.s.commit()
        retry = self.h.finish(self.h.enqueue(message))
        self.assertEqual(retry.status, "invalid")
        self.assertEqual(self.calls, ["matrix", "diagnose", "generate", "generate"])
        retry.calls = [{**retry.calls[0], "usage_state": "unknown"}]
        self.s.commit()
        with self.assertRaisesRegex(DomainError, "idea_unsettled_call"):
            self.h.enqueue(message)
        print("draft retry | settled=continued unknown=stopped")

    def test_user_choice_continues_after_old_nominal_limit(self):
        self.message()
        clues = self.example["diagnosis"]["clues"]
        clues.append({**clues[0], "key": "C2", "title": "另一条需要独立选择的研究目标"})
        parent = self.identify()
        parent.reserved_usd = idea.base.AgentInput.model_fields["max_usd"].default
        self.s.commit()
        row = self.h.finish(
            self.h.enqueue(
                "选择 C2",
                identification={
                    "selection_turn": parent.request_id,
                    "clue_key": "C2",
                    "diagnosis_number": 1,
                },
            )
        )
        self.assertNotEqual(row.status, "limited")
        self.assertEqual(self.calls.count("generate"), 1)
        print("choice after prior costs | generation=1")

    def test_matrix_without_usage_cannot_start_paid_diagnosis(self):
        self.message()

        def omit_usage(request):
            content = json.loads(json.loads(request.content)["messages"][1]["content"])
            self.h.messages.append(content)
            result = json.dumps(self.mock_answer(content))
            return httpx.Response(200, json={"choices": [
                {"finish_reason": "stop", "message": {"content": result}}]})

        self.h.runner.transport = httpx.MockTransport(omit_usage)
        matrix = self.matrix()
        self.assertEqual(matrix.calls[0]["usage_state"], "unknown")
        with self.assertRaisesRegex(DomainError, "idea_unsettled_call"):
            self.h.enqueue("从这份矩阵识别候选缺口", identification={"matrix_turn": matrix.request_id})
        self.assertIsNone(self.h.scheduler.run_once())
        self.assertEqual(self.calls, ["matrix"])
        print("matrix usage=unknown subsequent_diagnosis=0")

    def test_no_new_search_can_still_use_settled_matrix(self):
        self.message()
        matrix = self.matrix()
        row = self.identify("不查新文献，基于已有成果找一个研究方向")
        self.assertEqual(row.context["identification"]["matrix_turn"], matrix.request_id)
        self.assertEqual(row.response["identification"]["state"], "draft")
        self.assertEqual(self.calls, ["matrix", "diagnose", "generate"])
        print("matrix usage=known reused=1 new_searches=0 drafts=1")

    def test_repeated_condition_does_not_replay_unsettled_diagnosis(self):

        self.message()
        self.matrix()

        def timeout(_request):
            raise httpx.ReadTimeout("unknown outcome")

        self.h.runner.transport = httpx.MockTransport(timeout)
        message = "先用仿真，从这份矩阵找一个研究方向"
        first = self.h.finish(self.h.enqueue(message))
        self.assertEqual(first.status, "unknown")
        self.assertEqual(len(first.calls), 1)
        with self.assertRaisesRegex(DomainError, "idea_unsettled_call"):
            self.h.enqueue(message)
        self.assertIsNone(self.h.scheduler.run_once())
        print("same condition + new request id: unknown_attempts=1 replay=0")

    def test_two_citations_of_one_span_keep_both_matrix_fields(self):
        self.message()

        def repeated_quote(content):
            result = self.mock_answer(content)
            if content["task"] == "matrix":
                quotes = result["synthesis"]["work_notes"][0]["quotes"]
                quotes.append(quotes[0])
                result["screening"][0]["support"]["data"] = [2]
            return result

        self.h.answer = repeated_quote
        self.matrix()
        self.identify()
        proof = self.h.messages[1]
        fields = {item["field"]: item["passage_ids"] for item in proof["matrix"]}
        self.assertEqual(set(fields), {"task", "method", "finding", "data"})
        self.assertEqual(fields["data"], ["S1.P1"])
        self.assertEqual(fields["finding"], ["S1.P1", "S1.P2"])
        self.assertEqual(len(proof["supplied_sources"][0]["passages"]), 2)
        print("shared quote: matrix_fields=4 retained=4 unique_passages=2")

    def test_repeat_proposal_reuses_version(self):
        self.message()
        self.matrix()
        first = self.identify()
        second = self.identify("再提出一个研究问题，保持相同对照")
        info = second.response["identification"]
        self.assertEqual(info["state"], "reused")
        self.assertEqual(
            info["references"][0]["version_id"],
            first.response["identification"]["drafts"][0]["version_id"],
        )
        self.assertFalse(info["drafts"])

    def test_composition_only_shift_and_cancelling_subgroups(self):
        rates = [n / 720 for n in (27, 42, 56)]

        def mean(values):
            return sum(values) / len(values)

        shifted = sum(w * r for w, r in zip((0.10, 0.20, 0.70), rates, strict=True))
        self.assertAlmostEqual(100 * (shifted - mean(rates)), 1.199, places=3)
        opposite = [rates[0] + 0.01, rates[1], rates[2] - 0.01]
        self.assertAlmostEqual(mean(opposite), mean(rates))
        self.assertNotEqual(rates, opposite)
        self.message()
        row = self.identify()
        node = row.response["identification"]["drafts"][0]["idea"]["node"]
        self.assertIn("构成", node["hypotheses"][0]["explanation"])
        self.assertIn("放置", node["hypotheses"][1]["explanation"])
        self.assertNotIn("70%", self.docs[0].text)
        print(
            f"D31 fixture: equal_mix={mean(rates):.3%} hypothetical={shifted:.3%} cancelling_delta={mean(opposite) - mean(rates):.3%}"
        )

    def test_no_selected_materials_is_blocked_without_calls(self):
        self.api.select()
        self.seed = self.api.state()
        result = self.identify("帮我找一个能被验证的空白")
        self.assertEqual(result.response["receipt"]["status"], "blocked")
        self.assertFalse(self.calls)
