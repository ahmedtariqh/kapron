#!/usr/bin/env python3
"""
Kapron Ephemeral Sandbox Runner Daemon (Zero-Dependency Python 3.11+ Stdlib)

Designed to run on:
- Local laptop/desktop
- Self-hosted Linux VPS
- Samsung Galaxy S20+ Life OS (Ubuntu 24.04 ARM64 chroot / Termux + Tailscale Funnel)

Implements the exact HTTP contract expected by server/sandboxes.js:
  GET    /health
  POST   /sessions
  POST   /sessions/<session_id>/exec
  DELETE /sessions/<session_id>

Usage:
  export KAPRON_SANDBOX_TOKEN="$(openssl rand -hex 32)"
  python3 companion/sandbox_runner.py --host 127.0.0.1 --port 8770
"""

from __future__ import annotations

import argparse
import hmac
import json
import os
import platform
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

MAX_BODY_BYTES = 131072
MAX_OUTPUT_CHARS = 20000
MIN_TTL_SECONDS = 15
MAX_TTL_SECONDS = 3600
DEFAULT_TTL_SECONDS = 300
SAFE_ENV_KEYS = {"PATH", "LANG", "LC_ALL", "TERM"}
SESSION_ID_RE = re.compile(r"^[a-f0-9]{32}$")


class SessionManager:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._sessions: dict[str, dict[str, Any]] = {}

    def create(self, spec: dict[str, Any]) -> dict[str, Any]:
        ttl = int(spec.get("ttlSeconds") or DEFAULT_TTL_SECONDS)
        ttl = max(MIN_TTL_SECONDS, min(MAX_TTL_SECONDS, ttl))
        session_id = uuid.uuid4().hex
        workdir = tempfile.mkdtemp(prefix=f"kapron-sb-{session_id[:8]}-")
        now = time.time()
        record = {
            "sessionId": session_id,
            "workdir": workdir,
            "createdAt": now,
            "expiresAt": now + ttl,
            "ttlSeconds": ttl,
            "cpuLimit": float(spec.get("cpuLimit") or 1),
            "memoryMb": int(spec.get("memoryMb") or 512),
            "networkPolicy": str(spec.get("networkPolicy") or "none"),
            "activeProc": None,
        }
        with self._lock:
            self._sessions[session_id] = record
        return {
            "sessionId": session_id,
            "ttlSeconds": ttl,
            "expiresAt": record["expiresAt"],
        }

    def get(self, session_id: str) -> dict[str, Any] | None:
        with self._lock:
            rec = self._sessions.get(session_id)
            if not rec:
                return None
            if time.time() > rec["expiresAt"]:
                self._sessions.pop(session_id, None)
                self._cleanup_record(rec)
                return None
            return rec

    def _cleanup_record(self, rec: dict[str, Any]) -> None:
        proc = rec.get("activeProc")
        if proc and proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                try:
                    proc.kill()
                except OSError:
                    pass
        shutil.rmtree(rec["workdir"], ignore_errors=True)

    def delete(self, session_id: str) -> bool:
        with self._lock:
            rec = self._sessions.pop(session_id, None)
        if not rec:
            return False
        self._cleanup_record(rec)
        return True

    def reap_expired(self) -> int:
        now = time.time()
        expired: list[dict[str, Any]] = []
        with self._lock:
            for sid in list(self._sessions.keys()):
                if now > self._sessions[sid]["expiresAt"]:
                    expired.append(self._sessions.pop(sid))
        for rec in expired:
            self._cleanup_record(rec)
        return len(expired)

    def cleanup_all(self) -> None:
        with self._lock:
            all_recs = list(self._sessions.values())
            self._sessions.clear()
        for rec in all_recs:
            self._cleanup_record(rec)

    def count(self) -> int:
        with self._lock:
            return len(self._sessions)

    def exec_in_session(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        rec = self.get(session_id)
        if not rec:
            raise KeyError("Session not found or expired.")
        code = str(payload.get("code") or "").strip()
        if not code:
            raise ValueError("Empty execution payload.")
        language = str(payload.get("language") or "sh").lower()
        timeout = min(
            int(payload.get("timeoutSeconds") or rec["ttlSeconds"]),
            max(1, int(rec["expiresAt"] - time.time())),
        )

        # Build clean minimal environment: never leak host secrets
        clean_env = {k: v for k, v in os.environ.items() if k in SAFE_ENV_KEYS}
        clean_env["HOME"] = rec["workdir"]
        clean_env["TMPDIR"] = rec["workdir"]
        injected = payload.get("env")
        if isinstance(injected, dict):
            for k, v in list(injected.items())[:32]:
                key = str(k).strip()
                if key.isidentifier():
                    clean_env[key] = str(v)[:4000]

        if language == "python":
            cmd = [sys.executable, "-c", code]
        elif language == "node":
            cmd = ["node", "-e", code]
        else:
            cmd = ["/bin/sh", "-c", code]

        started = time.time()
        proc = subprocess.Popen(
            cmd,
            cwd=rec["workdir"],
            env=clean_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        rec["activeProc"] = proc
        try:
            stdout, stderr = proc.communicate(timeout=timeout)
            exit_code = proc.returncode
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()
            stdout, stderr = proc.communicate()
            stderr = (stderr or "") + f"\nExecution timed out after {timeout}s."
            exit_code = 124
        finally:
            rec["activeProc"] = None

        duration_ms = int((time.time() - started) * 1000)
        combined = (stdout or "") + (("\n" + stderr) if stderr else "")
        return {
            "stdout": (stdout or "")[:MAX_OUTPUT_CHARS],
            "stderr": (stderr or "")[:MAX_OUTPUT_CHARS],
            "output": combined.strip()[:MAX_OUTPUT_CHARS],
            "exitCode": exit_code,
            "durationMs": duration_ms,
        }


def make_handler(manager: SessionManager, token: str):
    class SandboxHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _send_json(self, status: int, body: dict[str, Any]) -> None:
            raw = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)

        def _authorized(self) -> bool:
            if not token:
                return True
            header = self.headers.get("Authorization", "")
            expected = f"Bearer {token}"
            return hmac.compare_digest(header, expected)

        def _read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length") or 0)
            if length < 0 or length > MAX_BODY_BYTES:
                raise OverflowError("Request body exceeds limit.")
            if length <= 0:
                return {}
            return json.loads(self.rfile.read(length).decode("utf-8"))

        def do_GET(self) -> None:
            if not self._authorized():
                self._send_json(401, {"error": "Unauthorized"})
                return
            if self.path == "/health":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "runtime": "kapron-ephemeral-runner",
                        "activeSessions": manager.count(),
                        "platform": platform.platform(),
                    },
                )
                return
            self._send_json(404, {"error": "Not found"})

        def do_POST(self) -> None:
            if not self._authorized():
                self._send_json(401, {"error": "Unauthorized"})
                return
            try:
                body = self._read_json()
            except Exception as exc:
                self._send_json(400, {"error": str(exc)})
                return

            if self.path == "/sessions":
                created = manager.create(body)
                self._send_json(201, created)
                return

            if self.path.startswith("/sessions/") and self.path.endswith("/exec"):
                sid = self.path[len("/sessions/") : -len("/exec")]
                if not SESSION_ID_RE.match(sid):
                    self._send_json(400, {"error": "Invalid session ID."})
                    return
                try:
                    result = manager.exec_in_session(sid, body)
                    self._send_json(200, result)
                except KeyError as exc:
                    self._send_json(404, {"error": str(exc)})
                except ValueError as exc:
                    self._send_json(400, {"error": str(exc)})
                return

            self._send_json(404, {"error": "Not found"})

        def do_DELETE(self) -> None:
            if not self._authorized():
                self._send_json(401, {"error": "Unauthorized"})
                return
            if self.path.startswith("/sessions/"):
                sid = self.path[len("/sessions/") :]
                if not SESSION_ID_RE.match(sid):
                    self._send_json(400, {"error": "Invalid session ID."})
                    return
                removed = manager.delete(sid)
                self._send_json(200 if removed else 404, {"removed": removed})
                return
            self._send_json(404, {"error": "Not found"})

    return SandboxHandler


def start_server(host: str, port: int, token: str) -> tuple[ThreadingHTTPServer, SessionManager, threading.Event]:
    manager = SessionManager()
    stop_event = threading.Event()

    def reaper() -> None:
        while not stop_event.wait(5.0):
            manager.reap_expired()

    threading.Thread(target=reaper, daemon=True).start()
    server = ThreadingHTTPServer((host, port), make_handler(manager, token))
    return server, manager, stop_event


def main() -> None:
    parser = argparse.ArgumentParser(description="Kapron Ephemeral Sandbox Runner Daemon")
    parser.add_argument("--host", default="127.0.0.1", help="Bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8770, help="Listen port (default: 8770)")
    args = parser.parse_args()

    token = os.environ.get("KAPRON_SANDBOX_TOKEN", "").strip()
    if args.host not in ("127.0.0.1", "localhost", "::1") and not token:
        print("Refusing to bind non-loopback host without KAPRON_SANDBOX_TOKEN.", file=sys.stderr)
        sys.exit(2)

    server, manager, stop_event = start_server(args.host, args.port, token)

    def shutdown_handler(_signum: int, _frame: Any) -> None:
        stop_event.set()
        manager.cleanup_all()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, shutdown_handler)
    signal.signal(signal.SIGINT, shutdown_handler)
    print(f"Kapron ephemeral sandbox runner listening on http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    finally:
        stop_event.set()
        manager.cleanup_all()
        server.server_close()


if __name__ == "__main__":
    main()
