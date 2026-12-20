"""Obligaciones de entrega de Hostinger y Pioneros, sin servicios ni cuentas reales."""

import ast
import base64
import hashlib
import json
import math
import os
import re
import sqlite3
import subprocess
import time
import unittest
from functools import cache
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
VPS = "e40cf58bdb1b48a66489eab264e4bd42834ebc66"
PIONEROS = "04e39cddc91a8561c06c5094e38ae14946e94824"
BASE = "Tools/PrivateMcpDot/"
SERVICE = "Deployment/sources/"


@cache
def git_source(repo, revision, path):
    return subprocess.check_output(
        ["git", "-C", str(repo), "show", f"{revision}:{path}"]
    ).decode("utf-8")


@cache
def manifest():
    return json.loads(git_source(ROOT, VPS, BASE + "Deployment/sources.json"))


def deployed(service, name):
    path, expected = manifest()[service][name]
    source = git_source(ROOT, VPS, BASE + path)
    if hashlib.sha256(source.encode("utf-8")).hexdigest() != expected:
        raise ValueError(f"SHA-256 incorrecto para {service}/{name}")
    return source


def external(path):
    repo = os.environ.get("KDD_PIONEROS", ROOT.parent / "pioneros-ia")
    return git_source(repo, PIONEROS, path)


def section(page, heading):
    text = (ROOT / "knowledge/architecture" / f"{page}.md").read_text(encoding="utf-8")
    pattern = rf"^#{{2,3}} {re.escape(heading)}\n(.*?)(?=^#{{1,3}} |\Z)"
    groups = re.findall(pattern, text, flags=re.MULTILINE | re.DOTALL)
    if len(groups) != 1:
        raise AssertionError(f"Se esperaba una sección {heading!r} en {page}.md")
    prose = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", groups[0])
    return prose.replace("\x60", "").replace("**", "")


def table_row(body, name):
    prefix = f"| {name} | "
    rows = [line[len(prefix):].rstrip(" |") for line in body.splitlines() if line.startswith(prefix)]
    if len(rows) != 1:
        raise AssertionError(f"Se esperaba una fila {name!r}")
    return rows[0]


class Delivery(unittest.TestCase):
    def assert_sequence(self, text, *parts):
        """Exige cada operación en su posición relativa dentro de la función."""
        start = 0
        for part in parts:
            pos = text.find(part, start)
            self.assertGreaterEqual(pos, 0, f"Falta en esta posición: {part}")
            start = pos + len(part)

    def assert_claims(self, text, *claims):
        """Comprueba afirmaciones completas en la sección o fila de su caso."""
        for claim in claims:
            self.assertRegex(text, r"(?m)(?:^|[.|] |^\d+\. )" + re.escape(claim) + r"(?=\s|$)")

    def test_manifest_rejects_modified_content(self):
        service = "ladybird-folio-bridge"
        original = deployed(service, "migracion.py")
        with patch(__name__ + ".git_source", return_value=original + "\\n"):
            with self.assertRaisesRegex(ValueError, "SHA-256 incorrecto"):
                deployed(service, "migracion.py")
        self.assert_sequence(original, "def mirror(", "if not 0<n<=262144", "abs(time.time()-int(ts))>300",
                             "hmac.compare_digest", "INSERT OR IGNORE INTO legacy_receipts", "def reconcile(",
                             "path.is_symlink()", "hashlib.sha256(path.read_bytes()).hexdigest()!=sha",
                             "BEGIN IMMEDIATE", "UPDATE events SET done=", "DELETE FROM jobs")
        docs = section("hostinger", "Fuentes efectivas de los servicios")
        self.assert_claims(docs, "Registra un recibo idempotente en legacy_receipts.",
                           "Marca el evento y retira el trabajo en una transacción, conservando el archivo original.")

        start = next(n for n in ast.parse(original).body if isinstance(n, ast.FunctionDef) and n.name == "start")
        waits = []
        calls = []
        subscribed = []
        env = dict(os=SimpleNamespace(getenv=lambda _: "actor"),
                   Path=lambda _: SimpleNamespace(is_file=lambda: bool(subscribed)),
                   time=SimpleNamespace(sleep=waits.append),
                   threading=SimpleNamespace(Thread=lambda target, daemon: SimpleNamespace(start=target)),
                   reconcile=lambda api, actor: calls.append((api, actor)))
        exec(compile(ast.Module([start], []), "migracion.py", "exec"), env)
        env["start"]("folio")
        self.assertEqual(waits, [])
        subscribed.append(True)
        env["start"]("folio")
        self.assertEqual(waits, [0, 60, 180, 360, 900, 1800])
        self.assertEqual(calls, [("folio", "actor")] * 6)
        self.assert_claims(docs, "Las esperas sucesivas son 0, 60, 180, 360, 900 y 1800 segundos.")

    def test_sse_limits(self):
        src = deployed("codex-webhook", "mcp-resource-http.mjs")
        self.assert_sequence(src, "maxSessions = 64", 'req.method === "GET" && entry?.activeGet) return res.sendStatus(409)',
                             "sessions.size + reservations.size >= maxSessions) return res.sendStatus(503)",
                             "!entry.activeGet ||", "++entry.notifications > 128 ||",
                             "entry.response?.writableLength > 256 * 1024", "broker.disconnect();", "return false;")
        count_limit = int(re.search(r"\+\+entry\.notifications > (\d+)", src)[1])
        kib_limit = int(re.search(r"writableLength > (\d+) \* 1024", src)[1])
        for count, size, blocked in [(128, 262144, False), (129, 262144, True), (1, 262145, True)]:
            with self.subTest(count=count, size=size):
                self.assertEqual(count > count_limit or size > kib_limit * 1024, blocked)
        docs = section("dot", "Transportes y filtros")
        self.assert_claims(docs, "El máximo predeterminado es de 64 sesiones, incluidas las reservas de alta.",
                           "Un segundo GET sobre una sesión con GET activo devuelve 409.",
                           "Al emitir una notificación el servidor desconecta si falta el GET activo, si el contador supera 128 o si hay más de 256 KiB pendientes de escritura.",
                           "Con 128 notificaciones y exactamente 256 KiB esas guardas aún permiten el envío.")

    def test_webhook_input_boundaries(self):
        src = deployed("codex-webhook", "mcp-events.ts")
        profiles = deployed("codex-webhook", "dot-whatsapp-profiles.mjs")
        for pattern, candidates in [
            (re.search(r"profilePattern = /(.*?)/;", profiles)[1],
             {"a": True, "": False, "a"*64: True, "a"*65: False, "-a": False, "A": False}),
            (re.search(r"chatId: z.*?regex\(/(.*?)/\)", src, re.S)[1],
             {"chat_"+"a"*36: True, "chat_"+"0"*35: False, "chat_"+"f"*37: False, "chat_"+"G"*36: False}),
            (re.search(r"operationId: z.*?regex\(/(.*?)/\)", src, re.S)[1],
             {"_"*43: True, "-"*42: False, "a"*44: False, "/"*43: False}),
        ]:
            for value, expected in candidates.items():
                with self.subTest(value=value):
                    self.assertEqual(re.fullmatch(pattern, value) is not None, expected)
        for name, limit in [("topic", 64), ("resourceUri", 512)]:
            lower, upper = map(int, re.search(name + r": z\.string\(\)\.min\((\d+)\)\.max\((\d+)\)", src).groups())
            for length, expected in [(0, False), (1, True), (limit, True), (limit+1, False)]:
                self.assertEqual(lower <= length <= upper, expected)
        self.assert_sequence(src, 'Buffer.from(secret.slice(6), "base64")', 'key.toString("base64").replace(/=+$/, "")',
                             "!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)", "key.length < 24", "key.length > 64",
                             '![normalized, key.toString("base64")].includes(secret.slice(6))')
        docs = section("dot", "Alta y renovación en Personal")
        self.assert_claims(docs, "El secreto lleva el prefijo whsec_ seguido de Base64 canónico, con relleno correcto o sin relleno, y debe decodificar de 24 a 64 bytes, ambos inclusive.")
        for field in ("^[a-z0-9][a-z0-9_-]{0,63}$", "36 dígitos hexadecimales minúsculos",
                      "43 caracteres de [A-Za-z0-9_-]", "Una operación exige perfil y excluye chat y self."):
            self.assertIn(field, docs)
        self.assertIn("resourceUri tiene de 1 a 512 caracteres", docs)
        self.assertIn("topic de 1 a 64 caracteres", docs)

    def test_services_and_transports(self):
        docs = section("hostinger", "Fuentes efectivas de los servicios")
        for service, names in {
            "codex-webhook": ("mcp-events.ts", "event-routing.ts"),
            "ladybird-dot-forwarder": ("dot-forwarder.mjs", "personal.mjs", "whatsapp-attachment-events.js"),
            "ladybird-folio-bridge": tuple(manifest()["ladybird-folio-bridge"]),
        }.items():
            row = table_row(docs, service)
            for name in names:
                with self.subTest(service=service, name=name):
                    source_name = name + ".in" if name == "bridge.py" else name
                    self.assertEqual(manifest()[service][name][0], SERVICE + service + "/" + source_name)
                    self.assertIn(source_name, row)

        routes = section("dot", "Transportes y filtros")
        direct = table_row(routes, "MCP resources/subscribe")
        webhook = table_row(routes, "Webhook de recursos nativos")
        self.assert_claims(direct, "El cliente mantiene la sesión MCP y el GET SSE.",
                           "notifications/resources/updated contiene la URI.")
        self.assert_claims(webhook, "El servidor consume el SSE nativo.",
                           "El enrutador coteja URI, contenedor, ID del destinatario y generación del permiso de esa suscripción.")
        http = deployed("codex-webhook", "mcp-resource-http.mjs")
        self.assert_sequence(http, 'current.clientId === entry.client',
                             "!entry.activeGet", 'method: "notifications/resources/updated"', "params: { uri }")
        resource = deployed("codex-webhook", "resource-event-contract.mjs")
        self.assert_sequence(resource, '"ladybird.resource.updated"', '"ladybird.resources"',
                             "value.resourceUri === scope.resource_uri", "value.containerId === scope.container_id",
                             "value.recipient_subscription_id === scope.id", "value.recipient_generation === scope.generation")

    def test_host_startup_boundaries_and_account_scope(self):
        boot = section("hostinger", "Arranque")
        self.assert_claims(boot, "boot.sh bloquea el volumen para impedir dos propietarios simultáneos.",
                           "Estos controles no demuestran una entrega a Dot.")
        self.assert_sequence(git_source(ROOT, VPS, "Tools/Hostinger/boot.sh"),
                             "flock -n 9", "dependencies.sh", "python3 -I -B prepare.py")
        self.assert_sequence(git_source(ROOT, VPS, "Tools/Hostinger/health.sh"),
                             "test -S /run/ladybird-event-delivery.sock", 'test "$status" = 401')
        versions = section("hostinger", "Elegir la revisión correcta")
        self.assertIn("Materializa servicios de Hostinger con estado persistente.", table_row(versions, VPS[:8]))
        recipe = section("hostinger", "Límite con Pioneros")
        self.assert_claims(recipe, "El Compose de Pioneros en 04e39cdd selecciona Ladybird e40cf58b y ejecuta modificaciones externas durante el arranque.")
        self.assert_sequence(external("soporte/docker-compose.yaml"), "revision=" + VPS,
                             'git checkout -q --detach "$$revision"', "/run/album.py; python3 -IB /run/avisos.py")
        account = section("dot", "Cuenta y acciones humanas")
        self.assert_claims(account, "Los eventos de revisión usan operación, destinatario, generación y contenedor.")
        router = deployed("codex-webhook", "event-routing.ts")
        self.assert_sequence(router, "value.operationId === scope.operation_id", "scope.id === value.recipient_subscription_id",
                             "scope.generation === value.recipient_generation", "value.containerId === scope.container_id")
        self.assertIn("Para reproducir el servicio elegí la variante del mapa de fuentes.", section("dot", "Pruebas de referencia"))

    def test_verified_registration_with_source_unavailable(self):
        docs = section("dot", "Alta y renovación en Personal")
        self.assert_claims(docs, "La identidad del destino deriva de titular, cliente, URL del callback, nombre de evento y argumentos del filtro.",
                           "Después del commit se intenta reconciliar el productor.",
                           "En WhatsApp, un error de reconciliación da -32016 source_unavailable con ID.",
                           "El destino permanece registrado.", "Para reintentar el alta conservá cliente, nombre, filtro y URL.")
        registration = deployed("codex-webhook", "mcp-events.ts")
        self.assertIn("[owner, clientId, params.delivery.url, params.name, params.arguments]", registration)
        subscribe = registration[registration.index("const id = subscriptionId(owner, clientId, params);"):]
        self.assert_sequence(subscribe, "await delivery.verify(", "timingSafeEqual(received, expected)",
                             'db.exec("BEGIN IMMEDIATE")', "rememberVerifiedRegistration.run", 'db.exec("COMMIT")',
                             "await onConnectionChanged?.(", "-32016", 'reason: "source_unavailable"', "refreshBefore:")
        forwarder = deployed("ladybird-dot-forwarder", "dot-forwarder.mjs")
        self.assertIn("if (!profile?.directory.listening || !profile.directory.active(scope.chatId))", forwarder)

        self.assert_claims(docs, "Si se reutiliza el secreto actual, se limpian solo las rotaciones vencidas, sin prolongar la ventana anterior.",
                           "En el instante exacto del vencimiento queda solo la firma actual.")
        self.assert_sequence(registration, "secretRotationMs = 5 * 60_000", "if (!previous)", "clearRotation.run(id)",
                             "else if (previous.secret !== secret)", "rotateSecret.run(id, previous.secret, startedAt + secretRotationMs)",
                             "WHERE id=? AND valid_until<=?", "if (!current) throw", "const keys = [current.secret]",
                             "current.previous_secret !== current.secret", "Number(current.valid_until) > signedAt.getTime()",
                             "keys.push(current.previous_secret)", 'sign(messageId, signedAt, body)).join(" ")')
        # Ejecuta el DELETE real que usa el alta con el mismo secreto en el borde de caducidad.
        cleanup = re.search(r'prepare\("(DELETE FROM mcp_subscription_secret_rotation WHERE id=\? AND valid_until<=\?)"\)', registration)[1]
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.execute("CREATE TABLE mcp_subscription_secret_rotation(id PRIMARY KEY, valid_until INTEGER)")
        db.execute("INSERT INTO mcp_subscription_secret_rotation VALUES ('registro', 300000)")
        db.execute(cleanup, ("registro", 299999))
        self.assertEqual(db.execute("SELECT valid_until FROM mcp_subscription_secret_rotation").fetchall(), [(300000,)])
        db.execute(cleanup, ("registro", 300000))
        self.assertEqual(db.execute("SELECT valid_until FROM mcp_subscription_secret_rotation").fetchall(), [])

    def test_renewal_requires_single_matching_destination(self):
        docs = section("dot", "Alta y renovación en Personal")
        self.assert_claims(docs, "renew_whatsapp_self_subscription busca un único receptor verificado y vigente del titular y cliente, en WhatsApp Personal con include_self=1.",
                           "renew_whatsapp_personal_inbox exige include_self=0, el ID de bandeja y vínculo del cliente Dot de la instalación.",
                           "Con cero receptores, dos coincidencias o un destino vencido, la operación falla.")
        src = deployed("codex-webhook", "mcp-events.ts")
        renew = src[src.index("const renewSelf="):src.index('mcp.registerTool("renew_whatsapp_personal_inbox"')]
        self.assert_sequence(renew, "process.env.PIONEROS_DOT_CLIENT", "s.expires_at>?",
                             "inbox?0:1", "inbox?1:0,personalInboxId",
                             "eventCallback(String(r.url))?.origin==='https://connectors.api.openai.com'",
                             'if(rows.length!==1)throw', "subscriptionId(owner,client", "await validateScope(",
                             "await delivery.verify(", "timingSafeEqual(received, expected)", "await onConnectionChanged(",
                             "current[0].generation!==row.generation", "UPDATE demo_subscriptions SET expires_at")
        self.assert_sequence(src, 'registerTool("renew_whatsapp_personal_inbox"', "renewSelf(ctx,true)",
                             'registerTool("renew_whatsapp_self_subscription"', "renewSelf(ctx)")
        routing = deployed("codex-webhook", "event-routing.ts")
        self.assert_sequence(routing, "if(scope.chat_id===personalInboxId||value.chat_id===personalInboxId)",
                             "scope.container_id==='personal'", "value.source==='whatsapp'", "value.chat_id===scope.chat_id",
                             "'subscribed_message','whatsapp_attachment','whatsapp_attachment_unavailable'")

    def test_terminal_internal_ack_and_individual_receipt(self):
        docs = section("dot", "De la cola al receptor")
        self.assert_claims(table_row(docs, "Intermediario"),
                           "Un 2xx interno cierra la fila.",
                           "Un 204 puede resultar de filtro, duplicado, exceso de tamaño, rechazo 413 del callback o intentos agotados.")
        self.assert_claims(table_row(docs, "Callback individual"),
                           "Solo el 2xx del callback para esa suscripción, generación y evento crea el recibo en mcp_event_delivery_receipts.")
        self.assert_claims(table_row(docs, "Turno y resultado"), "Para acreditar un turno hace falta actividad de Dot asociada al evento.")
        src = deployed("codex-webhook", "event-delivery.ts")
        self.assertIn("WHERE subscription_id=? AND generation=? AND event_id=?", src)
        self.assert_sequence(src, "!eventMatchesScope(fresh, event.data.text) || !(await authorized(event, fresh))) return 204",
                             "if (received.get(subscription.id, subscription.generation, event.eventId)) return 204",
                             "if (status >= 200 && status < 300)", "remember.run(subscription.id, subscription.generation, event.eventId,",
                             "else if (status === 413)", 'markTerminal(status, "callback_rejected")', "return 204",
                             'markTerminal(status, "retry_exhausted")', "return 204")
        self.assert_sequence(src, "this.revoke(subscription.id, owner)", "if (single) return status",
                             "return pending ? 503 : suspended ? legacyScopeSuspended : 204")

    def test_closed_id_and_oversized_envelope(self):
        docs = section("dot", "De la cola al receptor")
        self.assert_claims(table_row(docs, "Preparación"), "El sobre completo admite 256 KiB serializados.",
                           "Si los metadatos solos exceden el límite, devuelve vacío y el reenviador rechaza el evento antes de insertarlo.")
        self.assert_claims(table_row(docs, "Retirada o suspensión"), "Al cerrar puede conservarse el ID con payload=NULL.")
        forwarder = deployed("ladybird-dot-forwarder", "dot-forwarder.mjs")
        self.assert_sequence(forwarder, "INSERT OR IGNORE INTO events(id,", "WHERE generation = ? AND payload IS NOT NULL AND suspended_reason IS NULL AND due <= ?",
                             "UPDATE events SET payload=NULL WHERE id=?", "const event = fitEventEnvelope(",
                             "if (!event)", "return false", "schedule.run(", "Math.min(queuedAt + queueRetryWindowMs, eventSubscription.expires)")
        fit = deployed("ladybird-dot-forwarder", "event-envelope.mjs")
        self.assert_sequence(fit, "limit = 256 * 1024", 'typeof payload.texto !== "string") return null',
                             "best = null", "texto: original.slice(0, end), truncated: true",
                             "Buffer.byteLength(JSON.stringify(candidate)) <= limit", "best = candidate", "return best")

    def test_private_bridge_and_classification(self):
        collector = deployed("ladybird-dot-forwarder", "personal.mjs")
        self.assertIn("ptt:'audio',audio:'audio'", collector)
        self.assertIn("document:'document'", collector)
        self.assert_sequence(collector, "if(a.kind==='audio'&&media)", "await send(a);", "if(!a.self)ctx.publish(a)")
        audio = section("archivos", "Recorrido del texto y del audio")
        self.assert_claims(table_row(audio, "OGG recibido como documento"),
                           "Un OGG recibido como document sigue la ruta de documento.",
                           "La extensión y el MIME por sí solos no inician transcripción.")
        self.assertNotIn("siempre produce una transcripción automática", audio.casefold())
        self.assert_claims(table_row(audio, "Clip ya aceptado"),
                           "Si la primera fila contenía solo un marcador, la repetición con clip no reemplaza su contenido.")
        limits = section("archivos", "Límites entre sistemas")
        self.assert_claims(limits, "Este código acredita una integración directa del VPS con el destino configurado para Folio.",
                           "Para acreditar una copia se necesita evidencia del almacenamiento y del enlace registrado.")

        # Se ejecutan las tres funciones Python fijadas contra SQLite en memoria.
        # El módulo entero importaría dependencias de Linux ausentes en Windows.
        source = deployed("ladybird-folio-bridge", "personal.py")
        functions = [node for node in ast.parse(source).body if isinstance(node, ast.FunctionDef)
                     and node.name in {"digest", "init", "accept"}]
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        env = dict(START=1, time=time, json=json, hashlib=hashlib, base64=base64,
                   shutil=SimpleNamespace(disk_usage=lambda _: SimpleNamespace(free=2**30)),
                   bridge=SimpleNamespace(db=lambda: db))
        exec(compile(ast.Module(functions, []), "personal.py", "exec"), env)
        env["init"]()
        item = dict(account="prueba", chat="prueba", ts=2, id="uno", scope="direct", sent=False,
                    author="a", title="t", sender="s", self=False)
        clip = base64.b64encode(b"clip de prueba").decode("ascii")
        for id_, kind, encoded in [("doc", "document", clip), ("audio", "audio", ""),
                                    ("audio", "audio", clip), ("nuevo", "audio", clip)]:
            env["accept"](dict(item, id=id_, kind=kind, clip=encoded))
        self.assertEqual(db.execute("SELECT kind,body,clip FROM personal ORDER BY rowid").fetchall(),
                         [("document", "[document]", None), ("audio", "[audio]", None),
                          ("audio", "", b"clip de prueba")])

    def test_incomplete_audio_failed_transcription_and_remote_verification(self):
        docs = section("archivos", "Recorrido del texto y del audio")
        self.assert_claims(table_row(docs, "Audio con descarga incompleta"),
                           "Un resultado de longitud cero al adquirir aplaza la observación.",
                           "El puente solo admite clips de audio positivos de hasta 32 MiB y exige al menos 1 GiB libre.")
        self.assert_claims(table_row(docs, "Conversión o transcripción fallida"),
                           "Whisper tiene 1800 s y debe devolver texto no vacío.")
        self.assert_claims(table_row(docs, "Transcripción obtenida"),
                           "Solo después marca done y limpia cuerpo y metadatos.")
        observe = deployed("ladybird-dot-forwarder", "personal.mjs")
        self.assert_sequence(observe, "if(len===0)throw Error('audio')", "a.text='[Audio no disponible o fuera de límite]'",
                             "await send(a)", "await call(api+'.delay('")
        bridge = deployed("ladybird-folio-bridge", "personal.py")
        self.assertIn("0<len(clip)<=33554432 or shutil.disk_usage('.').free<1073741824", bridge)
        self.assert_sequence(bridge, "text=bridge.transcribe(path)", "finally:path.unlink(missing_ok=True)",
                             "clip=null,attempts=0,due=0", "bridge.folio('propose_text'", "bridge.folio('read_text'",
                             "!=content:raise ValueError()", "update personal set done=", "min(900,5*2**min(8,attempts))")
        convert = deployed("ladybird-folio-bridge", "bridge.py")
        self.assert_sequence(convert, "timeout=90,check=True", "wav.stat().st_size>1800*32000+256",
                             "timeout=1800", "if not text:raise ValueError()")

    def test_publication_and_read_authorization(self):
        docs = section("archivos", "Adquisición, publicación y lectura del adjunto")
        self.assert_claims(table_row(docs, "Pendiente"), "Si pierde autorización retira el trabajo y el archivo preparado.")
        self.assert_claims(table_row(docs, "Listo"),
                           "Escribe el manifiesto y comprueba cada URL con HEAD, sin seguir redirecciones, tiempo máximo de 5 s y Content-Length igual al tamaño del manifiesto.")
        self.assert_claims(table_row(docs, "Lectura"), "La vigencia del enlace firmado es 600 segundos desde la preparación.",
                           "Un enlace aún dentro de plazo puede devolver 403 tras revocar el acceso.")
        publish = deployed("ladybird-dot-forwarder", "dot-attachment-forwarding.mjs")
        self.assert_sequence(publish, "linkTtlSeconds = 600", "maxBytes = 32 * 1024 * 1024", "sourceHashPresent && metadata.filehash !==",
                             "writePublishedAttachmentManifest(root, manifest)", 'method: "HEAD"', 'redirect: "error"',
                             'Number(published.headers.get("content-length")) !== manifest.files[index].bytes',
                             'status: "ready"', "expires_at: expiry * 1000", "Date.now() - row.received >= 30 * 60_000")
        auth = deployed("codex-webhook", "published-attachment-router.ts")
        self.assert_sequence(auth, "manifest.generation !== generation", "manifest.expiresAt <= Date.now()",
                             "authorizeEventDelivery(event) &&", "delivery.isActive(", "allowed ? 204 : 403")

    def test_recent_candidates_and_historical_receipts(self):
        docs = section("hostinger", "Recuperación de medios y consulta de recibos v4")
        self.assert_claims(table_row(docs, "Candidatos recientes"),
                           "Lee hasta 301 filas y descarta toda fila con la hora de la 301 para evitar incluir un segundo incompleto.")
        self.assert_claims(table_row(docs, "Alcance"), "Entran imágenes del chat propio e imágenes o videos entrantes de grupo.",
                           "La foto saliente a un grupo, el audio y el video individual quedan fuera de este control.")
        self.assert_claims(table_row(docs, "Coincidencia histórica"),
                           "history_hit evita una nueva oferta.", "null significa que dejó de estar pendiente.")
        self.assert_claims(table_row(docs, "Cuándo se coteja"), "Redondea al siguiente múltiplo de 15 s.")
        self.assertIn("conserva el original en recovery_of.", table_row(docs, "Recuperación"))
        receipts = external("soporte/eventos/recibos.mjs")
        self.assert_sequence(receipts, "now-86400000", "ORDER BY observed DESC,note LIMIT 301", "results[300]?.observed",
                             "observed===cutoff", "data.ambito==='propio'&&kind==='image'",
                             "data.ambito==='grupo'&&data.direccion==='entrante'", "rows[0].ts*1000+600000")
        history = receipts[receipts.index("const keys=new Set"):receipts.index("return {version:4,found:")]
        self.assertNotIn("LIMIT 301", history)
        self.assert_sequence(history, "sha.slice(0,32)", "SELECT record FROM folio_context WHERE project=?",
                             "json_each(?)", "verified.add(String(data.tipo).split('/')[0]+':'+sha)")
        patch = external("soporte/avisos.py")
        self.assert_claims(docs, "El primer control se programa para 55 segundos después del arranque del publicador.",
                           "Si falta la selección activa o el modelo sigue sin coincidir, cada clave admite tres reprogramaciones tras 45, 120 y 600 segundos, sujetas al mismo redondeo.",
                           "Al agotar esas tres, esa clave deja de programar controles por sí sola.")
        self.assert_sequence(patch, "arm(Date.now()+55000)", "const step=unresolved.get(k)||0",
                             "if(step<3){unresolved.set(k,step+1);arm(Date.now()+[45000,120000,600000][step])",
                             "arm(data.next+3000)", "if(!active){retryMissing(v.key);continue}", "unresolved.delete(k)",
                             "for(const key of missing)retryMissing(key)", "receiptsFailures=0",
                             "if(receiptsFailures<3)arm(Date.now()+[30000,120000,600000][receiptsFailures++])")
        self.assert_sequence(patch, "Math.ceil(Math.max(at,Date.now()+1000)/15000)*15000",
                             "if(result.found[i]===true){metric('history_hit');continue}",
                             "if(result.found[i]===null){metric('no_longer_due');continue}",
                             "if(permitted(e.timestamp)&&authorized(e))offer(e,true)", "arm(Date.now()+660000)",
                             "for(let attempt=1;attempt<=3;attempt++)", "recovery_of:id")

    def test_delivery_retry_clocks(self):
        docs = section("dot", "De la cola al receptor")
        self.assert_claims(table_row(docs, "Retirada o suspensión"),
                           "Ante fallos reintentables en los intentos 1 a 4, espera 5, 15, 60 y 180 segundos respectivamente.")
        forward = deployed("ladybird-dot-forwarder", "dot-forwarder.mjs")
        reserve = deployed("ladybird-dot-forwarder", "event-queue-suspension.mjs")
        limit = int(re.search(r"queueDeliveryAttemptLimit = (\d+)", reserve)[1])
        self.assert_sequence(reserve, "UPDATE events SET attempts=attempts+1", "RETURNING attempts")
        self.assert_sequence(forward, "queueSuspension.expireDue(", "queueSuspension.reserveAttempt(row.id)",
                             "const waits = ", "if (attempt >= queueDeliveryAttemptLimit)",
                             'queueSuspension.retire(row.id, "retry_exhausted")', "continue;",
                             "waits[Math.min(attempt - 1, waits.length - 1)]")
        configured = re.search(r"const waits = \[([^\]]+)\]", forward)[1]
        waits = [math.prod(int(factor) for factor in term.split("*")) for term in configured.split(",")]
        self.assertEqual(waits, [5000, 15000, 60000, 180000, 600000])
        self.assertEqual([waits[n-1] if n < limit else None for n in range(1, 6)],
                         [5000, 15000, 60000, 180000, None])
        bridge = deployed("ladybird-folio-bridge", "personal.py")
        formula = next(n for n in ast.walk(ast.parse(bridge)) if isinstance(n, ast.Call)
                       and ast.unparse(n).startswith("min(900,"))
        expr = compile(ast.Expression(formula), "personal.py", "eval")
        self.assertEqual([eval(expr, {"__builtins__": {}, "min": min}, {"attempts": n}) for n in range(10)],
                         [5, 10, 20, 40, 80, 160, 320, 640, 900, 900])
        self.assertIn("5, 10, 20, 40, 80, 160, 320, 640 y luego 900", section("archivos", "Recorrido del texto y del audio"))

    def test_attachment_offer_parts_and_enqueue(self):
        docs = section("archivos", "Adquisición, publicación y lectura del adjunto")
        self.assert_claims(table_row(docs, "Pendiente"),
                           "Si ya hay un resultado listo o no disponible y falla su encolado, vuelve a intentar a los 4 segundos.")
        self.assertIn("de 4, 12, 30 y luego 60 segundos", table_row(docs, "Pendiente"))
        self.assertIn("messageId textual de 1 a 256 unidades UTF-16", docs)
        self.assert_claims(table_row(docs, "Listo"),
                           "Una parte corta, una codificación no canónica o una huella distinta impiden declarar listo el archivo.")
        src = deployed("ladybird-dot-forwarder", "dot-attachment-forwarding.mjs")
        self.assert_sequence(src, 'typeof event.messageId !== "string"', "!event.messageId", "event.messageId.length > 256",
                             "return;", "put.run(")
        limit = int(re.search(r"event.messageId.length > (\d+)", src)[1])
        for candidate, expected in [("", False), ("x"*256, True), ("x"*257, False), ("\U0001f331"*128, True), ("\U0001f331"*129, False)]:
            self.assertEqual(0 < len(candidate.encode("utf-16-le"))//2 <= limit, expected)
        self.assert_sequence(src, "partBytes = 196608", "!/^[A-Za-z0-9+/]{43}=$/.test(metadata.filehash)",
                             "!/^[A-Za-z0-9+/]+={0,2}$/.test(part)", 'Buffer.from(part, "base64")',
                             "binary.length !== Math.min(partBytes, metadata.size - offset)",
                             'binary.toString("base64") !== part', "digest.update(binary)",
                             'metadata.filehash !== sha.toString("base64")')
        for part, size, expected in [("YQ==", 1, True), ("YR==", 1, False), ("YQ==", 2, False)]:
            raw = base64.b64decode(part, validate=True)
            self.assertEqual(len(raw) == size and base64.b64encode(raw).decode() == part, expected)
        self.assert_sequence(src, 'if (file?.status === "ready")', "await retire(file);", "retry.run(Date.now() + 4000",
                             'file?.status === "too_large" || Date.now() - row.received >= 30 * 60_000',
                             "else retry.run(Date.now() + 4000", "const waits = [4_000, 12_000, 30_000, 60_000]",
                             "waits[Math.min(row.attempts, waits.length - 1)]")

    def test_resource_exact_keys(self):
        docs = section("dot", "Transportes y filtros")
        self.assertIn("Una séptima clave invalida la entrega.", table_row(docs, "Webhook de recursos nativos"))
        self.assertIn("additionalProperties: false", section("dot", "Alta y renovación en Personal"))
        registration = deployed("codex-webhook", "mcp-events.ts")
        self.assert_sequence(registration, "const filter = z.strictObject({", "const resourceFilter = z.strictObject({")
        src = deployed("codex-webhook", "resource-event-contract.mjs")
        self.assertIn('Object.keys(value).every(key => ["topic", "containerId", "resourceUri"].includes(key))', src)
        self.assert_sequence(src, "Object.keys(value).length === 6", "Object.keys(value).every(key =>", "].includes(key)")
        allowed = set(re.findall(r'"(\w+)"', src.split("Object.keys(value).length === 6")[1].split("].includes(key)")[0]))
        exact = {"source", "tipo", "containerId", "resourceUri", "recipient_subscription_id", "recipient_generation"}
        self.assertEqual(allowed, exact)
        for keys, expected in [(exact, True), (exact | {"extra"}, False), (exact - {"tipo"}, False)]:
            self.assertEqual(len(keys) == 6 and keys <= allowed, expected)
