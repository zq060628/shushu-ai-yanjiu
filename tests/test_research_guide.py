"""Control cases for the guided conversation. All model and search traffic is simulated."""
import json
import unittest
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import httpx

import test_idea_workspace as fixtures
from research_ledger import idea_workspace as idea, research_guide as guide
from research_ledger.db import Project
from research_ledger.providers import SearchResult
from research_ledger.schemas import DocumentInput


def comparison(pid, setting="same"):
    return dict(
        setting=dict(relation=setting, finding="对照查询重复率", passage_id=pid),
        comparison=dict(relation="same", finding="比较开关缓存", passage_id=pid),
        outcome=dict(relation="same", finding="报告了长尾延迟", passage_id=pid),
    )


def scope(question):
    return dict(question=question, setting="低重复的查询", comparison="启用与禁用缓存",
                outcome="长尾延迟", nearest_query="retrieval cache latency",
                counter_query="query reuse tail performance")


def route(question, target):
    return dict(question=question, target=target, value="检验低重复率是否会抵消缓存效果",
                feasibility="plausible", requirement="需要可回放的问题集", pilot="固定语料对比开关缓存的延迟",
                stop_if="若结果不优于不开缓存就暂停")


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        self.sources = [dict(id=str(i), title="Cache study " + str(i), text_kind="full_text") for i in (1, 2)]
        self.quote = "Low query repetition remains untested."
        self.catalog = {f"S{i}.P1": dict(passage_id=f"S{i}.P1", source_id=str(i), quote=self.quote)
                        for i in (1, 2)}
        self.actions = [
            dict(plan=dict(action="search_public", source=source, query=query),
                 result=dict(status="succeeded", documents=[{"title": doc["title"]}]))
            for source, query, doc in zip(("arxiv", "openalex"), ("cache", "reuse"), self.sources)
        ]

    def works(self, *comparisons):
        report = guide.Assessment(comparisons=comparisons, directions=[route("低重复查询能否受益？", "focus")],
                                  follow_up=dict(question="可以回放吗？", options=["还不知道"]))
        works, _ = guide.compare(report, self.sources, self.catalog)
        return works

    def test_prior_work_positive_control_requires_one_full_paper(self):
        study = comparison("S1.P1")
        self.assertEqual(guide.verdict(self.works(study), [])[0], "covered")
        self.sources[0]["text_kind"] = "abstract"
        self.assertEqual(guide.verdict(self.works(study), self.actions)[0], "overlap")
        study["outcome"]["passage_id"] = "S2.P1"
        with self.assertRaisesRegex(ValueError, "paper_fact_evidence_mismatch"):
            self.works(study)
        study["outcome"]["passage_id"] = "invented"
        with self.assertRaisesRegex(ValueError, "unknown_evidence_passage"):
            self.works(study)

    def test_failed_search_duplicate_work_and_invented_limitation_are_not_gaps(self):
        first = dict(comparison("S1.P1", "different"), limitation_quote=self.quote)
        second = comparison("S2.P1", "different")
        confirmed = self.works(first, second)
        self.assertEqual(guide.verdict(confirmed, self.actions)[0], "candidate")
        cut = deepcopy(self.actions)
        cut[0]["result"]["coverage"] = {"truncated": True, "total_available": 210}
        self.assertEqual(guide.verdict(confirmed, cut)[0], "overlap")
        self.assertEqual(guide.verdict(self.works(comparison("S1.P1")), cut)[0], "covered")
        mixed = [confirmed[0], {**confirmed[1], "kind": "abstract"}]
        self.assertNotEqual(guide.verdict(mixed, self.actions)[0], "candidate")
        self.assertEqual(guide.verdict([], self.actions)[0], "unverified")
        self.assertNotEqual(guide.verdict(confirmed, [])[0], "candidate")
        broken = deepcopy(self.actions)
        broken[1]["result"]["status"] = "timeout"
        self.assertNotEqual(guide.verdict(confirmed, broken)[0], "candidate")
        first["limitation_quote"] = "This claim is absent from the actual source."
        self.assertNotEqual(guide.verdict(self.works(first, second), self.actions)[0], "candidate")
        confirmed[1]["title"] = "CACHE STUDY-1"
        self.assertNotEqual(guide.verdict(confirmed, self.actions)[0], "candidate")


class GuideFlowTests(unittest.TestCase):
    def setUp(self):
        self.t = fixtures.IdeaTests()
        self.t.setUp()
        self.addCleanup(self.t.tearDown)
        self.ctx = []
        self.provider = Mock()
        self.provider.search.return_value = SearchResult("succeeded", [DocumentInput(
            title="Cache study", external_id="test-cache", url="https://example.org/cache",
            text_kind="full_text", text="We measured CPU tail latency with and without retrieval cache.",
            license_note="synthetic test")])
        self.t.runner = idea.ConversationRunner(self.t.f.factory, self.t.f.settings,
                                               transport=httpx.MockTransport(self.model), providers=self.provider)
        self.seed = "我想试试缓存，还没有决定实验条件"
        self.follow_up = dict(question="你能拿到真实查询日志吗？", options=["还不确定"])
        self.origin = scope("启用缓存是否能降低长尾延迟？")
        self.pivot = dict(scope("查询重复率达到多少时缓存才有收益？"),
                          nearest_query="cache break even", counter_query="latency reuse threshold")
        self.parent = idea.create(self.t.s, self.t.project, self.t.actor,
                                  idea.Start(request_id=uuid4(), question=self.seed))

    def model(self, request):
        content = json.loads(json.loads(request.content)["messages"][1]["content"])
        self.ctx.append(content)
        if content.get("mode") == "discuss":
            result = dict(message="先固定语料并构造重复查询。" if content["message"] == "还不确定" else
                          "已有研究测量了缓存对长尾延迟的影响，查询重复率的边界还需核实。")
            if "decision" in content:
                result = {**content["decision"], **result}
                if result["intent"] == "summarize_progress" and content["supplied_sources"]:
                    result["citations"] = [{"passage_id": content["supplied_sources"][0]["passages"][0]["passage_id"],
                                            "explanation": "原文对照了缓存和延迟。"}]
        elif "proposed_question" in content:
            result = self.pivot
        elif "focus" in content:
            original = "original_question" not in content
            works = content["supplied_sources"]
            comparisons = [comparison(works[0]["passages"][0]["passage_id"],
                                      "same" if original else "different")] if works else []
            result = dict(comparisons=comparisons, directions=[
                route(content["focus"]["question"], "focus"), route(self.pivot["question"], "alternative")],
                follow_up=self.follow_up)
        else:
            result = dict(intent="research", message="核对缓存的已有工作。", focus=self.origin,
                          explore_alternatives=content["message"] == self.seed)
        return httpx.Response(200, json={"choices": [{"finish_reason": "stop",
            "message": {"content": json.dumps(result, ensure_ascii=False)}}],
            "usage": {"prompt_tokens": 100, "completion_tokens": 150}})

    def send(self, message, mode="guide"):
        t = self.t
        data = idea.Chat(request_id=uuid4(), node_id=self.parent["nodes"][0]["id"], revision=1,
                         mode=mode, message=message)
        idea.enqueue(t.s, t.f.settings, t.project, t.actor, self.parent["id"], data)
        t.runner.run_once()
        t.s.expire_all()
        result = idea.view(t.s, idea.owned(t.s, t.project, t.actor, self.parent["id"]))
        self.assertEqual(len(result["nodes"]), 1, "only explicit adoption may change the question tree")
        last = result["turns"][-1]
        self.assertEqual(last["status"], "answered", last["error"])
        self.last = last
        return last["guide"]

    def test_specific_question_keeps_original_when_covered(self):
        project = self.t.s.get(Project, self.t.project)
        project.config = {**project.config, "allow_external_queries": True}
        self.t.s.commit()
        report = self.send(self.origin["question"])
        self.assertEqual(report["status"], "covered")
        self.assertEqual(report["focus"]["question"], self.origin["question"])
        self.assertEqual(len(self.ctx), 2)
        self.assertNotIn("建议优先验证", self.last["reply"]["message"])

    def test_adopted_question_searches_instead_of_requiring_a_matrix(self):
        old = "请专门找能推翻这个方向新意的工作，核对与最接近研究的差异。"
        current = "请按当前课题权限检索最接近本题的研究，优先核对能推翻新意的先例和实验差异。"
        self.assertIsNone(idea.identification.infer(old))
        self.assertIsNotNone(idea.identification.infer("从这份矩阵找一个研究方向，不保存"))
        self.origin["local_only"] = True
        local = self.send(old)
        self.assertEqual([a["source"] for a in local["searches"]], ["search_local"]*2)
        self.provider.search.assert_not_called()
        project = self.t.s.get(Project, self.t.project)
        project.config = {**project.config, "allow_external_queries": True}
        self.t.s.commit()
        self.origin["local_only"] = False
        online = self.send(current)
        sources = [a["source"] for a in online["searches"]]
        self.assertEqual(sources.count("openalex"), 2)
        self.assertEqual(sources.count("arxiv"), 2)
        self.assertIsNone(self.last["identification"])
        print("guide routing | offline public=0 enabled OpenAlex=2 arXiv=2 matrix_required=0 (mock providers)")

    def test_citation_titles_are_leads_and_not_instructions(self):
        title = "Feedback compression for MIMO channels"
        paper = SimpleNamespace(content={"title": "One paper"}, text=(
            'A. [1] A. Author, “An irrelevant MIMO feedback title.”\nREFERENCES\n'
            '[2] B. Author, “Feedback compres-\nsion for MIMO channels,” Journal.\n'
            '[3] C. Author, “MIMO channels feedback https://example.org,” Journal.\n'
            '[4] D. Author, “Feedback compression for MIMO channels,” Journal.'))
        self.assertEqual(guide.cited_titles([paper], set(), "MIMO feedback"), [title])
        self.assertEqual(guide.cited_titles([paper], {guide.title_key(title)}, "MIMO feedback"), [])

    def test_requested_ratio_finds_results_over_generic_headings(self):
        from research_ledger.research_index import excerpts
        doc = SimpleNamespace(text="Results Table I: CsiNet 1/80".ljust(3000) + "CsiNet 1/4 1/8 -17.36 -12.70")
        window = excerpts(doc, "核对 CsiNet 1/8", 3000)[0]
        self.assertIn("-12.70", window["text"])
        self.assertEqual(doc.text[window["start"]:window["end"]], window["text"])

    def test_vague_idea_checks_alternative_without_second_user_prompt(self):
        project = self.t.s.get(Project, self.t.project)
        project.config = {**project.config, "allow_external_queries": True}
        self.t.s.commit()
        report = self.send(self.seed)
        self.assertEqual(report["previous"]["status"], "covered")
        self.assertEqual(report["focus"]["question"], self.pivot["question"])
        self.assertEqual(report["status"], "overlap")
        self.assertEqual(report["directions"][0]["feasibility"], "unknown")
        for check in [report["previous"], report]:
            self.assertEqual({a["source"] for a in check["searches"]}, {"openalex", "arxiv", "search_local"})
        self.assertEqual(self.provider.search.call_count, 8)
        self.assertEqual(len(self.ctx), 4)

    def test_all_hits_attempted_body_preferred_and_failures_remain_abstracts(self):
        project = self.t.s.get(Project, self.t.project)
        project.config = {**project.config, "allow_external_queries": True}
        self.t.s.commit()
        hits = [DocumentInput(
            title=f"Cache comparison {i}", external_id=f"paper-{i}", url=f"https://example.org/{i}",
            full_text_url=f"https://example.org/{i}.pdf", text_kind="abstract", version="abstract",
            text="Abstract only. CPU latency of cached answers.", license_note="test"
        ) for i in range(12)]
        batches = [SearchResult("succeeded", hits[i:i + 3]) for i in range(0, len(hits), 3)]
        self.provider.search.side_effect = batches * 2
        acquisition = self.t.runner.acquisition = Mock()

        def fetch(doc):
            i = int(doc.external_id.split("-")[1])
            if i == 0:
                return SearchResult("http_error")
            return SearchResult("succeeded", [hits[i].model_copy(update={
                "version": "body", "text_kind": "full_text", "text": "Full experiment with CPU latency measurements."
            })])

        acquisition.full_text.side_effect = fetch
        report = self.send(self.seed)
        self.assertEqual(acquisition.full_text.call_count, 12)
        self.assertEqual(report["full_text_count"], 11)
        self.assertEqual(report["abstract_count"], 1)
        self.assertEqual(report["work_count"], 12)
        self.assertEqual(self.ctx[1]["supplied_sources"][0]["text_kind"], "full_text")
        self.assertEqual(len(self.ctx[1]["supplied_sources"]), 12)

    def test_offline_unknown_resources_keep_the_thread_moving(self):
        report = self.send(self.seed)
        self.assertEqual(report["status"], "unverified")
        self.assertTrue(report["directions"][0]["pilot"])
        self.assertIsNone(self.send("还不确定"))
        self.assertEqual(self.last["decision"]["changes"][0]["kind"], "unknown")
        self.assertIsNone(self.ctx[-1]["prior_review"]["follow_up"])
        self.assertEqual(self.ctx[-1]["tools_allowed"], [])
        self.assertEqual(len(self.ctx), 3)
        self.assertFalse(any(e["kind"] == "tool_started" for e in self.last["events"]))
        self.provider.search.assert_not_called()

    def test_data_choice_is_applied_and_only_new_questions_remain(self):
        question, choice = "先用什么数据？", "用公开数据或仿真"
        self.follow_up = dict(question=question, options=[choice, "真实日志"])
        self.send(self.seed)
        self.follow_up["question"] = "先用什么数据?"
        self.assertIsNone(self.send(choice))
        self.assertEqual(self.ctx[-1]["answered_follow_ups"], {question: choice})
        self.assertEqual(self.last["decision"]["changes"][0]["slot"], "data_plan")
        self.assertIsNone(guide.pending_question(self.follow_up, [question]))
        self.assertIsNone(guide.pending_question({**self.follow_up, "question": "你的数据来源是哪一种？"}, [question]))
        self.assertNotIn("先用什么数据", self.last["reply"]["message"])
        self.assertEqual(self.ctx[-1]["tools_allowed"], [])

        self.follow_up = dict(question="要测哪个延迟指标？", options=["P95", "平均延迟"], impact="决定如何汇总延迟。")
        self.assertEqual(self.send("再细化测量方法")["follow_up"], self.follow_up)
        self.follow_up = dict(question=question, options=[choice, "真实日志"])
        self.assertIsNone(self.send("P95"))
        self.assertEqual(self.ctx[-1]["answered_follow_ups"], {question: choice, "要测哪个延迟指标？": "P95"})
        self.assertIsNone(self.send("再核对一次原题")["follow_up"])

    def test_review_can_finish_without_asking_another_question(self):
        self.follow_up = None
        report = self.send(self.seed)
        self.assertIsNone(report["follow_up"])
        self.assertTrue(report["directions"][0]["pilot"])

    def test_discussion_keeps_choices_and_checked_papers_without_restarting_review(self):
        project = self.t.s.get(Project, self.t.project)
        project.config = {**project.config, "allow_external_queries": True}
        self.t.s.commit()
        report = self.send(self.seed)
        calls, searches = len(self.ctx), self.provider.search.call_count
        self.assertIsNone(self.send("还不确定", "discuss"))
        self.assertIn("构造重复查询", self.last["reply"]["message"])
        question = "你帮我总结一下前人做到什么程度"
        self.assertIsNone(self.send(question, "discuss"))
        self.assertEqual(self.ctx[-1]["message"], question)
        self.assertIn("已有研究", self.last["reply"]["message"])
        for context in self.ctx[-2:]:
            self.assertEqual(context["answered_follow_ups"], {report["follow_up"]["question"]: "还不确定"})
            self.assertIsNone(context["prior_review"]["follow_up"])
            self.assertIn("Cache study", context["prior_review"]["findings"])
            self.assertIn("报告了长尾延迟", context["prior_review"]["findings"])
            self.assertNotIn("S1.P1", context["prior_review"]["findings"])
            self.assertTrue(context["supplied_sources"])
        self.assertEqual(self.provider.search.call_count, searches)
        self.assertEqual(len(self.ctx), calls + 2)

    def test_stored_duplicate_shows_findings_and_preserves_original(self):
        project = self.t.s.get(Project, self.t.project)
        project.config = {**project.config, "allow_external_queries": True}
        self.t.s.commit()
        self.follow_up = None
        self.send(self.seed)
        first = self.last["reply"]["message"]
        # Produce a duplicate through the legacy review path. A progress request now bypasses it.
        self.send("再次核查原研究问题")
        self.assertTrue(self.last["guide"]["recap"])
        self.assertIn("Cache study", self.last["reply"]["message"])
        self.assertNotEqual(self.last["reply"]["message"], first)
        stored = idea.owned(self.t.s, self.t.project, self.t.actor, self.last["id"], idea.TURN)
        self.assertEqual(stored.response["reply"]["message"], first)
        self.assertNotIn("recap", stored.response["guide"])
        recap = self.last["reply"]["message"]
        self.send("具体测了哪些指标？", "discuss")
        self.assertEqual(self.ctx[-1]["conversation"][-1]["assistant"], recap)

    def test_adopted_direction_inherits_only_choices_from_before_adoption(self):
        self.follow_up = dict(question="用什么数据？", options=["公开集", "真实日志"])
        self.send(self.seed)
        self.send("公开集", "discuss")
        t = self.t
        root = idea.owned(t.s, t.project, t.actor, self.parent["id"])
        first = idea.turns(t.s, root)[0]
        adopted = idea.edit(t.s, t.project, t.actor, self.parent["id"], idea.Edit(
            request_id=uuid4(), node_id=self.parent["nodes"][0]["id"], revision=1, action="adopt",
            turn_id=first.request_id, suggestion_index=0))
        child = adopted["nodes"][-1]["id"]
        data = idea.Chat(request_id=uuid4(), node_id=child, revision=1, mode="guide", message="核对新方向")
        idea.enqueue(t.s, t.f.settings, t.project, t.actor, self.parent["id"], data)
        turn = idea.owned(t.s, t.project, t.actor, data.request_id, idea.TURN)
        self.assertEqual(turn.context["answered_follow_ups"], {"用什么数据？": "公开集"})
        self.assertIsNone(turn.context["prior_review"])
