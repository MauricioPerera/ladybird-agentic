"""Read the actual selected variants. Run their decision logic with local fixtures.

Network, clocks at the boundaries, storage and credentials are not under test.
No server or browser is started. A callback below is just a test double.
"""
import ast
import base64
import datetime as dt
from functools import lru_cache
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import struct
import subprocess
from types import SimpleNamespace
import unittest


REV = "e40cf58bdb1b48a66489eab264e4bd42834ebc66"
REF = "d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb"
ROOT = "Tools/PrivateMcpDot/"
FW = "ladybird-dot-forwarder"
HOOK = "codex-webhook"


@lru_cache(None)
def source(name, ref=REV):
    return subprocess.check_output(["git", "show", ref + ":" + ROOT + name]).decode("utf8")


def installed(name, service=FW):
    path, digest = json.loads(source("Deployment/sources.json"))[service][name]
    text = source(path)
    if hashlib.sha256(text.encode("utf8")).hexdigest() != digest:
        raise AssertionError(path)
    return text


def between(text, start, end):
    if text.count(start) != 1:
        raise AssertionError(f"Expected one start marker {start}")
    pos = text.index(start)
    return text[pos:text.index(end, pos + len(start))]


def function(text, start, indent=""):
    return between(text, start, "\n" + indent + "}") + "\n" + indent + "}"


def line(text, prefix):
    match, = (row for row in text.splitlines() if row.startswith(prefix))
    return match


def node(*parts):
    program = "\n".join(('import assert from "node:assert/strict";', *parts, 'console.log("done");'))
    run = subprocess.run(["node", "--input-type=module-typescript", "-"], input=program, timeout=18,
                         env={k: v for k, v in os.environ.items()
                              if k in ("PATH", "SYSTEMROOT", "SystemRoot", "WINDIR", "TMP", "TEMP")},
                         capture_output=True, encoding="utf8")
    if run.returncode or run.stdout.strip() != "done":
        raise AssertionError(run.stderr or run.stdout)


def observer_fixture():
    return """
        import { EventEmitter } from "node:events";
        const self="own@c.us", other="example@g.us", id=c=>"chat_"+c.repeat(36);
        const selected={remote:other,kind:"group",id:id("a"),since:1000000};
        const inbox={remote:"@personal-inbox",id:id("b"),since:1000000};
        const mine={remote:self,id:id("c"),since:1000000};
        const model=(remote=other,fromMe=true,ack=1,type="image")=>({
            id:{remote,fromMe,id:"stanza",_serialized:"model"},type,ack,t:1000,body:"sample"
        });
        const Msg=new EventEmitter();
        Msg.getModelsArray=()=>[];
    """


class Routes(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fwd = installed("dot-forwarder.mjs")
        cls.personal = installed("personal.mjs")
        cls.doc = Path("knowledge/architecture/whatsapp.md").read_text(encoding="utf8")
        cls.context = "\n".join([
            installed("selected-chat-event.mjs"),
            line(cls.fwd, "const sha256 ="),
            line(cls.fwd, "const attachmentKinds ="),
            function(cls.fwd, "function queueWatched("),
            function(cls.fwd, "function queueVerifiedSelf("),
            function(cls.fwd, "function documentPermission("),
            function(cls.fwd, "function eventPermission("),
            observer_fixture(),
            """
            process.env.LADYBIRD_PERMISSIONS_FILE="fixture";
            const policy={mode:"limited",documents:true,events:true,events_since:1000};
            const profilePermission=()=>policy, readPermissions=()=>policy, effectivePermission=p=>p;
            let enabled=true, legacy, target=true;
            const directory={
                active:id=>enabled && [mine,selected].find(w=>w.id===id), selfChat:()=>mine,
                inbox:()=>enabled && inbox, personalChatId:remote=>"key/"+remote
            };
            const profile={directory,containerId:"personal",attachments:true};
            const db={prepare:()=>({get:id=>id===legacy})};
            const queued=[];
            const enqueue=(...args)=>!!queued.push(args);
            """,
        ])

    def test_selected_identity_and_cutoffs(self):
        self.assertEqual(installed("selected-chat-event.mjs"), source("selected-chat-event.mjs", REF))
        self.assertIn('Msg.on("add", collect)', source("whatsapp-self-signal.js", REF))
        node(self.context, installed("whatsapp-selected-chats.js"), """
            const at={messageId:"model",stanzaId:"stanza",watchId:selected.id,timestamp:1000,
                      observed:1000000,text:"sample",messageType:"chat",fromMe:true};
            const make=patch=>selectedChatEvent(directory,"personal",{...at,...patch});
            assert.equal(make({observed:999999}),null);
            assert.equal(make({timestamp:999}),null);
            assert.equal(make({watchId:"unknown"}),null);
            assert.equal(make({text:"x".repeat(65537)}),null);
            const event=make({});
            assert.equal(event.id,"wa_"+sha256(JSON.stringify(["ladybird-selected-chat",selected.id,"model"])));
            assert.equal(event.envelope.tipo,"subscribed_message");
            assert.equal(event.envelope.from_me,true);
            assert.equal(event.envelope.chat_id,selected.id);
            const signal={verified:"signal_v3",id:"stanza",timestamp:1000,text:"sample"};
            queueVerifiedSelf(profile,signal);
            const expected="wa_"+sha256(JSON.stringify(["ladybird-personal-self-chat","stanza"]));
            assert.equal(queued[0][0],expected);
            assert.notEqual(event.id,expected);
            assert.equal(observeSelectedChats(Msg),true);
            const obs=globalThis[Symbol.for("ladybird.whatsapp.selected-chats.observer.v3")];
            obs.update([mine],[self]);
            const m=model(self,true,0,"chat");
            Msg.emit("add",m);
            assert.deepEqual(obs.read(),[]);
            m.ack=1; Msg.emit("change:ack",m);
            queueWatched(profile,obs.read()[0]);
            assert.equal(queued[1][0],expected);
            assert.equal(queued[1][3],mine.id);
            obs.stop();
            legacy=expected;
            queueVerifiedSelf(profile,{...signal,legacyId:"stanza"});
            assert.equal(queueVerifiedSelf(profile,{...signal,verified:"unknown"}),false);
            enabled=false;
            assert.equal(make({}),null);
            queueVerifiedSelf(profile,signal);
            queueWatched(profile,at);
            assert.equal(queued.length,2);
        """)

    def test_selected_filters_and_text_limits(self):
        node(observer_fixture(), installed("whatsapp-selected-chats.js"), """
            const inspect=(item,automatic=false)=>{
                observeSelectedChats(Msg);
                const obs=globalThis[Symbol.for("ladybird.whatsapp.selected-chats.observer.v3")];
                obs.update([selected,mine],[self],automatic);
                Msg.emit("add",item);
                const data=obs.read();
                obs.stop();
                return data;
            };
            const m=model(other,false,1,"chat");
            for (const type of ["gp2","protocol","revoked","notification","notification_template",
                                "e2e_notification","call_log","ciphertext"]){
                assert.deepEqual(inspect({...m,type}),[]);
            }
            for (const patch of [{body:"",caption:"ignored"},{isViewOnce:true},{isViewOnceV2:true},
                                 {isEphemeral:true},{ephemeralDuration:1},{t:1.5},{id:{...m.id,fromMe:null}}]){
                assert.deepEqual(inspect({...m,...patch}),[]);
            }
            assert.equal(inspect({...m,body:null,caption:"fallback"})[0].text,"fallback");
            const [row]=inspect({...m,body:"a".repeat(65537),filename:"b".repeat(241),notifyName:"c".repeat(141)});
            assert.deepEqual([row.text.length,row.truncated,row.filename.length,row.sender.length],[65536,true,240,140]);
            assert.equal(inspect({...m,body:"x".repeat(65536)})[0].truncated,false);
            for (const metadata of [{mimetype:"application/pdf"},{filename:"document.PdF"}]){
                const pdf={...model(self,true,1,"document"),...metadata};
                assert.deepEqual(inspect(pdf,true),[]);
                assert.equal(inspect(pdf).length,1);
                assert.equal(inspect({...pdf,id:m.id},true).length,1);
            }
        """)
        self.assertIn('Boolean(selfPdfNotBefore) && !(containerId==="personal" && profiles.get(containerId)?.attachments) && documentPermission(containerId)', self.fwd)
        for claim in ("Un `chat` sin texto se descarta.", "65 536 unidades UTF-16 de texto",
                      "Una observación `ciphertext` queda pendiente.", "este filtro usa una bandera."):
            self.assertIn(claim.casefold(), self.doc.casefold())

    def test_attachment_selection_and_ack(self):
        node(self.context, installed("whatsapp-attachment-events.js"), """
            const read=(watches,m,cutover=0)=>{
                const obs=observeWhatsAppAttachments(Msg,new Set([self]));
                obs.update(watches,0,cutover);
                Msg.emit("add",m);
                const results=obs.read(); obs.stop(); return results;
            };
            const image={watchId:selected.id,messageId:"model",messageType:"image",text:"",
                         timestamp:1000,observed:1000000,fromMe:true};
            queueWatched(profile,image);
            assert.equal(queued.length,0);
            assert.deepEqual(read([selected],model()),[]);
            assert.equal(read([selected],model(other,false))[0].watchId,selected.id);
            for(const watches of [[selected,inbox],[inbox,selected],[inbox]]){
                const [row]=read(watches,model());
                assert.equal(row.watchId,inbox.id);
                assert.equal(row.scope,"group"); assert.equal(row.sent,true);
                assert.equal(read(watches,model(other,false))[0].watchId,inbox.id);
                assert.deepEqual(read(watches,model(other,true,0)),[]);
                assert.deepEqual(read(watches,model(other,null)),[]);
            }
            assert.equal(read([inbox],model("direct@c.us",false))[0].scope,"direct");
            assert.deepEqual(read([],model()),[]);
            for(const patch of [{t:999},{isEphemeral:true},{isViewOnce:true},{isViewOnceV2Extension:true}]){
                assert.deepEqual(read([inbox],{...model(),...patch}),[]);
            }
            assert.equal(read([mine,inbox],model(self))[0].watchId,mine.id);
            assert.deepEqual(read([mine],model(self,true,0)),[]);
            const pdf={...model(self,true,1,"document"),filename:"a.pdf"};
            assert.equal(read([mine],pdf,1001).length,1);
            assert.deepEqual(read([mine],pdf,1000),[]);
            policy.documents=false; queueWatched(profile,image);
            profile.attachments=false; policy.documents=true; queueWatched(profile,image);
            assert.equal(queued.length,2);
        """)

    def test_bridge_order_and_permission_boundary(self):
        # Run the actual loop body and publisher with in-memory socket and page adapters.
        publish = between(self.fwd, "publish:a=>{", ",permission:()=>profilePermission")
        guard = between(self.fwd, "valid:timestamp=>", "});")
        block = between(self.personal, "const {a,token}=item;", "item=await call(api+'.peek()')")
        self.assertIn("if(res.statusCode===204)resolve();else reject(Error('queue'))", self.personal)
        node(self.context, """
            const tabId=1,browser={allowed:new Set(["personal"])},stopEvents=new AbortController();
            Object.assign(profile,{tabReady:true,tabId});
            const permission=()=>policy,rule=policy,readFileSync=()=>900,media=true;
            const api="page", trace=[];
            const base={kind:"text",chat:other,id:"mid",scope:"group",sent:false,self:false,ts:1000,
                        title:"group",sender:"sender",text:"example"};
            const publisher={""", publish, ",", guard, """};
            const {valid}=publisher;
            const ctx={publish:a=>{trace.push("publish"); publisher.publish(a)}};
            const call=async expr=>{ trace.push(expr.split(".")[1].split("(")[0]); return -1; };
            async function collect(patch={},accepted=true){
                queued.length=0; trace.length=0;
                const item={a:{...base,...patch},token:"msg"};
                const send=async a=>{trace.push("send"); if(!accepted)throw Error("queue")};
        """, line(self.personal, "        const start="), block, """
                return trace.join("/");
            }
            assert.equal(await collect({},false),"send/delay");
            assert.equal(await collect({self:true}),"send/ack");
            assert.equal(queued.length,0);
            assert.equal(await collect({ts:899}),"delay");
            // events_since is seconds. Collection scales a.ts; publication does not.
            inbox.since=900000;
            assert.equal(await collect({ts:999}),"send/publish/ack");
            assert.equal(queued.length,0);
            for(const ts of [1000,1001]){
                assert.equal(await collect({ts}),"send/publish/ack");
                const [[id,when,e,watch]]=queued;
                assert.equal(when,ts);
                assert.equal(id,"wa_"+sha256(JSON.stringify(["personal-inbox","key/"+other,"mid"])));
                assert.deepEqual([watch,e.chat_id,e.conversation_id,e.from_me],
                                 [inbox.id,inbox.id,"key/"+other,false]);
            }
            for(const patch of [{kind:"image"},{kind:"audio"}]){
                assert.equal(await collect(patch),patch.kind==="audio" ? "begin/send/publish/ack" : "send/publish/ack");
                assert.equal(queued.length,0);
            }
            inbox.since=1000001;
            assert.equal(await collect(),"send/publish/ack");
            assert.equal(queued.length,0);
            inbox.since=900000; enabled=false;
            assert.equal(await collect(),"send/publish/ack");
            assert.equal(queued.length,0);
            enabled=true; target=false;
            assert.equal(await collect(),"send/publish/ack");
            assert.equal(queued.length,0);
            policy.events=false;
            assert.equal(await collect(),"delay");
            assert.equal(queued.length,0);
        """)

    def test_inbox_models(self):
        node(observer_fixture(), function(self.personal, "export function install("), """
            const me={getMaybeMeUser:()=>self};
            globalThis.window={require:name=>name==="WAWebCollections"?{Msg}:me};
            console.debug=()=>{};
            const k=Symbol.for("ladybird.folio.personal.v1");
            function read(m){
                Msg.getModelsArray=()=>[m];
                const record=install(1000,true);
                globalThis[k].stop();
                return record.a;
            }
            for(const [raw,kind] of [["ptt","audio"],["audio","audio"],["document","document"],["chat","text"]]){
                const row=read({...model(other,true,1,raw),filename:"sample.ogg"});
                assert.deepEqual([row.kind,row.scope,row.sent,row.self],[kind,"group",true,false]);
            }
            assert.equal(read(model(self)).self,true);
            for (const suffix of ["c.us","s.whatsapp.net","lid","g.us"]) {
                const found=read(model("peer@"+suffix,false,0,"chat"));
                assert.equal(found.scope,suffix==="g.us"?"group":"direct");
            }
            assert.equal(read(model("peer@unknown",false)),undefined);
            assert.equal(read({...model(),chat:{contact:{isMe:true}}}).self,true);
            assert.equal(read({...model(),chat:{contact:{id:self}}}).self,true);
            me.getMaybeMeLidUser=()=>"lid@lid";
            me.getMaybeMePnUser=()=>"pn@s.whatsapp.net";
            assert.equal(read(model()).account,"pn@s.whatsapp.net");
            for(const address of ["lid@lid",self,"pn@s.whatsapp.net"]) assert.equal(read(model(address)).self,true);
            delete me.getMaybeMePnUser; assert.equal(read(model()).account,self);
            delete me.getMaybeMeUser; assert.equal(read(model()).account,"lid@lid");
            delete me.getMaybeMeLidUser; assert.equal(install(1000,true),null);
            me.getMaybeMeUser=()=>self;
            assert.equal(read(model(other,null)),undefined);
            assert.equal(read(model(other,true,0)),undefined);
            const group=(isReadOnly,isNotParticipant)=>({...model(),chat:{
                isGroup:true,groupMetadata:{isReadOnly},isNotParticipant}});
            assert.equal(read(group(true,true)),undefined);
            assert.equal(read(group(false,true)).scope,"group");
            assert.equal(read(group(true,false)).scope,"group");
            assert.equal(read({...model(),chat:{ephemeralDuration:10}}),undefined);
            for(const patch of [{t:999},{type:"protocol"},{isViewOnce:true},{isEphemeral:true}]){
                assert.equal(read({...model(),...patch}),undefined);
            }
        """)

    def test_attachment_job_admission(self):
        media = installed("dot-attachment-forwarding.mjs")
        node('import { createHash } from "node:crypto";',
             line(media, "const kinds ="), between(media, "function permitted(timestamp)", "async function acquire("),
             """
            const watch={id:"chat_"+"a".repeat(36),since:1000000};
            const directory={active:id=>id===watch.id && watch,selfChat:()=>null};
            const grant={mode:"limited",events:true,documents:true,events_since:1000};
            const currentPermission=()=>grant;
            const owner="local",containerId="personal",subscriptionStart=1000000,scope=[];
            const jobs=[], put={run:(...args)=>jobs.push(args)},encrypt=x=>x;
            const wasScheduled=id=>jobs.some(row=>row[0]===id);
            const legacyWasScheduled=e=>e.messageId==="legacy";
            const event={messageId:"x".repeat(256),kind:"image",timestamp:1000,watchId:watch.id};
            for(const patch of [{messageId:""},{messageId:2},{messageId:"x".repeat(257)},
                                {messageId:"😀".repeat(129)}, {kind:"chat"},{timestamp:999},{timestamp:1000.5},
                                {watchId:"missing"},{self:true}]) {
                assert.equal(offer({...event,...patch}),undefined);
            }
            grant.documents=false; assert.equal(offer(event),undefined); grant.documents=true;
            grant.events=false; assert.equal(offer(event),undefined); grant.events=true;
            assert.equal(offer({...event,messageId:"legacy"}),"legacy"); assert.equal(jobs.length,0);
            assert.equal(offer(event),event.messageId); assert.equal(offer(event),event.messageId);
            assert.equal(jobs.length,1);
            const input=JSON.stringify(["ladybird-attachment",owner,containerId,watch.id,event.messageId]);
            assert.equal(jobs[0][0],"wa_file_"+createHash("sha256").update(input).digest("hex"));
        """)
        self.assertIn("de 1 a 256 unidades UTF-16", self.doc)
        self.assertIn("devuelve el ID de mensaje sin crear otro trabajo.", self.doc)

    def test_recipient_and_receipts(self):
        delivery = installed("event-delivery.ts", HOOK)
        routing = installed("event-routing.ts", HOOK)
        self.assertNotEqual(routing, installed("event-routing.ts", FW))
        self.assertIn("PRIMARY KEY(subscription_id, generation, event_id)", routing)
        self.assertIn("esto no confirma un turno del cliente", self.fwd)
        node(installed("event-envelope.mjs"),
             function(installed("legacy-event-scopes.ts", HOOK), "export function isUnprovenLegacyScope("),
             line(installed("native-review-dispatch.mjs", HOOK), "export const nativeReviewEventKinds ="),
             line(installed("mcp-events.ts", HOOK), "export const maxEventBytes ="),
             line(delivery, "export const maxDeliveryAttempts ="),
             function(routing, "export function eventMatchesScope("),
             function(delivery, "async function sendOnce(", "    "), """
            const personalInboxId="inbox", msg={source:"whatsapp",tipo:"subscribed_message",
                chat_id:"inbox",containerId:"personal"};
            const dest={id:"sub",generation:"v1",chat_id:"inbox",container_id:"personal",client_id:"client"};
            const matches=(scope,patch={})=>eventMatchesScope({...dest,...scope},JSON.stringify({...msg,...patch}));
            for(const tipo of ["subscribed_message","whatsapp_attachment","whatsapp_attachment_unavailable"])
                assert.equal(matches({},{tipo}),true);
            for(const scope of [{chat_id:null},{chat_id:"self"},{client_id:"legacy"},
                                {container_id:"other"},{operation_id:"op"},{resource_uri:"uri"}])
                assert.equal(matches(scope),false);
            assert.equal(matches({},{tipo:"group_joined"}),false);
            assert.equal(matches({},{source:"other"}),false);
            const pendingSends=new Map(),inFlight=new Map(),attemptState={get:()=>null};
            const active={get:()=>dest}, eventCallback=()=>"fixture", authorized=async()=>true;
            const reserveAttempt={get:()=>({attempts:1})},saved=[],closed=[];
            const received={get:(...key)=>saved.includes(JSON.stringify(key))};
            const remember={run:(...args)=>saved.push(JSON.stringify(args.slice(0,3)))};
            const terminal={run:(...args)=>closed.push(args[4])};
            let callback=202,sends=0;
            const send=async()=>{sends++; return {status:callback}};
            const deliver=(eventId,body="body",patch={})=>sendOnce(dest,"owner",{eventId,
                data:{topic:"test",text:JSON.stringify({...msg,...patch})}},body);
            assert.equal(await deliver("foreign","body",{chat_id:"other"}),204);
            assert.equal(await deliver("large","x".repeat(maxEventBytes+1)),204);
            assert.deepEqual([sends,saved.length,closed],[0,0,["payload_too_large"]]);
            callback=413;
            assert.equal(await deliver("rejected"),204);
            assert.equal(closed[1],"callback_rejected");
            assert.equal(saved.length,0);
            callback=503;
            assert.equal(await deliver("retry"),503); assert.equal(saved.length,0);
            callback=202;
            assert.equal(await deliver("ok"),202);
            assert.equal(await deliver("ok"),204);
            assert.equal(sends,3);
            dest.generation="v2"; assert.equal(await deliver("ok"),202);
            dest.id="second"; assert.equal(await deliver("ok"),202);
            assert.deepEqual(saved.map(x=>JSON.parse(x)),[
                ["sub","v1","ok"],["sub","v2","ok"],["second","v2","ok"]]);
            const envelope=payload=>({data:{text:JSON.stringify(payload)}});
            const large="x".repeat(maxEventBytes+1);
            assert.equal(fitEventEnvelope(envelope({...msg,filename:large,texto:""})),null);
            const reduced=fitEventEnvelope(envelope({...msg,texto:large}));
            assert.equal(JSON.parse(reduced.data.text).truncated,true);
            assert.ok(Buffer.byteLength(JSON.stringify(reduced))<=maxEventBytes);
        """)


    def test_observer_capacity_and_snapshots(self):
        node(observer_fixture(), installed("whatsapp-selected-chats.js"),
             installed("whatsapp-attachment-events.js"), """
            let scans=0;
            Msg.getModelsArray=()=>{ scans++; return [] };
            const message=(n,type="chat")=>{
                const m=model(other,false,1,type);
                m.id._serialized="m"+n; m.id.id="s"+n;
                return m;
            };
            observeSelectedChats(Msg);
            const text=globalThis[Symbol.for("ladybird.whatsapp.selected-chats.observer.v3")];
            text.update([]); assert.equal(scans,0);
            text.update([selected]); text.update([selected]); assert.equal(scans,2);
            for(let i=0;i<=512;i++) Msg.emit("add",message(i));
            assert.equal(text.read().length,150);
            assert.equal(text.read()[0].messageId,"m363");
            Msg.emit("add",message(1));
            assert.equal(text.read().at(-1).messageId,"m512");
            Msg.emit("add",message(0));
            assert.equal(text.read().at(-1).messageId,"m0");
            const clock=Date.now;
            try {
                Date.now=()=>2000000;
                for(let i=600;i<=856;i++) Msg.emit("add",message(i,"ciphertext"));
                Date.now=()=>2000001;
                Msg.emit("change:type",message(601)); Msg.emit("change:type",message(600));
                assert.deepEqual(text.read().slice(-2).map(m=>m.observed),[2000000,2000001]);
            } finally { Date.now=clock; }
            assert.equal(scans,2); text.stop();

            const files=observeWhatsAppAttachments(Msg,new Set([self]));
            assert.equal(files.update([selected],0,0),true);
            assert.equal(files.update([selected],0,0),false);
            assert.equal(scans,3);
            for(let i=0;i<=256;i++) Msg.emit("add",message(i,"image"));
            assert.equal(files.read().length,256);
            assert.equal(files.read()[0].messageId,"m1");
            files.acknowledge(Array.from({length:1025},(_,i)=>"m"+i));
            Msg.emit("add",message(1,"image"));
            assert.equal(files.read().length,0);
            Msg.emit("add",message(0,"image"));
            assert.equal(files.read()[0].messageId,"m0");
            assert.equal(scans,3);
            files.update([selected],0,1000); assert.equal(scans,4);
            files.stop();
        """)
        for claim in ("Cada `update` con selección no vacía", "**150 salidas**", "**512 identidades vistas**",
                      "**256 observaciones pendientes de descifrado**", "**256 registros**",
                      "**1024 identificadores confirmados**", "Repetir la misma configuración no los recorre."):
            self.assertIn(claim, self.doc)
        self.assertIn("if(seen.size>8192)", self.personal)
        self.assertIn("i<32&&item?.a", self.personal)
        self.assertIn("profile.watchedVersion !== profile.directory.version", self.fwd)

    def test_unix_peer_and_post_boundary(self):
        # Call just the two methods. The socket, passwd database and HTTP stream are in-memory fixtures.
        source_code = installed("personal.py", "ladybird-folio-bridge")
        tree = ast.parse(source_code)
        methods = [member for cls in tree.body if isinstance(cls, ast.ClassDef)
                   for member in cls.body if isinstance(member, ast.FunctionDef)
                   and (cls.name, member.name) in {("Inbox", "verify_request"), ("Handler", "do_POST")}]
        self.assertEqual(len(methods), 2)
        accepted = []
        env = dict(socket=SimpleNamespace(SOL_SOCKET=1, SO_PEERCRED=2), struct=struct, json=json,
                   pwd=SimpleNamespace(getpwnam=lambda name: {"ladybird-ui": SimpleNamespace(pw_uid=10)}[name]),
                   accept=accepted.append)
        exec(compile(ast.Module(methods, []), "personal.py", "exec"), env)
        for uid in (10, 11):
            limits = []
            peer = SimpleNamespace(settimeout=limits.append,
                                   getsockopt=lambda *args: {(1, 2, 12): struct.pack("3i", 9, uid, 12)}[args])
            self.assertEqual(env["verify_request"](None, peer, None), uid == 10)
            self.assertEqual(limits, [20])
        for url, length, data, expected in [
            ("/personal", "2", b"{}", 204), ("/personal", "0", b"", 400),
            ("/personal", "2", b"??", 400), ("/other", "2", b"{}", 400),
            ("/personal", "46000000", b"{}", 400), ("/personal", "x", b"{}", 400),
        ]:
            statuses = []
            handler = SimpleNamespace(path=url, headers={"Content-Length": length}, rfile=io.BytesIO(data),
                                      send_response=statuses.append, end_headers=lambda: None)
            env["do_POST"](handler)
            self.assertEqual(statuses, [expected])
        self.assertEqual(accepted, [{}])
        self.assertIn("res.statusCode===204", self.personal)
        for assertion in ("UID de `SO_PEERCRED` con el de `ladybird-ui`", "`POST /personal`",
                          "`0 < Content-Length < 46 000 000`", "`do_POST` devuelve **400**"):
            self.assertIn(assertion, self.doc)

    def test_bridge_payload_boundaries(self):
        code = installed("personal.py", "ladybird-folio-bridge")
        methods = [f for f in ast.parse(code).body if isinstance(f, ast.FunctionDef)
                   and f.name in {"digest", "init", "accept"}]
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        disk = SimpleNamespace(free=1024**3)
        env = dict(START=100, time=SimpleNamespace(time=lambda: 500), hashlib=hashlib, base64=base64,
                   json=json, bridge=SimpleNamespace(db=lambda: db), shutil=SimpleNamespace(disk_usage=lambda _: disk))
        exec(compile(ast.Module(methods, []), "personal.py", "exec"), env)
        env["init"]()
        item = dict(ts=100, scope="direct", sent=False, kind="text", chat="local", id="first",
                    account="a", title="fixture", sender="s", author="s", text=" á" + "á"*127499 + "\0 ")
        env["accept"](item)
        self.assertEqual(db.execute("SELECT length(CAST(body AS BLOB)) FROM personal").fetchone()[0], 255000)
        clip = dict(item, kind="audio", text="", ts=800, id="second", clip="YQ==")
        env["accept"](clip)
        for patch in ({"ts":99}, {"ts":801}, {"ts":100.0}, {"text":item["text"]+"a"},
                      {"account":"b"}, {"id":""}, {"scope":"unknown"}, {"sent":1}, {"kind":"other-kind"},
                      {"kind":"audio","clip":"?"}):
            with self.subTest(fields=list(patch)), self.assertRaises(ValueError):
                env["accept"]({**item, **patch})
        disk.free -= 1
        with self.assertRaises(ValueError):
            env["accept"]({**clip, "id":"third"})
        self.assertEqual(db.execute("SELECT COUNT(*) FROM personal").fetchone()[0], 2)
        for claim in ("**300 segundos**", "**255 000 bytes UTF-8**", "al menos 1 GiB de espacio libre",
                      "Una cuenta distinta queda rechazada."):
            self.assertIn(claim, self.doc)

    def test_bridge_direction_fields_and_effective_scope(self):
        code = installed("personal.py", "ladybird-folio-bridge")
        methods = [f for f in ast.parse(code).body if isinstance(f, ast.FunctionDef)
                   and f.name in {"digest", "init", "accept", "process"}]
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        saved = []

        def folio(op, **kw):
            if op == "contract":
                return {"project": "proyectos/local", "write": True, "head": "h"}
            if op == "propose_text":
                saved.append(kw)
                return {"id": str(len(saved))}
            if op == "read_text":
                return {"texto": saved[int(kw["id"]) - 1]["texto"]}
            raise AssertionError(op)

        env = dict(START=100, time=SimpleNamespace(time=lambda: 500), hashlib=hashlib, json=json, dt=dt,
                   bridge=SimpleNamespace(db=lambda: db, folio=folio), print=lambda *args, **kwargs: None)
        exec(compile(ast.Module(methods, []), "personal.py", "exec"), env)
        env["init"]()
        item = dict(ts=100, scope="group", sent=False, kind="text", chat="local", id="first",
                    account="a", title="fixture", sender="s", author="s", text="example")
        for field in ("author", "sender", "title"):
            with self.subTest(field=field), self.assertRaises(KeyError):
                env["accept"]({k:v for k,v in item.items() if k != field})
        outgoing = {k:v for k,v in item.items() if k not in {"sender","author"}}
        for n, (body, expected) in enumerate([
            (item, "grupo"), ({**item, "scope":"direct"}, "individual"),
            ({**outgoing, "sent":True}, "grupo"), ({**item, "self":"false"}, "propio")
        ]):
            env["accept"]({**body, "id": str(n)})
            self.assertTrue(env["process"](False))
            self.assertEqual(len(saved), n+1)
            values = {x["campo"]:x["valor"] for x in saved[-1]["aporte"]["datos"]}
            self.assertEqual(values["ambito"], expected)
            if body["sent"]:
                meta = json.loads(saved[-1]["texto"].splitlines()[0])
                self.assertEqual((meta["remitente"], meta["autor"]), ("Yo", "yo"))
        self.assertEqual(db.execute("SELECT count(*) FROM personal WHERE done IS NOT NULL").fetchone()[0], 4)
        self.assertIn("`title` se lee siempre. Para entradas recibidas también se leen `sender` y `author`.", self.doc)
        self.assertIn('incluso la cadena `"false"`, clasifica el ámbito como `propio`', self.doc)

    def test_documented_decisions(self):
        # Bind the operational table and crucial assertions to the cases above.
        contract = Path("knowledge/contracts/eventos.md").read_text(encoding="utf8")
        expected = [
            "| Identidad propia | Señal y colección con el mismo `stanzaId` en Personal | Mismo ID `wa_` | `test_selected_identity_and_cutoffs` |",
            "| Selección inactiva | El directorio dejó de ofrecer el chat | Cero mensajes encolados | `test_selected_identity_and_cutoffs` |",
            "| Observación anticipada | Milisegundo anterior a `watch.since` o segundo anterior a su piso | El constructor devuelve vacío | `test_selected_identity_and_cutoffs` |",
            "| Foto saliente | Solo otro chat elegido, publicador activo, permiso de documentos y acuse positivo | Cero avisos de mensaje y de adjunto | `test_attachment_selection_and_ack` |",
            "| Foto en dos selecciones | Bandeja y chat activos, dirección saliente y acuse positivo | Prevalece el ID de bandeja | `test_attachment_selection_and_ack` |",
            "| Foto sin acuse | Bandeja activa y saliente con `ack = 0` | El observador no ofrece el adjunto | `test_attachment_selection_and_ack` |",
            "| Rechazo del socket | El envío local falla | Se aplaza sin publicar ni confirmar | `test_bridge_order_and_permission_boundary` |",
            "| Umbral de autorización | Selección y arranque anteriores al permiso, segundos −1, 0 y +1 | Puente admite los tres, publicación admite 0 y +1 | `test_bridge_order_and_permission_boundary` |",
            "| Archivo OGG | Modelo con tipo `document` | Permanece como documento | `test_inbox_models` |",
            "| Destinatario ajeno | Otro chat o filtro sin autorización | Sin recibo del destinatario | `test_recipient_and_receipts` |",
            "| Sobre excesivo | Los metadatos solos exceden el límite | No cabe el sobre. Si alcanza al broker, queda terminal sin recibo | `test_recipient_and_receipts` |",
            "| Callback | Aceptación 202, repetición y cambio de generación | Un recibo por suscripción, generación y evento aceptado | `test_recipient_and_receipts` |",
        ]
        self.assertIn(
            "Un 2xx interno puede corresponder a un rechazo definitivo. "
            "Para acreditar aceptación hace falta el recibo de esa suscripción, generación y evento "
            "o su callback correlacionado. Un turno y sus efectos requieren evidencia del cliente.", contract)
        self.assertNotIn("Un 2xx interno acredita que Dot recibió", contract)
        self.assertEqual([s for s in contract.splitlines() if s.startswith("| ")][2:], expected)
        for row in expected:
            self.assertTrue(callable(getattr(self, row.split("`")[-2])))
        self.assertNotIn("Con permiso de documentos y publicador activo, un medio sale", contract)
        for claim in (
            "Si falta la selección propia activa o ya existe el ID heredado, termina sin añadir un aviso.",
            "Antes de cualquiera de los dos umbrales devuelve vacío.",
            "Rechaza el modelo incluso con acuse positivo. Una foto a ese chat puede producir **cero avisos**",
            "La bandeja tiene prioridad aunque también esté elegido el chat.",
            "Tras esa aceptación ejecuta `ctx.publish(a)` solo para un chat distinto del propio.",
            "Una excepción aplaza el elemento.",
            "puede superar la comprobación del recolector y llegar al puente mientras la publicación lo descarta.",
            "Recibo en `mcp_event_delivery_receipts` por suscripción, generación y evento",
            "Un 2xx interno de `deliverEvent` cierra trabajo local y no confirma un turno del cliente.",
            "Actividad de Dot vinculada al evento, incluso si agrupó varios.",
            "las conversaciones con duración efímera positiva y los grupos de solo lectura si la cuenta ya no participa.",
            "Una escucha propia y una de bandeja no se sustituyen entre sí.",
            "el identificador de teléfono (PN), el de usuario y el local (LID).",
            "El recolector admite los sufijos `@c.us`, `@s.whatsapp.net`, `@lid` y `@g.us`.",
        ):
            self.assertEqual(self.doc.count(claim), 1, claim)
        for contradiction in ("Antes de esa aceptación ejecuta", "siempre produce un aviso",
                              "y confirma un turno del cliente", "por sí solo confirma un turno"):
            self.assertNotIn(contradiction, self.doc)
        for suite, number, name in (
            ("selected-chats", 38, "selected messages include text"),
            ("attachment-push-contract", 137, "the PDF cutover"),
            ("event-routing", 49, "independent MCP clients"),
            ("event-delivery", 330, "the Unix broker stops delivery"),
        ):
            path = f"test/{suite}.test.mjs"
            self.assertIn(f'{REV}/{ROOT}{path}#L{number})', contract)
            self.assertTrue(source(path).splitlines()[number-1].startswith(f'test("{name}'))
