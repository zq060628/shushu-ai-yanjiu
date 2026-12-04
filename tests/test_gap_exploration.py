import copy
import json
import unittest
from uuid import uuid4
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient
from sqlalchemy import select, func

import test_exploration as fixtures
from research_ledger import gap_exploration as gap, exploration as ex, assistant
from research_ledger.api import create_app
from research_ledger.db import AssistantTurn, Candidate, Comparison, DiscoveryJob, LedgerEvent, Membership, digest
from research_ledger.services import DomainError


class GapTests(unittest.TestCase):
    def setUp(self):
        fixtures.ExplorationTests.setUp(self)
        self.project.config={"allow_model_egress":True,"allow_external_queries":True};self.session.commit()
        self.settings=self.settings.model_copy(update={"source_config_dir":str(self.temp.name)+"/sources"})
        self.replies=[];self.sent=0
        def respond(request):
            body=json.loads(request.content);self.last_input=json.loads(body["messages"][1]["content"])
            answer=self.replies[self.sent];self.sent+=1
            if callable(answer):answer=answer(self.last_input)
            answer=copy.deepcopy(answer)
            for item in answer.get("observations",[]):
                if "source_id" in item:
                    source=next(s for s in self.last_input["supplied_sources"] if s["id"]==item["source_id"])
                    passage=next(p for p in source["passages"] if item["quote"] in p["quote"])
                    item.clear();item.update(passage_id=passage["passage_id"],observation="材料报告了相关条件与现象，但仍需进一步检验解释。")
            return httpx.Response(200,json={"choices":[{"finish_reason":"stop","message":{"content":json.dumps(answer,ensure_ascii=False)}}],"usage":{"prompt_tokens":100,"completion_tokens":500}})
        self.transport=httpx.MockTransport(respond)

    tearDown=fixtures.ExplorationTests.tearDown

    def data(self,**changes):
        return gap.GapInput(**{"request_id":uuid4(),"question":self.candidate.content["title"],"document_ids":[self.doc.id],"candidate_id":self.candidate.id,"allow_public_search":False,"allow_full_text":False,**changes})

    def diagnosis(self,blocking=False,action="finish",**changes):
        clue={"key":"C1","title":"在控制干扰条件后识别信道变化影响的边界","known":"现有记录报告了两种变化同时伴随误码增长。","unknown":"尚不确定信道估计与同频干扰各自的作用条件。","basis":"bounded_inference",
              "reasoning":"由于现有记录同时改变两种条件，可以提出分别控制两种条件的科学问题。","value":"识别误码增长由哪种机制主导以及它的适用边界。","source_ids":[self.doc.id],
              "conditions":[{"question":"记录是否明确区分了两种变化因素？","blocking":blocking,"status":"unknown" if blocking else "verified","reason":"原记录明确说明了两种因素未被分别控制。","source_ids":[] if blocking else [self.doc.id]}],"status":"ready"}
        return {"summary":"根据现有文献记录识别可继续检验的科学问题线索。","observations":copy.deepcopy(self.reply["observations"]),"clues":[clue],
                "next_action":{"action":action,"reason":"核对记录中的控制条件以确定科学问题是否有依据。","target_gap":"确认记录是否控制两种变化","query":"OFDM"},"clue_key":"C1","condition_index":0,**changes}

    def ideas(self,count=2):
        ideas=[{"route":["mechanism","boundary"][i],"derivation":"从两种因素同时变化的观察出发，分别控制干扰与信道条件以检验其机制。",
                "changed_assumption":"将同时变化的条件拆开，并固定期望信号功率。","new_knowledge":"确定信道变化与干扰对误码突发的贡献和边界。","node":copy.deepcopy(self.reply["nodes"][i])} for i in range(count)]
        return {"summary":"从同一线索推导机制与边界问题，分别检验其条件和预测。","observations":copy.deepcopy(self.reply["observations"]),"branches":ideas,
                "comparisons":[{"left":0,"right":1,"relation":"overlapping","reason":"两个问题共用机制，但后者在无干扰条件下更具体。"}] if count==2 else []}

    def enqueue(self,**changes):
        return gap.enqueue(self.session,self.settings,self.project.id,self.actor.id,self.data(**changes))

    def run_job(self):
        return gap.GapRunner(self.factory,self.settings,transport=self.transport).run_once()

    def result(self,r):
        self.session.expire_all()
        return gap.view(self.session,gap.owned(self.session,self.project.id,self.actor.id,r["request_id"]))

    def act(self,r,action,**changes):
        data=gap.Action(request_id=uuid4(),action=action,**changes)
        return gap.act(self.session,self.settings,self.project.id,self.actor.id,r["request_id"],data)

    def generated(self):
        self.replies=[self.diagnosis(),self.ideas()]
        r=self.enqueue();self.run_job();r=self.result(r)
        self.act(r,"generate",clue_key="C1",diagnosis_number=1);self.run_job()
        return self.result(r)

    def branch_args(self,r):
        b=r["data"]["branches"][0]
        return {"branch_id":b["id"],"version_id":b["version_ids"][-1]}

    def check(self,r):
        r=self.act(r,"check",**self.branch_args(r))
        self.run_job()  # Real original enqueue_discovery contract, no model calls.
        return self.result(r)

    def finish_check(self,r,comparisons=True):
        intent=r["data"]["checks"][-1];job=self.session.get(DiscoveryJob,intent["job_id"])
        ids=[]
        if comparisons:
            c=Comparison(project_id=self.project.id,candidate_id=intent["candidate_id"],document_id=self.doc.id,author_id=self.actor.id,review_status="proposed",content={"summary":"This paper covers the controlled channel condition."})
            self.session.add(c);self.session.flush();ids=[c.id]
        job.status="awaiting_review";job.reserved_usd=.01;job.calls=[{"actual_usd":.01}]
        job.result={"opportunities":[{"candidate_id":intent["candidate_id"],"comparison_ids":ids,"suggested_novelty":"partial_overlap"}]}
        self.session.commit();return ids

    def review(self,ids,revision=None):
        return {"assessment":"revise" if revision else "retain","reason":"实际校核比较表明已有研究覆盖部分条件，仍需核实剩余机制的适用范围。",
                "resolved_part":"已有工作处理了其中的受控信道变化条件。","remaining_unknown":"仍需判断干扰与信道变化交互作用的边界。",
                "comparison_ids":ids,"observations":copy.deepcopy(self.reply["observations"]),"revision":revision}

    def test_material_gap_does_not_become_research_candidate(self):
        self.replies=[self.diagnosis(blocking=True)];r=self.enqueue();self.run_job();r=self.result(r)
        self.assertEqual(r["data"]["clues"][0]["status"],"material_missing")
        with self.assertRaises(DomainError):self.act(r,"generate",clue_key="C1",diagnosis_number=1)
        self.assertEqual(self.sent,1)

    def test_targeted_tool_receipt_and_immutable_diagnosis(self):
        self.replies=[self.diagnosis(True,"search_local"),self.diagnosis()]
        r=self.enqueue();self.run_job();r=self.result(r)
        self.assertEqual(r["status"],"waiting_selection");self.assertEqual(len(r["data"]["diagnoses"]),2)
        self.assertEqual(r["data"]["diagnoses"][0]["result"]["clues"][0]["status"],"material_missing")
        self.assertEqual(r["data"]["actions"][0]["plan"]["target_gap"],self.diagnosis()["clues"][0]["conditions"][0]["question"])
        self.assertEqual(r["data"]["actions"][0]["status"],"finished")
        with self.assertRaises(DomainError):self.act(r,"generate",clue_key="C1",diagnosis_number=1)

    def test_quotes_pair_coverage_and_condition_grounding(self):
        source=gap.base.snapshot(self.doc,"")
        bad=self.diagnosis();bad["observations"][0]["quote"]="A fabricated quotation that is absent."
        with self.assertRaises(ValueError):gap.validate_result(gap.Diagnosis.model_validate(bad),[source])
        bad=self.diagnosis();bad["clues"][0]["conditions"][0]["source_ids"]=[]
        with self.assertRaises(ValueError):gap.validate_result(gap.Diagnosis.model_validate(bad),[source])
        bad=self.ideas();bad["comparisons"]=[]
        with self.assertRaises(ValueError):gap.validate_result(gap.Branches.model_validate(bad),[source])
        bad=self.diagnosis();bad["clues"][0]["basis"]="conflicting_results"
        with self.assertRaises(ValueError):gap.validate_result(gap.Diagnosis.model_validate(bad),[source])

    def test_pdf_line_breaks_restore_exact_source_but_never_changed_words(self):
        sources=[{"id":"paper","windows":[{"text":"Pilot overhead is\n reduced with known channel\nconditions."}]}]
        observation=ex.Observation(source_id="paper",quote="Pilot overhead is reduced with known channel conditions.",observation="这段引文说明导频开销结论依赖已知的信道条件。")
        gap.observed_ids([observation],sources)
        self.assertEqual(observation.quote,sources[0]["windows"][0]["text"])
        observation.quote="Pilot overhead is increased with known channel conditions."
        with self.assertRaises(ValueError):gap.observed_ids([observation],sources)
        observation.quote="Pilot overhead is reduced with known channelconditions."
        with self.assertRaises(ValueError):gap.observed_ids([observation],sources)

    def test_generated_branches_save_idempotence_and_lineage(self):
        r=self.generated();self.assertEqual(len(r["data"]["branches"]),2)
        data=gap.Action(request_id=uuid4(),action="save",**self.branch_args(r))
        a=gap.act(self.session,self.settings,self.project.id,self.actor.id,r["request_id"],data)
        b=gap.act(self.session,self.settings,self.project.id,self.actor.id,r["request_id"],data)
        cid=a["data"]["branches"][0]["candidate_id"]
        self.assertEqual(cid,b["data"]["branches"][0]["candidate_id"])
        self.assertEqual(self.session.get(Candidate,cid).novelty,"unassessed")
        event=self.session.scalar(select(LedgerEvent).where(LedgerEvent.candidate_id==cid))
        self.assertEqual(event.payload["exploration"]["gap_run_id"],r["request_id"])
        self.assertEqual(assistant.history(self.session,self.project.id,self.actor.id),[])
        self.assertEqual(ex.history(self.session,self.project.id,self.actor.id),[])

    def test_original_check_queue_shared_budget_and_no_duplicate(self):
        r=self.generated();r=self.check(r);intent=r["data"]["checks"][0]
        job=self.session.get(DiscoveryJob,intent["job_id"])
        self.assertEqual(job.request["recheck_candidate_id"],r["data"]["branches"][0]["candidate_id"])
        self.assertLess(job.request["max_usd"],r["request"]["max_usd"]-r["accounted_usd"])
        self.assertIsNone(self.run_job());self.assertEqual(self.sent,2)
        gap.cancel(self.session,self.project.id,self.actor.id,r["request_id"])
        self.session.refresh(job);self.assertTrue(job.cancel_requested);self.assertEqual(job.status,"cancelled")
        self.assertIsNone(self.run_job())

    def test_missing_comparisons_is_uncertain_without_paid_review(self):
        r=self.check(self.generated());self.finish_check(r,False);self.run_job();r=self.result(r)
        self.assertEqual(r["data"]["branches"][0]["state"],"uncertain");self.assertEqual(self.sent,2)
        self.assertAlmostEqual(r["accounted_usd"],.01126)
        self.assertEqual(r["model_calls"],3)

    def test_revision_gets_new_candidate_and_recheck_only_once(self):
        r=self.check(self.generated());ids=self.finish_check(r)
        revision=self.ideas(1)["branches"][0];revision["node"]["assumption"]="固定相同干扰序列后，仅改变信道变化速度，观察交互项是否存在。"
        self.replies.append(self.review(ids,revision));self.run_job();r=self.result(r);b=r["data"]["branches"][0]
        self.assertEqual(b["revision_count"],1);self.assertEqual(len(b["versions"]),2);self.assertEqual(len(r["data"]["checks"]),2)
        c1,c2=[c["candidate_id"] for c in r["data"]["checks"]];self.assertNotEqual(c1,c2)
        self.assertEqual(self.session.get(Candidate,c1).novelty,"unassessed")
        self.assertEqual(self.session.get(Candidate,c2).novelty,"unassessed")
        self.run_job();ids=self.finish_check(r);self.replies.append(self.review(ids,revision));self.run_job();r=self.result(r)
        self.assertEqual(r["error"],"gap_revision_limit");self.assertEqual(len(r["data"]["checks"]),2)

    def test_only_renaming_question_is_not_a_revision(self):
        r=self.check(self.generated());ids=self.finish_check(r);revision=self.ideas(1)["branches"][0]
        revision["node"]["question"]="一个仅仅重命名的 OFDM 科学问题，不能作为实质修订。"
        self.replies.append(self.review(ids,revision));self.run_job();r=self.result(r)
        self.assertEqual(r["error"],"gap_revision_no_substantive_change");self.assertEqual(len(r["data"]["checks"]),1)

    def test_partial_overlap_cannot_automatically_eliminate_a_branch(self):
        r=self.check(self.generated());ids=self.finish_check(r)
        review=self.review(ids);review["assessment"]="reject"
        self.replies.append(review);self.run_job();r=self.result(r)
        self.assertEqual(r["data"]["branches"][0]["state"],"uncertain")
        self.assertEqual(self.session.get(Candidate,r["data"]["branches"][0]["candidate_id"]).novelty,"unassessed")

    def test_stop_during_model_and_interrupted_do_not_replay(self):
        r=self.enqueue()
        def stop(_):
            with self.factory() as s:gap.cancel(s,self.project.id,self.actor.id,r["request_id"])
            return self.diagnosis(True,"search_local")
        self.replies=[stop];self.run_job();r=self.result(r)
        self.assertEqual(r["status"],"cancelled");self.assertEqual(r["data"]["rounds_used"],0)
        r=self.enqueue();row=gap.owned(self.session,self.project.id,self.actor.id,r["request_id"]);row.status="running";self.session.commit()
        self.assertEqual(gap.reconcile_interrupted(self.factory),1);self.assertIsNone(self.run_job());self.assertEqual(self.sent,1)

    def test_merge_preserves_both_versions_and_supplement_does_not_reset_budget(self):
        r=self.generated();other=r["data"]["branches"][1]
        r=self.act(r,"merge",target_branch_id=other["id"],**self.branch_args(r));self.assertEqual(r["data"]["branches"][0]["state"],"merged")
        self.assertEqual(len(r["data"]["branches"]),2)
        self.act(r,"supplement",note="只研究干扰关闭条件下的信道变化。")
        self.replies.append(self.diagnosis());self.run_job();r=self.result(r)
        self.assertEqual(r["model_calls"],3);self.assertIn("只研究干扰关闭",self.last_input["user_notes"][0])

    def test_budget_and_private_routes(self):
        self.replies=[self.diagnosis()];r=self.enqueue(max_usd=.000001);self.run_job()
        self.assertEqual(self.result(r)["status"],"limited");self.assertEqual(self.sent,0)
        with TestClient(create_app(self.settings,self.factory)) as client:
            url="/api/projects/"+self.project.id+"/gap-explorations"
            self.assertEqual(client.get(url).status_code,401)
            self.assertEqual(client.get(url,headers={"Authorization":"Bearer test-token"}).json()[0]["request_id"],r["request_id"])
        membership=self.session.get(Membership,(self.project.id,self.actor.id));self.session.delete(membership);self.session.commit()
        with self.assertRaises(DomainError):gap.owned(self.session,self.project.id,self.actor.id,r["request_id"])

    def test_full_text_uses_versioned_arxiv_pdf_without_mutating_source(self):
        self.doc.content={**self.doc.content,"url":"http://arxiv.org/abs/2211.14565v2"}
        target=gap.base.full_text_target(self.doc)
        self.assertEqual(target.content["full_text_url"],"https://arxiv.org/pdf/2211.14565v2")
        self.assertNotIn("full_text_url",self.doc.content)
        self.doc.content={**self.doc.content,"full_text_url":"https://arxiv.org.attacker.example/abs/2211.14565"}
        self.assertEqual(gap.base.full_text_target(self.doc).content["full_text_url"],self.doc.content["full_text_url"])

    def test_model_selects_real_passages_and_cannot_supply_fabricated_quote(self):
        sources=[gap.base.snapshot(self.doc,"")]
        body=self.diagnosis()
        body["observations"]=[{"passage_id":"S1.P1","observation":"记录显示两类因素同时发生变化，未被分别控制。"}]
        result=gap.inflate_observations(json.dumps(body),gap.Diagnosis,sources)
        self.assertEqual(result.observations[0].quote,sources[0]["windows"][0]["text"])
        body["observations"][0]["quote"]="This must never replace source text."
        with self.assertRaises(ValueError):gap.inflate_observations(json.dumps(body),gap.Diagnosis,sources)
        body["observations"]=[{"passage_id":"S9.P9","observation":"不存在的节选不能作为任何结论的证据。"}]
        with self.assertRaises(ValueError):gap.inflate_observations(json.dumps(body),gap.Diagnosis,sources)

    def test_targeted_read_retains_earlier_windows_but_never_changed_source(self):
        first={"id":"doc","text_hash":"fixed","windows":[{"start":0,"end":5,"text":"first"}]}
        later={"id":"doc","text_hash":"fixed","windows":[{"start":10,"end":15,"text":"later"}]}
        merged=gap.merge_sources([first],[later])
        self.assertEqual([w["text"] for w in merged[0]["windows"]],["first","later"])
        self.assertEqual(len(first["windows"]),1)
        changed={**later,"text_hash":"changed"}
        self.assertEqual(gap.merge_sources([first],[changed])[0]["windows"],later["windows"])


    def test_long_pdf_passages_fit_observation_schema_and_preserve_exact_text(self):
        text=("The channel coefficient α and phase-noise β are estimated.\n"*70)+" tiny"
        sources=[{"id":self.doc.id,"windows":[{"start":0,"end":len(text),"text":text}]}]
        parts=gap.passages(sources)
        self.assertGreater(len(parts),5)
        for part in parts:
            self.assertIn(part["quote"],text)
            self.assertGreaterEqual(len(part["quote"]),10)
            self.assertLessEqual(len(part["quote"]),600)
        body=self.diagnosis()
        body["observations"]=[{"passage_id":p["passage_id"],"observation":"原文记录了联合估计的变量和方法条件。"} for p in parts[:3]]
        self.assertEqual(len(gap.inflate_observations(json.dumps(body),gap.Diagnosis,sources).observations),3)


    def test_start_with_existing_full_text_reads_multiple_bounded_windows(self):
        self.doc.text=("BEM pilot simulation conditions and estimation results. "*500)
        self.doc.content={**self.doc.content,"text_kind":"full_text"}
        self.session.commit()
        r=self.enqueue()
        windows=r["sources"][0]["windows"]
        self.assertEqual(len(windows),4)
        self.assertLessEqual(sum(len(w["text"]) for w in windows),12000)
        self.assertEqual(self.sent,0)


    def test_read_tool_moves_past_previously_read_introduction(self):
        self.doc.text="pilot initialization "*1000
        self.doc.content={**self.doc.content,"text_kind":"full_text"}
        self.session.commit();r=self.enqueue()
        row=gap.owned(self.session,self.project.id,self.actor.id,r["request_id"])
        plan=gap.base.ToolPlan(action="read_document",document_id=self.doc.id,query="pilot initialization",reason="需要查看尚未读取的方法与实验条件片段。",target_gap="初始化方法条件仍需核对")
        runner=gap.GapRunner(self.factory,self.settings,transport=self.transport)
        receipt,extra=runner.tool(self.session,row,self.data(),plan,[self.doc])
        self.assertEqual(receipt["status"],"succeeded")
        self.assertEqual([w["start"] for w in extra[0]["windows"]],[12000,15000])
        self.assertIn("此前未读",receipt["message"])


    def test_paper_facts_require_quotes_from_the_same_document(self):
        payload=self.diagnosis()
        payload["paper_facts"]=[{"source_id":self.doc.id,"dimension":"method","statement":"原文中的方法摘要。","observation_indexes":[0]}]
        sources=[gap.base.snapshot(self.doc,"OFDM")]
        result=gap.validate_result(gap.Diagnosis.model_validate(payload),sources)
        self.assertEqual(result.paper_facts[0].source_id,self.doc.id)
        for indexes,source in [([-1],self.doc.id),([9],self.doc.id),([0],"another-document")]:
            bad=copy.deepcopy(payload);bad["paper_facts"][0].update(observation_indexes=indexes,source_id=source)
            with self.assertRaisesRegex(ValueError,"paper_fact_evidence_mismatch"):
                gap.validate_result(gap.Diagnosis.model_validate(bad),sources)

    def test_old_diagnoses_remain_readable_without_paper_facts(self):
        self.assertEqual(gap.Diagnosis.model_validate(self.diagnosis()).paper_facts,[])

    def test_paper_fact_passages_are_resolved_without_model_calculated_indexes(self):
        sources=[gap.base.snapshot(self.doc,"")]
        body=self.diagnosis()
        body["observations"]=[{"passage_id":"S1.P1","observation":"原文显示两种因素尚未分别控制。"}]
        body["paper_facts"]=[{"dimension":"method","statement":"原文所述的控制方法。","passage_ids":["S1.P1"]}]
        result=gap.inflate_observations(json.dumps(body),gap.Diagnosis,sources)
        self.assertEqual(result.paper_facts[0].source_id,self.doc.id)
        self.assertEqual(result.paper_facts[0].observation_indexes,[0])
        schema=gap.grounded_schema(gap.Diagnosis,sources)["$defs"]["PaperFact"]
        self.assertNotIn("observation_indexes",schema["properties"])
        self.assertEqual(schema["properties"]["passage_ids"]["items"]["enum"],["S1.P1"])
        body["paper_facts"][0]["passage_ids"]=["S9.P9"]
        with self.assertRaisesRegex(ValueError,"paper_fact_evidence_mismatch"):
            gap.inflate_observations(json.dumps(body),gap.Diagnosis,sources)

    def test_invalid_call_diagnostic_and_explicit_retry_preserve_cost_and_request(self):
        bad=self.diagnosis()
        bad["paper_facts"]=[{"dimension":"method","statement":"错误节选关联。","passage_ids":["S9.P9"]}]
        self.replies=[bad,self.diagnosis()]
        r=self.enqueue();self.run_job();r=self.result(r)
        self.assertEqual(r["status"],"invalid")
        row=gap.owned(self.session,self.project.id,self.actor.id,r["request_id"])
        self.assertEqual(row.calls[-1]["validation_issues"],[{"type":"paper_fact_evidence_mismatch"}])
        self.assertIn("原文依据关联不一致",r["data"]["events"][-1]["message"])
        cost=r["accounted_usd"]
        data=gap.Action(request_id=uuid4(),action="retry")
        first=gap.act(self.session,self.settings,self.project.id,self.actor.id,r["request_id"],data)
        again=gap.act(self.session,self.settings,self.project.id,self.actor.id,r["request_id"],data)
        self.assertEqual(first["request_id"],r["request_id"])
        self.assertEqual(first["accounted_usd"],cost)
        self.assertEqual(first["model_calls"],1)
        self.assertEqual(first["data"]["receipts"],again["data"]["receipts"])
        self.assertEqual(self.sent,1)
        self.run_job();r=self.result(r)
        self.assertEqual(r["status"],"waiting_selection")
        self.assertEqual(r["model_calls"],2)
        self.assertGreater(r["accounted_usd"],cost)
        with self.assertRaises(DomainError):self.act(r,"retry")

    def test_retry_cannot_restart_cancelled_or_unknown_calls(self):
        for status in ("cancelled","unknown","interrupted"):
            r=self.enqueue()
            row=gap.owned(self.session,self.project.id,self.actor.id,r["request_id"])
            row.status=status;self.session.commit()
            with self.assertRaises(DomainError):self.act(r,"retry")
        self.assertEqual(self.sent,0)

    def test_fact_can_cite_supplied_passage_without_duplicate_general_observation(self):
        sources=[gap.base.snapshot(self.doc,"")]
        body=self.diagnosis()
        body["observations"]=[]
        body["paper_facts"]=[{"dimension":"method","statement":"原文说明两种变化因素未被分别控制。","passage_ids":["S1.P1"]}]
        result=gap.inflate_observations(json.dumps(body),gap.Diagnosis,sources)
        self.assertEqual(result.paper_facts[0].observation_indexes,[0])
        self.assertEqual(result.observations[0].quote,sources[0]["windows"][0]["text"])
        self.assertEqual(result.observations[0].source_id,self.doc.id)
        self.assertEqual(gap.grounded_schema(gap.Diagnosis,sources)["properties"]["observations"]["maxItems"],8)

    def test_named_algorithm_beats_keyword_rich_references(self):
        self.doc.text=("introduction "*260)[:3000].ljust(3000)+"Algorithm 1. initialization update stopping condition ".ljust(3000)+"REFERENCES\n"+"initialization convergence pilot density simulation "*65
        self.doc.content={**self.doc.content,"text_kind":"full_text"}
        self.session.commit();r=self.enqueue()
        row=gap.owned(self.session,self.project.id,self.actor.id,r["request_id"])
        source=gap.base.snapshot(self.doc,"")
        source["windows"]=[{"start":0,"end":3000,"text":self.doc.text[:3000]}]
        row.context={**row.context,"sources":[source]};self.session.commit()
        plan=gap.base.ToolPlan(action="read_document",document_id=self.doc.id,query="Algorithm 1 initialization convergence pilot density simulation",reason="需要核对指定算法的初始化和更新步骤。",target_gap="Algorithm 1 更新式")
        runner=gap.GapRunner(self.factory,self.settings,transport=self.transport)
        _,extra=runner.tool(self.session,row,self.data(),plan,[self.doc])
        self.assertIn(3000,[w["start"] for w in extra[0]["windows"]])

    def test_explicit_refine_reads_before_model_and_keeps_round_limit(self):
        self.replies=[self.diagnosis(blocking=True),self.diagnosis()]
        r=self.enqueue(max_rounds=1);self.run_job();r=self.result(r)
        self.act(r,"refine",clue_key="C1",diagnosis_number=1)
        with patch.object(gap.GapRunner,"tool",return_value=({"status":"succeeded","message":"已读取指定原文。","documents":[]},[])) as tool:
            self.run_job()
        r=self.result(r)
        self.assertEqual(tool.call_count,1)
        self.assertEqual(r["data"]["rounds_used"],1)
        self.assertEqual(r["data"]["actions"][-1]["status"],"finished")
        self.assertEqual(self.last_input["last_tool_result"]["message"],"已读取指定原文。")
        self.assertEqual(r["data"]["clues"][0]["status"],"ready")
        with self.assertRaises(DomainError):self.act(r,"refine",clue_key="C1",diagnosis_number=2)


    def test_graph_nodes_pause_and_resume_without_repeating_generation(self):
        r=self.generated()
        self.assertEqual(r["data"]["workflow"]["engine"],"langgraph")
        self.assertEqual(r["data"]["workflow"]["state"],"waiting_selection")
        nodes=[e.get("node") for e in r["data"]["events"] if e["kind"]=="graph_node"]
        self.assertIn("diagnose",nodes);self.assertIn("generate",nodes)
        calls=self.sent;self.assertIsNone(self.run_job());self.assertEqual(self.sent,calls)
        self.assertTrue(r["capabilities"]["branches"][r["data"]["branches"][0]["id"]]["save"])

    def test_graph_tool_edge_returns_to_diagnosis_and_capabilities_update(self):
        self.replies=[self.diagnosis(blocking=True,action="search_local"),self.diagnosis()]
        r=self.enqueue();self.run_job();r=self.result(r)
        nodes=[e.get("node") for e in r["data"]["events"] if e["kind"]=="graph_node" and e.get("state")=="running"]
        self.assertEqual(nodes,["diagnose","tool","diagnose"])
        self.assertTrue(r["capabilities"]["clues"]["C1"]["generate"])

    def test_modified_input_creates_linked_run_without_overwriting_results(self):
        old=self.generated();old_branches=copy.deepcopy(old["data"]["branches"])
        new=self.enqueue(parent_version_id=old["request_id"],question="在固定噪声条件下，信道变化与误码之间是什么关系？")
        self.assertNotEqual(new["request_id"],old["request_id"])
        self.assertEqual(new["request"]["parent_version_id"],old["request_id"])
        self.assertEqual(new["data"]["branches"],[])
        self.assertEqual(self.result(old)["data"]["branches"],old_branches)
        with self.assertRaises(DomainError):self.enqueue(parent_version_id=uuid4())

if __name__=="__main__":unittest.main()
