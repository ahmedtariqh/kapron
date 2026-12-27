import json
import os
import threading
import unittest
import urllib.error
import urllib.request

from sandbox_runner import start_server


class SandboxRunnerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.token = "test-sandbox-secret-token"
        self.server, self.manager, self.stop_event = start_server("127.0.0.1", 0, self.token)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.stop_event.set()
        self.manager.cleanup_all()
        self.server.shutdown()
        self.server.server_close()

    def _req(self, method: str, path: str, body: dict | None = None, auth: str | None = None):
        headers = {"Content-Type": "application/json"}
        if auth is not None:
            headers["Authorization"] = auth
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))

    def test_auth_required(self) -> None:
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self._req("GET", "/health", auth="Bearer wrong")
        self.assertEqual(ctx.exception.code, 401)

    def test_session_lifecycle_isolation_and_teardown(self) -> None:
        auth = f"Bearer {self.token}"
        status, health = self._req("GET", "/health", auth=auth)
        self.assertEqual(status, 200)
        self.assertTrue(health["ok"])

        status, created = self._req("POST", "/sessions", {"ttlSeconds": 60}, auth=auth)
        self.assertEqual(status, 201)
        sid = created["sessionId"]
        rec = self.manager.get(sid)
        self.assertIsNotNone(rec)
        workdir = rec["workdir"]
        self.assertTrue(os.path.isdir(workdir))

        # Execute Python code with injected env; verify host secret is NOT leaked
        os.environ["HOST_ONLY_SECRET_DO_NOT_LEAK"] = "top-secret-host-val"
        status, out = self._req(
            "POST",
            f"/sessions/{sid}/exec",
            {
                "language": "python",
                "code": "import os; print(os.getenv('AGENT_TOKEN'), os.getenv('HOST_ONLY_SECRET_DO_NOT_LEAK'))",
                "env": {"AGENT_TOKEN": "jit-agent-val"},
            },
            auth=auth,
        )
        self.assertEqual(status, 200)
        self.assertEqual(out["exitCode"], 0)
        self.assertIn("jit-agent-val", out["output"])
        self.assertNotIn("top-secret-host-val", out["output"])

        # Delete session and verify workdir is completely wiped
        status, deleted = self._req("DELETE", f"/sessions/{sid}", auth=auth)
        self.assertEqual(status, 200)
        self.assertTrue(deleted["removed"])
        self.assertFalse(os.path.exists(workdir))


if __name__ == "__main__":
    unittest.main()
