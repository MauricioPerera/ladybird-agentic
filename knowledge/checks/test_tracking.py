"""Cotejo local de evidencia desidentificada y pruebas contra Ladybird original."""

from collections import defaultdict
from dataclasses import dataclass, replace
from enum import StrEnum
import hashlib
import json
import os
from pathlib import Path
import subprocess
import unittest


class Scope(StrEnum):
    ELIGIBLE = "elegible"
    EXCLUDED = "fuera de alcance"
    UNKNOWN = "alcance incierto"


class Subscription(StrEnum):
    UNKNOWN = "no observable"
    REGISTERED = "registrada"
    ACTIVE = "vigente y reconciliada"
    INACTIVE = "inactiva"


class Signal(StrEnum):
    PENDING = "pendiente vigente"
    ATTEMPTED = "intento observado"
    INTERNAL_ACK = "acuse interno"
    STOPPED = "trabajo cerrado sin prueba de aceptación"
    OMITTED = "omisión demostrada antes del callback"
    RECEIPT = "recibo del destinatario"
    CALLBACK_2XX = "2xx del callback individual"
    UNAVAILABLE = "aviso de adjunto no disponible"


class Acceptance(StrEnum):
    ACCEPTED = "aceptado"
    PENDING = "pendiente"
    MISSING = "faltante demostrado"
    EXCLUDED = "fuera de alcance"
    UNCERTAIN = "incierto"
    UNOBSERVABLE = "no observable"
    CONFLICT = "evidencia contradictoria"


@dataclass(frozen=True)
class Origin:
    profile: str
    conversation: str
    message: str


@dataclass(frozen=True)
class Delivery:
    profile: str
    subscription_id: str
    generation: str
    event_id: str

    def __post_init__(self):
        if not all((self.profile, self.subscription_id, self.generation, self.event_id)):
            raise ValueError("La clave individual requiere sus cuatro partes")


@dataclass(frozen=True)
class Expected:
    origin: Origin
    delivery: Delivery | None = None
    scope: Scope = Scope.UNKNOWN
    subscription: Subscription = Subscription.UNKNOWN

    def __post_init__(self):
        if self.delivery is not None and self.origin.profile != self.delivery.profile:
            raise ValueError("El perfil del evento difiere del origen")


@dataclass(frozen=True)
class Turn:
    id: str
    deliveries: frozenset[Delivery]


@dataclass(frozen=True)
class Effect:
    delivery: Delivery
    kind: str
    id: str


@dataclass(frozen=True)
class Finding:
    expected: Expected
    observed: bool
    acceptance: Acceptance
    signals: frozenset[Signal]
    turn_ids: frozenset[str]
    effects: frozenset[tuple[str, str]]
    bridge_text_ids: frozenset[str]


PROOF_OF_ACCEPTANCE = frozenset({Signal.RECEIPT, Signal.CALLBACK_2XX})
AMBIGUOUS = frozenset({Signal.ATTEMPTED, Signal.INTERNAL_ACK, Signal.STOPPED})


def classify(scope, signals):
    if signals & PROOF_OF_ACCEPTANCE:
        if scope == Scope.EXCLUDED or Signal.OMITTED in signals:
            return Acceptance.CONFLICT
        return Acceptance.ACCEPTED
    if scope == Scope.EXCLUDED:
        return Acceptance.EXCLUDED
    if Signal.OMITTED in signals:
        return Acceptance.MISSING if scope == Scope.ELIGIBLE else Acceptance.UNCERTAIN
    if Signal.PENDING in signals and Signal.STOPPED not in signals:
        return Acceptance.PENDING
    if signals & AMBIGUOUS:
        return Acceptance.UNCERTAIN
    return Acceptance.UNOBSERVABLE


def reconcile(expected, *, observed=(), delivery_signals=(), turns=(), effects=(), bridge_texts=()):
    """Cruza hechos autorizados por claves verificadas y conserva las etapas independientes."""
    expected = tuple(expected)
    joined = {}
    for row in expected:
        if row.delivery is not None and joined.setdefault(row.delivery, row.origin) != row.origin:
            raise ValueError("La misma entrega está vinculada a dos mensajes de origen")

    observations = frozenset(observed)
    signals_by_delivery = defaultdict(set)
    turns_by_delivery = defaultdict(set)
    effects_by_delivery = defaultdict(set)
    bridge_by_origin = defaultdict(set)
    for delivery, signal in delivery_signals:
        signals_by_delivery[delivery].add(signal)
    for turn in turns:
        for delivery in turn.deliveries:
            turns_by_delivery[delivery].add(turn.id)
    for effect in effects:
        effects_by_delivery[effect.delivery].add((effect.kind, effect.id))
    for origin, text_id in bridge_texts:
        bridge_by_origin[origin].add(text_id)

    findings = []
    for row in expected:
        key = row.delivery
        signals = frozenset(signals_by_delivery.get(key, ()))
        findings.append(Finding(
            row, row.origin in observations, classify(row.scope, signals), signals,
            frozenset(turns_by_delivery.get(key, ())), frozenset(effects_by_delivery.get(key, ())),
            frozenset(bridge_by_origin.get(row.origin, ())),
        ))
    return tuple(findings)


REVISION = "e40cf58bdb1b48a66489eab264e4bd42834ebc66"
CHECKOUT = Path(__file__).resolve().parents[2]
SOURCE = "Tools/PrivateMcpDot/"
FORWARDER = "Deployment/sources/ladybird-dot-forwarder/"


def source(path):
    return subprocess.check_output(
        ["git", "show", f"{REVISION}:{SOURCE}{path}"], cwd=CHECKOUT, timeout=15,
    ).decode("utf-8")


def source_fixture(program):
    env = {key: value for key, value in os.environ.items()
           if key.lower() in {"path", "systemroot", "windir", "tmp", "temp"}}
    run = subprocess.run(
        ["node", "--input-type=module", "-"], input=program, text=True, encoding="utf-8",
        capture_output=True, env=env, cwd=CHECKOUT, timeout=15,
    )
    if run.returncode:
        raise AssertionError(run.stderr)
    return json.loads(run.stdout)


def expected_id(prefix, *identity):
    serialized = json.dumps(identity, ensure_ascii=False, separators=(",", ":"))
    return prefix + hashlib.sha256(serialized.encode("utf-8")).hexdigest()


class Tracking(unittest.TestCase):
    def setUp(self):
        self.own = Origin("personal", "conversation-own", "message-a")
        self.group = Origin("personal", "conversation-group", "message-b")
        self.direct = Origin("personal", "conversation-direct", "message-c")
        self.own_key = Delivery("personal", "self-recipient", "grant-a", "wa_text_a")
        self.group_key = Delivery("personal", "inbox-recipient", "grant-b", "wa_file_b")
        self.direct_key = replace(self.group_key, event_id="wa_text_c")

    def test_grouped_turn_and_effects_are_per_event(self):
        expected = (
            Expected(self.own, self.own_key, Scope.ELIGIBLE, Subscription.ACTIVE),
            Expected(self.group, self.group_key, Scope.ELIGIBLE, Subscription.ACTIVE),
            Expected(self.direct, self.direct_key, Scope.ELIGIBLE, Subscription.ACTIVE),
        )
        original = Effect(self.group_key, "archivo", "file-original")
        own, group, direct = reconcile(
            expected, observed=(self.own, self.group, self.direct),
            delivery_signals=((self.own_key, Signal.RECEIPT), (self.group_key, Signal.CALLBACK_2XX)),
            turns=(Turn("turn-a", frozenset({self.own_key, self.group_key})),),
            effects=(original, original, Effect(self.group_key, "referencia", "entry-a")),
        )
        self.assertEqual((own.acceptance, group.acceptance), (Acceptance.ACCEPTED,) * 2)
        self.assertEqual(own.turn_ids, group.turn_ids)
        self.assertEqual(own.turn_ids, {"turn-a"})
        self.assertEqual(own.effects, set())
        self.assertEqual(group.effects, {("archivo", "file-original"), ("referencia", "entry-a")})
        self.assertTrue(direct.observed)
        self.assertEqual(direct.acceptance, Acceptance.UNOBSERVABLE)
        self.assertFalse(direct.turn_ids)

    def test_wrong_profile_recipient_generation_and_event_do_not_join(self):
        expected = Expected(self.group, self.group_key, Scope.ELIGIBLE, Subscription.ACTIVE)
        wrong_keys = (
            replace(self.group_key, profile="work"),
            replace(self.group_key, subscription_id="shared-channel"),
            replace(self.group_key, generation="old-grant"),
            replace(self.group_key, event_id="wa_text_b"),
        )
        result, = reconcile(
            [expected], delivery_signals=((k, Signal.RECEIPT) for k in wrong_keys),
            turns=[Turn("unmatched-turn", frozenset(wrong_keys))],
            effects=[Effect(key, "archivo", "other-file") for key in wrong_keys],
        )
        self.assertEqual(result.acceptance, Acceptance.UNOBSERVABLE)
        self.assertFalse(result.turn_ids or result.effects)
        with self.assertRaisesRegex(ValueError, "perfil"):
            Expected(self.group, wrong_keys[0])
        with self.assertRaisesRegex(ValueError, "dos mensajes"):
            reconcile([expected, Expected(self.direct, self.group_key)])

    def test_registration_local_ack_stops_and_proved_omissions(self):
        expected = Expected(self.own, self.own_key, Scope.ELIGIBLE, Subscription.REGISTERED)
        cases = (
            ((), Acceptance.UNOBSERVABLE),
            ((Signal.PENDING,), Acceptance.PENDING),
            ((Signal.PENDING, Signal.STOPPED), Acceptance.UNCERTAIN),
            ((Signal.INTERNAL_ACK,), Acceptance.UNCERTAIN),
            ((Signal.ATTEMPTED, Signal.STOPPED), Acceptance.UNCERTAIN),
            ((Signal.OMITTED,), Acceptance.MISSING),
            ((Signal.OMITTED, Signal.RECEIPT), Acceptance.CONFLICT),
        )
        for signals, outcome in cases:
            with self.subTest(signals=signals):
                result, = reconcile([expected], delivery_signals=((self.own_key, s) for s in signals))
                self.assertEqual(result.acceptance, outcome)
                self.assertEqual(result.expected.subscription, Subscription.REGISTERED)

    def test_scope_and_bridge_read_are_independent(self):
        own, group, direct = reconcile(
            [Expected(self.own, self.own_key, Scope.EXCLUDED),
             Expected(self.group, self.group_key), Expected(self.direct)],
            delivery_signals=[(self.group_key, Signal.OMITTED)],
            bridge_texts=[(self.own, "folio-a"), (self.group, "folio-b"), (self.direct, "folio-c")],
        )
        self.assertEqual(own.acceptance, Acceptance.EXCLUDED)
        self.assertEqual(group.acceptance, Acceptance.UNCERTAIN)
        self.assertEqual(direct.acceptance, Acceptance.UNOBSERVABLE)
        self.assertEqual(own.bridge_text_ids, {"folio-a"})
        self.assertEqual(group.bridge_text_ids, {"folio-b"})
        self.assertEqual(direct.bridge_text_ids, {"folio-c"})
        self.assertFalse(group.effects or direct.turn_ids)

    def test_unavailable_attachment_and_client_turn_do_not_prove_other_stages(self):
        expected = [Expected(self.group, self.group_key, Scope.ELIGIBLE)]
        result, = reconcile(
            expected, delivery_signals=[(self.group_key, Signal.RECEIPT), (self.group_key, Signal.UNAVAILABLE)],
        )
        self.assertEqual(result.acceptance, Acceptance.ACCEPTED)
        self.assertIn(Signal.UNAVAILABLE, result.signals)
        self.assertFalse(result.effects)
        result, = reconcile(expected, turns=[Turn("turn-b", frozenset({self.group_key}))])
        self.assertEqual(result.acceptance, Acceptance.UNOBSERVABLE)
        self.assertEqual(result.turn_ids, {"turn-b"})

    def test_retries_duplicates_and_a_new_message_with_the_same_file(self):
        repeated = Origin(self.group.profile, self.group.conversation, "message-later")
        repeated_key = replace(self.group_key, event_id="wa_file_later")
        old = Expected(self.group, self.group_key, Scope.ELIGIBLE)
        new = Expected(repeated, repeated_key, Scope.ELIGIBLE)
        first, second = reconcile(
            [old, new],
            delivery_signals=[(self.group_key, Signal.RECEIPT)] * 2,
            effects=[Effect(self.group_key, "archivo", "file-a"), Effect(self.group_key, "archivo", "file-b")],
        )
        self.assertEqual(first.acceptance, Acceptance.ACCEPTED)
        self.assertEqual(first.effects, {("archivo", "file-a"), ("archivo", "file-b")})
        self.assertEqual(second.acceptance, Acceptance.UNOBSERVABLE)
        self.assertFalse(second.effects)

    def test_original_event_identifiers(self):
        constructor = source("selected-chat-event.mjs")
        forwarder = source(FORWARDER + "dot-forwarder.mjs")
        start = forwarder.index("publish:a=>{") + len("publish:")
        end = forwarder.index(",permission:()=>profilePermission('personal')", start)
        publisher = forwarder[start:end]
        program = constructor + "\n" + f"const publish = {publisher};" + """
const watch = {id: 'chat_fixture', name: 'Fixture', since: 1000, kind: 'group'};
const directory = {active: () => watch, inbox: () => watch, personalChatId: () => 'conversation-test'};
const sample = {watchId: watch.id, timestamp: 2, observed: 2000, messageType: 'chat',
    messageId: 'serialized-key', stanzaId: 'stanza-fixture', text: 'fixture'};
const profile = {directory};
const target = true;
const eventPermission = () => true;
const documentPermission = () => false;
const sha256 = input => createHash('sha256').update(input).digest('hex');
const deliveries = [];
const enqueue = (id, time, envelope, watchId) => (deliveries.push({id, envelope, watchId}), true);
publish({chat: 'local-test', title: 'Prueba', sender: '', id: 'stanza-fixture', ts: 2, scope: 'group',
    sent: false, kind: 'text', text: 'fixture'});
const ownCollection = selectedChatEvent(directory, 'personal', {...sample, self: true});
const ownSignal = selectedChatEvent(directory, 'personal', {...sample, messageId: sample.stanzaId, self: true});
const other = selectedChatEvent(directory, 'personal', {...sample, self: false});
console.log(JSON.stringify({ownCollection, ownSignal, other, inbox: deliveries[0]}));
"""
        evidence = source_fixture(program)
        self.assertEqual(evidence["ownCollection"], evidence["ownSignal"])
        distinct = [evidence["ownCollection"], evidence["other"], evidence["inbox"]]
        self.assertEqual([event["id"] for event in distinct], [
            expected_id("wa_", "ladybird-personal-self-chat", "stanza-fixture"),
            expected_id("wa_", "ladybird-selected-chat", "chat_fixture", "serialized-key"),
            expected_id("wa_", "personal-inbox", "conversation-test", "stanza-fixture"),
        ])
        for event in distinct:
            self.assertEqual(event["id"], event["envelope"]["wa_message_id"])
            self.assertEqual(event["watchId"], event["envelope"]["chat_id"])
        self.assertEqual(evidence["inbox"]["envelope"]["conversation_id"], "conversation-test")

    def test_original_attachment_keeps_one_job_per_selection_and_model(self):
        publisher = source(FORWARDER + "dot-attachment-forwarding.mjs")
        start = publisher.index("    function permitted(timestamp)")
        end = publisher.index("\n    async function ", start)
        program = """
import { createHash } from 'node:crypto';
const owner = 'owner-fixture', containerId = 'personal', subscriptionStart = 1000;
const kinds = new Set(['image']);
const scope = [], jobs = new Set();
const encrypt = input => input;
const alreadyScheduled = new Set();
const wasScheduled = id => alreadyScheduled.has(id);
const legacyWasScheduled = () => false;
const watchA = 'chat_' + 'a'.repeat(36), watchB = 'chat_' + 'b'.repeat(36);
const put = {run: id => { jobs.add(id); alreadyScheduled.add(id); }};
const directory = {
    active: id => ({id, since: 1000}),
    selfChat: () => ({id: watchA}),
};
const currentPermission = () => ({mode: 'full', events: true, documents: true, events_since: 0});
""" + publisher[start:end] + """
const event = {kind: 'image', messageId: 'serialized-key', watchId: watchA, timestamp: 2, self: false};
const first = offer(event);
const repeat = offer(event);
const another = offer({...event, watchId: watchB});
const rejected = offer({...event, messageId: 'earlier-key', timestamp: 0}) ?? null;
console.log(JSON.stringify({first, repeat, another, rejected, jobs: [...jobs]}));
"""
        evidence = source_fixture(program)
        self.assertEqual([evidence[k] for k in ("first", "repeat", "another")], ["serialized-key"] * 3)
        self.assertIsNone(evidence["rejected"])
        self.assertEqual(evidence["jobs"], [
            expected_id("wa_file_", "ladybird-attachment", "owner-fixture", "personal",
                        "chat_" + digit * 36, "serialized-key")
            for digit in ("a", "b")
        ])


if __name__ == "__main__":
    unittest.main()
