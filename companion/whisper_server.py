#!/usr/bin/env python3
"""
Kapron Local Whispr STT Companion Server

Runs 100% locally on your laptop, desktop, Termux, or Life OS server and exposes
an OpenAI-compatible POST /v1/audio/transcriptions + GET /health endpoint with
CORS enabled so Kapron (web, PWA, or Android Capacitor app) can dictate using
local Whisper / faster-whisper / whisper.cpp / custom ASR models with zero cloud
round-trips.

Usage:
  python3 companion/whisper_server.py --host 127.0.0.1 --port 8788 --model small
  python3 companion/whisper_server.py --proxy-url http://100.x.y.z:8000/v1/audio/transcriptions
"""

from __future__ import annotations

import argparse
import email.parser
import email.policy
import json
import os
import shutil
import subprocess
import tempfile
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any


def detect_backend(model_name: str, proxy_url: str | None) -> dict[str, Any]:
    if proxy_url:
        return {"backend": "proxy", "model": model_name, "proxy_url": proxy_url}
    try:
        import faster_whisper  # type: ignore  # noqa: F401
        return {"backend": "faster-whisper", "model": model_name}
    except ImportError:
        pass
    try:
        import whisper  # type: ignore  # noqa: F401
        return {"backend": "openai-whisper", "model": model_name}
    except ImportError:
        pass
    whisper_cli = shutil.which("whisper-cli") or shutil.which("whisper-cpp") or shutil.which("main")
    if whisper_cli:
        return {"backend": "whisper-cli", "model": model_name, "binary": whisper_cli}
    return {"backend": "none", "model": model_name}


class LocalTranscriber:
    def __init__(self, model_name: str = "base", device: str = "auto", proxy_url: str | None = None):
        self.model_name = model_name
        self.device = device
        self.proxy_url = proxy_url
        self.info = detect_backend(model_name, proxy_url)
        self._model = None

    def _load_model(self):
        if self._model is not None:
            return self._model
        backend = self.info["backend"]
        if backend == "faster-whisper":
            from faster_whisper import WhisperModel  # type: ignore
            compute = "int8" if self.device == "cpu" else "auto"
            self._model = WhisperModel(self.model_name, device=self.device, compute_type=compute)
        elif backend == "openai-whisper":
            import whisper  # type: ignore
            self._model = whisper.load_model(self.model_name)
        return self._model

    def transcribe_file(self, path: str, language: str | None = None, prompt: str | None = None) -> str:
        backend = self.info["backend"]
        if backend == "faster-whisper":
            model = self._load_model()
            kwargs: dict[str, Any] = {"beam_size": 3, "vad_filter": True}
            if language and language != "auto":
                kwargs["language"] = language
            if prompt:
                kwargs["initial_prompt"] = prompt
            segments, _ = model.transcribe(path, **kwargs)
            return " ".join(seg.text.strip() for seg in segments).strip()

        if backend == "openai-whisper":
            model = self._load_model()
            kwargs = {}
            if language and language != "auto":
                kwargs["language"] = language
            if prompt:
                kwargs["initial_prompt"] = prompt
            result = model.transcribe(path, **kwargs)
            return str(result.get("text", "")).strip()

        if backend == "whisper-cli":
            cmd = [self.info["binary"], "-m", self.model_name, "-f", path, "--no-timestamps"]
            if language and language != "auto":
                cmd.extend(["-l", language])
            if prompt:
                cmd.extend(["--prompt", prompt])
            out = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, timeout=90)
            return out.decode("utf-8", errors="replace").strip()

        raise RuntimeError(
            "No local STT backend installed. Install 'faster-whisper' (pip install faster-whisper), "
            "'openai-whisper', 'whisper-cli', or pass --proxy-url."
        )


def parse_multipart(content_type: str, body: bytes) -> dict[str, Any]:
    raw_msg = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("utf-8") + body
    msg = email.parser.BytesParser(policy=email.policy.default).parsebytes(raw_msg)
    fields: dict[str, Any] = {}
    if not msg.is_multipart():
        return fields
    for part in msg.iter_parts():
        name = part.get_param("name", header="content-disposition")
        if not name:
            continue
        filename = part.get_filename()
        payload = part.get_payload(decode=True) or b""
        if filename:
            fields[name] = {"filename": filename, "data": payload}
        else:
            fields[name] = payload.decode("utf-8", errors="replace").strip()
    return fields


def make_handler(transcriber: LocalTranscriber):
    class WhisprHandler(BaseHTTPRequestHandler):
        def _cors(self):
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")

        def _json(self, status: int, payload: dict[str, Any]):
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self._cors()
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_OPTIONS(self):
            self.send_response(204)
            self._cors()
            self.end_headers()

        def do_GET(self):
            if self.path.rstrip("/") in ("", "/health", "/v1/health"):
                self._json(200, {"ok": True, **transcriber.info})
                return
            self._json(404, {"error": "Not found"})

        def do_POST(self):
            if self.path.rstrip("/") not in ("/v1/audio/transcriptions", "/audio/transcriptions", "/transcribe"):
                self._json(404, {"error": "Not found"})
                return
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > 16 * 1024 * 1024:
                self._json(400, {"error": "Audio body must be between 1 byte and 16 MB."})
                return
            body = self.rfile.read(length)
            content_type = self.headers.get("Content-Type", "")

            if transcriber.proxy_url:
                req = urllib.request.Request(
                    transcriber.proxy_url,
                    data=body,
                    headers={"Content-Type": content_type},
                    method="POST",
                )
                try:
                    with urllib.request.urlopen(req, timeout=60) as resp:
                        raw = resp.read()
                        self.send_response(resp.status)
                        self._cors()
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(raw)))
                        self.end_headers()
                        self.wfile.write(raw)
                except Exception as exc:
                    self._json(502, {"error": f"Proxy STT failed: {exc}"})
                return

            fields = parse_multipart(content_type, body)
            file_part = fields.get("file")
            if not isinstance(file_part, dict) or not file_part.get("data"):
                self._json(400, {"error": "Missing multipart 'file' field."})
                return

            ext = os.path.splitext(file_part.get("filename", "audio.webm"))[1] or ".webm"
            with tempfile.NamedTemporaryFile(suffix=ext, delete=False) as tmp:
                tmp.write(file_part["data"])
                tmp_path = tmp.name

            try:
                text = transcriber.transcribe_file(
                    tmp_path,
                    language=fields.get("language"),
                    prompt=fields.get("prompt"),
                )
                self._json(200, {"text": text, "model": transcriber.model_name, "backend": transcriber.info["backend"]})
            except Exception as exc:
                self._json(422, {"error": str(exc)})
            finally:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

        def log_message(self, format: str, *args: Any) -> None:
            return

    return WhisprHandler


def main():
    parser = argparse.ArgumentParser(description="Kapron Local Whispr STT Companion Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8788)
    parser.add_argument("--model", default="base")
    parser.add_argument("--device", default="auto")
    parser.add_argument("--proxy-url", default=None)
    args = parser.parse_args()

    transcriber = LocalTranscriber(model_name=args.model, device=args.device, proxy_url=args.proxy_url)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(transcriber))
    print(f"Kapron Local Whispr STT listening on http://{args.host}:{args.port} ({transcriber.info['backend']})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
