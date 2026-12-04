import copy
import json
import unittest
from uuid import uuid4

import httpx
from sqlalchemy import select, func
from fastapi.testclient import TestClient

import test_exploration as fixtures
from research_ledger import idea_workspace as idea, assistant
from research_ledger.api import create_app
from research_ledger.db import Actor, AssistantTurn, Candidate, Membership, digest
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


if __name__=="__main__":unittest.main()
