import copy
import json
from uuid import uuid4
from unittest.mock import Mock

import httpx
from fastapi.testclient import TestClient
from sqlalchemy import select

import unittest
import test_exploration as legacy_tests
from research_ledger import exploration as ex, exploration_agent as agent, assistant
from research_ledger.api import create_app
from research_ledger.db import AssistantTurn, Candidate, Document, Project, Actor, Membership, digest
from research_ledger.providers import SearchResult
from research_ledger.schemas import DocumentInput
from research_ledger.services import DomainError


class AgentTests(unittest.TestCase):
    def setUp(self):
        legacy_tests.ExplorationTests.setUp(self)
        self.project.config = {"allow_model_egress": True, "allow_external_queries": True}
        self.session.commit()
        self.settings = self.settings.model_copy(update={"source_config_dir": str(self.temp.name) + '/sources'})
        self.agent_sent = 0
        self.replies = []
        def respond(request):
            self.agent_sent += 1
            body = json.loads(request.content)
            self.last_input = json.loads(body['messages'][1]['content'])
            reply = self.replies[min(self.agent_sent - 1, len(self.replies) - 1)]
            if callable(reply): reply = reply(self.last_input)
            return httpx.Response(200, json={"choices": [{"finish_reason": "stop", "message": {"content": json.dumps(reply, ensure_ascii=False)}}], "usage": {"prompt_tokens": 100, "completion_tokens": 500}})
        self.agent_transport = httpx.MockTransport(respond)

    tearDown = legacy_tests.ExplorationTests.tearDown

    def agent_data(self, **changes):
        return agent.AgentInput(**{"request_id": uuid4(), "question": self.candidate.content['title'], "candidate_id": self.candidate.id, "document_ids": [self.doc.id], "allow_public_search": False, "allow_full_text": False, **changes})

    def decision(self, action='finish', **plan):
        node = copy.deepcopy(self.reply['nodes'][0])
        return {"summary": "这是基于给定原文的竞争解释与待检验问题。", "change_reason": "根据现有材料明确区分两种待检验机制及其前提。", "observations": copy.deepcopy(self.reply['observations']),
                "node": node, "assessments": [{"hypothesis_index": i, "status": "unresolved", "reason": "现有观测还不能区分两种机制，需要进一步比较。", "source_ids": [self.doc.id]} for i in range(len(node['hypotheses']))],
                "next_action": {"action": action, "reason": "针对关键控制条件补充证据，以区分相互竞争的解释。", "target_gap": "核实信道与干扰变化是否分别受到控制", "query": "OFDM", **plan}}

    def enqueue_agent(self, data=None):
        return agent.enqueue(self.session, self.settings, self.project.id, self.actor.id, data or self.agent_data())

    def run_agent(self, **kwargs):
        return agent.AgentRunner(self.factory, self.settings, transport=self.agent_transport, **kwargs).run_once()

    def result(self, request_id):
        self.session.expire_all()
        return agent.view(self.session, agent.owned(self.session, self.project.id, self.actor.id, request_id))

    def test_agent_real_control_loop_and_promotion(self):
        schema = agent.decision_schema([{"id": self.doc.id}])
        self.assertEqual(schema['$defs']['QuestionNode']['properties']['source_ids']['items']['enum'], [self.doc.id])
        self.assertEqual(schema['$defs']['Assessment']['properties']['source_ids']['items']['enum'], [self.doc.id])
        self.assertIn('source_ids', schema['$defs']['QuestionNode']['required'])
        self.assertEqual(schema['$defs']['QuestionNode']['properties']['source_ids']['minItems'], 1)
        first = self.decision('search_local')
        second = self.decision(); second['node']['question'] = '固定平均信号功率后，两种机制是否仍然导致 OFDM 突发误码？'
        self.replies = [first, second]
        data = self.agent_data(); queued = self.enqueue_agent(data)
        self.assertEqual(queued['status'], 'queued'); self.assertEqual(self.agent_sent, 0)
        self.assertEqual(self.enqueue_agent(data)['request_id'], queued['request_id'])
        self.run_agent(); result = self.result(queued['request_id'])
        self.assertEqual(result['status'], 'completed'); self.assertEqual(self.agent_sent, 2)
        self.assertEqual(len(result['versions']), 2); self.assertEqual(result['rounds_used'], 1)
        self.assertTrue(any(e['kind'] == 'tool_finished' for e in result['events']))
        self.assertIsNone(self.run_agent())
        self.assertEqual(assistant.history(self.session, self.project.id, self.actor.id), [])
        self.assertEqual(ex.history(self.session, self.project.id, self.actor.id), [])
        v = result['versions'][-1]
        a = ex.promote(self.session, self.project.id, self.actor.id, v['request_id'], ex.PromoteInput(node_index=0, hypothesis_index=0))
        b = ex.promote(self.session, self.project.id, self.actor.id, v['request_id'], ex.PromoteInput(node_index=0, hypothesis_index=0))
        self.assertEqual(a['candidate_id'], b['candidate_id'])
        self.assertEqual(self.session.get(Candidate, a['candidate_id']).novelty, 'unassessed')

    def test_agent_public_search_returns_actual_tool_documents(self):
        self.replies = [self.decision('search_public'), self.decision()]
        provider = Mock()
        provider.search.return_value = SearchResult('succeeded', [DocumentInput(title='Pilot energy control study', url='https://arxiv.org/abs/2211.14565', external_id='test-new', text='A controlled experiment fixes total pilot energy while varying pilot density.', license_note='test fixture')])
        queued = self.enqueue_agent(self.agent_data(allow_public_search=True))
        self.run_agent(providers=provider)
        result = self.result(queued['request_id'])
        self.assertEqual(provider.search.call_count, 1)
        self.assertTrue(any(s['title'] == 'Pilot energy control study' for s in self.last_input['supplied_sources']))
        self.assertEqual(result['rounds_used'], 1)

    def test_agent_stop_before_start_and_during_call(self):
        self.replies = [self.decision('search_public')]
        queued = self.enqueue_agent()
        agent.cancel(self.session, self.project.id, self.actor.id, queued['request_id'])
        self.assertIsNone(self.run_agent()); self.assertEqual(self.agent_sent, 0)
        queued = self.enqueue_agent()
        def cancel_during_call(content):
            with self.factory() as concurrent:
                agent.cancel(concurrent, self.project.id, self.actor.id, queued['request_id'])
            return self.decision('search_local')
        self.replies = [cancel_during_call]
        self.run_agent(); result = self.result(queued['request_id'])
        self.assertEqual(result['status'], 'cancelled'); self.assertEqual(len(result['versions']), 1)
        self.assertEqual(result['rounds_used'], 0)

    def test_agent_wait_for_user_preserves_budget_and_versions(self):
        self.replies = [self.decision('ask_user', user_question='是否能够固定总导频能量并记录逐帧误码？'), self.decision()]
        queued = self.enqueue_agent(); self.run_agent()
        self.assertEqual(self.result(queued['request_id'])['status'], 'waiting_input')
        note = agent.Feedback(request_id=uuid4(), note='可以固定总导频能量，并记录逐帧误码数据。')
        agent.feedback(self.session, self.project.id, self.actor.id, queued['request_id'], note)
        agent.feedback(self.session, self.project.id, self.actor.id, queued['request_id'], note)
        self.run_agent(); result = self.result(queued['request_id'])
        self.assertEqual(result['status'], 'completed'); self.assertEqual(result['model_calls'], 2)
        self.assertEqual(len(result['notes']), 1); self.assertEqual(len(result['versions']), 2)

    def test_agent_rejects_fabricated_quotes_and_ungrounded_assessment(self):
        for field in ['quote', 'assessment']:
            reply = self.decision()
            if field == 'quote': reply['observations'][0]['quote'] = 'This quotation does not occur in the actual source.'
            else: reply['assessments'][0].update(status='partial_support', source_ids=[])
            self.replies = [reply]; self.agent_sent = 0
            queued = self.enqueue_agent(); self.run_agent()
            result = self.result(queued['request_id'])
            self.assertEqual(result['status'], 'invalid'); self.assertEqual(result['versions'], [])
            row = agent.owned(self.session, self.project.id, self.actor.id, queued['request_id'])
            issue = row.calls[-1]['validation_issues'][0]
            self.assertEqual(issue['type'], 'unverified_quote' if field == 'quote' else 'ungrounded_assessment')
            self.assertNotIn('input', issue)

    def test_agent_no_duplicate_search_and_bounded_rounds(self):
        self.replies = [self.decision('search_local')]
        queued = self.enqueue_agent(); self.run_agent(); result = self.result(queued['request_id'])
        self.assertEqual(result['stop_reason'], 'no_new_action'); self.assertEqual(result['rounds_used'], 1)
        self.agent_sent = 0
        self.replies = [self.decision('search_local', query='pilot'), self.decision('search_local', query='interference')]
        queued = self.enqueue_agent(self.agent_data(max_rounds=1)); self.run_agent()
        self.assertEqual(self.result(queued['request_id'])['stop_reason'], 'round_limit')

    def test_agent_budget_timeout_and_restart_do_not_replay(self):
        self.replies = [self.decision()]
        queued = self.enqueue_agent(self.agent_data(max_usd=.000001)); self.run_agent()
        self.assertEqual(self.result(queued['request_id'])['status'], 'limited'); self.assertEqual(self.agent_sent, 0)
        def fail(request): raise httpx.ReadTimeout('timeout')
        self.agent_transport = httpx.MockTransport(fail)
        queued = self.enqueue_agent(); self.run_agent(); self.assertEqual(self.result(queued['request_id'])['status'], 'unknown')
        self.assertIsNone(self.run_agent())
        interrupted = self.enqueue_agent()
        row = agent.owned(self.session, self.project.id, self.actor.id, interrupted['request_id']); row.status='running'; self.session.commit()
        self.assertEqual(agent.reconcile_interrupted(self.factory), 1)
        self.assertEqual(self.result(interrupted['request_id'])['status'], 'interrupted')
        self.assertIsNone(self.run_agent())

    def test_agent_permission_and_private_http_routes(self):
        queued = self.enqueue_agent()
        with TestClient(create_app(self.settings, self.factory)) as client:
            url=f'/api/projects/{self.project.id}/agent-explorations'
            self.assertEqual(client.get(url).status_code, 401)
            headers={'Authorization':'Bearer test-token'}
            self.assertEqual(client.get(url,headers=headers).json()[0]['request_id'],queued['request_id'])
            self.assertTrue(client.get(url+'/materials',headers=headers).json()['allow_external_queries'])
        other = Actor(name='other', token_hash=digest('other-token')); self.session.add(other); self.session.flush()
        self.session.add(Membership(project_id=self.project.id,actor_id=other.id,role='owner')); self.session.commit()
        with self.assertRaises(DomainError): agent.owned(self.session, self.project.id, other.id, queued['request_id'])
        self.project.config={'allow_model_egress':True,'allow_external_queries':False}; self.session.commit()
        with self.assertRaises(DomainError): self.enqueue_agent(self.agent_data(allow_public_search=True))
