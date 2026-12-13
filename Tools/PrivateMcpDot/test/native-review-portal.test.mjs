// Execute the real portal script with declared DOM/fetch doubles, no RFB/browser proof.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = JSON.parse(
    execFileSync(
        process.env.PYTHON ?? (process.platform === "win32" ? "python" : "python3"),
        [
            "-I",
            "-B",
            "-c",
            "import json,sys;sys.path.insert(0,sys.argv[1]);import live_form_view as v;print(json.dumps(v.JS))",
            root,
        ],
        { encoding: "utf8" }
    )
);

async function portal({ native, authenticated }) {
    const calls = [];
    let show;
    const shown = new Promise(resolve => {
        show = resolve;
    });
    const submit = { disabled: false };
    const code = {
        value: "",
        focus() {
            show();
        },
    };
    const form = {
        hidden: true,
        querySelector() {
            return submit;
        },
        addEventListener(name, handler) {
            this.handler = handler;
        },
        removeEventListener() {
            this.handler = null;
        },
    };
    const nodes = {
        "#human-login": form,
        "#human-code": code,
        "#human-error": {},
        "#status": {},
        "#finish": {},
        "#screen": {},
        "#attach": {},
        "#files": {},
        "#notice": {},
    };
    const context = {
        document: { querySelector: selector => nodes[selector] },
        location: { hash: "#" + "t".repeat(43), pathname: "/ladybird/linkedin-view/" },
        history: {
            replaceState(_a, _b, path) {
                assert.equal(path, "/ladybird/linkedin-view/");
            },
        },
        fetch: async (path, options) => {
            calls.push([path, options]);
            if (path === "claim-info") return { ok: true, json: async () => ({ human_session_required: native }) };
            if (path === "/ladybird/human-session" && options.method !== "POST")
                return { ok: authenticated, status: authenticated ? 200 : 401 };
            if (path === "/ladybird/human-session") return { status: 204 };
            if (path === "claim") return { ok: true };
            if (path === "access") return { ok: false }; // Stop before transport, tested separately.
            throw new Error("Unexpected request " + path);
        },
    };
    const finished = vm.runInNewContext("(async () => {\n" + source + "\n})()", context);
    return { calls, shown, form, code, finished };
}

test("native review authenticates before consuming the ticket and clears the OTP", { timeout: 3000 }, async () => {
    const view = await portal({ native: true, authenticated: false });
    await view.shown;
    assert.equal(view.form.hidden, false);
    assert.equal(
        view.calls.some(([path]) => path === "claim"),
        false
    );
    view.code.value = "123456";
    await view.form.handler({ preventDefault() {} });
    await view.finished;
    assert.deepEqual(
        view.calls.map(([path]) => path),
        ["claim-info", "/ladybird/human-session", "/ladybird/human-session", "claim", "access"]
    );
    const request = view.calls[2][1];
    assert.deepEqual(JSON.parse(request.body), { otp: "123456" });
    assert.equal(view.code.value, "");
    assert.equal(view.form.hidden, true);
});

test("an existing human session does not request another OTP", async () => {
    const view = await portal({ native: true, authenticated: true });
    await view.finished;
    assert.deepEqual(
        view.calls.map(([path]) => path),
        ["claim-info", "/ladybird/human-session", "claim", "access"]
    );
    assert.equal(view.form.hidden, true);
});

test("ordinary tab review keeps its existing authentication flow", async () => {
    const view = await portal({ native: false, authenticated: false });
    await view.finished;
    assert.deepEqual(
        view.calls.map(([path]) => path),
        ["claim-info", "claim", "access"]
    );
    assert.equal(view.form.hidden, true);
});

async function progressPortal(script = source) {
    const calls = [];
    const timers = new Map();
    let now = 0;
    let timerId = 0;
    let rfb;
    let events;
    const nodes = Object.fromEntries(
        ["#status", "#finish", "#screen", "#attach", "#files", "#notice"].map(key => [key, { addEventListener() {} }])
    );
    class RFB {
        constructor() {
            this.listeners = {};
            rfb = this;
        }
        addEventListener(name, callback) {
            this.listeners[name] = callback;
        }
        disconnect() {
            this.listeners.disconnect();
        }
    }
    class Events {
        constructor() {
            events = this;
        }
        addEventListener(_name, callback) {
            this.receive = callback;
        }
        close() {}
    }
    const context = {
        document: { querySelector: selector => nodes[selector] },
        location: {
            hash: "",
            pathname: "/ladybird/linkedin-view/",
            href: "https://fixture.invalid/ladybird/linkedin-view/",
        },
        history: { replaceState() {} },
        URL,
        fetch: async path => {
            calls.push(path);
            return { ok: true, json: async () => ({}) };
        },
        fakeModule: { default: RFB },
        EventSource: Events,
        performance: { now: () => now },
        setTimeout(callback) {
            timers.set(++timerId, callback);
            return timerId;
        },
        clearTimeout(id) {
            timers.delete(id);
        },
    };
    const injected = script.replace("await import('./client/core/rfb.js')", "fakeModule");
    await vm.runInNewContext("(async () => {\n" + injected + "\n})()", context);
    rfb.listeners.connect();
    await new Promise(resolve => setImmediate(resolve));
    return {
        nodes,
        calls,
        rfb,
        timers,
        update(progress) {
            events.receive({ data: JSON.stringify({ state: "ready", native: true, progress }) });
        },
        tick(ms) {
            now += ms;
            const callbacks = [...timers.values()];
            timers.clear();
            for (const callback of callbacks) callback();
        },
    };
}

test("native progress distinguishes preparation, readable pixels and frame updates", async () => {
    const view = await progressPortal();
    view.update({ stage: "waiting" });
    assert.match(view.nodes["#status"].textContent, /todavía no está abierto/);
    view.update({ stage: "reviewing", remaining_ms: 60000 });
    assert.match(view.nodes["#status"].textContent, /Revisá el diálogo nativo.*60 s/);
    view.tick(1100);
    assert.match(view.nodes["#status"].textContent, /59 s/);
    view.update({ stage: "updating", remaining_ms: 50000 });
    assert.match(view.nodes["#status"].textContent, /Actualizando.*50 s/);
    assert.deepEqual(view.calls, ["access", "connected"]); // Local display, never status polling.
});

test("the local countdown never approves, retries or extends a native decision", async () => {
    const view = await progressPortal();
    view.update({ stage: "reviewing", remaining_ms: 5000 });
    view.tick(5001);
    assert.match(view.nodes["#status"].textContent, /Se agotó el tiempo.*0 s/);
    assert.equal(view.timers.size, 0);
    assert.deepEqual(view.calls, ["access", "connected"]);
    view.rfb.disconnect();
    assert.equal(view.nodes["#status"].textContent, "El visor quedó cerrado.");
    assert.equal(view.timers.size, 0);
});
