import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

import test_exploration as fixtures
from research_ledger.acquisition import Acquisition
from research_ledger.api import create_app
from research_ledger.db import Membership
from research_ledger.snapshot_store import store_snapshot


class DocumentPreviewTests(unittest.TestCase):
    def setUp(self):
        f = self.f = fixtures.ExplorationTests()
        f.setUp()
        self.addCleanup(f.tearDown)
        f.settings.snapshot_dir = str(Path(f.temp.name) / "snapshots")
        f.doc.content = {"kind": "paper", "url": "https://arxiv.org/abs/2005.11401v2"}
        f.session.commit()
        self.path = f"/api/projects/{f.project.id}/documents/{f.doc.id}/pdf"
        self.client = self.enterContext(TestClient(create_app(f.settings, f.factory)))
        self.auth = {"Authorization": "Bearer test-token"}

    def test_saved_pdf_requires_project_access_and_verified_bytes(self):
        f = self.f
        raw = b"%PDF-1.7\n%original bytes"
        sha = store_snapshot(f.settings.snapshot_dir, raw)
        f.doc.version = "body:" + sha[:32] + ":parse-v5"
        f.doc.content = {**f.doc.content, "provenance": {"raw_sha256": sha}}
        f.session.get(Membership, (f.project.id, f.actor.id)).role = "viewer"
        f.session.commit()
        with patch.object(Acquisition, "fetch") as fetch:
            self.assertEqual(self.client.post(self.path).status_code, 401)
            other = self.path.replace(f.project.id, "other-project")
            self.assertEqual(self.client.post(other, headers=self.auth).status_code, 404)
            saved = self.client.post(self.path, headers=self.auth)
            self.assertEqual(saved.headers["content-type"], "application/pdf")
            self.assertEqual(saved.content, raw)
            (Path(f.settings.snapshot_dir) / (sha + ".bin")).write_bytes(b"%PDF-1.7\nchanged")
            self.assertEqual(self.client.post(self.path, headers=self.auth).status_code, 409)
            fetch.assert_not_called()

    def test_online_preview_uses_the_document_and_rejects_non_pdf(self):
        f = self.f
        path = self.path + "?online=true"
        with patch.object(Acquisition, "fetch") as fetch:
            self.assertEqual(self.client.post(path, headers=self.auth).status_code, 403)
            fetch.assert_not_called()
        f.project.config = {"allow_external_queries": True}
        f.session.commit()
        results = iter([b"%PDF-1.7\npublic paper", b"<html>sign in</html>"])

        def serve(request):
            self.assertEqual(str(request.url), "https://arxiv.org/pdf/2005.11401v2")
            self.assertNotIn("authorization", request.headers)
            return httpx.Response(200, content=next(results))

        reader = Acquisition(f.settings, transport=httpx.MockTransport(serve))
        with patch("research_ledger.api.Acquisition", return_value=reader):
            self.assertEqual(self.client.post(path, headers=self.auth).content, b"%PDF-1.7\npublic paper")
            self.assertEqual(self.client.post(path, headers=self.auth).status_code, 422)
        self.assertFalse(list(Path(f.settings.snapshot_dir).glob("*.bin")))
