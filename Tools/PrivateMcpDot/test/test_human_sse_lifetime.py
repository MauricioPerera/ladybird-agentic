"""Real HTTP SSE lifetime: a handshake timeout must not become a viewer timeout."""

import json
import sys
import threading
import unittest

from http.client import HTTPConnection
from http.client import HTTPResponse
from http.server import BaseHTTPRequestHandler
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from human_approval_relay import ExistingHumanSessionTransport
from human_approval_relay import LoopbackHumanTransport
from human_approval_relay import ProtocolError


class LifetimeTests(unittest.TestCase):
    def fixture(self, event_name, connection_close=True, chunked=True):
        release = threading.Event()

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1" if chunked else "HTTP/1.0"

            def log_message(self, format, *args):
                pass

            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                if chunked:
                    self.send_header("Transfer-Encoding", "chunked")
                self.send_header("Connection", "close" if connection_close else "keep-alive")
                self.end_headers()
                try:
                    for seq in (1, 2):
                        if seq == 2 and not release.wait(5):
                            return
                        body = ("event: " + event_name + "\ndata: " + json.dumps({"seq": seq}) + "\n\n").encode()
                        self.wfile.write(("%x\r\n" % len(body)).encode() + body + b"\r\n" if chunked else body)
                        self.wfile.flush()
                    if chunked:
                        self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                except OSError:
                    pass
                finally:
                    self.close_connection = True

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(release.set)
        return server.server_address[1], release

    def transport(self, cls, port, response_class=HTTPResponse):
        transport = cls(port, "a" * (43 if cls is ExistingHumanSessionTransport else 64))

        def connection(_timeout=5):
            result = HTTPConnection("127.0.0.1", port, timeout=1)
            result.response_class = response_class
            return result

        transport._connection = connection
        return transport

    def test_connection_close_sse_survives_the_handshake_timeout(self):
        for cls, event in [
            (LoopbackHumanTransport, "approval"),
            (ExistingHumanSessionTransport, "human-session"),
        ]:
            for chunked in [False, True]:
                with self.subTest(transport=cls.__name__, chunked=chunked):
                    port, release = self.fixture(event, chunked=chunked)
                    transport = self.transport(cls, port)
                    events = transport.open_events()
                    self.assertEqual(next(events), {"seq": 1})
                    timer = threading.Timer(1.2, release.set)
                    timer.start()
                    self.addCleanup(timer.cancel)
                    try:
                        self.assertEqual(next(events), {"seq": 2})
                        with self.assertRaises(StopIteration):
                            next(events)
                    finally:
                        events.close()
                        transport.close_events()

    def test_cancel_only_wakes_reader_and_response_is_closed_by_its_owner(self):
        for keep_alive in [False, True]:
            with self.subTest(keep_alive=keep_alive):
                closes = []

                class TracedResponse(HTTPResponse):
                    def close(self, record=closes):
                        if not self.isclosed():
                            record.append(threading.current_thread().name)
                        return super().close()

                port, release = self.fixture("approval", connection_close=not keep_alive)
                transport = self.transport(LoopbackHumanTransport, port, TracedResponse)
                events = transport.open_events()
                self.assertEqual(next(events), {"seq": 1})
                errors = []
                reading = threading.Event()

                def read(events=events, errors=errors, reading=reading):
                    reading.set()
                    try:
                        next(events)
                    except StopIteration:
                        pass
                    except Exception as error:
                        errors.append(error)
                    finally:
                        events.close()

                reader = threading.Thread(target=read, name="sse-owner")
                reader.start()
                self.assertTrue(reading.wait(1))
                transport.close_events()
                transport.close_events()
                reader.join(1)
                release.set()
                self.assertFalse(reader.is_alive(), "Cancellation must wake the SSE reader")
                self.assertNotIn(
                    threading.current_thread().name,
                    closes,
                    "Caller cannot concurrently close HTTPResponse",
                )
                self.assertTrue(all(isinstance(e, ProtocolError) for e in errors), errors)

    def test_received_event_is_not_delivered_after_concurrent_cancellation(self):
        received, resume = threading.Event(), threading.Event()
        errors = []

        class GatedResponse(HTTPResponse):
            blank_lines = 0

            def readline(self, limit=-1):
                line = super().readline(limit)
                if line in (b"\n", b"\r\n"):
                    self.blank_lines += 1
                    if self.blank_lines == 2:
                        received.set()
                        if not resume.wait(2):
                            raise TimeoutError("Cancellation thread did not complete")
                return line

        port, release = self.fixture("approval")
        transport = self.transport(LoopbackHumanTransport, port, GatedResponse)
        events = transport.open_events()
        self.assertEqual(next(events), {"seq": 1})

        def cancel():
            try:
                if not received.wait(2):
                    errors.append(AssertionError("Second event was not received"))
                    return
                transport.close_events()
            finally:
                resume.set()

        canceler = threading.Thread(target=cancel)
        canceler.start()
        release.set()
        try:
            with self.assertRaises(StopIteration):
                next(events)
        finally:
            resume.set()
            events.close()
            transport.close_events()
            canceler.join(1)
        self.assertFalse(canceler.is_alive())
        self.assertEqual(errors, [])


if __name__ == "__main__":
    unittest.main()
