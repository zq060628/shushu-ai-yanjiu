import json
import unittest
from unittest.mock import Mock, patch

import httpx

import test_exploration as fixtures
from research_ledger.acquisition import Acquisition
from research_ledger.catalog_pagination import catalog_directory, catalog_page
from research_ledger.db import DiscoveryJob
from research_ledger.discovery import DiscoveryRunner
from research_ledger.discovery_schemas import DiscoveryInput
from research_ledger.providers import SearchResult
from research_ledger.schemas import DocumentInput
from research_ledger.services import import_document


def paper(i, kind="abstract"):
    return DocumentInput(title=f"Comparison study {i}", url=f"https://doi.org/10.1234/test.{i}",
                         external_id=f"test:{i}", doi=f"10.1234/test.{i}", version=kind,
                         full_text_url=f"https://papers.example/{i}.pdf", text_kind=kind,
                         text=f"Experiment and results from {kind} on cache study {i}", license_note="Test")


class FullTextTests(unittest.TestCase):
    def setUp(self):
        f = self.f = fixtures.ExplorationTests()
        f.setUp()
        self.addCleanup(f.tearDown)
        f.project.config = {"allow_external_queries": True}
        f.session.commit()

    def test_redirect_and_exact_doi_fallback_without_forwarding_keys(self):
        seen = []

        def serve(request):
            seen.append(request.url.host)
            if request.url.host == "api.openalex.org":
                self.assertEqual(request.url.params["api_key"], "only-at-index")
                return httpx.Response(200, json={"doi": "https://doi.org/10.1234/test.1",
                    "locations": [{"pdf_url": "https://archive.example/paper.pdf"}]})
            self.assertNotIn("only-at-index", str(request.url))
            self.assertNotIn("x-api-key", request.headers)
            if request.url.host == "papers.example":
                return httpx.Response(302, headers={"Location": "https://redirect.example/file"})
            if request.url.host == "redirect.example":
                return httpx.Response(403)
            return httpx.Response(200, content=b"%PDF-1.7\nsample")

        self.f.settings.openalex_api_key = "only-at-index"
        reader = Acquisition(self.f.settings, httpx.MockTransport(serve))
        result, raw = reader.paper(paper(1).model_dump(mode="json"), preview=True)
        self.assertEqual(raw, b"%PDF-1.7\nsample")
        self.assertEqual(seen, ["papers.example", "redirect.example", "api.openalex.org", "archive.example"])
        self.assertNotIn("only-at-index", json.dumps(result.details))

    def test_conflicting_source_and_login_page_are_not_full_text(self):
        source = paper(2).model_dump(mode="json")
        reader = Acquisition(self.f.settings)
        with patch.object(reader, "fetch", return_value=(b"<html>Sign in</html>", "text/html",
                                                       {"http_status": 200})) as fetch:
            result = reader.full_text({**source, "url": "https://doi.org/10.1234/other"})
            self.assertEqual(result.status, "source_identity_conflict")
            fetch.assert_not_called()
            self.assertEqual(reader.full_text(source).documents, [])

    def test_all_papers_including_citations_and_reused_versions(self):
        f = self.f
        rows = [import_document(f.session, f.project.id, paper(i)) for i in range(10)]
        saved = import_document(f.session, f.project.id, paper(0, "full_text"))
        runner = DiscoveryRunner(f.factory, f.settings, acquisition=Mock())
        runner.request = DiscoveryInput(question="Cache experiments", sources=["openalex"],
                                        max_requests=1, max_full_texts=1, citation_hops=1)
        runner.session = f.session
        runner.job = DiscoveryJob(project_id=f.project.id, created_by=f.actor.id, request={},
                                  result={"document_ids": [d.id for d in rows], "queries": ["cache"]})
        f.session.add(runner.job)
        f.session.commit()
        runner.acquisition.full_text.side_effect = lambda d: SearchResult("succeeded", [
            paper(int(d.external_id.split(":")[-1]), "full_text")])
        cited = import_document(f.session, f.project.id, paper(10))
        with patch("research_ledger.discovery.citation_seed", return_value="seed"), \
                patch.object(runner, "citation_pages", return_value=[cited.id]):
            added = runner.enrich(rows, "discovery")
        self.assertIn(saved.id, added)
        self.assertEqual(runner.acquisition.full_text.call_count, 10)
        self.assertEqual(sum(d.content["text_kind"] == "full_text" for d in runner.documents(added)), 11)
        self.assertNotIn("max_full_texts", runner.request.model_dump())
        directory = {d.id: d for d in catalog_directory(f.session, f.project.id).items}
        self.assertEqual(directory[rows[0].id].work_id, saved.id)
        self.assertEqual(directory[saved.id].work_id, saved.id)
        plain = catalog_page(f.session, f.project.id, source="paper")
        merged = catalog_page(f.session, f.project.id, source="paper", grouped=True)
        self.assertEqual(plain.total - merged.total, 11)
        self.assertEqual(plain.scope_ids_revision, merged.scope_ids_revision)
        self.assertIn(saved.id, [d.id for d in merged.items])

    def test_different_identifiers_with_the_same_title_stay_separate(self):
        f = self.f
        a = import_document(f.session, f.project.id, paper(1))
        b = import_document(f.session, f.project.id, paper(2, "full_text").model_copy(update={"title": a.content["title"]}))
        f.session.commit()
        index = {d.id: d for d in catalog_directory(f.session, f.project.id).items}
        self.assertIsNone(index[a.id].work_id)
        self.assertIsNone(index[b.id].work_id)
