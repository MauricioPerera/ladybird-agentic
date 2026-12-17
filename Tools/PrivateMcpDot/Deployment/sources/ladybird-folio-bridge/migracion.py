"""Compatibility with a previously authenticated local self-chat webhook.
Never authorize uploads, fetch URLs or write a second transcript from a mirror.
"""
import base64, hashlib, hmac, json, os, re, threading, time
from pathlib import Path

def mirror(handler, api):
    if handler.path!='/folio-bridge/events' or not Path('sub').is_file():
        return handler.reply(404,{})
    try:
        n=int(handler.headers['Content-Length'])
        if not 0<n<=262144: raise ValueError()
        wid=handler.headers['webhook-id']
        ts=handler.headers['webhook-timestamp']
        if abs(time.time()-int(ts))>300:raise ValueError()
        raw=handler.rfile.read(n)
        sig='v1,'+base64.b64encode(hmac.digest(Path('signing').read_bytes(),(wid+'.'+ts+'.').encode()+raw,'sha256')).decode()
        if not any(hmac.compare_digest(sig,s) for s in handler.headers['webhook-signature'].split()):raise ValueError()
        if handler.headers['X-MCP-Subscription-Id']!=api.read('sub')['id']:raise ValueError()
        event=json.loads(raw)
        d=json.loads(event['data']['text'])
        if event['eventId']!=wid or event['data']['topic']!='whatsapp' or d.get('containerId')!='personal' or d.get('source')!='whatsapp' or d.get('chat_id')!=api.read('descriptor')['arguments']['chatId']:raise ValueError()
        # This is only a delivery receipt. Personal owns message capture and retries.
        with api.db() as db:
            db.execute('CREATE TABLE IF NOT EXISTS legacy_receipts(id TEXT PRIMARY KEY,seen INTEGER)')
            db.execute('INSERT OR IGNORE INTO legacy_receipts VALUES (?,unixepoch())',(hashlib.sha256(wid.encode()).hexdigest(),))
    except Exception:return handler.reply(403,{})
    return handler.reply(200,{})

def reconcile(api,actor):
    with api.db() as db:
        rows=db.execute("""SELECT id,digest,size FROM jobs JOIN events USING(id)
         WHERE typ='adjunto' AND done IS NULL AND link IS NULL AND remote IS NULL
         AND (kind!='audio' OR problem='transcribed') ORDER BY ts""").fetchall()
    for ident,sha,size in rows:
        if not re.fullmatch('[0-9a-f]{32}',ident) or not re.fullmatch('[0-9a-f]{64}',sha or ''):continue
        path=Path(ident+'.bin')
        if not path.is_file() or path.is_symlink() or path.stat().st_size!=size or hashlib.sha256(path.read_bytes()).hexdigest()!=sha:continue
        results=api.folio('search',entidad='whatsapp-personal',q=sha[:16],limit=50)
        for item in results['items']:
            origin=item['origen']
            if item.get('actor')!=actor or item.get('status')=='deprecated':continue
            if origin.get('clave') not in {'wa-'+sha[:n] for n in range(32,65)} or not re.fullmatch('ref:archivo:[A-Za-z0-9_-]{1,128}',origin.get('referencia','')):continue
            if not any(x['campo']=='bytes' and str(x['valor'])==str(size) for x in item['datos']):continue
            with api.db() as db:
                db.execute('BEGIN IMMEDIATE')
                if not db.execute('UPDATE events SET done=? WHERE id=? AND done IS NULL',(results['head'],ident)).rowcount:break
                if not db.execute('DELETE FROM jobs WHERE id=? AND digest=? AND remote IS NULL',(ident,sha)).rowcount:raise ValueError()
            # Preserve the original private file during migration.
            print('Referencia anterior localizada en Folio',flush=True)
            break

def start(api):
    actor=os.getenv('PIONEROS_LEGACY_ACTOR')
    if not actor or not Path('sub').is_file():return
    def worker():
        for seconds in (0,60,180,360,900,1800):
            time.sleep(seconds)
            try:reconcile(api,actor)
            except Exception: print('Reconciliación anterior pendiente',flush=True)
    threading.Thread(target=worker,daemon=True).start()

