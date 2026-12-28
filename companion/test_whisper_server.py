import json
import threading
import unittest
import urllib.request
from http.server import ThreadingHTTPServer

import whisper_server


class TestWhisperCompanion(unittest.TestCase):
    def test_health_and_multipart_parser(self):
        transcriber = whisper_server.LocalTranscriber(model_name="tiny")
        server = ThreadingHTTPServer(("127.0.0.1", 0), whisper_server.make_handler(transcriber))
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=3) as resp:
                self.assertEqual(resp.status, 200)
                data = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(data["ok"])
                self.assertEqual(data["model"], "tiny")
        finally:
            server.shutdown()
            server.server_close()

        boundary = "----KapronBoundary"
        body = (
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="language"\r\n\r\n'
            "en\r\n"
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="file"; filename="clip.webm"\r\n'
            "Content-Type: audio/webm\r\n\r\n"
            "AUDIOBYTES\r\n"
            f"--{boundary}--\r\n"
        ).encode("utf-8")
        fields = whisper_server.parse_multipart(f"multipart/form-data; boundary={boundary}", body)
        self.assertEqual(fields["language"], "en")
        self.assertEqual(fields["file"]["filename"], "clip.webm")
        self.assertEqual(fields["file"]["data"], b"AUDIOBYTES")


if __name__ == "__main__":
    unittest.main()
