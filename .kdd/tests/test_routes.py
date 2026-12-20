"""Read the actual reference and service variants without executing the browser."""
import subprocess
import unittest
from pathlib import Path


REF = "d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb"
VPS = "e40cf58bdb1b48a66489eab264e4bd42834ebc66"
BASE = "Tools/PrivateMcpDot/"
FORWARDER = "Deployment/sources/ladybird-dot-forwarder/"


def read(commit, name):
    return subprocess.check_output(["git", "show", commit + ":" + BASE + name]).decode("utf8")


class Routes(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = read(VPS, FORWARDER + "dot-forwarder.mjs")
        cls.node = Path("knowledge/architecture/whatsapp.md").read_text(encoding="utf8")

    def test_self_and_selected(self):
        selected = read(REF, "selected-chat-event.mjs")
        for label in ["ladybird-personal-self-chat", "ladybird-selected-chat", "subscribed_message"]:
            self.assertIn(label, selected)
            self.assertIn(label, self.node)
        self.assertIn('Msg.on("add", collect)', read(REF, "whatsapp-self-signal.js"))
        self.assertIn('profile.directory.selfChat()', self.source)
        self.assertIn("queueVerifiedSelf", self.node)

    def test_inbox_order(self):
        personal = read(VPS, FORWARDER + "personal.mjs")
        send = personal.index("await send(a)")
        publish = personal.index("if(!a.self)ctx.publish(a)")
        self.assertLess(send, publish)
        self.assertLess(publish, personal.index(".ack(", publish))
        self.assertIn("attachmentKinds.has(a.kind))return", self.source)
        self.assertIn("personal-inbox", self.source)
        for label in ["ctx.publish", "await send(a)", "personal-inbox", "ack"]:
            self.assertIn(label, self.node)

    def test_media_is_a_separate_route(self):
        old = read(REF, "dot-forwarder.mjs")
        for source in (old, self.source):
            self.assertIn("attachmentKinds.has(message.messageType)", source)
        media = read(VPS, FORWARDER + "dot-attachment-forwarding.mjs")
        for label in ["whatsapp_attachment", "whatsapp_attachment_unavailable"]:
            self.assertIn('tipo: "' + label + '"', media)
            self.assertIn(label, self.node)
        bridge = read(VPS, "Deployment/sources/ladybird-folio-bridge/personal.py")
        self.assertIn("if kind=='audio' and a.get('clip')", bridge)
        self.assertLess(bridge.index("bridge.folio('propose_text'"), bridge.index("bridge.folio('read_text'"))

    def test_receiver_boundary(self):
        self.assertIn("await deliverEvent(", self.source)
        self.assertIn("esto no confirma un turno del cliente", self.source)
        for label in ["group_joined", "new_conversation", "deliverEvent", "2xx"]:
            self.assertIn(label, self.node)
        self.assertIn("scope.chat_id", read(REF, "event-routing.ts"))
