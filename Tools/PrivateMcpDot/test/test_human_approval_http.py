"""Real local HTTP sockets and streaming parser against a fake native endpoint."""

import http.client
import io
import threading
import unittest

from http.server import BaseHTTPRequestHandler
from http.server import ThreadingHTTPServer
from unittest.mock import Mock

from human_approval_relay import ExistingHumanSessionTransport
from human_approval_relay import LoopbackHumanTransport
from human_approval_relay import ProtocolError
from human_approval_relay import sse_objects

TOKEN = "a" * 64


class FixtureServer(ThreadingHTTPServer):
    def __init__(self, address, handler):
        super().__init__(address, handler)
        self.calls = []
        self.finish = threading.Event()
        self.redirect = False


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    @property
    def fixture(self):
        server = self.server
        assert isinstance(server, FixtureServer)
        return server

    def log_message(self, format, *args):
        pass

    def reply(self, status, body=b"", mime="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.fixture.calls.append((self.path, list(self.headers.items()), None))
        if self.path.startswith("/internal/ladybird-human-session"):
            if self.headers.get("Cookie") != "__Host-ladybird-human=" + "s" * 43:
                return self.reply(401)
            if self.path.endswith("/events"):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.write(
                    b'event: human-session\ndata: {"state":"authenticated","seq":1,"actor":"human_fixture","expires_at_ms":43201000}\n\n'
                )
                self.wfile.flush()
                self.fixture.finish.wait(3)
                self.close_connection = True
            else:
                self.send_response(204)
                self.send_header("X-Ladybird-Human-Actor", "human_fixture")
                self.send_header("X-Ladybird-Human-Expires", "43201000")
                self.send_header("Content-Length", "0")
                self.end_headers()
            return
        if self.headers.get("Authorization") != "Bearer " + TOKEN:
            return self.reply(403)
        if self.path.endswith("/events"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(
                b': heartbeat\n\nevent: approval\ndata: {"state":"channel","seq":1,"stream_id":"stream-http"}\n\n'
            )
            self.wfile.flush()
            self.fixture.finish.wait(3)
            self.close_connection = True
        else:
            self.reply(409, b'{"error":"no frame"}')

    def do_POST(self):
        data = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        self.fixture.calls.append((self.path, list(self.headers.items()), data))
        if self.headers.get("Authorization") != "Bearer " + TOKEN:
            return self.reply(403)
        if self.fixture.redirect:
            return self.reply(302)
        self.reply(200, b'{"closed":true}')


class HttpContract(unittest.TestCase):
    def setUp(self):
        self.server = FixtureServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.server.calls = []
        self.server.finish = threading.Event()
        self.server.redirect = False
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.transport = LoopbackHumanTransport(self.server.server_port, TOKEN)

    def tearDown(self):
        self.transport.close_events()
        self.server.finish.set()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    def test_channel_is_actual_sse_with_no_origin_query_or_replay(self):
        events = iter(self.transport.open_events())
        self.assertEqual(next(events)["stream_id"], "stream-http")
        path, headers, body = self.server.calls[0]
        headers = dict(headers)
        self.assertEqual(path, "/mcp/human/approvals/events")
        self.assertNotIn("Origin", headers)
        self.assertNotIn("Last-Event-ID", headers)
        self.assertEqual(headers["Authorization"], "Bearer " + TOKEN)
        self.transport.close_events()

    def test_frame_uses_four_lease_headers_and_no_body_or_query(self):
        reply = self.transport.frame(dict(actor="actor", stream_id="stream", lease_id="lease", lease_cap="cap"))
        self.assertEqual(reply.status, 409)
        path, headers, body = self.server.calls[-1]
        headers = dict(headers)
        self.assertEqual(path, "/mcp/human/approvals/frame")
        self.assertIsNone(body)
        for key in ["Actor", "Stream", "Lease", "Cap"]:
            self.assertIn("X-Ladybird-Human-" + key, headers)

    def test_wrong_role_credential_rejected_without_retry(self):
        wrong = LoopbackHumanTransport(self.server.server_port, "b" * 64)
        with self.assertRaises(ProtocolError):
            next(iter(wrong.open_events()))
        self.assertEqual(len(self.server.calls), 1)

    def test_redirect_is_not_followed(self):
        self.server.redirect = True
        reply = self.transport.post("close", dict(actor="actor"))
        self.assertEqual(reply.status, 302)
        self.assertEqual(len(self.server.calls), 1)

    def test_no_arbitrary_native_or_service_route(self):
        for action in ["../service", "events", "../../mcp", "frame?cap=bad"]:
            with self.assertRaises(ProtocolError):
                self.transport.post(action, {})
        self.assertEqual(self.server.calls, [])

    def test_malformed_sse_is_rejected(self):
        for stream in [
            b"event: approval\ndata: {}",
            b"event: other\ndata: {}\n\n",
            b"id: 1\nevent: approval\ndata: {}\n\n",
            b"event: approval\ndata: {}\ndata: {}\n\n",
            b"event: approval\ndata: []\n\n",
            b"x" * (16385),
        ]:
            with self.subTest(prefix=stream[:20]), self.assertRaises((ProtocolError, ValueError)):
                list(sse_objects(io.BytesIO(stream)))

    def test_existing_session_client_uses_cookie_only_and_exact_internal_paths(self):
        client = ExistingHumanSessionTransport(self.server.server_port, "s" * 43)
        self.addCleanup(client.close_events)
        self.assertEqual(client.current().status, 204)
        events = iter(client.open_events())
        self.assertEqual(next(events)["actor"], "human_fixture")
        for path, headers, _body in self.server.calls:
            self.assertIn(path, ("/internal/ladybird-human-session", "/internal/ladybird-human-session/events"))
            self.assertNotIn("Authorization", dict(headers))
            self.assertEqual(dict(headers)["Cookie"], "__Host-ladybird-human=" + "s" * 43)
        client.close_events()

    def test_session_client_cannot_dispatch_native_operations_or_issue_a_totp(self):
        client = ExistingHumanSessionTransport(self.server.server_port, "s" * 43)
        with self.assertRaises(ProtocolError):
            client.post("arm", {})
        with self.assertRaises(ProtocolError):
            client.frame({})
        self.assertEqual(self.server.calls, [])

    def test_malformed_http_response_is_a_closed_protocol_failure(self):
        connection = Mock()
        connection.getresponse.side_effect = http.client.BadStatusLine("synthetic malformed response")
        self.transport._connection = lambda timeout=5: connection
        with self.assertRaises(ProtocolError):
            self.transport.frame(dict(actor="actor", stream_id="s", lease_id="l", lease_cap="c"))
        connection.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
