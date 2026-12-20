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


class Route(StrEnum):
    SELF_SIGNAL = "señal propia"
    SELECTED = "colección seleccionada"
    INBOX = "bandeja"
    MEDIA = "publicador de adjuntos"
    PDF_APPROVAL = "aprobación de PDF"


@dataclass(frozen=True)
class Moment:
    revision: str
    at_ms: int

    def __post_init__(self):
        if not self.revision or type(self.at_ms) is not int or self.at_ms < 0:
            raise ValueError("Revisión u hora de evidencia ausente o inválida")


@dataclass(frozen=True)
class Window:
    revision: str
    start_ms: int
    end_ms: int

    def __post_init__(self):
        if not self.revision or not (type(self.start_ms) is type(self.end_ms) is int
                                     and 0 <= self.start_ms < self.end_ms):
            raise ValueError("Ventana vacía o sin revisión identificada")

    def contains(self, stamp):
        return stamp.revision == self.revision and self.start_ms <= stamp.at_ms < self.end_ms


@dataclass(frozen=True)
class Origin:
    profile: str
    conversation: str
    message: str

    def __post_init__(self):
        if not all((self.profile, self.conversation, self.message)):
            raise ValueError("Falta una parte de la identidad del mensaje")


@dataclass(frozen=True)
class Producer:
    channel_id: str
    generation: str

    def __post_init__(self):
        if not self.channel_id or not self.generation:
            raise ValueError("Faltan el canal productor o su generación")


@dataclass(frozen=True)
class Delivery:
    profile: str
    subscription_id: str
    generation: str
    event_id: str
    route: Route
    producer: Producer

    def __post_init__(self):
        if not all((self.profile, self.subscription_id, self.generation, self.event_id)):
            raise ValueError("La clave individual requiere sus cuatro partes")
        if not isinstance(self.producer, Producer) or not isinstance(self.route, Route):
            raise ValueError("Falta la ruta de captura o el productor demostrado")


@dataclass(frozen=True)
class Expected:
    origin: Origin
    route: Route
    delivery: Delivery | None = None
    # Permission and registration at the attempt, independent from the later read.
    scope: Scope = Scope.UNKNOWN
    subscription: Subscription = Subscription.UNKNOWN
    scope_at_cutoff: Scope = Scope.UNKNOWN
    subscription_at_cutoff: Subscription = Subscription.UNKNOWN

    def __post_init__(self):
        if not isinstance(self.route, Route):
            raise ValueError("Ruta de observación desconocida")
        if self.delivery is not None:
            if self.origin.profile != self.delivery.profile:
                raise ValueError("El perfil del evento difiere del origen")
            if self.route != self.delivery.route:
                raise ValueError("La ruta del evento difiere del origen")


@dataclass(frozen=True)
class Observation:
    origin: Origin
    route: Route
    stamp: Moment


@dataclass(frozen=True)
class Evidence:
    delivery: Delivery
    signal: Signal
    stamp: Moment


@dataclass(frozen=True)
class Turn:
    id: str
    deliveries: frozenset[Delivery]
    stamp: Moment


@dataclass(frozen=True)
class Effect:
    delivery: Delivery
    kind: str
    id: str
    stamp: Moment


@dataclass(frozen=True)
class BridgeText:
    origin: Origin
    id: str
    stamp: Moment


@dataclass(frozen=True)
class Finding:
    window: Window
    expected: Expected
    observed: bool
    acceptance: Acceptance
    signals: frozenset[Signal]
    turn_ids: frozenset[str]
    effects: frozenset[tuple[str, str]]
    bridge_text_ids: frozenset[str]


PROOF_OF_ACCEPTANCE = frozenset({Signal.RECEIPT, Signal.CALLBACK_2XX})
AMBIGUOUS = frozenset({Signal.ATTEMPTED, Signal.INTERNAL_ACK, Signal.STOPPED})


def classify(scope, subscription, signals):
    if signals & PROOF_OF_ACCEPTANCE:
        if scope == Scope.EXCLUDED or subscription == Subscription.INACTIVE or Signal.OMITTED in signals:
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


def reconcile(window, expected, *, observed=(), omissions=(), delivery_signals=(), turns=(), effects=(), bridge_texts=()):
    """Join within one declared revision and half-open interval. Never infer a missing link."""
    if not isinstance(window, Window):
        raise ValueError("Se requiere una ventana de auditoría")
    expected = tuple(expected)
    joined = {}
    for row in expected:
        key = row.delivery
        if key is not None:
            identity = (key.profile, key.subscription_id, key.generation, key.event_id)
            if joined.setdefault(identity, row.origin) != row.origin:
                raise ValueError("La misma entrega está vinculada a dos mensajes de origen")

    observations = {(o.origin, o.route) for o in observed if window.contains(o.stamp)}
    excluded_before_publication = {(o.origin, o.route) for o in omissions if window.contains(o.stamp)}
    signals_by_delivery = defaultdict(set)
    turns_by_delivery = defaultdict(set)
    effects_by_delivery = defaultdict(set)
    bridge_by_origin = defaultdict(set)
    for entry in delivery_signals:
        if not isinstance(entry.delivery, Delivery) or not isinstance(entry.signal, Signal):
            raise ValueError("Señal sin tipo o sin identidad enlazada")
        if window.contains(entry.stamp):
            signals_by_delivery[entry.delivery].add(entry.signal)
    for turn in turns:
        if not turn.id or not turn.deliveries or not all(isinstance(d, Delivery) for d in turn.deliveries):
            raise ValueError("Turno sin vínculo identificado")
        if window.contains(turn.stamp):
            for delivery in turn.deliveries:
                turns_by_delivery[delivery].add(turn.id)
    for effect in effects:
        if not effect.kind or not effect.id or not isinstance(effect.delivery, Delivery):
            raise ValueError("Efecto sin tipo, ID o vínculo")
        if window.contains(effect.stamp):
            effects_by_delivery[effect.delivery].add((effect.kind, effect.id))
    for text in bridge_texts:
        if not text.id:
            raise ValueError("Texto sin identificador")
        if window.contains(text.stamp):
            bridge_by_origin[text.origin].add(text.id)

    findings = []
    for row in expected:
        key = row.delivery
        signals = frozenset(signals_by_delivery.get(key, ()))
        if (row.origin, row.route) in excluded_before_publication:
            signals = signals | {Signal.OMITTED}
        findings.append(Finding(
            window, row, (row.origin, row.route) in observations,
            classify(row.scope, row.subscription, signals), signals,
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
        self.window = Window(REVISION, 100, 200)
        self.now = Moment(REVISION, 150)
        channel = Producer("producer-a", "version-a")
        self.own = Origin("personal", "conversation-own", "message-a")
        self.group = Origin("personal", "conversation-group", "message-b")
        self.direct = Origin("personal", "conversation-direct", "message-c")
        self.own_key = Delivery("personal", "self-recipient", "grant-a", "wa_text_a", Route.SELF_SIGNAL, channel)
        self.group_key = Delivery("personal", "inbox-recipient", "grant-b", "wa_file_b", Route.MEDIA, channel)
        self.direct_key = replace(self.group_key, event_id="wa_text_c", route=Route.INBOX)

    def test_grouped_turn_and_effects_are_per_event(self):
        expected = (
            Expected(self.own, Route.SELF_SIGNAL, self.own_key, Scope.ELIGIBLE, Subscription.ACTIVE),
            Expected(self.group, Route.MEDIA, self.group_key, Scope.ELIGIBLE, Subscription.ACTIVE),
            Expected(self.direct, Route.INBOX, self.direct_key, Scope.ELIGIBLE, Subscription.ACTIVE),
        )
        original = Effect(self.group_key, "archivo", "file-original", self.now)
        own, group, direct = reconcile(
            self.window, expected, observed=tuple(Observation(e.origin, e.route, self.now) for e in expected),
            delivery_signals=(Evidence(self.own_key, Signal.RECEIPT, self.now), Evidence(self.group_key, Signal.CALLBACK_2XX, self.now)),
            turns=(Turn("turn-a", frozenset({self.own_key, self.group_key}), self.now),),
            effects=(original, original, Effect(self.group_key, "referencia", "entry-a", self.now)),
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
        expected = Expected(self.group, Route.MEDIA, self.group_key, Scope.ELIGIBLE, Subscription.ACTIVE)
        wrong_keys = (
            replace(self.group_key, profile="work"),
            replace(self.group_key, subscription_id="shared-channel"),
            replace(self.group_key, generation="old-grant"),
            replace(self.group_key, event_id="wa_text_b"),
        )
        result, = reconcile(
            self.window, [expected], delivery_signals=(Evidence(k, Signal.RECEIPT, self.now) for k in wrong_keys),
            turns=[Turn("unmatched-turn", frozenset(wrong_keys), self.now)],
            effects=[Effect(key, "archivo", "other-file", self.now) for key in wrong_keys],
        )
        self.assertEqual(result.acceptance, Acceptance.UNOBSERVABLE)
        self.assertFalse(result.turn_ids or result.effects)
        with self.assertRaisesRegex(ValueError, "perfil"):
            Expected(self.group, Route.MEDIA, wrong_keys[0])
        with self.assertRaisesRegex(ValueError, "dos mensajes"):
            reconcile(self.window, [expected, Expected(self.direct, Route.MEDIA, self.group_key)])

    def test_registration_local_ack_stops_and_proved_omissions(self):
        expected = Expected(self.own, Route.SELF_SIGNAL, self.own_key, Scope.ELIGIBLE, Subscription.REGISTERED)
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
                result, = reconcile(self.window, [expected], delivery_signals=(Evidence(self.own_key, s, self.now) for s in signals))
                self.assertEqual(result.acceptance, outcome)
                self.assertEqual(result.expected.subscription, Subscription.REGISTERED)

    def test_scope_and_bridge_read_are_independent(self):
        own, group, direct = reconcile(
            self.window, [Expected(self.own, Route.SELF_SIGNAL, self.own_key, Scope.EXCLUDED),
             Expected(self.group, Route.MEDIA, self.group_key), Expected(self.direct, Route.INBOX)],
            delivery_signals=[Evidence(self.group_key, Signal.OMITTED, self.now)],
            bridge_texts=[BridgeText(self.own, "folio-a", self.now), BridgeText(self.group, "folio-b", self.now), BridgeText(self.direct, "folio-c", self.now)],
        )
        self.assertEqual(own.acceptance, Acceptance.EXCLUDED)
        self.assertEqual(group.acceptance, Acceptance.UNCERTAIN)
        self.assertEqual(direct.acceptance, Acceptance.UNOBSERVABLE)
        self.assertEqual(own.bridge_text_ids, {"folio-a"})
        self.assertEqual(group.bridge_text_ids, {"folio-b"})
        self.assertEqual(direct.bridge_text_ids, {"folio-c"})
        self.assertFalse(group.effects or direct.turn_ids)

    def test_unavailable_attachment_and_client_turn_do_not_prove_other_stages(self):
        expected = [Expected(self.group, Route.MEDIA, self.group_key, Scope.ELIGIBLE)]
        result, = reconcile(
            self.window, expected, delivery_signals=[Evidence(self.group_key, Signal.RECEIPT, self.now), Evidence(self.group_key, Signal.UNAVAILABLE, self.now)],
        )
        self.assertEqual(result.acceptance, Acceptance.ACCEPTED)
        self.assertIn(Signal.UNAVAILABLE, result.signals)
        self.assertFalse(result.effects)
        result, = reconcile(self.window, expected, turns=[Turn("turn-b", frozenset({self.group_key}), self.now)])
        self.assertEqual(result.acceptance, Acceptance.UNOBSERVABLE)
        self.assertEqual(result.turn_ids, {"turn-b"})

    def test_retries_duplicates_and_a_new_message_with_the_same_file(self):
        repeated = Origin(self.group.profile, self.group.conversation, "message-later")
        repeated_key = replace(self.group_key, event_id="wa_file_later")
        old = Expected(self.group, Route.MEDIA, self.group_key, Scope.ELIGIBLE)
        new = Expected(repeated, Route.MEDIA, repeated_key, Scope.ELIGIBLE)
        first, second = reconcile(
            self.window, [old, new],
            delivery_signals=[Evidence(self.group_key, Signal.RECEIPT, self.now)] * 2,
            effects=[Effect(self.group_key, "archivo", "file-a", self.now), Effect(self.group_key, "archivo", "file-b", self.now)],
        )
        self.assertEqual(first.acceptance, Acceptance.ACCEPTED)
        self.assertEqual(first.effects, {("archivo", "file-a"), ("archivo", "file-b")})
        self.assertEqual(second.acceptance, Acceptance.UNOBSERVABLE)
        self.assertFalse(second.effects)

    def test_shared_channel_and_capture_route_do_not_cross(self):
        selected = replace(self.own_key, route=Route.SELECTED)
        self.assertEqual(selected.event_id, self.own_key.event_id)
        rows = [Expected(self.own, Route.SELF_SIGNAL, self.own_key),
                Expected(self.own, Route.SELECTED, selected),
                Expected(self.own, Route.INBOX, None, Scope.ELIGIBLE)]
        old = replace(self.own_key, producer=replace(self.own_key.producer, generation="previous"))
        other = replace(self.own_key, producer=replace(self.own_key.producer, channel_id="other"))
        signal, collection, inbox = reconcile(
            self.window, rows, observed=[Observation(self.own, Route.SELECTED, self.now)],
            omissions=[Observation(self.own, Route.INBOX, self.now)],
            delivery_signals=[Evidence(key, Signal.RECEIPT, self.now) for key in (old, other, selected)],
            turns=[Turn("other", frozenset({old, other}), self.now)],
            effects=[Effect(old, "archivo", "previo", self.now)],
        )
        self.assertFalse(signal.observed or signal.turn_ids or signal.effects)
        self.assertEqual(signal.acceptance, Acceptance.UNOBSERVABLE)
        self.assertTrue(collection.observed)
        self.assertEqual(collection.acceptance, Acceptance.ACCEPTED)
        self.assertEqual(inbox.acceptance, Acceptance.MISSING)
        self.assertFalse(inbox.observed)
        with self.assertRaisesRegex(ValueError, "ruta"):
            Expected(self.own, Route.INBOX, selected)
        with self.assertRaisesRegex(ValueError, "generación"):
            Producer("channel", "")

    def test_revision_window_and_permission_at_attempt_are_independent(self):
        eligible = Expected(self.group, Route.MEDIA, self.group_key, Scope.ELIGIBLE, Subscription.ACTIVE,
                            Scope.EXCLUDED, Subscription.INACTIVE)
        before = replace(self.now, at_ms=self.window.start_ms - 1)
        after = replace(self.now, at_ms=self.window.end_ms)
        foreign = replace(self.now, revision="other-revision")
        for stamp in (before, after, foreign):
            with self.subTest(stamp=stamp):
                result, = reconcile(
                    self.window, [eligible],
                    observed=[Observation(self.group, Route.MEDIA, stamp)],
                    omissions=[Observation(self.group, Route.MEDIA, stamp)],
                    delivery_signals=[Evidence(self.group_key, Signal.RECEIPT, stamp)],
                    turns=[Turn("old-turn", frozenset({self.group_key}), stamp)],
                    effects=[Effect(self.group_key, "archivo", "old-file", stamp)],
                    bridge_texts=[BridgeText(self.group, "old-text", stamp)],
                )
                self.assertFalse(result.observed or result.turn_ids or result.effects or result.bridge_text_ids)
                self.assertEqual(result.acceptance, Acceptance.UNOBSERVABLE)
        for when in (self.window.start_ms, self.window.end_ms - 1):
            proof = Evidence(self.group_key, Signal.RECEIPT, replace(self.now, at_ms=when))
            allowed, = reconcile(self.window, [eligible], delivery_signals=[proof])
            self.assertEqual(allowed.acceptance, Acceptance.ACCEPTED)
            self.assertEqual(allowed.expected.subscription_at_cutoff, Subscription.INACTIVE)
            denied = replace(eligible, subscription=Subscription.INACTIVE, subscription_at_cutoff=Subscription.ACTIVE)
            conflict, = reconcile(self.window, [denied], delivery_signals=[proof])
            self.assertEqual(conflict.acceptance, Acceptance.CONFLICT)

    def test_incomplete_or_incompatible_evidence_never_supplies_a_missing_key(self):
        with self.assertRaises(ValueError):
            Window(REVISION, 42, 42)
        with self.assertRaises(ValueError):
            replace(self.own_key, producer=None)
        with self.assertRaises(ValueError):
            replace(self.own, conversation="")
        expected = Expected(self.own, Route.SELF_SIGNAL)
        with self.assertRaises(ValueError):
            reconcile(self.window, [expected], delivery_signals=[Evidence(None, Signal.RECEIPT, self.now)])
        with self.assertRaises(ValueError):
            reconcile(self.window, [expected], turns=[Turn("turn", frozenset({None}), self.now)])
        with self.assertRaises(ValueError):
            reconcile(self.window, [expected], effects=[Effect(None, "audio", "a", self.now)])
        with self.assertRaises(ValueError):
            reconcile(self.window, [expected], bridge_texts=[BridgeText(self.own, "", self.now)])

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


    def test_original_renewal_generation_and_secret_rotation(self):
        from tempfile import TemporaryDirectory
        from knowledge.checks.test_routes import HOOK, between, function, installed, line, node

        events = installed("mcp-events.ts", HOOK)
        routing = installed("event-routing.ts", HOOK)
        settings = between(events, "    const upsert = db.prepare(", "\n    function requireAccount(")
        renewal = between(events, "    const renewSelf=async ", "\n    mcp.registerTool(")
        registration = between(
            events, "            const oneDayMs = 24 * 60 * 60 * 1000;",
            "\n            try {\n                if (nativeResource)",
        )
        signing = between(events, "    const signedAt = new Date();", "\n    const signature = keys.map(")
        with TemporaryDirectory() as folder:
            database = json.dumps(str(Path(folder) / "subscriptions.sqlite"))
            node(
                'import { DatabaseSync } from "node:sqlite";',
                'import { randomUUID, timingSafeEqual } from "node:crypto";',
                installed("legacy-event-scopes.ts", HOOK),
                function(routing, "export function initializeEventRouting("),
                function(routing, "export function ensureEventChannel("),
                function(events, "export function initializeEventSubscriptions("),
                function(events, "export function eventCallback("),
                function(events, "    function subscriptionId(", "    "),
                line(events, "export const eventName ="),
                line(events, "export const secretRotationMs ="),
                f"const path = {database};",
                """
let now = 1_000_000;
class Date extends globalThis.Date {
    constructor(value = now) { super(value); }
    static now() { return now; }
}
let db = new DatabaseSync(path);
initializeEventSubscriptions(db);
const owner = 'owner-fixture', clientId = 'client-fixture';
const url = 'https://connectors.api.openai.com/local-fixture';
const scope = {topic: 'whatsapp', containerId: 'personal', chatId: 'chat_' + 'a'.repeat(36), self: true};
const id = subscriptionId(owner, clientId, {name: eventName, arguments: scope, delivery: {url}});
const nativeResource = false, personalInboxId = 'fixture-inbox';
const register = (secret, ttlMs = 900_000) => {
    const params = {arguments: scope, ttlMs};
""", settings, registration, """
};
const signingKeys = current => {
""", signing, """
    return keys;
};
const rotation = () => db.prepare('SELECT previous_secret,valid_until FROM mcp_subscription_secret_rotation WHERE id=?').get(id);
const generation = () => db.prepare('SELECT generation FROM demo_subscription_grants WHERE id=?').get(id).generation;
const expires = () => db.prepare('SELECT expires_at FROM demo_subscriptions WHERE id=?').get(id).expires_at;
const currentSigningState = () => ({...rotation(), secret: db.prepare('SELECT secret FROM demo_subscriptions WHERE id=?').get(id).secret});

register('fixture-key-a');
const firstGeneration = generation();
now += 100;
register('fixture-key-b');
const rotationDeadline = now + 300_000;
assert.equal(generation(), firstGeneration);
assert.equal(rotation().valid_until, rotationDeadline);
assert.equal(rotation().previous_secret, 'fixture-key-a');
db.close();
db = new DatabaseSync(path);
initializeEventSubscriptions(db);
now = rotationDeadline - 1;
register('fixture-key-b');
assert.equal(rotation().valid_until, rotationDeadline);
assert.deepEqual(signingKeys(currentSigningState()), ['fixture-key-b', 'fixture-key-a']);
now = rotationDeadline;
assert.deepEqual(signingKeys(currentSigningState()), ['fixture-key-b']);
register('fixture-key-b');
assert.equal(rotation(), undefined);
assert.equal(generation(), firstGeneration);

const requireAccount = auth => auth?.owner;
const validateScope = async (checkedOwner, checkedScope) => {
    assert.equal(checkedOwner, owner);
    assert.deepEqual(checkedScope, scope);
};
let reconcileChange = () => {};
const onConnectionChanged = async () => reconcileChange();
const delivery = {
    beginVerification: () => ({signal: new AbortController().signal, close() {}}),
    verify: async (callback, target, challenge) => {
        assert.equal(callback.href, url);
        assert.equal(target.id, id);
        return {status: 202, body: JSON.stringify({challenge})};
    },
};
console.info = () => {};
""", renewal, """
const context = {authInfo: {owner, clientId}};
const before = expires();
const success = await renewSelf(context);
assert.equal(success.structuredContent.renewed, true);
assert.equal(Date.parse(success.structuredContent.refreshBefore), now + 86_400_000);
assert.ok(expires() > before);
assert.equal(generation(), firstGeneration);

now += 1_000;
reconcileChange = () => db.prepare('UPDATE demo_subscription_grants SET generation=? WHERE id=?').run('changed-generation', id);
const renewedExpiry = expires();
await assert.rejects(() => renewSelf(context), /receptor cambió/);
assert.equal(expires(), renewedExpiry);
reconcileChange = () => {};
now = renewedExpiry;
await assert.rejects(() => renewSelf(context), /único receptor/);
register('fixture-key-c');
assert.notEqual(generation(), 'changed-generation');
assert.notEqual(generation(), firstGeneration);
assert.equal(rotation(), undefined);
db.close();
""",
            )

    def test_original_attempt_budget_and_revocation_survive_reopen(self):
        from tempfile import TemporaryDirectory
        from knowledge.checks.test_routes import HOOK, function, installed, line, node

        events = installed("mcp-events.ts", HOOK)
        routing = installed("event-routing.ts", HOOK)
        delivery = installed("event-delivery.ts", HOOK)
        with TemporaryDirectory() as folder:
            database = json.dumps(str(Path(folder) / "broker.sqlite"))
            node(
                'import { DatabaseSync } from "node:sqlite";',
                'import { randomUUID } from "node:crypto";',
                installed("legacy-event-scopes.ts", HOOK),
                function(routing, "export function initializeEventRouting("),
                function(routing, "export function ensureEventChannel("),
                function(routing, "export function eventMatchesScope("),
                function(events, "export function initializeEventSubscriptions("),
                function(events, "export function eventCallback("),
                line(events, "export const eventName ="),
                line(events, "export const maxEventBytes ="),
                line(delivery, "export const maxDeliveryAttempts ="),
                function(delivery, "export function createEventDelivery("),
                f"const path = {database};",
                """
const now = 1_000_000;
Date.now = () => now;
const resourceEventName = 'fixture.resource';
const personalInboxId = 'fixture-inbox', nativeReviewEventKinds = [];
const authorizeEventDelivery = () => true;
const owner = 'fixture-owner', id = 'fixture-sub', other = 'fixture-other';
const generation = 'grant-a', chat = 'fixture-chat';
let status = 503, sends = 0;
const send = async () => { sends++; return {status}; };
let db = new DatabaseSync(path), broker = createEventDelivery(db, send);
for (const sub of [id, other]) {
    db.prepare('INSERT INTO demo_subscriptions VALUES (?,?,?,?,?,?)')
        .run(sub, owner, 'whatsapp', 'https://example.invalid/fixture', 'fixture-key', now + 100_000);
    db.prepare('INSERT INTO demo_subscription_starts VALUES (?,?)').run(sub, now - 1);
    db.prepare('INSERT INTO demo_subscription_grants VALUES (?,?)').run(sub, generation);
    db.prepare('INSERT INTO mcp_subscription_scopes VALUES (?,?,?,?,?)').run(sub, 'fixture-client', 'personal', chat, 0);
    db.prepare('INSERT INTO mcp_verified_event_registrations VALUES (?,?,?,?)').run(sub, owner, 'whatsapp', 'fixture-client');
    db.prepare('INSERT INTO mcp_subscription_secret_rotation VALUES (?,?,?)').run(sub, 'fixture-previous', now + 100);
}
const deliver = (eventId, subscriptionId = id) => broker.deliver({owner, subscriptionId, generation,
    event: {eventId, name: eventName, timestamp: new Date(now).toISOString(), data: {
        topic: 'whatsapp', text: JSON.stringify({source:'whatsapp', tipo:'subscribed_message', containerId:'personal', chat_id:chat})
    }}});
const attempt = () => db.prepare('SELECT attempts,terminal_reason FROM mcp_event_delivery_attempts WHERE subscription_id=? AND generation=? AND event_id=?').get(id, generation, 'retry');
assert.equal(await deliver('retry'), 503);
assert.equal(await deliver('retry'), 503);
assert.equal(attempt().attempts, 2);
db.close();
db = new DatabaseSync(path);
broker = createEventDelivery(db, send);
assert.equal(attempt().attempts, 2);
assert.equal(await deliver('retry'), 503);
assert.equal(await deliver('retry'), 503);
assert.equal(await deliver('retry'), 204);
assert.deepEqual({...attempt()}, {attempts: 5, terminal_reason: 'retry_exhausted'});
assert.equal(await deliver('retry'), 204);
assert.equal(sends, 5);
status = 202;
assert.equal(await deliver('accepted'), 204);
assert.equal(await deliver('accepted', other), 204);
const count = (table, column, sub) => db.prepare(`SELECT COUNT(*) AS total FROM ${table} WHERE ${column}=?`).get(sub).total;
assert.equal(count('mcp_event_delivery_receipts', 'subscription_id', id), 1);
broker.revoke(id, 'another-owner');
assert.equal(count('mcp_event_delivery_receipts', 'subscription_id', id), 1);
broker.revoke(id, owner);
db.close();
db = new DatabaseSync(path);
broker = createEventDelivery(db, send);
for (const [table, column] of [
    ['demo_subscriptions', 'id'], ['demo_subscription_starts', 'id'], ['demo_subscription_grants', 'id'],
    ['mcp_subscription_scopes', 'id'], ['mcp_event_delivery_receipts', 'subscription_id'],
    ['mcp_event_delivery_attempts', 'subscription_id'], ['mcp_subscription_secret_rotation', 'id'],
    ['mcp_verified_event_registrations', 'id'],
]) {
    assert.equal(count(table, column, id), 0, table);
    assert.equal(count(table, column, other), 1, table);
}
assert.equal(await deliver('after-revocation'), undefined);
assert.equal(sends, 7);
db.close();
""",
            )

    def test_original_generation_change_suspends_old_queue_across_reopen(self):
        from tempfile import TemporaryDirectory
        from knowledge.checks.test_routes import between, function, installed, node

        forwarder = installed("dot-forwarder.mjs")
        schema = between(forwarder, 'db.exec("PRAGMA secure_delete=ON");', "\nconst queueSuspension =")
        schedule = between(forwarder, "const schedule = db.prepare(", "\nconst finish =")
        load = function(forwarder, "async function loadEventConnection(")
        with TemporaryDirectory() as folder:
            database = json.dumps(str(Path(folder) / "delivery.sqlite"))
            node(
                'import { DatabaseSync } from "node:sqlite";',
                installed("event-queue-suspension.mjs"),
                f"const path = {database};",
                """
let now = 10_000;
Date.now = () => now;
let db = new DatabaseSync(path);
""", schema, """
const old = {id:'fixture-channel', generation:'old-grant', expires:now + 100};
const newer = {id:'fixture-channel', generation:'new-grant', expires:now + 1_000};
const config = {owner:'fixture-owner', topic:'whatsapp', subscription:old};
let target = old, eventSubscription = old, offered = old;
const getEventConnection = async () => offered;
const callback = () => config.subscription;
const scheduleQueueRetention = () => {};
const scheduleExpiry = () => {};
let queueSuspension = createQueueSuspension(db, () => now, old.expires);
const prepareQueue = () => {
""", schedule, """
    return {schedule,next};
};
let queue = prepareQueue();
const insert = (id, connection, payload) => queue.schedule.run(id, now, Buffer.from(payload), now,
    'fixture-watch', connection.generation, 0, now, connection.expires);
const row = id => db.prepare('SELECT id,generation,payload,suspended_reason,retention_deadline FROM events WHERE id=?').get(id);
insert('old-row', old, 'old-opaque');
insert('new-row', newer, 'new-opaque');
""", load, """
await loadEventConnection();
assert.equal(queue.next.get(old.generation, now).id, 'old-row');
offered = newer;
await loadEventConnection();
assert.equal(row('old-row').suspended_reason, 'legacy_scope_unproven');
assert.equal(row('old-row').generation, old.generation);
assert.equal(Buffer.from(row('old-row').payload).toString(), 'old-opaque');
assert.equal(row('old-row').retention_deadline, old.expires);
assert.equal(queue.next.get(old.generation, now), undefined);
assert.equal(queue.next.get(newer.generation, now).id, 'new-row');
db.close();
db = new DatabaseSync(path);
queueSuspension = createQueueSuspension(db, () => now, newer.expires);
queue = prepareQueue();
queueSuspension.resumeOnControl(newer.generation, now);
assert.equal(queue.next.get(old.generation, now), undefined);
assert.equal(queue.next.get(newer.generation, now).id, 'new-row');
assert.equal(row('old-row').retention_deadline, old.expires);
now = old.expires;
queueSuspension.expireDue(now);
assert.equal(row('old-row').payload, null);
assert.equal(row('old-row').generation, old.generation);
assert.equal(row('new-row').retention_deadline, newer.expires);
assert.equal(Buffer.from(row('new-row').payload).toString(), 'new-opaque');
db.close();
""",
            )


if __name__ == "__main__":
    unittest.main()