import copy
import json
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient
from sqlalchemy import select, func

from research_ledger import exploration as ex, assistant
from research_ledger.api import create_app
from research_ledger.config import Settings
from research_ledger.db import Base, Actor, Candidate, Document, Project, Membership, AssistantTurn, CallAccount, LedgerEvent, make_engine, sessions, digest
from research_ledger.services import DomainError


class ExplorationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.engine = make_engine('sqlite:///' + str(Path(self.temp.name)/'test.db'))
        Base.metadata.create_all(self.engine)
        self.factory = sessions(self.engine)
        self.session = self.factory()
        self.actor = Actor(name='tester', token_hash=digest('test-token'))
        self.project = Project(name='science', config={'allow_model_egress':True})
        self.session.add_all([self.actor,self.project]); self.session.flush()
        self.session.add(Membership(project_id=self.project.id,actor_id=self.actor.id,role='owner'))
        self.sample = json.loads((Path(__file__).resolve().parents[1]/'src/research_ledger/static/exploration-example.json').read_text(encoding='utf-8'))
        self.doc = Document(project_id=self.project.id, external_id='test',version='1',text_hash=digest('text'),parse_hash=digest('parse'),content={'title':'Test source','text_kind':'abstract'},text=self.sample['sources'][0]['text'])
        self.candidate = Candidate(project_id=self.project.id,created_by=self.actor.id,content={'title':'OFDM 突发误码来自信道估计失配还是同频干扰？','claim':'这是需要检验的机制问题，尚未确认新颖性。','facets':{'constraints':'使用现有离线数据'}})
        self.session.add_all([self.doc,self.candidate]); self.session.commit()
        self.settings = Settings(_env_file=None, database_url=str(self.engine.url),model_config_dir=str(Path(self.temp.name)/'config'),llm_base_url='https://model.example',llm_api_key='test-secret',llm_model='test',llm_input_usd_per_million=.3,llm_output_usd_per_million=1.2)
        self.reply = copy.deepcopy(self.sample['result'])
        self.reply['observations'][0]['source_id'] = self.doc.id
        for node in self.reply['nodes']: node['source_ids']=[self.doc.id]
        self.sent = 0
        def handler(request):
            self.sent += 1
            return httpx.Response(200,json={'choices':[{'finish_reason':'stop','message':{'content':json.dumps(self.reply,ensure_ascii=False)}}], 'usage':{'prompt_tokens':100,'completion_tokens':500}})
        self.transport = httpx.MockTransport(handler)

    def tearDown(self):
        self.session.close(); self.engine.dispose(); self.temp.cleanup()

    def data(self, **changes):
        return ex.ExploreInput(**{'request_id':uuid4(),'candidate_id':self.candidate.id,'document_ids':[self.doc.id], 'question':'OFDM 突发误码来自信道估计失配还是同频干扰？',**changes})

    def run_request(self,data=None):
        return ex.generate(self.session,self.settings,self.project.id,self.actor.id,data or self.data(),transport=self.transport)

    def test_success_idempotency_cost_and_private_history(self):
        request=self.data(); result=self.run_request(request)
        self.assertEqual(result['status'],'answered')
        self.assertEqual(self.run_request(request)['result'],result['result'])
        self.assertEqual(self.sent,1)
        self.assertAlmostEqual(result['accounted_usd'],.00063)
        self.assertEqual(len(assistant.history(self.session,self.project.id,self.actor.id)),0)
        self.assertEqual(self.session.scalar(select(func.count()).select_from(CallAccount)),1)
        self.assertNotIn('test-secret',json.dumps(result))

    def test_invalid_quote_cannot_be_saved_or_retried(self):
        self.reply['observations'][0]['quote']='这是材料里完全不存在的伪造引文内容。'
        request=self.data(); result=self.run_request(request)
        self.assertEqual(result['status'],'invalid')
        self.run_request(request); self.assertEqual(self.sent,1)
        with self.assertRaises(DomainError): ex.promote(self.session,self.project.id,self.actor.id,request.request_id,ex.PromoteInput(node_index=0,hypothesis_index=0))

    def test_branch_and_atomic_promotion(self):
        first=self.run_request(); self.reply['nodes']=self.reply['nodes'][:1]
        branch=self.run_request(self.data(mode='challenge',parent_request_id=first['request_id'],parent_index=0,context='考虑另一种训练分布解释。'))
        self.assertEqual(branch['depth'],1); self.assertEqual(branch['root_request_id'],first['request_id'])
        payload=ex.PromoteInput(node_index=0,hypothesis_index=1,title='新的可检验科学问题：如何区分两种不同机制？')
        a=ex.promote(self.session,self.project.id,self.actor.id,branch['request_id'],payload)
        b=ex.promote(self.session,self.project.id,self.actor.id,branch['request_id'],payload)
        self.assertEqual(a['candidate_id'],b['candidate_id']); self.assertTrue(b['already_saved'])
        candidate=self.session.get(Candidate,a['candidate_id']); self.assertEqual(candidate.novelty,'unassessed')
        event=self.session.scalar(select(LedgerEvent).where(LedgerEvent.candidate_id==candidate.id))
        self.assertEqual(event.payload['exploration']['parent_candidate_id'],self.candidate.id)
        self.assertEqual(len(event.payload['exploration']['sources']),1)

    def test_permissions_and_egress_and_empty_sources(self):
        self.project.config={'allow_model_egress':False}; self.session.commit()
        with self.assertRaises(DomainError) as caught:self.run_request()
        self.assertEqual(caught.exception.status,403); self.session.rollback()
        self.project.config={'allow_model_egress':True}; self.session.commit()
        with self.assertRaises(DomainError): self.run_request(self.data(document_ids=[]))
        self.session.rollback()
        membership=self.session.get(Membership,(self.project.id,self.actor.id)); membership.role='viewer';self.session.commit()
        with self.assertRaises(DomainError):self.run_request()
        self.assertEqual(self.sent,0)

    def test_budget_rejects_before_network(self):
        result=self.run_request(self.data(max_usd=.000001))
        self.assertEqual(result['status'],'blocked'); self.assertEqual(self.sent,0)

    def test_foreign_document_and_parent_are_rejected(self):
        other=Project(name='other',config={}); self.session.add(other); self.session.flush()
        foreign=Document(project_id=other.id,external_id='x',version='1',text_hash='x',parse_hash='x',content={},text='other private source text')
        self.session.add(foreign); self.session.commit()
        with self.assertRaises(DomainError): self.run_request(self.data(document_ids=[foreign.id]))
        self.session.rollback()
        with self.assertRaises(DomainError): self.run_request(self.data(mode='challenge',parent_request_id=uuid4(),parent_index=0))
        self.assertEqual(self.sent,0)

    def test_timeout_is_terminal_without_replay(self):
        def fail(request): self.sent+=1; raise httpx.ReadTimeout('mock timeout')
        self.transport=httpx.MockTransport(fail)
        request=self.data(); first=self.run_request(request); second=self.run_request(request)
        self.assertEqual(first['status'],'unknown');self.assertEqual(second['status'],'unknown'); self.assertEqual(self.sent,1)

    def test_http_routes_auth_and_materials(self):
        app=create_app(self.settings,self.factory)
        with TestClient(app) as client:
            url=f'/api/projects/{self.project.id}/explorations'
            self.assertEqual(client.get(url).status_code,401)
            headers={'Authorization':'Bearer test-token'}
            self.assertEqual(client.get(url,headers=headers).json(),[])
            result=client.get(url+'/materials/'+self.candidate.id,headers=headers)
            self.assertEqual(result.status_code,200); self.assertEqual(result.json()['documents'][0]['id'],self.doc.id)
            original=ex.generate
            with patch.object(ex,'generate',side_effect=lambda *a,**kw:original(*a,**kw,transport=self.transport)):
                result=client.post(url,headers=headers,json=self.data().model_dump(mode='json'))
            self.assertEqual(result.status_code,200);self.assertEqual(result.json()['status'],'answered')

    def test_conflicting_request_is_rejected(self):
        request=self.data(); self.run_request(request)
        with self.assertRaises(DomainError) as caught:
            self.run_request(request.model_copy(update={'context':'Changed premise'}))
        self.assertEqual(caught.exception.status,409);self.assertEqual(self.sent,1)

    def test_start_without_candidate_can_generate_expand_and_save(self):
        materials = ex.materials(self.session,self.project.id,self.actor.id)
        self.assertIsNone(materials['candidate'])
        root = self.run_request(self.data(candidate_id=None))
        self.assertEqual(root['status'],'answered')
        self.reply['nodes'] = self.reply['nodes'][:1]
        branch = self.run_request(self.data(candidate_id=None, mode='mechanism', parent_request_id=root['request_id'],parent_index=0))
        self.assertEqual(branch['status'],'answered')
        result = ex.promote(self.session,self.project.id,self.actor.id,branch['request_id'],ex.PromoteInput(node_index=0,hypothesis_index=0))
        self.assertIsNotNone(self.session.get(Candidate,result['candidate_id']))
        with self.factory() as fresh:
            saved=ex.owned(fresh,self.project.id,self.actor.id,branch['request_id'])
            self.assertEqual(saved.response['saved_candidates']['0:0'],result['candidate_id'])
        self.assertEqual(self.sent,2)

    def test_depth_limit_and_read_only_promotion(self):
        first=self.run_request(); self.reply['nodes']=self.reply['nodes'][:1]
        for i in range(3):
            first=self.run_request(self.data(mode='mechanism',parent_request_id=first['request_id'],parent_index=0))
        with self.assertRaises(DomainError):
            self.run_request(self.data(mode='mechanism',parent_request_id=first['request_id'],parent_index=0))
        self.session.rollback()
        self.assertEqual(self.sent,4)
        self.session.get(Membership,(self.project.id,self.actor.id)).role='viewer';self.session.commit()
        with self.assertRaises(DomainError):
            ex.promote(self.session,self.project.id,self.actor.id,first['request_id'],ex.PromoteInput(node_index=0,hypothesis_index=0))

if __name__=='__main__':unittest.main(verbosity=2)
