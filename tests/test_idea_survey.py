"""Exercise the chat worker and Yila's HTTP boundary without a real account or project writes."""
import json
import os
import time
from datetime import date
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import httpx
from fastapi.testclient import TestClient

import test_idea_workspace as workspace
from test_idea_retrieval import extract
from test_paper_full_text import paper
from research_ledger import idea_central, idea_survey, idea_workspace, yila_mcp
from research_ledger.api import create_app
from research_ledger.db import Actor, Membership, digest
from research_ledger.providers import SearchResult


class SurveyTests(TestCase):
    def setUp(self):
        self.h = h = workspace.CentralTests()
        h.setUp()
        self.addCleanup(h.doCleanups)
        self.f = f = h.t.f
        f.settings.source_config_dir = str(Path(f.temp.name) / "sources")
        f.project.config = {"allow_external_queries": True, "allow_model_egress": True}
        h.s.commit()
        h.answer = self.answer
        self.token = yila_mcp.token_path(f.settings, h.t.actor)

    def answer(self, request):
        if "default_years" in request:
            return {**request["default_years"], "routes": [
                {"name": "导频", "query": "pilot design"}, {"name": "信道", "query": "channel estimation"},
                {"name": "高速移动", "query": "high mobility"}]}
        if "coverage" in request:
            return {"reason": "补查多普勒", "routes": [{"name": "频偏", "query": "Doppler tracking", "historical": True}]}
        if "records" in request:
            ids = [p["number"] for p in request["records"]]
            return {"primary": ids, "ranked": ids[:8], "reason": "两组不同移动速率下的对照。"}
        if "papers" in request:
            return {**extract(request), "tables": [
                {"document_id": p["document_id"], "table": "Table 1", "column": "Accuracy (%)",
                 "row": "Baseline", "unit": "%", "value": "91.2"} for p in request["papers"]]}
        if "paragraphs" in request:
            return {"paragraphs": {k: {**p, "measurement": None} for k,p in request["paragraphs"].items()}, "notes": []}
        p = {"text": "需要对齐测量条件后比较。", "refs": ["S1.P1", "S2.P1"]}
        if "outline" not in request:
            return {"angle": p, "new_problem": p, "shift": p, "milestone": p,
                    "questions": ["如何定义误差？", "如何选择基线？", "怎样复核？"]}
        return {"title": "移动场景信道估计", "introduction": p, "sections": [p]*3, "milestones": p}

    @staticmethod
    def full_text(d):
        doc = paper(d.external_id.split(":")[-1], "full_text").model_copy(update={
            "text": "Table 1\nModel | Accuracy (%) | Latency (ms)\nBaseline | 91.2 | 8.0\nResults.",
            "segments": [{"page": 7, "start": 0, "end": 70}]})
        return SearchResult("succeeded", [doc]), None

    @staticmethod
    def pool(source, query, protocol):
        start = 1 if source == "openalex" else 16
        return SearchResult("succeeded", [
            paper(i).model_copy(update={"published_on": date.today()}) for i in range(start, start+15)])

    def test_survey_follows_actual_search_read_and_draft(self):
        h = self.h
        h.provider.search.side_effect = self.pool
        h.runner.acquisition.paper.side_effect = self.full_text
        row = h.finish(h.enqueue("请写一篇关于信道估计的文献综述"))
        self.assertEqual(row.status, "answered", row.response["events"][-1])
        out = row.response["survey"]
        self.assertEqual(len(out["attempts"]), 8)
        self.assertEqual(out["attempts"][-1]["query"], "Doppler tracking")
        self.assertEqual(len(out["pool"]), 30)
        self.assertEqual(out["primary_count"], 30)
        self.assertEqual(out["verified_tables"], 5)
        self.assertEqual(len(out["draft"]["references"]), 2)
        self.assertEqual(row.response["receipt"]["status"], "completed")
        self.assertEqual([c["stage"] for c in row.calls],
            ["survey_plan", "survey_supplement", "survey_select", "idea_matrix", "survey_outline", "survey_draft", "survey_check"])
        self.assertEqual(h.counts(), h.before)
        self.assertEqual(h.t.fetch()["turns"][-1]["survey"]["draft"]["title"], "移动场景信道估计")
        recap = h.finish(h.enqueue("总结一下刚才的综述"))
        self.assertFalse(recap.calls)
        self.assertIn("移动场景信道估计", recap.response["reply"]["message"])
        self.assertEqual(len(recap.response["evidence"]), 2)

    def test_new_topic_keeps_the_pool_separate_from_five_core_papers(self):
        h = self.h
        topic = "将SNN在线自适应应用在长序列物流分拣机械臂"
        root = idea_workspace.create(h.s, h.t.project, h.t.actor,
            idea_workspace.Start(request_id=uuid4(), question=topic))
        h.t.root_id, h.node = root["id"], root["nodes"][0]
        yila_mcp._save(self.token, {"test": True})
        h.provider.search.return_value = SearchResult("rate_limited")
        # Synthetic overlapping pages with the same sizes as the reported search.
        pages = iter([range(1, 59), range(44, 73), range(58, 108), range(108, 130)])
        year = date.today().year

        def search(query, protocol, key, *, pool):
            self.assertTrue(pool)
            result = []
            for i in next(pages):
                published = date(year if i <= 126 else 2017, 1, 1)
                doc = paper(i).model_copy(update={"published_on": published,
                    "text_kind": "manual_excerpt" if i == 1 else "abstract",
                    "provenance": {"source": "yila", "publication_type": "review" if i == 2 else "article",
                                   "venue": "Scientific Reports" if i != 129 else "Other journal",
                                   "quality_labels": ["JCR Q1", "IF 3.9"]}})
                result.append(doc)
            return SearchResult("succeeded", result, {"returned": len(result), "total_available": len(result)})

        def model(request):
            if "public_search_allowed" in request:
                return dict(intent="research", message="分方向查证。", focus=dict(question=topic,
                    setting="分拣机械臂", comparison="在线适应与固定模型", outcome="长期成功率",
                    nearest_query="spiking robotic arm", counter_query="spiking online adaptation"))
            if "records" in request:
                numbers = [r["number"] for r in request["records"]]
                self.assertLessEqual(len(numbers), idea_survey.BATCH + 8)
                self.assertFalse({1, 2} & set(numbers))
                primary = [n for n in numbers if n != 3]
                return dict(primary=primary, ranked=primary[:8], direct=primary[:1], reason="保留相关实验。")
            return self.answer(request)

        h.answer = model
        h.runner.acquisition.paper.side_effect = self.full_text
        with patch.object(yila_mcp.Yila, "search", side_effect=search) as calls:
            row = h.finish(h.enqueue(topic))
        self.assertEqual(row.status, "answered", row.response["events"][-1])
        self.assertEqual(calls.call_count, 4)
        report = row.response["survey"]
        self.assertEqual((report["returned"], len(report["pool"])), (159, 129))
        self.assertEqual((report["primary_count"], report["earlier_count"]), (123, 3))
        self.assertEqual((report["full_text_count"], len(report["matrix"]["rows"])), (5, 5))
        self.assertEqual(h.runner.acquisition.paper.call_count, 5)
        self.assertEqual(h.provider.search.call_count, 1)
        self.assertIn("draft", report)
        for item in (report["pool"][3], report["matrix"]["rows"][0], report["draft"]["references"]["S1"]):
            self.assertEqual((item["year"], item["doi"]), (year, "10.1234/test.4"))
            self.assertEqual((item["impact_factor"], item["impact_factor_year"]), (4.9, 2025))
            self.assertTrue(item["impact_factor_source"].startswith("https://www.nature.com/"))
        self.assertEqual(report["pool"][-1]["impact_factor"], 3.9)
        self.assertIsNone(report["pool"][-1]["impact_factor_year"])
        self.assertEqual(h.counts(), h.before)
        print("mock Yila: 58+29+50+22=159, unique=129, recent_primary=123, earlier=3, core=5")

    def test_hold_only_unmatched_paragraph_and_show_pdf_page(self):
        h = self.h
        h.provider.search.side_effect = self.pool
        h.runner.acquisition.paper.side_effect = self.full_text

        def answer(request):
            data = self.answer(request)
            if "outline" in request:
                data["introduction"] = "导频估计的概念需要核查。"
            if "paragraphs" in data:
                self.assertEqual(request["paragraphs"]["intro"]["refs"], [])
                data["paragraphs"]["intro"]["refs"] = ["S1.P1"]
                data["paragraphs"]["angle"]["text"] = "五篇研究考察了信道估计。"
                data["paragraphs"]["Q1"]["text"] = "该基线误差降低 99.9%。"
                data["paragraphs"]["Q2"]["measurement"] = {"text": "该基线误差降低 55.5%。", "refs": ["S1.P1"]}
                data["paragraphs"]["Q3"]["measurement"] = {"text": "准确率为 91.2%", "refs": ["S1.P1"]}
            return data

        h.answer = answer
        row = h.finish(h.enqueue("文献综述：为什么要联合估计？"))
        survey = row.response["survey"]
        self.assertEqual(survey["outline"]["angle"]["text"], "本次对照的研究考察了信道估计。")
        self.assertEqual(survey["held"], ["如何定义误差？"])
        self.assertNotIn("99.9%", json.dumps(row.response))
        self.assertNotIn("55.5%", json.dumps(row.response))
        self.assertEqual(survey["draft"]["paragraphs"]["如何选择基线？"]["text"], "需要对齐测量条件后比较。")
        self.assertIsNone(survey["draft"]["paragraphs"]["如何选择基线？"]["measurement"])
        self.assertEqual(survey["draft"]["paragraphs"]["怎样复核？"]["measurement"]["text"], "准确率为 91.2%")
        self.assertEqual(row.response["evidence"][0]["pages"], [7])
        self.assertEqual(len(row.response["receipt"]["resolved"]), 5)

    def test_four_prompts_share_one_scoped_pool_and_stop_at_the_requested_step(self):
        h = self.h
        first = ("帮我检索「大模型长上下文建模与推理（Long-Context LLMs）」方向的文献，限定近两到三年"
                 "（2023–2026）的顶会（NeurIPS / ICML / ICLR / ACL / COLM / TACL）和 arXiv 原始研究。"
                 "请先把题目拆成 3–4 个核心子方向分别检索，拉回文献后按发表年份、顶会来源和相关性整理去重。")
        second = ("我发现「长上下文多跳推理评测」和「高效注意力与 KV Cache 压缩」这两条细分路线覆盖还不够，"
                  "请按细分关键词（如 RULER、LongBench v2、BABILong、NoLiMa、SnapKV、PyramidKV、"
                  "DuoAttention、Native Sparse Attention）再补一轮检索，最终合并成一份 30+ 篇的结构化文献清单。")
        third = ("从这份 36 篇清单里挑出最关键的 5 篇核心文章（如 RULER、Lost in the Middle、LongRoPE、"
                 "StreamingLLM、DuoAttention），在当前对话里结合原文分别提取研究问题、"
                 "核心方法、实验设定和主要结论，做成横向对比表，并把关键实测数据对回原文表格。")
        fourth = ("基于刚才的对比讨论，帮我做一次阶段总结：新结果带来了什么新问题？领域重心是否正在发生转向？"
                  "请提炼出一个最有说服力、且有实测数据支撑的综述核心切入点。")
        queries = []

        def search(source, query, protocol):
            self.assertEqual((protocol.date_from.year, protocol.date_to.year), (2023, 2026))
            if source == "arxiv":
                return SearchResult("succeeded", [])
            self.assertNotIn(query, queries)
            queries.append(query)
            start = (len(queries)-1)*6+1
            return SearchResult("succeeded", [
                paper(i).model_copy(update={"published_on": date(2022 if i == 999 else 2024, 1, 1),
                    "provenance": {"venue": "Other" if i == 998 else "ICML"}})
                for i in [*range(start, start+6), 1, 998, 999]])

        h.provider.search.side_effect = search
        h.runner.acquisition.paper.side_effect = self.full_text
        a = h.finish(h.enqueue(first))
        self.assertEqual(len(a.response["survey"]["pool"]), 24)
        self.assertEqual(len(queries), 4)
        b = h.finish(h.enqueue(second, "discuss"))
        self.assertEqual(b.response["survey"]["primary_count"], 36)
        self.assertEqual(len(queries), 6)
        for method in ["RULER", "LongBench v2", "BABILong", "NoLiMa", "SnapKV", "PyramidKV",
                       "DuoAttention", "Native Sparse Attention"]:
            self.assertIn(method, " ".join(queries[4:]))
        h.runner.acquisition.paper.assert_not_called()
        c = h.finish(h.enqueue(third, "discuss"))
        self.assertEqual(c.response["survey"]["verified_tables"], 5)
        self.assertNotIn("outline", c.response["survey"])
        self.assertEqual(c.response["survey"]["matrix"]["rows"][0]["table"]["pages"], [7])
        d = h.finish(h.enqueue(fourth, "discuss"))
        self.assertEqual(set(d.response["survey"]["summary"]), {"new_problem", "shift", "milestone"})
        self.assertIn("无法据此判断", d.response["survey"]["summary"]["shift"]["text"])
        self.assertIn("angle", d.response["survey"]["outline"])
        self.assertNotIn("draft", d.response["survey"])
        self.assertEqual([v["stage"] for v in d.calls], ["survey_outline"])
        e = h.finish(h.enqueue("基于本次对照和切入点写文献综述。", "discuss"))
        self.assertEqual([v["stage"] for v in e.calls], ["survey_draft", "survey_check"])
        self.assertIn("draft", e.response["survey"])
        self.assertEqual(h.provider.search.call_count, 12)
        self.assertEqual(h.runner.acquisition.paper.call_count, 5)
        print("mock stages: initial=24 merged=36 full_text=5 tables=5 summary_searches=0 draft_on_request=1")

    def test_shortfall_and_wrong_table_column_do_not_create_a_draft(self):
        h = self.h
        h.provider.search.return_value = SearchResult("succeeded", [
            paper(i).model_copy(update={"published_on": date.today()}) for i in range(1, 30)])
        row = h.finish(h.enqueue("写文献综述：信道跟踪"))
        self.assertEqual(row.response["survey"]["shortfall"], 1)
        self.assertNotIn("draft", row.response["survey"])
        h.runner.acquisition.paper.assert_not_called()
        h.provider.search.side_effect = self.pool
        h.runner.acquisition.paper.side_effect = self.full_text

        def wrong_column(request):
            reply = self.answer(request)
            for cell in reply.get("tables", []):
                cell["value"] = "8.0"
            return reply

        h.answer = wrong_column
        row = h.finish(h.enqueue("写文献综述：信道追踪误差"))
        report = row.response["survey"]
        self.assertEqual(report["verified_tables"], 0)
        self.assertNotIn("outline", report)
        self.assertNotIn("draft", report)
        self.assertTrue(report["matrix"])
        print("mock gates: 29/30 -> draft=0, wrong_column -> verified=0 draft=0")

    def test_direct_yila_request_never_becomes_another_search(self):
        h = self.h
        row = h.finish(h.enqueue("用 Yila 检索文献：XL-MIMO channel estimation"))
        attempt, = row.response["retrieval"]["attempts"]
        self.assertEqual((attempt["source"], attempt["status"], attempt["request_sent"]), ("yila", "not_configured", False))
        self.assertIn("Yila MCP 连接", row.response["reply"]["message"])
        h.provider.search.assert_not_called()
        self.assertEqual(h.messages, [])

    def test_connected_guide_uses_yila_and_reports_direct_fallback(self):
        import test_research_guide
        g = test_research_guide.GuideFlowTests()
        g.setUp()
        self.addCleanup(g.doCleanups)
        g.t.f.settings.source_config_dir = self.f.settings.source_config_dir
        g.t.f.project.config = {"allow_external_queries": True, "allow_model_egress": True}
        g.t.s.commit()
        yila_mcp._save(yila_mcp.token_path(g.t.f.settings, g.t.actor), {"test": True})
        with patch.object(yila_mcp.Yila, "search", side_effect=[
                g.provider.search.return_value, SearchResult("network_error")]) as search:
            report = g.send(g.origin["question"])
            self.assertEqual(search.call_count, 2)
            via = [s for s in report["searches"] if s.get("yila_status")]
            self.assertEqual([s["yila_status"] for s in via], ["succeeded", "network_error"])
            self.assertTrue(via[1]["direct_fallback"])
            self.assertEqual([a.args[0] for a in g.provider.search.call_args_list], ["openalex", "arxiv", "arxiv"])
            g.send("不用 Yila，仍然核查原题")
            self.assertEqual(search.call_count, 2)

    def test_scope_and_formal_review(self):
        for message in ("请写文献综述，不联网", "只用 Yila 写文献综述", "写文献综述，不外发",
                        "写文献综述，别检索", "写文献综述，不要联网"):
            row = self.h.finish(self.h.enqueue(message))
            self.assertEqual(row.response["receipt"]["status"], "blocked")
            self.assertFalse(row.calls)
        self.h.provider.search.assert_not_called()
        for text, target in (("写正式文献综述", "write_review"), ("只总结文献综述", "summarize_progress"),
                             ("不要写文献综述", "summarize_progress")):
            chat = idea_workspace.Chat(request_id=uuid4(), node_id="x", revision=1, message=text)
            self.assertEqual(idea_central.route(chat, None, "x", []).intent, target)

    def test_abstract_only_and_unknown_reference(self):
        h = self.h
        h.provider.search.side_effect = self.pool
        h.runner.acquisition.paper.return_value = (SearchResult("no_public_copy"), None)
        row = h.finish(h.enqueue("文献综述：高速移动下的信道估计"))
        self.assertEqual(row.response["receipt"]["status"], "blocked")
        self.assertNotIn("draft", row.response["survey"])
        self.assertEqual(len(row.calls), 3)
        with self.assertRaisesRegex(ValueError, "unknown_evidence_passage"):
            idea_survey._cited([idea_survey.Paragraph(text="未支持的说法", refs=["S9.P2"])], [])
        missing = []
        basis = {"S1.P1": "NMSE −16 dB. PFF 50 0.977 8 31.682 0"}
        for text in ("误差为 16 dB", "BFG 为 0.9778"):
            self.assertIn("待核原表", idea_survey._checked_text(text, ["S1.P1"], basis, "测试", missing))
        self.assertEqual(idea_survey._checked_text("误差为 −16 dB", ["S1.P1"], basis, "测试", missing), "误差为 −16 dB")
        self.assertEqual(len(missing), 2)
        gain = {"S1.P1": "The method achieves 8 dB NMSE gain at high SNR."}
        self.assertIn("待核指标方向", idea_survey._checked_text("误差较基线高约8 dB", ["S1.P1"], gain, "测试", missing))

    def test_oauth_pkce_state_cookie_replay_and_isolation(self):
        app = create_app(self.f.settings, session_factory=self.f.factory)
        path = f"/api/projects/{self.h.t.project}/yila"
        def post(url, **kwargs):
            response = {"client_id": "public"} if url.endswith("register") else {
                "access_token": "hidden-access", "refresh_token": "hidden-refresh", "expires_in": 3600}
            return httpx.Response(200, request=httpx.Request("POST", url), json=response)
        with TestClient(app, base_url="http://127.0.0.1:8765", headers={"Authorization": "Bearer test-token"}) as c, \
                patch.object(yila_mcp.httpx, "post", side_effect=post):
            reply = c.post(path+"/connect")
            self.assertEqual(reply.status_code, 200, reply.text)
            query = parse_qs(urlsplit(reply.json()["url"]).query)
            self.assertEqual(query["code_challenge_method"], ["S256"])
            callback = query["redirect_uri"][0]
            data = {"state": query["state"][0], "code": "code"}
            self.assertEqual(c.get(callback, params={**data, "state": "bad"}).status_code, 400)
            self.assertEqual(c.get(callback, params=data).status_code, 200)
            self.assertEqual(c.get(callback, params=data).status_code, 400)
            self.assertEqual(c.get(path).json(), {"authorized": True})
            project = c.post("/api/projects", json={"name": "新对话"}).json()["id"]
            other = f"/api/projects/{project}/yila"
            self.assertEqual(c.get(other).json(), {"authorized": True})
            with patch.object(yila_mcp.Yila, "initialize") as initialize:
                self.assertEqual(c.post(other+"/check").json(), {"search_available": True})
                initialize.assert_called_once()
            self.assertTrue(self.token.exists())
            pending = parse_qs(urlsplit(c.post(path+"/connect").json()["url"]).query)
            self.assertEqual(c.delete(other).json(), {"authorized": False})
            self.assertEqual(c.get(path).json(), {"authorized": False})
            self.assertEqual(c.get(callback, params={"state": pending["state"][0], "code": "late"}).status_code, 400)
            self.assertFalse(self.token.exists())

    def test_yila_legacy_grants_follow_account_and_respect_project_permissions(self):
        stranger = Actor(name="other", token_hash=digest("other-token"))
        self.h.s.add(stranger)
        self.h.s.flush()
        self.h.s.add(Membership(project_id=self.h.t.project, actor_id=stranger.id, role="owner"))
        self.h.s.commit()
        actor = self.h.t.actor
        old = self.token.parent / f"{self.h.t.project}.{actor}.json"
        latest = self.token.parent / f"{uuid4()}.{actor}.json"
        yila_mcp._save(old, {"access_token": "older"})
        os.utime(old, (1, 1))
        yila_mcp._save(latest, {"access_token": "recent"})
        path = f"/api/projects/{self.h.t.project}/yila"
        app = create_app(self.f.settings, session_factory=self.f.factory)
        with TestClient(app, headers={"Authorization": "Bearer test-token"}) as c:
            other = {"Authorization": "Bearer other-token"}
            self.assertEqual(c.get(path, headers=other).json(), {"authorized": False})
            self.assertEqual(c.delete(path, headers=other).json(), {"authorized": False})
            self.assertEqual(c.get(path).json(), {"authorized": True})
            with patch.object(yila_mcp.Yila, "initialize", autospec=True) as initialize:
                self.assertTrue(c.post(path+"/check").json()["search_available"])
                self.assertEqual(initialize.call_args.args[0].path, latest)
                project = c.post("/api/projects", json={"name": "不联网", "allow_external_queries": False}).json()["id"]
                offline = f"/api/projects/{project}/yila"
                self.assertTrue(c.get(offline).json()["authorized"])
                self.assertEqual(c.post(offline+"/check").status_code, 403)
                self.assertEqual(c.post(offline+"/connect").status_code, 403)
                initialize.assert_called_once()
            self.assertEqual(c.delete(offline).json(), {"authorized": False})
            self.assertFalse(c.get(path).json()["authorized"])
            self.assertFalse(old.exists() or latest.exists())

    def test_only_yila_mcp_session_sse_and_search(self):
        seen = []
        def serve(request):
            self.assertEqual(request.headers["authorization"], "Bearer hidden-access")
            msg = json.loads(request.content)
            method = msg["method"]
            seen.append(method)
            if method == "initialize":
                return httpx.Response(200, json={"id": msg["id"], "result": {"protocolVersion": "2025-06-18"}},
                                      headers={"mcp-session-id": "bound"})
            self.assertEqual(request.headers["mcp-session-id"], "bound")
            if method == "notifications/initialized":
                return httpx.Response(202)
            if method == "tools/list":
                props = dict.fromkeys(["topic","queries","project_id","idempotency_key","max_credits",
                                       "year_from","year_to","offset","limit"], {})
                props["sources"] = {"type": "string", "enum": ["Let Yila choose", "OpenAlex only"]}
                result = {"tools": [
                    {"name": "yila_open_project", "inputSchema": {"properties": {"conversation_key": {}, "title": {}}}},
                    {"name": "yila_search_papers", "inputSchema": {"properties": props,
                        "required": ["topic", "idempotency_key", "max_credits"]}}]}
            elif msg["params"]["name"] == "yila_open_project":
                self.assertIn("conversation_key", msg["params"]["arguments"])
                result = {"structuredContent": {"project_id": "remote-project"}}
            else:
                args = msg["params"]["arguments"]
                self.assertEqual(args["project_id"], "remote-project")
                self.assertEqual(args["sources"], "OpenAlex only")
                self.assertEqual(args["limit"], 60)
                self.assertEqual(args["max_credits"], 30)
                self.assertEqual(args["queries"], [args["topic"]])
                self.assertNotIn("固定导频配置", str(args))
                result = {"structuredContent": {"total": 60, "credits_charged": 30, "replay": False, "papers": [
                    {"title": "Channel estimation " + str(i), "doi": f"10.1234/test.{i}", "year": date.today().year,
                     "abstract": "Channel tracking", "pdf_url": f"https://papers.example/{i}.pdf"} for i in range(1, 31)]}}
            return httpx.Response(200, text="data: " + json.dumps({"id": msg["id"], "result": result}) + "\n\n",
                                  headers={"content-type": "text/event-stream"})
        yila_mcp._save(self.token, {"access_token": "hidden-access", "expires": time.time()+3600})
        client = yila_mcp.Yila(self.token, transport=httpx.MockTransport(serve))
        h = self.h
        h.runner.acquisition.paper.return_value = (SearchResult("no_public_copy"), None)
        with patch.object(yila_mcp, "Yila", return_value=client):
            row = h.finish(h.enqueue("只用 Yila 写文献综述"))
        self.assertEqual(seen[:3], ["initialize", "notifications/initialized", "tools/list"])
        self.assertEqual(seen.count("tools/call"), 5)
        self.assertEqual(len(row.response["survey"]["pool"]), 30)
        self.assertTrue(all(a["total"] == 60 and a["truncated"] for a in row.response["survey"]["attempts"]))
        self.assertFalse(h.runner.acquisition.paper.call_args.kwargs["lookup_alternates"])
        self.assertNotIn("hidden-access", json.dumps(row.response))
        h.provider.search.assert_not_called()
