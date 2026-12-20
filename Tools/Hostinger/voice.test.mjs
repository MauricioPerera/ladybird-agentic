// Run through test_voice.py so the imports are resolved from the deployment manifest.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { audioDocument, folioContext } from "./audio-document.mjs";
import { install } from "./personal.mjs";

const hash = input => createHash("sha256").update(input).digest("hex");
const chat = "test@lid";
const key = Symbol.for("ladybird.folio.personal.v1");
const bytes = Buffer.from("fixture for media transport");
function observe(props, authorized=true) {
    const m = {
        type: "document", t: 3, ack: 1, id: {remote: chat, id: "A", fromMe: true},
        mimetype: "audio/ogg", filename: "note.ogg", size: bytes.length,
        filehash: createHash("sha256").update(bytes).digest("base64"),
        mediaData: {mediaBlob: new Blob([bytes])},
        ...props,
    };
    const collections = {
        Msg: {getModelsArray: () => [m], on() {}, off() {}},
        Chat: {get: () => ({contact: {isMe: true}})},
    };
    globalThis.window = {require(name) {
        if (name === "WAWebCollections") return collections;
        if (name === "WAWebUserPrefsMeUser") return {getMaybeMePnUser: () => chat};
        throw Error("absent");
    }};
    globalThis[key]?.stop();
    return install(2, authorized, audioDocument);
}

test("MIME takes precedence over a misleading extension", () => {
    for (const type of ["audio/ogg; codecs=opus", " audio/MP4 ", "application/ogg", "audio/x-wav"]) {
        assert.equal(audioDocument(type, "file.bin"), true);
    }
    for (const name of ["a.OPUS","a.m4a", "a.wav", "test.ogg"]) {
        assert.equal(audioDocument("application/octet-stream", name), true);
        assert.equal(audioDocument("application/pdf", name), false);
    }
    assert.equal(audioDocument("", "a.ogg.exe"), false);
    assert.equal(audioDocument("video/mp4", "a.mp4"), false);
});

test("audio in a document uses the same path as audio and ptt, while PDF stays a document", async () => {
    for (const type of ["document", "ptt", "audio"]) {
        const {a,token}=observe({type});
        assert.equal(a.kind, "audio");
        assert.equal(a.self, true);
        assert.equal(await globalThis[key].begin(token), bytes.length);
        assert.equal(await globalThis[key].part(token,0), bytes.toString("base64"));
    }
    const {a,token}=observe({filename:"file.pdf",mimetype:"application/pdf"});
    assert.equal(a.kind, "document");
    assert.equal(await globalThis[key].begin(token),-1);
});

test("observer honours media consent, integrity, date, acknowledgement, size and privacy",async () => {
    for (const values of [{isViewOnce:true},{isViewOnceV2:true},{isViewOnceV2Extension:true},
                         {isEphemeral:true},{ephemeralDuration:10},{ack:0},{t:1}]) {
        assert.equal(observe(values).waiting,0);
    }
    const denied=observe({},false);
    assert.equal(await globalThis[key].begin(denied.token),-1);
    const large=observe({size:33554433});
    assert.equal(await globalThis[key].begin(large.token),-1);
    const tampered=observe({filehash:"incorrect"});
    assert.equal(await globalThis[key].begin(tampered.token),0);
});

test("the private origin is per message, stable on retry, and reveals no chat ID", () => {
    const event={kind:"document",contextRemote:chat,contextId:"A"};
    const file={mime:"audio/ogg",nombre:"note.ogg"};
    const first=folioContext(event,file);
    assert.deepEqual(first,{folio_chat:hash(chat).slice(0,16),
        folio_origin:"wa-"+hash(chat+"|A").slice(0,32),folio_type:"audio"});
    assert.deepEqual(folioContext(event,file),first);
    const second=folioContext({...event,contextId:"B"},file);
    assert.equal(second.folio_chat,first.folio_chat);
    assert.notEqual(second.folio_origin,first.folio_origin);
    assert.deepEqual(folioContext({},file),{});
    assert.equal(folioContext(event,{mime:"application/pdf"}).folio_type,"document");
});
