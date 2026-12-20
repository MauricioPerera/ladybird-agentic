"""Ejercita el proveedor de cada revisión y sus límites con estado local efímero."""
import ast
import copy
from functools import cache
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import threading
import time
from types import SimpleNamespace
import unittest


ROOT = Path(__file__).resolve().parents[2]
REF = "d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb"
HOST = "e40cf58bdb1b48a66489eab264e4bd42834ebc66"
BASE = "Tools/PrivateMcpDot/"
DOC = ROOT / "knowledge/architecture/identidad.md"
VARIANT = "Deployment/sources/codex-webhook/"
LOCAL_ENV = {k: v for k, v in os.environ.items() if k.upper() in {
    "PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "PATHEXT",
}}


@cache
def source(path, rev=HOST):
    result = subprocess.run(
        ["git", "-c", "protocol.allow=never", "-C", str(ROOT), "show", rev + ":" + BASE + path],
        env=dict(LOCAL_ENV, GIT_NO_LAZY_FETCH="1", GIT_NO_REPLACE_OBJECTS="1", GIT_TERMINAL_PROMPT="0"),
        check=True, capture_output=True, timeout=15,
    )
    return result.stdout.decode("utf8")


def installed(name, service="codex-webhook"):
    path, digest = json.loads(source("Deployment/sources.json"))[service][name]
    content = source(path)
    if hashlib.sha256(content.encode()).hexdigest() != digest:
        raise AssertionError("La huella del archivo instalado difiere del manifiesto: " + path)
    return content


def original_test_body(path, title):
    """Conserva el callback original sin iniciar su servidor HTTP ni cargar Express."""
    text = source("test/" + path)
    case = re.escape('test("' + title + '", ')
    match, = re.findall(r"(?ms)^" + case + r"((?:async )?\(\) => \{.*?^\})\);", text)
    return "await (" + match + ")();"


def node(*parts):
    program = "\n".join(('import assert from "node:assert/strict";', *parts, 'console.log("OK");'))
    result = subprocess.run(
        ["node", "--input-type=module-typescript", "-"], input=program,
        encoding="utf8", capture_output=True, env=LOCAL_ENV, timeout=20,
    )
    if result.returncode or result.stdout.strip() != "OK":
        raise AssertionError(result.stderr or "Node no completó las aserciones")


ROUTER = """
// Solo registra callbacks. No se crean sockets ni se evalúa middleware de transporte.
function Router() {
    const routes = new Map();
    function record(method) {
        return (path, ...handlers) => routes.set(method + " " + path, handlers.at(-1));
    }
    return {routes, use() {}, post: record("POST"), get: record("GET"), delete: record("DELETE")};
}
const json = () => undefined;
const urlencoded = () => undefined;
function response() {
    return {
        code: 200,
        set() { return this; }, type() { return this; },
        status(code) { this.code = code; return this; },
        sendStatus(code) { this.code = code; },
        send(body) { this.body = body; }, json(body) { this.body = body; },
        redirect(code, url) { this.code = code; this.url = new URL(url); },
        cookie(name, value, options) { this.issued = {name, value, options}; },
        clearCookie(name) { this.cleared = name; }
    };
}
"""
CRYPTO = """
import { DatabaseSync } from "node:sqlite";
import { createCipheriv, createDecipheriv, createHash, createHmac, createSecretKey,
    hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
"""


def auth_sources(revision):
    oauth = installed("demo-auth.ts") if revision == HOST else source("dot-demo-auth.ts", REF)
    human = installed("human-session-auth.mjs")
    gate = installed("dot-totp-auth.mjs")
    # El QR es presentación. Se observa la semilla de la prueba al renderizar la página autorizada.
    totp = gate[gate.index("const period ="):gate.index("export function authenticatorQr")]
    totp += gate[gate.index("export function createTotpGate"):]
    return [CRYPTO, ROUTER, totp, human[human.index("export const humanSessionCookie"):],
            """
            let setupSeed;
            function authenticatorQr(seed) { setupSeed = Buffer.from(seed); return "<svg/>"; }
            function documentApprovalRouter() {}
            function linkedinPublicationRouter() {}
            class InvalidClientMetadataError extends Error {}
            class InvalidGrantError extends Error {}
            class InvalidRequestError extends Error {}
            class InvalidScopeError extends Error {}
            class InvalidTokenError extends Error {}
            """, oauth[oauth.index("export const demoScope"):]]


PROVIDER = """
let instant = 1_800_000_000_000;
Date.now = () => instant;
const db = new DatabaseSync(":memory:");
const resource = new URL("https://fixture.invalid/mcp");
const password = randomBytes(32).toString("base64url");
function open() { return createDemoAuth(db, resource, password, "titular-de-prueba"); }
const service = open();
const provider = service.provider;
const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
const client = provider.clientsStore.registerClient({redirect_uris: [redirect], token_endpoint_auth_method: "none"});
const params = {resource, codeChallenge: randomBytes(32).toString("base64url"), scopes: [demoScope],
    redirectUri: redirect, state: "fixture-state"};
async function pending(linkParams = params) {
    const page = response();
    await provider.authorize(client, linkParams, page);
    return {id: /name="id" value="([^"]+)"/.exec(page.body)[1],
        ref: /Referencia de alta: <strong>([0-9a-f]+)<\\/strong>/.exec(page.body)?.[1], page};
}
function post(path, body) {
    const res = response();
    service.consent.routes.get("POST " + path)({body, get: () => resource.origin}, res);
    return res;
}
function otp() { return totp(setupSeed, Math.floor(instant / 30000)); }
async function enroll() {
    const request = await pending();
    assert.equal(request.ref.length, 16);
    assert.equal(setupSeed, undefined);
    assert.equal(post("/demo/totp/setup", {id: request.id}).code, 403);
    db.prepare("INSERT INTO demo_totp_pairing VALUES(1,?,?)").run(request.ref, instant / 1000 + 300);
    assert.equal(post("/demo/totp/setup", {id: request.id}).code, 200);
    assert.equal(setupSeed.length, 20);
    const result = post("/demo/consent", {id: request.id, otp: otp()});
    assert.equal(result.code, 303);
    assert.equal(result.url.searchParams.get("state"), params.state);
    assert.equal(result.issued.name, humanSessionCookie);
    assert.equal(db.prepare("SELECT count(*) AS n FROM demo_totp_pairing").get().n, 0);
    return result.url.searchParams.get("code");
}
"""


class Identity(unittest.TestCase):
    def evidence(self, claim, file, start, end, rev=HOST):
        paragraph, = [line for line in DOC.read_text(encoding="utf8").splitlines() if claim in line]
        url = f"https://github.com/MauricioPerera/ladybird-agentic/blob/{rev}/{BASE}{file}#L{start}-L{end}"
        self.assertIn("(" + url + ")", paragraph)

    def test_reference_and_installed_identity_wiring(self):
        self.evidence("las sesiones humanas usan la base del conector", "dot-demo-auth.ts", 82, 96, REF)
        self.evidence("también para las sesiones humanas", VARIANT + "demo-auth.ts", 77, 85)
        reference = source("dot-demo-auth.ts", REF)
        deployed = installed("demo-auth.ts")
        self.assertIn('from "./dot-demo-auth.ts"', source("server.ts", REF))
        self.assertIn('from "./demo-auth.ts"', installed("server.ts"))
        self.assertIn("createHumanSessions(db, resource.origin, accountId", reference)
        self.assertIn("createHumanSessions(identityDb, resource.origin, accountId", deployed)
        self.assertIn('action: "source_changed"', reference)
        self.assertIn("documentApprovalRouter(resource.origin, (otp) => authenticator.verify(otp))", deployed)
        self.assertIn("linkedinPublicationRouter(resource.origin,", deployed)
        for path in ("dot-totp-auth.mjs", "human-session-auth.mjs", "native-review-dispatch.mjs"):
            self.assertEqual(installed(path), source(path, REF))

    def test_registration_enrollment_expiry_and_relink(self):
        self.evidence("La primera solicitud dura 600 segundos.", VARIANT + "demo-auth.ts", 164, 179)
        self.evidence("La nueva solicitud dura 300 segundos.", VARIANT + "demo-auth.ts", 171, 179)
        for revision in (REF, HOST):
            with self.subTest(revision=revision):
                node(*auth_sources(revision), PROVIDER, """
                assert.throws(() => provider.clientsStore.registerClient({redirect_uris: []}), InvalidClientMetadataError);
                await assert.rejects(pending({...params, resource: new URL("https://other.invalid/mcp")}), InvalidRequestError);
                await assert.rejects(pending({...params, scopes: ["other"]}), InvalidScopeError);
                const first = await pending();
                instant += 599_000;
                assert.equal(post("/demo/totp/setup", {id: first.id}).code, 403);
                instant += 1_000;
                assert.equal(post("/demo/totp/setup", {id: first.id}).code, 410);
                const code = await enroll();
                assert.equal(await provider.challengeForAuthorizationCode(client, code), params.codeChallenge);
                const next = await pending();
                assert.equal(next.ref, undefined);
                assert.equal(post("/demo/consent", {id: next.id, otp: "invalid"}).code, 403);
                instant += 90_000;
                assert.equal(post("/demo/consent", {id: next.id, otp: otp()}).code, 303);
                const expired = await pending();
                instant += 300_000;
                assert.equal(post("/demo/consent", {id: expired.id, otp: otp()}).code, 400);
                await assert.rejects(provider.challengeForAuthorizationCode(client, code), InvalidGrantError);
                db.close();
                """)

    def test_authenticator_counter_and_cooldown_boundaries(self):
        self.evidence("El octavo fallo de una ventana todavía devuelve", "dot-totp-auth.mjs", 120, 171)
        node(*auth_sources(HOST), """{
        let now = 1_800_000_000;
        const db = new DatabaseSync(":memory:");
        const gate = createTotpGate(db, randomBytes(32).toString("base64url"), "https://qa.invalid", () => now);
        // Material público de fixture para que los contadores contiguos sean reproducibles.
        const secret = Buffer.from(Array.from({length: 20}, (_, i) => i));
        const registration = {secret, reference: "fixture"};
        const nextCode = () => totp(secret, Math.floor(now / 30));
        assert.equal(gate.verify(nextCode()), "inactive");
        db.prepare("INSERT INTO demo_totp_pairing VALUES (1,?,?)").run("fixture", now + 100);
        assert.equal(gate.verify(totp(secret, Math.floor(now / 30) - 1), registration), "accepted");
        const code = nextCode();
        assert.equal(gate.verify(code.slice(0, 3) + " - " + code.slice(3)), "accepted");
        assert.equal(gate.verify(totp(secret, Math.floor(now / 30) + 1)), "accepted");
        assert.equal(gate.verify(code), "invalid");
        for (let i = 1; i < 8; ++i) assert.equal(gate.verify("invalid"), "invalid");
        assert.equal(gate.verify(nextCode()), "locked");
        now += 299;
        assert.equal(gate.verify(nextCode()), "locked");
        now++;
        assert.equal(gate.verify(nextCode()), "accepted");
        assert.equal(db.prepare("SELECT count(*) AS n FROM demo_totp_rate").get().n, 0);
        db.close();
        }""")

    def test_oauth_rotation_revocation_and_resource_lifetime(self):
        self.evidence("El token de acceso dura 3.600 segundos", VARIANT + "demo-auth.ts", 118, 139)
        resource_source = installed("resource-event-source.mjs")
        client_active = resource_source[resource_source.index("export function resourceClientActive"):].split("\n}", 1)[0] + "\n}"
        for revision in (REF, HOST):
            with self.subTest(revision=revision):
                node(*auth_sources(revision), client_active, PROVIDER, """
                const code = await enroll();
                const exchange = () => provider.exchangeAuthorizationCode(client, code, undefined, redirect, resource);
                const first = await exchange();
                await assert.rejects(exchange(), InvalidGrantError);
                const reopened = open().provider;
                const auth = await reopened.verifyAccessToken(first.access_token);
                assert.equal(auth.clientId, client.client_id);
                assert.equal(auth.extra.accountId, "titular-de-prueba");
                assert.equal(auth.expiresAt, instant / 1000 + 3600);
                const renew = (token) => reopened.exchangeRefreshToken(client, token, [demoScope], resource);
                const other = {client_id: "otro-cliente"};
                await assert.rejects(reopened.exchangeRefreshToken(other, first.refresh_token, [demoScope], resource), InvalidGrantError);
                const next = await renew(first.refresh_token);
                await assert.rejects(renew(first.refresh_token), InvalidGrantError);
                await reopened.revokeToken(client, {token: next.access_token});
                await assert.rejects(reopened.verifyAccessToken(next.access_token), InvalidTokenError);
                assert.equal(resourceClientActive(db, resource.href, client.client_id), true);
                instant += 3_599_000;
                assert.equal((await reopened.verifyAccessToken(first.access_token)).clientId, client.client_id);
                instant += 1_000;
                await assert.rejects(reopened.verifyAccessToken(first.access_token), InvalidTokenError);
                assert.equal(resourceClientActive(db, resource.href, client.client_id), false);
                instant += (86400 - 3600) * 1000;
                await assert.rejects(renew(next.refresh_token), InvalidGrantError);
                db.close();
                """)

    def test_human_session_cookie_expiry_logout_and_authority(self):
        self.evidence("La cookie", "human-session-auth.mjs", 4, 46)
        self.evidence("DELETE del mismo origen revoca esa sesión", "human-session-auth.mjs", 59, 95)
        human = installed("human-session-auth.mjs")
        node(CRYPTO, ROUTER, human[human.index("export const humanSessionCookie"):],
             original_test_body("human-session-auth.test.mjs",
                                "human sessions survive rebuilding the router, remain account/origin scoped, expire and never persist cleartext cookies"),
             """
             const db = new DatabaseSync(":memory:");
             const origin = "https://fixture.invalid";
             const svc = createHumanSessions(db, origin, "fixture", () => "accepted");
             function call(method, req) {
                 const res = response();
                 svc.router.routes.get(method + " /ladybird/human-session")(req, res);
                 return res;
             }
             const req = {headers: {}, get: () => origin, is: () => true, body: {otp: "fixture-input"}};
             assert.equal(call("GET", req).code, 401);
             const created = call("POST", req);
             assert.equal(created.code, 204);
             assert.deepEqual(created.issued.options, {secure:true, httpOnly:true, sameSite:"strict", path:"/", maxAge:43_200_000});
             req.headers.cookie = created.issued.name + "=" + created.issued.value;
             assert.equal(call("GET", req).code, 200);
             const closed = call("DELETE", req);
             assert.equal(closed.code, 204);
             assert.equal(closed.cleared, humanSessionCookie);
             assert.equal(call("GET", req).code, 401);
             db.close();
             """)

    def test_session_events_notify_logout_and_deadline(self):
        self.evidence("hasta ocho escuchas", "human-session-auth.mjs", 96, 139)
        human = installed("human-session-auth.mjs")
        node(CRYPTO, ROUTER, human[human.index("export const humanSessionCookie"):], """
             let clock = 1000;
             const db = new DatabaseSync(":memory:");
             const origin = "https://fixture.invalid";
             const svc = createHumanSessions(db, origin, "fixture", () => "accepted", () => clock);
             function issue() {
                 const res = response();
                 svc.issue(res);
                 return {headers:{cookie:res.issued.name + "=" + res.issued.value}, get:() => undefined};
             }
             // Captura el temporizador del vencimiento y lo ejecuta con el reloj del caso.
             const deadlines = [];
             const setTimeout = (fire, delay) => {
                 const timer = {fire, delay, unref() {}};
                 deadlines.push(timer);
                 return timer;
             };
             const clearTimeout = timer => { timer.cleared = true; };
             function subscribe(req) {
                 const seen = [];
                 const res = Object.assign(response(), {once(){}, end(){}, seen,
                     write(line) { seen.push(JSON.parse(line.split("data: ")[1])); }});
                 svc.router.routes.get("GET /internal/ladybird-human-session/events")(req, res);
                 return res;
             }
             const first = issue();
             const streams = Array.from({length:8}, () => subscribe(first));
             assert.equal(subscribe(first).code, 429);
             assert.equal(subscribe({...first, get:() => "1"}).code, 409);
             svc.router.routes.get("DELETE /ladybird/human-session")({...first, get:() => origin}, response());
             for (const stream of streams) {
                 assert.deepEqual(stream.seen.map(e => [e.state,e.seq]), [["authenticated",1],["revoked",2]]);
                 assert.equal(stream.seen[0].actor, stream.seen[1].actor);
             }
             assert.equal(deadlines.length, 8);
             assert.ok(deadlines.every(timer => timer.cleared));
             const second = issue(), active = subscribe(second);
             const deadline = deadlines.at(-1);
             assert.equal(deadline.delay, 43_200_000);
             clock += deadline.delay;
             deadline.fire();
             assert.deepEqual(active.seen.map(e => e.state), ["authenticated", "expired"]);
             assert.equal(subscribe(second).code, 401);
             db.close();
             """)

    def test_operation_credential_dispatch_and_original_result(self):
        self.evidence("Un bearer renovado genera otro principal", "native-review-dispatch.mjs", 53, 68)
        self.evidence("Acuse de entrada, decisión del diálogo y resultado", "native-review-dispatch.mjs", 70, 97)
        node(installed("native-review-dispatch.mjs"), original_test_body("native-human-glue.test.mjs",
             "trusted metadata is local to one native RPC and original params/results stay intact"), """
             const args = {name:"upload_file", arguments:{tab_id:1}};
             const steps = [];
             async function take(request) {
                 steps.push(request.action);
                 if (steps.length > 1) throw Error("fixture cleanup");
                 return {state:"ready", headers:{"X-Ladybird-Dispatch-Actor":"fixture", "X-Ladybird-Dispatch-Correlation":"fixture"}};
             }
             const outcome = {isError:true};
             assert.equal(await dispatchWithNativeReview("tools/call", args, "fixture", take, async () => outcome), outcome);
             assert.deepEqual(steps, ["native_review_take", "native_review_complete"]);
             """)

    def test_operation_recipient_and_single_dispatch(self):
        self.evidence("El mismo registro activo puede reiterarse.", "native_human_glue.py", 278, 339)
        self.evidence("Una revisión consumida no admite reintento.", "native_human_glue.py", 489, 531)
        code = installed("native_human_glue.py", "ladybird-private-mcp-gateway")
        # Solo los métodos de registro y despacho. El visor, canal y pestaña son locales al caso.
        tree = ast.parse(code)
        cls, = [n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "NativeHumanReviews"]
        methods = {"__init__", "bind", "_tab", "take"}
        cls.body = [n for n in cls.body if isinstance(n, ast.FunctionDef) and n.name in methods]
        nodes = [n for n in tree.body if getattr(n, "name", None) in {"ReviewFailure", "canonical"}
                 or isinstance(n, ast.Assign) and getattr(n.targets[0], "id", None) == "SENSITIVE"]
        namespace = dict(copy=copy, threading=threading, time=time, json=json, re=re)
        exec(compile(ast.Module(nodes + [cls], []), "native_human_glue.py", "exec"), namespace)
        events, ends = [], []
        view = SimpleNamespace(status=lambda _: {"review_url": "https://fixture.invalid"},
                               end=lambda item, reason: ends.append(reason))
        registry = namespace["NativeHumanReviews"](view, None, None, None, lambda e: events.append(e) is None, None)
        tab = dict(id=1, container_id="qa", url="https://fixture.invalid")
        args = {"tab_id": 1}
        row = dict(client="fixture", container="qa", topic="review", destination=None, reference="fixture",
                   item={"closed": threading.Event()}, tab=1, url=tab["url"], intent="demostración",
                   name="upload_file", args=args, dispatched=False, scope="page", current_browser=lambda: True,
                   browser=SimpleNamespace(call=lambda _: {"tabs": [tab]}), relay=None)
        registry.entries["operation"] = row
        dest = dict(id="a" * 64, generation="b" * 32, containerId="qa", topic="review", active=True)
        def bind(**changes):
            return registry.bind("operation", "fixture", dict(dest, **changes))

        self.assertRaises(ValueError, bind, containerId="foreign")
        self.assertEqual(bind(), {"bound": True})
        self.assertEqual(bind(), {"bound": True})
        self.assertEqual([e["tipo"] for e in events], ["native_review_available"])
        self.assertRaises(ValueError, bind, generation="c" * 32)
        params = {"name": "upload_file", "arguments": args}
        self.assertEqual(registry.take("another", "tools/call", params), {"state": "unrelated"})
        self.assertRaises(ValueError, registry.take, "fixture", "tools/call", params)
        row["relay"] = SimpleNamespace(dispatch_headers=lambda: {"fixture": "one"})
        self.assertRaises(ValueError, registry.take, "fixture", "tools/call", dict(params, arguments={"tab_id": 2}))
        self.assertEqual(registry.take("fixture", "tools/call", params), {"state": "ready", "headers": {"fixture": "one"}})
        self.assertRaises(ValueError, registry.take, "fixture", "tools/call", params)
        self.assertEqual(bind(active=False), {"bound": False})
        self.assertEqual(ends, ["revoked"])

    def test_decision_matches_live_document_actor_and_deadline(self):
        self.evidence("60 segundos desde la coincidencia", "human_approval_relay.py", 664, 696)
        tree = ast.parse(installed("human_approval_relay.py", "ladybird-private-mcp-gateway"))
        relay, = [n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "ApprovalRelay"]
        validate, = [n for n in relay.body if isinstance(n, ast.FunctionDef) and n.name == "_validate_binding"]
        scope, = [n for n in tree.body if isinstance(n, ast.Assign) and getattr(n.targets[0], "id", None) == "SCOPE"]
        env = {}
        exec(compile(ast.Module([scope, validate], []), "human_approval_relay.py", "exec"), env)
        now = 100_000
        expected = dict(tab_id=1, container_id="qa", origin="https://fixture.invalid", page_url="https://fixture.invalid/",
                        document_namespace_id=2, document_local_id=3, kind="upload_file", operation_scope="page")
        active = SimpleNamespace(expected=expected, expires=now + 300_000, clock_ms=lambda: now,
                                 actor="actor", dispatch_correlation="fixture")
        binding = dict(expected, binding_version=1, remote_eligible=True, dispatch_actor=active.actor,
                       dispatch_correlation=active.dispatch_correlation, request_id="request",
                       browser_generation="browser", expires_at_ms=now + 60_000, answer_id=1)
        def valid(**changes):
            return env["_validate_binding"](active, dict(binding, **changes))

        self.assertTrue(valid())
        self.assertFalse(valid(expires_at_ms=now + 60_001))
        self.assertFalse(valid(expires_at_ms=now))
        self.assertFalse(valid(dispatch_actor="another"))
        self.assertFalse(valid(document_local_id=4))
        active.expires = now + 1000
        self.assertFalse(valid())
        self.assertTrue(valid(expires_at_ms=active.expires))


if __name__ == "__main__":
    unittest.main()
