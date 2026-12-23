import copy
import json
import unittest
import re
from collections import Counter
from pathlib import Path
from unittest.mock import Mock
from uuid import uuid4

import httpx
from sqlalchemy import select, func
from fastapi.testclient import TestClient

import test_exploration as fixtures
from research_ledger import idea_workspace as idea, assistant
from research_ledger.api import create_app
from research_ledger.db import Actor, AssistantTurn, Candidate, Comparison, Document, Membership, digest
from research_ledger import research_guide as guide
from research_ledger.scheduler import FairScheduler
from research_ledger.services import DomainError


class IdeaTests(unittest.TestCase):
    def setUp(self):
        self.f = fixtures.ExplorationTests(); self.f.setUp()
        self.s, self.project, self.actor = self.f.session, self.f.project.id, self.f.actor.id
        self.root = idea.create(self.s, self.project, self.actor, idea.Start(request_id=uuid4(),
            question="信道估计误差为什么会随移动速度变化？", document_ids=[self.f.doc.id], constraints="固定导频配置"))
        self.root_id = self.root["id"]; self.n = self.root["nodes"][0]
        self.reply = {"message":"可以从估计方法对变化速度的适用条件继续调查。", "suggestions":[{
            "question":"固定导频条件下，估计方法的跟踪能力是否限制误差？", "reason":"区分导频变化与方法跟踪能力的影响。",
            "constraints":"固定导频配置", "kind":"branch"}], "citations":[{"passage_id":"S1.P1","explanation":"这是当前材料中的原文观察，不能据此确认研究空白。"}], "next_action":None,"candidate":None}
        self.sent=0;self.bodies=[]
        def handler(request):
            self.sent+=1;self.bodies.append(json.loads(request.content))
            return httpx.Response(200,json={"choices":[{"finish_reason":"stop","message":{"content":json.dumps(self.reply,ensure_ascii=False)}}],"usage":{"prompt_tokens":100,"completion_tokens":500}})
        self.runner=idea.ConversationRunner(self.f.factory,self.f.settings,transport=httpx.MockTransport(handler))

    def tearDown(self): self.f.tearDown()

    def fetch(self):
        self.s.expire_all()
        return idea.view(self.s,idea.owned(self.s,self.project,self.actor,self.root_id))

    def chat(self,**kw):
        data=idea.Chat(request_id=uuid4(),node_id=self.n["id"],revision=1,message="我怀疑是方法跟踪能力不足，请保留导频条件。",**kw)
        idea.enqueue(self.s,self.f.settings,self.project,self.actor,self.root_id,data)
        self.runner.run_once();return data,self.fetch()

    def edit(self,**kw):
        return idea.edit(self.s,self.project,self.actor,self.root_id,idea.Edit(request_id=uuid4(),node_id=self.n["id"],revision=1,**kw))

    def test_saved_project_requests_are_local_conversation_turns(self):
        for message in ("查看调研进度与结果", "查看候选方向", "查看实验方案", "查看调用费用", "查看课题文件"):
            data = idea.Chat(request_id=uuid4(), node_id=self.n["id"], revision=1, message=message)
            result = idea.enqueue(self.s, self.f.settings, self.project, self.actor, self.root_id, data)
            turn = result["turns"][-1]
            self.assertEqual(turn["status"], "answered")
            self.assertTrue(turn["reply"]["message"])
            self.assertEqual(turn["decision"]["intent"], "read_project")
            self.assertEqual(turn["cost"], 0)
        self.assertEqual(len(self.fetch()["turns"]), 5)
        self.assertIsNone(self.runner.run_once())
        self.assertEqual(self.sent, 0)
        print("PASS 5 read-only chat turns, 0 model calls")

    def test_research_topic_dispatches_to_central_survey(self):
        data = idea.Chat(request_id=uuid4(), node_id=self.n["id"], revision=1,
                         message="发现方向：深度图缺失下的机械臂抓取")
        idea.enqueue(self.s, self.f.settings, self.project, self.actor, self.root_id, data)
        turn = idea.owned(self.s, self.project, self.actor, data.request_id, idea.TURN)
        self.assertEqual(turn.context["decision"]["next"], "survey")
        self.assertEqual(turn.context["survey"]["stage"], "full")
        self.assertEqual(self.sent, 0)
        print("PASS topic -> central -> survey")

    def test_discuss_never_mutates_tree_and_adoption_is_idempotent(self):
        data,result=self.chat()
        self.assertEqual(len(result["nodes"]),1)
        self.assertEqual(result["turns"][0]["status"],"answered")
        self.assertIn(result["turns"][0]["evidence"][0]["quote"],self.f.doc.text)
        idea.enqueue(self.s,self.f.settings,self.project,self.actor,self.root_id,data)
        self.assertIsNone(self.runner.run_once());self.assertEqual(self.sent,1)
        adopted=self.edit(action="adopt",turn_id=data.request_id)
        self.assertEqual(len(adopted["nodes"]),2)
        self.assertEqual(adopted["nodes"][1]["origin"],"discussed")
        self.assertEqual(len(self.edit(action="adopt",turn_id=data.request_id)["nodes"]),2)
        self.assertEqual(len(assistant.history(self.s,self.project,self.actor)),0)

    def test_revision_blocks_old_suggestions_and_preserves_history(self):
        data,result=self.chat()
        revised=self.edit(action="revise",question="低信噪比条件下哪些方法能够保持跟踪能力？",reason="我更关心低信噪比场景",constraints="低信噪比，固定导频")
        self.assertEqual(revised["nodes"][0]["revision"],2)
        self.assertEqual(revised["nodes"][0]["versions"][0]["question"],self.n["question"])
        with self.assertRaises(DomainError): self.edit(action="adopt",turn_id=data.request_id)
        with self.assertRaises(DomainError):
            idea.edit(self.s,self.project,self.actor,self.root_id,idea.Edit(request_id=uuid4(),node_id=self.n["id"],revision=2,action="adopt",turn_id=data.request_id))
        new=idea.Chat(request_id=uuid4(),node_id=self.n["id"],revision=2,message="请解释当前问题")
        idea.enqueue(self.s,self.f.settings,self.project,self.actor,self.root_id,new);self.runner.run_once()
        content=json.loads(self.bodies[-1]["messages"][1]["content"])
        self.assertEqual(content["current_node"]["constraints"],"低信噪比，固定导频")

    def test_tool_permissions_and_forged_citations_fail_without_mutation(self):
        self.reply["citations"][0]["passage_id"]="invented"
        data,result=self.chat()
        self.assertEqual(result["turns"][0]["status"],"invalid")
        with self.assertRaises(DomainError):self.edit(action="adopt",turn_id=data.request_id)
        self.assertEqual(len(result["nodes"]),1)

    def test_prepare_then_save_and_duplicate_save(self):
        node=copy.deepcopy(self.f.reply["nodes"][0]);node["question"]=self.n["question"]
        node.pop("source_ids")  # Source IDs are reconstructed from verified passages.
        self.reply.update(candidate=node,suggestions=[])
        data,result=self.chat(mode="prepare")
        self.assertEqual(result["turns"][0]["status"],"answered")
        self.assertEqual(result["turns"][0]["reply"]["candidate"]["source_ids"],[self.f.doc.id])
        self.assertEqual(self.s.scalar(select(func.count()).select_from(Candidate)),1)
        saved=self.edit(action="save",turn_id=data.request_id,hypothesis_index=1)
        cid=saved["nodes"][0]["candidate_id"]
        self.assertTrue(cid)
        self.assertEqual(self.edit(action="save",turn_id=data.request_id,hypothesis_index=1)["nodes"][0]["candidate_id"],cid)
        self.assertEqual(self.s.scalar(select(func.count()).select_from(Candidate)),2)
        self.assertEqual(self.s.get(Candidate,cid).novelty,"unassessed")

    def test_investigate_runs_tool_and_preserves_actual_observation(self):
        plan={"action":"read_document","reason":"需要核对方法在不同条件下的描述。","target_gap":"核对原文中实际报告的观测条件","query":"OFDM", "document_id":self.f.doc.id}
        self.reply["next_action"]=plan
        original=self.runner.tool
        def tool(*args):
            self.reply["next_action"]=None
            return original(*args)
        self.runner.tool=tool
        _,result=self.chat(mode="investigate")
        self.assertEqual(self.sent,2)
        self.assertEqual(result["turns"][0]["status"],"answered")
        self.assertTrue(any(e["kind"]=="tool_finished" for e in result["turns"][0]["events"]))
        self.assertEqual(len(result["nodes"]),1)

    def test_new_conversation_defaults_and_explicit_local_policy(self):
        with TestClient(create_app(self.f.settings), headers={"Authorization":"Bearer test-token"}) as client:
            project = client.post("/api/projects", json={"name":"新对话"}).json()
            self.assertTrue(project["config"]["allow_external_queries"])
            self.assertTrue(project["config"]["allow_model_egress"])
            url = f"/api/projects/{project['id']}/policy"
            changed = client.put(url, json={"name":"新对话", "allow_external_queries":False,
                                            "allow_model_egress":False})
            self.assertEqual(changed.status_code, 200)
            renamed = client.put(url, json={"name":"本地查证"}).json()
            self.assertFalse(renamed["config"]["allow_external_queries"])
            self.assertFalse(renamed["config"]["allow_model_egress"])
            print("project | create external=true model=true explicit_off_preserved=true")

    def test_private_access_readonly_and_api_roundtrip(self):
        stranger=Actor(name="other",token_hash=digest("other"));self.s.add(stranger);self.s.flush()
        self.s.add(Membership(project_id=self.project,actor_id=stranger.id,role="owner"));self.s.commit()
        with self.assertRaises(DomainError):idea.owned(self.s,self.project,stranger.id,self.root_id)
        self.s.get(Membership,(self.project,self.actor)).role="viewer";self.s.commit()
        with self.assertRaises(DomainError):self.edit(action="add",question="一个不同的研究问题是什么？")
        with TestClient(create_app(self.f.settings)) as client:
            response=client.get(f"/api/projects/{self.project}/idea-workspaces/{self.root_id}",headers={"Authorization":"Bearer test-token"})
            self.assertEqual(response.status_code,200,response.text)
            self.assertEqual(response.json()["nodes"][0]["id"],self.n["id"])

    def test_queued_stop_and_interruption_never_replay(self):
        data=idea.Chat(request_id=uuid4(),node_id=self.n["id"],revision=1,message="请帮我解释")
        idea.enqueue(self.s,self.f.settings,self.project,self.actor,self.root_id,data)
        row=idea.owned(self.s,self.project,self.actor,data.request_id,idea.TURN);row.status="running";self.s.commit()
        idea.reconcile_interrupted(self.f.factory)
        self.assertIsNone(self.runner.run_once())
        self.assertEqual(self.fetch()["turns"][0]["status"],"interrupted")
        self.assertEqual(self.sent,0)

    def test_observation_entry_preserves_personal_input_and_replay(self):
        question="固定导频配置后，初始化方式与迭代预算如何影响 OFDM 估计误差？"
        entry=idea.EntryContext(observation="现有论文节选未明确报告初始化方式与迭代次数。",
            expectation="希望分开讨论两种因素",interpretation="我猜测两者的影响可能混在一起，需要核实。")
        result=idea.create(self.s,self.project,self.actor,idea.Start(request_id=uuid4(),question=question,
            entry_kind="observation",entry_context=entry,document_ids=[self.f.doc.id]))
        self.root_id=result["id"];self.n=result["nodes"][0]
        self.reply["observation_analysis"]={"observation":entry.observation,"interpretation":entry.interpretation,
            "unknowns":["需要回全文核实初值与停止条件"]}
        data,result=self.chat(mode="observe")
        self.assertEqual(result["entry_context"],entry.model_dump())
        self.assertEqual(result["turns"][0]["status"],"answered")
        prompt=json.loads(self.bodies[-1]["messages"][1]["content"])
        self.assertEqual(prompt["entry_context"]["interpretation"],entry.interpretation)
        self.assertEqual(prompt["tools_allowed"],[])
        self.edit(action="adopt",turn_id=data.request_id)
        replay=idea.replay(self.s,idea.owned(self.s,self.project,self.actor,self.root_id))
        self.assertEqual(len(replay["frames"][0]["nodes"]),1)
        self.assertEqual(len(replay["frames"][-1]["nodes"]),2)
        self.assertEqual(replay["frames"][0]["nodes"][0]["question"],question)
        self.assertTrue(any(f["event"]["speaker"]=="ai" for f in replay["frames"]))
        self.assertEqual(self.sent,1,"Replay cannot call the model")

    def test_transfer_requires_conditions_and_carries_mapping_to_discussion(self):
        mapping={"source_domain":"数值优化","method":"初值敏感性分析",
            "correspondence":"将 OFDM 估计的初值与优化算法的起点对应。",
            "conditions":"必须固定目标函数与相同停止准则。","differences":"通信误差与优化目标函数并非同一个指标。",
            "verification":"固定迭代预算，扫描不同初值并核对估计误差。"}
        self.reply["suggestions"][0]["transfer"]=mapping
        data,result=self.chat(mode="transfer")
        self.assertEqual(result["turns"][0]["status"],"answered")
        self.assertEqual(result["turns"][0]["reply"]["suggestions"][0]["transfer"],mapping)
        adopted=self.edit(action="adopt",turn_id=data.request_id)
        self.assertEqual(adopted["nodes"][-1]["transfer"],mapping)
        self.assertNotIn("search_public",json.loads(self.bodies[-1]["messages"][1]["content"])["tools_allowed"])
        self.reply["suggestions"][0]["transfer"]=None
        _,invalid=self.chat(mode="transfer")
        self.assertEqual(invalid["turns"][-1]["status"],"invalid")
        self.assertEqual(len(invalid["nodes"]),2)
        self.reply["next_action"]={"action":"finish","reason":"已完成本轮分析，不需要继续使用工具。","target_gap":"核实迁移条件是否齐全"}
        _,invalid_finish=self.chat(mode="transfer")
        self.assertEqual(invalid_finish["turns"][-1]["status"],"invalid")

    def test_replay_revisions_are_immutable_and_legacy_not_invented(self):
        self.edit(action="revise",question="固定迭代预算后，初值如何影响 OFDM 误差？",reason="把两个因素分开")
        root=idea.owned(self.s,self.project,self.actor,self.root_id)
        frames=idea.replay(self.s,root)["frames"]
        self.assertEqual(frames[0]["nodes"][0]["question"],self.n["question"])
        self.assertNotEqual(frames[-1]["nodes"][0]["question"],self.n["question"])
        response=copy.deepcopy(root.response)
        for event in response["events"]:event.pop("node_snapshots",None);event.pop("node_snapshot",None)
        root.response=response;self.s.commit()
        result=idea.replay(self.s,root)
        self.assertTrue(result["legacy_note"])
        self.assertTrue(all(not f["nodes"] and not f["tree_available"] for f in result["frames"]))
        with TestClient(create_app(self.f.settings)) as client:
            url=f"/api/projects/{self.project}/idea-workspaces/{self.root_id}/replay"
            self.assertEqual(client.get(url).status_code,401)
            self.assertEqual(client.get(url,headers={"Authorization":"Bearer test-token"}).status_code,200)


# Frozen excerpts and mock receipts are local test data. Never query a running project.
BASELINE = json.loads(Path(__file__).with_name("idea_stage0.json").read_text(encoding="utf-8"))


class StageZeroTests(unittest.TestCase):
    def test_frozen_abstracts_no_positive_relation(self):
        case = BASELINE["sorting"]
        works = [dict(title=d["title"], id=d["id"], kind="abstract",
                      fields={k: {"relation": v, "finding": d["quote"]} for k, v in d["relations"].items()})
                 for d in case["materials"]]
        counts = Counter(f["relation"] for work in works for f in work["fields"].values())
        self.assertEqual(counts, {"different": 8, "unknown": 1})
        status, reason = guide.verdict(works, [])
        self.assertEqual(status, case["expected"]["status"])
        self.assertNotIn("部分依据", reason)
        self.assertEqual(guide.verdict(works, [{"plan": {"action": "search_public"}}])[0], status)
        print(f"sorting: different=8 unknown=1 same=0 baseline={case['baseline']} now={status}")

    def test_frozen_d31_b7_z1(self):
        source, b7, z1 = (BASELINE[k] for k in ("D31", "B7", "Z1"))
        self.assertIn("Seven hundred and twenty", source["quote"])
        self.assertEqual(re.findall(r"\b\d+\b", source["quote"].split(" This")[0]), ["27", "42", "56"])
        self.assertEqual([(c["claim_id"], c["coverage"]) for c in b7["claims"]],
                         [("P1", "answered"), ("P2", "unresolved")])
        self.assertFalse(b7["expected"]["formal_review"])
        self.assertTrue(z1["synthetic"])
        for example in (b7, z1):
            self.assertEqual(example["request"]["target"], example["receipt"]["target"])
        affected = []
        for sentence in z1["draft"]:
            if z1["expected"]["changed"] in sentence["refs"] or set(affected).intersection(sentence["depends_on"]):
                affected.append(sentence["id"])
        self.assertEqual(affected, z1["expected"]["hold"])
        self.assertEqual([s["id"] for s in z1["draft"] if s["id"] not in affected], z1["expected"]["keep"])
        print("frozen: D31=27,42,56 per 720 | B7=P1 answered/P2 unresolved | Z1 hold=" + ",".join(affected))


class CentralTests(unittest.TestCase):
    def setUp(self):
        self.t = t = IdeaTests()
        t.setUp()
        self.addCleanup(t.tearDown)
        self.s, self.node = t.s, t.n
        self.provider = Mock()
        self.messages = []

        def model(request):
            content = json.loads(json.loads(request.content)["messages"][1]["content"])
            self.messages.append(content)
            output = self.answer(content)
            return httpx.Response(200, json={"choices": [{"finish_reason": "stop",
                "message": {"content": json.dumps(output, ensure_ascii=False)}}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 150}})

        self.runner = idea.ConversationRunner(t.f.factory, t.f.settings, transport=httpx.MockTransport(model),
                                              providers=self.provider, acquisition=Mock())
        self.runner.execute_tool = Mock(wraps=self.runner.execute_tool)
        self.scheduler = FairScheduler(self.runner)
        self.before = self.counts()

    def counts(self):
        return tuple(self.s.scalar(select(func.count()).select_from(model))
                     for model in (Document, Candidate, Comparison))

    def answer(self, content):
        decision = content["decision"]
        refs = []
        if content["supplied_sources"]:
            refs = [dict(passage_id=content["supplied_sources"][0]["passages"][0]["passage_id"],
                         explanation="只支持材料里已给出的观测。")]
        return {**decision, "message": "现有材料仅能支持已报告的观测，无法确认相同条件下的效果。", "citations": refs}

    def root(self):
        return idea.owned(self.s, self.t.project, self.t.actor, self.t.root_id)

    def turn(self, data):
        return idea.owned(self.s, self.t.project, self.t.actor, data.request_id, idea.TURN)

    def enqueue(self, text, mode="guide", **options):
        data = idea.Chat(request_id=uuid4(), node_id=self.node["id"], revision=self.node["revision"],
                         mode=mode, message=text, **options)
        self.submit(data)
        return data

    def submit(self, data):
        t = self.t
        return idea.enqueue(self.s, t.f.settings, t.project, t.actor, t.root_id, data)

    def finish(self, data):
        self.assertEqual(self.scheduler.run_once(), str(data.request_id))
        self.s.expire_all()
        return self.turn(data)

    def bind_c2(self):
        self.t.edit(action="add", question="动态语料下缓存是否有收益？")
        root = self.root()
        response = copy.deepcopy(root.response)
        self.node = response["nodes"][1]
        self.node["candidate_id"] = self.t.f.candidate.id
        root.response = response
        self.s.commit()

    def test_mixed_request_even_when_client_sends_guide(self):
        t = self.t
        t.f.project.config = {"allow_external_queries": True, "allow_model_egress": True}
        self.s.commit()
        example = BASELINE["sorting"]
        data = self.enqueue(example["message"])
        row = self.finish(data)
        self.assertEqual(row.status, "answered", row.error)
        plan = row.response["decision"]
        self.assertEqual(plan["intent"], example["expected"]["intent"])
        self.assertIn("no_search", plan["limits"])
        self.assertEqual(plan["changes"][0]["slot"], example["expected"]["slot"])
        self.assertNotIn("data_access", row.context["decisions"])
        self.assertEqual(self.messages[0]["allowed_next"], ["answer"])
        self.assertEqual(self.messages[0]["tools_allowed"], [])
        self.assertEqual(row.response["evidence"][0]["source_id"], t.f.doc.id)
        self.submit(data)
        self.assertIsNone(self.scheduler.run_once())
        self.assertEqual(len(row.calls), 1)
        self.assertEqual(self.runner.execute_tool.call_count, example["expected"]["tools"])
        self.provider.search.assert_not_called()
        self.runner.acquisition.full_text.assert_not_called()
        self.assertEqual(self.before, self.counts())
        print(f"mixed guide: intent={plan['intent']} slot=data_plan no_search tools=0 writes=0 "
              f"model={len(row.calls)} settled_usd={row.reserved_usd:.6f}")

    def test_negated_retrieval_does_not_replace_progress_summary(self):
        for text in ("不要查文献，只讲已有进展", "不要生成证据矩阵，只讲进展"):
            row = self.finish(self.enqueue(text))
            self.assertEqual(row.status, "answered")
            self.assertEqual(row.response["decision"]["intent"], "summarize_progress")
            self.assertNotIn("retrieval", row.context)
            self.assertIn("no_search", row.context["decision"]["limits"])
            self.assertEqual(self.messages[-1]["tools_allowed"], [])
        self.provider.search.assert_not_called()
        self.runner.execute_tool.assert_not_called()
        print("negated retrieval: summaries=2 retrievals=0 tools=0")

    def test_model_only_writes_the_answer_and_citations(self):
        self.assertEqual(set(idea.central.Answer.model_json_schema()["properties"]),
                         {"message", "citations", "changes"})
        self.answer = lambda c: {"message": "已有材料只涉及分组计数。", "changes": [],
                                 "citations": [{"passage_id": "S1.P1", "explanation": "只用于说明已有观测。"}]}
        row = self.finish(self.enqueue("先用仿真，不再查文献，只讲前人做到了哪一步"))
        self.assertEqual(row.status, "answered")
        for key in ("goal", "stop_when", "next", "limits", "target", "changes"):
            self.assertEqual(row.response["decision"][key], row.context["decision"][key])
        self.runner.execute_tool.assert_not_called()
        print("central: model_fields=3 controls=preserved tools=0")

    def test_rejects_model_authored_dispatch_even_with_project_permission(self):
        self.t.f.project.config = {"allow_external_queries": True, "allow_model_egress": True}
        self.s.commit()
        self.answer = lambda c: {**c["decision"], "next": "retrieve", "message": "我将扩大范围。"}
        row = self.finish(self.enqueue("别再查，只做总结", "investigate"))
        self.assertEqual(row.status, "invalid")
        self.runner.execute_tool.assert_not_called()
        self.assertEqual(self.before, self.counts())

    def test_no_egress_and_local_status_do_not_require_model(self):
        self.t.f.project.config = {"allow_model_egress": False}
        self.s.commit()
        row = self.finish(self.enqueue("先用仿真，不查，讲进展"))
        self.assertEqual(row.status, "answered")
        self.assertIn("仿真", row.response["reply"]["message"])
        self.assertIn("没有已核对", row.response["reply"]["message"])
        self.assertEqual(row.calls, [])
        self.assertEqual(self.messages, [])
        self.assertEqual(self.before, self.counts())

    def test_private_condition_stays_out_of_later_prompts(self):
        first = self.finish(self.enqueue("没有数据，内部编号 A391，请勿外发"))
        self.assertFalse(first.calls)
        self.assertIn("A391", first.context["decisions"]["data_access"]["quote"])
        self.finish(self.enqueue("请讲进展"))
        self.assertEqual(len(self.messages), 1)
        self.assertNotIn("A391", str(self.messages[0]))
        print("private condition: local_record=kept later_prompt_leaks=0")

    def test_node_constraints_apply_before_search_or_model_use(self):
        t = self.t
        t.f.project.config = {"allow_external_queries": True, "allow_model_egress": True}
        self.s.commit()
        self.node = t.edit(action="revise", question="如何比较排序条件和方法？",
                           constraints="仅限本地检索，禁止调用模型")["nodes"][0]
        row = self.finish(self.enqueue("只查题录", retrieval={
            "deliverable": "records", "queries": ["parcel"], "sources": ["openalex"]}))
        self.assertIn("no_public", row.context["decision"]["limits"])
        self.assertEqual(row.response["receipt"]["status"], "blocked")
        self.assertEqual(self.finish(self.enqueue("讲讲进展")).status, "answered")
        self.provider.search.assert_not_called()
        self.assertFalse(self.messages)
        print("node restrictions: public_requests=0 model_calls=0")

    def test_old_overlap_is_corrected_in_history_and_followup(self):
        old = self.finish(self.enqueue("进展总结"))
        study = BASELINE["sorting"]["materials"][0]
        work = dict(id=self.t.f.doc.id, title=study["title"], kind="abstract",
                    fields={k: {"relation": v, "finding": study["quote"]} for k, v in study["relations"].items()})
        report = {"status": "overlap", "reason": "旧报告声称部分重合", "works": [work]}
        old.response = {**old.response, "guide": report,
                        "reply": {**old.response["reply"], "message": report["reason"]}}
        self.s.commit()
        self.finish(self.enqueue("现在已有成果有哪些？"))
        self.assertEqual(idea.turn_view(old)["guide"]["status"], "unverified")
        self.assertEqual(self.messages[-1]["prior_review"]["status"], "unverified")
        self.assertNotIn(report["reason"], str(self.messages[-1]))
        self.assertEqual(old.response["guide"]["status"], "overlap")
        print("legacy review: original=overlap view=unverified next_prompt=unverified")

    def test_branch_revision_and_selected_materials_filter_before_prompt(self):
        t = self.t
        changed = self.finish(self.enqueue("先用仿真，不查，讲进展"))
        extra = Document(project_id=t.project, external_id="extra", version="old",
                         text_hash=digest("old"), parse_hash=digest("parse"),
                         content={"title":"sibling only","text_kind":"abstract"}, text="old revision evidence")
        self.s.add(extra)
        self.s.flush()
        snapshot = idea.base.snapshot(extra, "old")
        changed.context = {**changed.context, "sources": [snapshot]}
        self.s.commit()
        branch = t.edit(action="add", question="另一个问题如何比较？")["nodes"][-1]
        self.node = branch
        sibling = self.finish(self.enqueue("仅总结已有进展"))
        self.assertEqual([s["id"] for s in sibling.context["sources"]], [t.f.doc.id])
        self.assertNotIn("data_plan", sibling.context["decisions"])
        self.node = t.edit(action="revise", question="新问题如何比较研究条件？")["nodes"][0]
        row = self.finish(self.enqueue("只用选定论文讲进展", document_ids=[t.f.doc.id]))
        self.assertEqual(row.context["history"], [])
        self.assertNotIn("sibling only", json.dumps(self.messages[-1]))
        self.assertNotIn("versions", self.messages[-1]["current_node"])
        self.assertEqual([s["id"] for s in row.context["sources"]], [t.f.doc.id])
        with self.assertRaisesRegex(DomainError, "idea_material_changed"):
            self.enqueue("只看指定论文", document_ids=[extra.id])
        print("scope: sibling_sources=0 old_revision_messages=0 selected=1")

    def test_bound_choice_replay_and_stale_card(self):
        t = self.t
        old = self.finish(self.enqueue("只做总结"))
        follow = {"question": "先用哪种数据？", "options": ["公开集", "真实数据"]}
        old.response = {**old.response, "guide": {"follow_up": follow}}
        self.s.commit()
        choice = {"turn_id": old.request_id, "index": 0}
        data = self.enqueue("公开集", choice=choice)
        self.enqueue("公开集", choice=choice)
        row = self.finish(data)
        self.enqueue("公开集", choice=choice)
        self.assertIsNone(self.scheduler.run_once())
        with self.assertRaisesRegex(DomainError, "idea_choice_expired"):
            self.enqueue("真实数据", choice={**choice, "index": 1})
        self.assertEqual(row.calls, [])
        self.assertEqual(row.response["decision"]["changes"][0]["slot"], "data_plan")
        self.assertEqual(len(t.fetch()["turns"]), 2)
        self.assertEqual(len(self.messages), 1)
        print("choice: submitted=3 consumed=1 extra_model_calls=0 stale_choice=rejected")

    def test_handoff_wait_progress_duplicate_and_return(self):
        self.bind_c2()
        self.runner.check_worker_available = True
        data = self.enqueue("先总结，再只查 C2 的 D7", document_ids=[self.t.f.doc.id])
        row = self.finish(data)
        self.assertEqual(row.status, "waiting_check", row.error)
        step = row.response["waiting"]
        self.assertEqual((step["goal_index"], step["target"]), (1, "C2@1"))
        self.assertEqual(step["use"], [self.t.f.doc.id])
        first = row.response["reply"]["message"]
        cost = row.reserved_usd
        self.assertIsNone(self.scheduler.run_once())
        progress = self.finish(self.enqueue("现在进度如何？"))
        self.assertIn("C2@1", progress.response["reply"]["message"])
        self.assertFalse(progress.calls)
        duplicate = self.finish(self.enqueue("只查 C2"))
        self.assertIsNone(duplicate.response["waiting"])
        receipt = self.receipt(step)
        with self.assertRaisesRegex(DomainError, "idea_receipt_mismatch"):
            self.receive(receipt.model_copy(update={"receipt": uuid4()}))
        invalid = receipt.model_copy(deep=True)
        invalid.resolved[0].evidence = ["foreign"]
        with self.assertRaisesRegex(DomainError, "idea_receipt_mismatch"):
            self.receive(invalid)
        self.assertTrue(self.receive(receipt))
        self.assertFalse(self.receive(receipt))
        self.assertIsNone(self.scheduler.run_once())
        row = self.turn(data)
        self.assertEqual(row.status, "answered")
        self.assertEqual(row.response["goal_index"], 2)
        self.assertEqual(row.response["reply"]["message"].count(first), 1)
        self.assertIn("只核对已选材料", row.response["reply"]["message"])
        self.assertEqual(len(self.messages), 1)
        self.assertEqual(row.reserved_usd, cost)
        self.assertEqual(self.before, self.counts())
        print("handoff: summary=1 C2=1 status_calls=0 receipt_consumed=1 replay=0 extra_cost=0")

    def receipt(self, step):
        return idea.central.Receipt(parent=step["parent"], receipt=step["id"], target=step["target"],
            status="completed", artifacts=step["use"],
            resolved=[{"item":"可读范围","answer":"只核对已选材料。","evidence":step["use"]}],
            missing=["未核实共同实验。"], stop_reason="已读完指定片段。")

    def receive(self, receipt):
        return idea.receive_check(self.s, self.t.project, self.t.actor, self.t.root_id, receipt)

    def test_real_entry_never_reports_an_unconnected_check(self):
        self.bind_c2()
        row = self.finish(self.enqueue("只查 C2"))
        self.assertIn("未发起核查", row.response["reply"]["message"])
        self.assertFalse(row.response["waiting"])
        self.assertEqual(self.messages, [])
        self.assertEqual(self.before, self.counts())

    def test_cancel_and_version_change_keep_late_receipt_historical(self):
        t = self.t
        self.bind_c2()
        self.runner.check_worker_available = True
        cancelled = self.enqueue("只查 C2")
        receipt = self.receipt(self.finish(cancelled).response["waiting"])
        with TestClient(create_app(t.f.settings)) as client:
            url = f"/api/projects/{t.project}/idea-workspaces/{t.root_id}/stop/{cancelled.request_id}"
            self.assertEqual(client.post(url, headers={"Authorization":"Bearer test-token"}).status_code, 200)
        self.s.expire_all()
        self.assertFalse(self.receive(receipt))
        self.assertEqual(self.turn(cancelled).status, "cancelled")
        changed = self.enqueue("只查 C2")
        receipt = self.receipt(self.finish(changed).response["waiting"])
        t.f.candidate.version += 1
        self.s.commit()
        self.assertFalse(self.receive(receipt))
        row = self.turn(changed)
        self.assertEqual(row.status, "interrupted")
        self.assertIsNotNone(row.response["receipt"])
        self.assertIsNone(row.response["reply"])
        self.assertIsNone(self.scheduler.run_once())
        self.assertEqual(len(self.messages), 0)
        print("late receipts: cancelled=ignored version_changed=ignored redispatch=0")

    def test_new_parse_or_revoked_access_before_run_sends_nothing(self):
        t = self.t
        data = self.enqueue("先总结选定记录")
        t.f.doc.parse_hash = digest("reparsed")
        self.s.commit()
        stale = self.finish(data)
        self.assertEqual(stale.status, "interrupted")
        self.assertEqual(stale.response["stop_reason"], "idea_snapshot_changed")
        t.f.doc.parse_hash = digest("parse")
        self.s.commit()
        data = self.enqueue("请解释材料")
        t.f.project.config = {"allow_model_egress": False}
        self.s.commit()
        blocked = self.finish(data)
        self.assertEqual(blocked.error, "model_egress_disabled_for_project")
        self.assertFalse(self.messages)
        self.assertFalse(blocked.calls)
        print("before send: parse_changed=interrupted egress_revoked=blocked calls=0")

    def test_target_change_before_dispatch_does_not_upgrade_candidate(self):
        self.bind_c2()
        self.runner.check_worker_available = True
        data = self.enqueue("只查 C2")
        self.t.f.candidate.version += 1
        self.s.commit()
        row = self.finish(data)
        self.assertIsNone(row.response["waiting"])
        self.assertIn("无法绑定", row.response["reply"]["message"])
        self.assertFalse(self.messages)

    def test_unknown_transport_outcome_does_not_replay_or_dispatch(self):
        self.bind_c2()
        self.runner.check_worker_available = True
        def timeout(_request):
            raise httpx.ReadTimeout("simulated timeout")
        self.runner.transport = httpx.MockTransport(timeout)
        data = self.enqueue("先总结，再只查 C2")
        row = self.finish(data)
        self.assertEqual(row.status, "unknown")
        self.assertIsNone(row.response.get("waiting"))
        self.assertEqual(row.calls[0]["status"], "unknown_outcome")
        self.assertGreater(row.reserved_usd, 0)
        self.submit(data)
        self.assertIsNone(self.scheduler.run_once())
        self.assertEqual(len(row.calls), 1)
        print("unknown_outcome: authorized_attempts=1 replay=0 handoffs=0")

    def test_parent_changes_after_branch_do_not_rewrite_inherited_conditions(self):
        t = self.t
        parent = self.finish(self.enqueue("先用仿真，只讲进展"))
        parent.response = {**parent.response, "reply": t.reply}
        self.s.commit()
        self.node = t.edit(action="adopt", turn_id=parent.request_id)["nodes"][-1]
        t.edit(action="revise", question="改题后使用哪些新方法？", reason="不应继承这段修改理由", constraints="更改后的条件")
        data = self.enqueue("总结进展")
        row = self.finish(data)
        self.assertEqual(row.context["path"][0]["constraints"], t.n["constraints"])
        self.assertIn("data_plan", row.context["decisions"])
        self.assertNotIn("更改后的条件", json.dumps(self.messages[-1],ensure_ascii=False))
        self.assertNotIn("这段修改理由", json.dumps(self.messages[-1],ensure_ascii=False))

    def test_cycle_and_uncertain_data_do_not_become_observed_facts(self):
        row = self.finish(self.enqueue("先用公开数据或仿真，100 ms 先试试。别重查，只说前人做到哪了"))
        values = {c["slot"]: c for c in row.response["decision"]["changes"]}
        self.assertEqual(values["cycle_ms"]["kind"], "tentative")
        self.assertEqual(values["cycle_ms"]["value"], 100)
        self.assertEqual(values["data_plan"]["kind"], "preference")
        self.assertEqual(row.response["decision"]["limits"], ["no_search"])
        updated = self.finish(self.enqueue("撤销周期限制，不外发"))
        self.assertEqual(updated.context["decisions"]["cycle_ms"]["kind"], "clear")
        self.assertIsNone(updated.context["decisions"]["cycle_ms"]["value"])
        self.assertFalse(updated.calls)

    def test_changing_queries_stop_at_tool_limit(self):
        self.answer = lambda content: dict(message="需要更多证据", next_action=dict(
            action="search_local", query=f"parcel {len(self.messages)}",
            reason="核对新的研究对象比较条件。", target_gap="核对速度差异"))
        row = self.finish(self.enqueue("查证方法效果", "investigate"))
        self.assertEqual(row.status, "limited")
        self.assertEqual(row.response["stop_reason"], "tool_limit")
        self.assertEqual(self.runner.execute_tool.call_count, 2)
        self.assertEqual(len(row.calls), 3)
        self.assertIsNone(self.scheduler.run_once())
        print("varying queries: tool_dispatches=2 stop=tool_limit model_calls=3")


if __name__=="__main__":unittest.main()
