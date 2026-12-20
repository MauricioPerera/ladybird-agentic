import http from 'node:http';
import {readFileSync} from 'node:fs';
import {audioDocument} from './audio-document.mjs';
const key="Symbol.for('ladybird.folio.personal.v1')";
export function install(since,media,isAudioDocument=audioDocument) {
    const k=Symbol.for('ladybird.folio.personal.v1');
    const {Msg,Chat,Contact}=window.require('WAWebCollections');
    const me=window.require('WAWebUserPrefsMeUser');
    const id=x=>typeof x==='string'?x:x?._serialized??x?.$1;
    const account=id(me.getMaybeMePnUser?.())||id(me.getMaybeMeUser?.())||id(me.getMaybeMeLidUser?.());
    if(!account||!Msg?.on)return null;
    const own=new Set([account,id(me.getMaybeMeLidUser?.()),id(me.getMaybeMeUser?.())].filter(Boolean));
    const version=JSON.stringify([4,account,since,media]);
    if(globalThis[k]?.version===version)return globalThis[k].peek();
    globalThis[k]?.stop();
    const pending=new Map(),seen=new Set();
    const notify=()=>console.debug('ladybird-page-event-ready');
    const find=(collection,value)=>{try{return collection?.get?.(value)}catch{return null}};
    function parse(m){
        const chat=id(m?.id?.remote), sent=m?.id?.fromMe;
        if(!chat||!/@(c\.us|s\.whatsapp\.net|lid|g\.us)$/.test(chat)||typeof sent!=='boolean'||(sent&&!(m.ack>0)))return;
        if(!Number.isSafeInteger(m.t)||m.t<since||!m.type||['ciphertext','gp2','protocol','revoked','notification','notification_template','e2e_notification','call_log'].includes(m.type))return;
        if(m.isViewOnce||m.isViewOnceV2||m.isViewOnceV2Extension||m.isEphemeral||Number(m.ephemeralDuration)>0)return;
        const c=find(Chat,m.id.remote)??find(Chat,chat)??m.chat;
        if(c?.isGroup&&c?.groupMetadata?.isReadOnly&&c?.isNotParticipant||c?.ephemeralDuration>0)return;
        const group=chat.endsWith('@g.us');
        const author=group?(m.author??m.id.participant):m.id.remote;
        const contact=find(Contact,author)??(!group?c?.contact:null);
        const title=c?.groupMetadata?.subject??c?.contact?.name??c?.name??c?.formattedTitle??'';
        const sender=contact?.name??contact?.pushname??m.notifyName??(!group?title:'');
        const document=m.type==='document';
        const kind=document && isAudioDocument(m.mimetype,m.filename) ? 'audio' :
            ({chat:'text',ptt:'audio',audio:'audio',image:'image',video:'video',document:'document',sticker:'sticker',location:'location',vcard:'contact'})[m.type]||'other';
        const text=kind==='text'?m.body:m.caption||(document&&typeof m.filename==='string'?m.filename.slice(0,240):'');
        const mid=m.id.id||id(m.id);
        if(!mid||kind==='text'&&!text)return;
        return {account,chat,self:own.has(chat)||!!c?.contact?.isMe||own.has(id(c?.contact?.id)),scope:group?'group':'direct',sent,id:mid,ts:m.t,author:id(author)||sender||'',title:String(title),sender:String(sender),kind,text:typeof text==='string'?text:''};
    }
    function collect(m){
        try{
            const a=parse(m);if(!a)return;
            const token=a.chat+'|'+a.id;
            if(seen.has(token)||pending.has(token))return;
            pending.set(token,{m});
            notify();
        }catch{}
    }
    const events=['add','change:type','change:body','change:ack','change:mimetype','change:filename'];
    function drop(token){pending.delete(token);seen.add(token);if(seen.size>8192)seen.delete(seen.values().next().value)}
    const api={
        version,
        peek(){
            for(const [token,item] of pending){
                if(item.until>Date.now())continue;
                const a=parse(item.m);
                if(!a){drop(token);continue}
                return {token,a,media,waiting:pending.size};
            }
            return {waiting:pending.size};
        },
        async begin(token){
            const item=pending.get(token),m=item?.m;
            if(!media||parse(m)?.kind!=='audio')return -1;
            if(m.size>33554432)return -1;
            const get=async()=>{
                const hash=m.filehash??m.mediaObject?.filehash;
                let cached;
                try{if(hash)cached=window.require('WAWebMediaInMemoryBlobCache').InMemoryMediaBlobCache.get(hash)}catch{}
                for(let blob of [cached,m.mediaObject?.mediaBlob,m.mediaData?.mediaBlob]){
                    try{blob=await blob?.forceToBlob?.()??blob}catch{continue}
                    if(!(blob instanceof Blob)||!blob.size||m.size>0&&blob.size!==Number(m.size))continue;
                    if(blob.size>33554432)return -1;
                    if(hash&&btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer()))))!==hash)continue;
                    return blob;
                }
            };
            let blob=await get();
            if(!blob && parse(m)?.kind==='audio'){
                try{await Promise.race([m.downloadMedia({downloadEvenIfExpensive:true,rmrReason:1,isUserInitiated:false}),new Promise(r=>setTimeout(r,5000))])}catch{}
                blob=await get();
            }
            if(blob===-1)return -1;
            if(!blob||parse(m)?.kind!=='audio')return 0;
            item.blob=blob;return blob.size;
        },
        async part(token,n){
            const item=pending.get(token);
            if(!item?.blob||parse(item.m)?.kind!=='audio')return null;
            const buf=new Uint8Array(await item.blob.slice(n,n+98304).arrayBuffer());
            let data='';for(let i=0;i<buf.length;i+=4096)data+=String.fromCharCode(...buf.subarray(i,i+4096));
            return btoa(data);
        },
        ack(token){drop(token);return true},
        delay(token){const item=pending.get(token);if(item){item.until=Date.now()+30000;item.blob=null}return true},
        stop(){for(const e of events)Msg.off(e,collect);pending.clear();delete globalThis[k]}
    };
    globalThis[k]=api;
    for(const e of events)Msg.on(e,collect);
    for(const m of Msg.getModelsArray?.()??[])if(m.t>=since)collect(m);
    return api.peek();
}

function send(a){
    const body=Buffer.from(JSON.stringify(a));
    return new Promise((resolve,reject)=>{
        const req=http.request({socketPath:'/run/ladybird-folio-inbox/events.sock',path:'/personal',method:'POST',agent:false,headers:{'content-length':body.length}},res=>{
            res.resume();if(res.statusCode===204)resolve();else reject(Error('queue'));
        });
        req.setTimeout(20000,()=>req.destroy(Error('timeout')));
        req.on('error',reject);req.end(body);
    });
}
let busy=false,again=false,ready=false,timer;
export function collectPersonal(ctx){
    if(busy){again=true;return}
    busy=true;
    clearTimeout(timer);
    const {tool,extract,valid,permission,tab}=ctx;
    async function run(){
        const call=async expr=>{
            if(!valid())throw Error('inactive');
            const script='if(location.origin!=="https://web.whatsapp.com")return null; return {ladybirdToDot:true,message:{value:'+expr+'}};';
            const r=extract(await tool('eval_js',{tab_id:tab,script}));
            if(!r)throw Error('eval');
            return r.value;
        };
        const rule=permission(),media=rule.mode==='full'||rule.documents===true;
        const start=Math.max(Number(readFileSync(new URL('./personal.since',import.meta.url),'utf8')),Math.ceil((rule.events_since||0)/1000));
        if(!Number.isSafeInteger(start)||start<=0)throw Error('floor');
        const api='globalThis['+key+']';
        let item=await call('('+install.toString()+')('+start+','+media+','+audioDocument.toString()+')');
        if(!item)throw Error('notready');
        if(!ready){console.log('Folio Personal observer ready');ready=true}
        for(let i=0;i<32&&item?.a;i++){
            const {a,token}=item;
            const arg=JSON.stringify(token);
            try{
                if(a.ts<start||!valid(a.ts*1000))throw Error('scope');
                if(a.kind==='audio'&&media){
                    const len=await call('await '+api+'.begin('+arg+')');
                    if(len===0)throw Error('audio');
                    if(len>0){
                        if(len>33554432)throw Error('size');
                        const parts=[];
                        for(let n=0;n<len;n+=98304){
                            const data=await call('await '+api+'.part('+arg+','+n+')');
                            if(!data)throw Error('part');
                            parts.push(data);
                        }
                        a.clip=parts.join('');
                        if(Buffer.byteLength(a.clip,'base64')!==len)throw Error('length');
                    }else a.text='[Audio no disponible o fuera de límite]';
                }
                const p=permission();
                if(!valid(a.ts*1000)||a.clip&&!(p.mode==='full'||p.documents===true))throw Error('scope');
                await send(a);
                if(!a.self)ctx.publish(a);
                await call(api+'.ack('+arg+')');
            }catch{
                console.warn('Folio Personal deferred',a.scope,a.kind);
                await call(api+'.delay('+arg+')');
            }
            item=await call(api+'.peek()');
        }
        if(item?.a)again=true;
        else if(item?.waiting)timer=setTimeout(()=>{if(valid())collectPersonal(ctx)},31000);
    }
    run().catch(()=>{console.warn('Folio Personal observer retry');timer=setTimeout(()=>{if(valid())collectPersonal(ctx)},15000)}).finally(()=>{busy=false;if(again){again=false;if(valid())collectPersonal(ctx)}});
}
