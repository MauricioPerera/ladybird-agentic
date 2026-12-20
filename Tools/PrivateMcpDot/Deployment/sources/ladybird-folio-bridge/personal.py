"""Local Personal inbox. Called from bridge.py, using its existing Folio grant."""
import base64, datetime as dt, hashlib, json, os, pwd, socket, socketserver, struct, threading, time, shutil
from pathlib import Path
from http.server import BaseHTTPRequestHandler

START = int(Path('/opt/ladybird-folio-bridge/personal.since').read_text()) if __name__=='personal' and Path('/opt/ladybird-folio-bridge/personal.since').exists() else 0
def digest(s):
    return hashlib.sha256(s.encode()).hexdigest()[:32]

def init():
    with bridge.db() as c:
        c.execute('CREATE TABLE IF NOT EXISTS personal(id TEXT PRIMARY KEY,ts INTEGER,scope TEXT,kind TEXT,meta TEXT,body TEXT,clip BLOB,due INTEGER DEFAULT 0,attempts INTEGER DEFAULT 0,done TEXT)')
        c.execute('CREATE INDEX IF NOT EXISTS personal_due ON personal(done,due,ts)')
        c.execute('CREATE TABLE IF NOT EXISTS personal_owner(owner TEXT PRIMARY KEY)')

def accept(a):
    ts=a['ts']
    if not START or type(ts)!=int or not START<=ts<=time.time()+300: raise ValueError()
    scope=a['scope']
    if scope not in ('direct','group') or type(a['sent'])!=bool: raise ValueError()
    kind=a['kind']
    if kind not in ('text','audio','image','video','document','sticker','location','contact','other'): raise ValueError()
    msg=digest(a['chat']+'|'+a['id'])
    owner=digest(a['account'])
    if not a['account'] or not a['id'] or not a['chat']: raise ValueError()
    body=a.get('text','').replace('\0','').strip()
    if len(body.encode())>255000:raise ValueError()
    clip=None
    if kind=='audio' and a.get('clip'):
        clip=base64.b64decode(a['clip'],validate=True)
        if not 0<len(clip)<=33554432 or shutil.disk_usage('.').free<1073741824:raise ValueError()
    if not body and not clip:body='['+kind+']'
    def label(v):return ' '.join(str(v or '').replace('\0','').split())[:140]
    meta=dict(self=a.get('self',False),chat=label(a['title']),chatKey=digest(a['chat'])[:16],sender='Yo' if a['sent'] else label(a['sender']),senderKey='yo' if a['sent'] else digest(a['author'])[:16],direction='saliente' if a['sent'] else 'entrante')
    with bridge.db() as c:
        c.execute('BEGIN IMMEDIATE')
        row=c.execute('select owner from personal_owner').fetchone()
        if row and row[0]!=owner: raise ValueError()
        if not row:c.execute('insert into personal_owner values(?)',(owner,))
        c.execute('insert or ignore into personal(id,ts,scope,kind,meta,body,clip) values(?,?,?,?,?,?,?)',(msg,ts,scope,kind,json.dumps(meta),body,clip))

def process(audio):
    with bridge.db() as c:
        row=c.execute('select id,ts,scope,kind,meta,body,clip,attempts from personal where done is null and due<=? and (clip is not null)=? order by ts limit 1',(time.time(),audio)).fetchone()
    if not row:return False
    i,ts,scope,kind,meta,body,clip,attempts=row
    phase='prepare'
    try:
        if clip:
            phase='transcribe'
            path=Path('personal-'+i+'.tmp')
            try:
                path.write_bytes(clip)
                try:
                    text=bridge.transcribe(path)
                    body=(body+'\nTranscripción automática: '+text).strip()
                except bridge.InvalidAudio:
                    body=(body+'\n[Audio no decodificable o fuera de límite]').strip()
                    print('personal audio invalid',flush=True)
            finally:path.unlink(missing_ok=True)
            with bridge.db() as c:c.execute('update personal set body=?,clip=null,attempts=0,due=0 where id=?',(body,i))
            return True
        phase='write'
        when=dt.datetime.fromtimestamp(ts,dt.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')
        meta=json.loads(meta)
        scope='propio' if meta.get('self') else ('grupo' if scope=='group' else 'individual')
        content=json.dumps(dict(conversacion=meta['chat'],remitente=meta['sender'],autor=meta['senderKey'],fechaUTC=when),ensure_ascii=False)+'\n'+body
        facts=[dict(campo=k,valor=v) for k,v in [('evento','mensaje'),('tipo',kind),('ambito',scope),('chat',meta['chatKey']),('direccion',meta['direction'])]]
        origen=dict(tipo='whatsapp',clave='wa-'+i,observacion='obs-'+i,observado=when)
        contract=bridge.folio('contract')
        if not contract['project'].startswith('proyectos/') or not contract['write']:raise ValueError()
        aporte=dict(proyecto=contract['project'],entidad='whatsapp-personal',origen=origen,datos=facts)
        result=bridge.folio('propose_text',base=contract['head'],aporte=aporte,texto=content)
        phase='verify'
        if bridge.folio('read_text',id=result['id']).get('texto')!=content:raise ValueError()
        with bridge.db() as c:c.execute('update personal set done=?,body=null,meta=null,clip=null where id=?',(result['id'],i))
        print('personal verified',scope,kind,flush=True)
    except Exception as e:
        with bridge.db() as c:c.execute('update personal set attempts=attempts+1,due=? where id=?',(time.time()+min(900,5*2**min(8,attempts)),i))
        print('personal retry',phase,type(e).__name__,flush=True)
    return True

def run(audio):
    while True:
        try:
            if process(audio):continue
        except Exception:print('personal queue retry',flush=True)
        time.sleep(3)

class Inbox(socketserver.UnixStreamServer):
    def verify_request(self,s,addr):
        s.settimeout(20)
        return struct.unpack('3i',s.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))[1]==pwd.getpwnam('ladybird-ui').pw_uid

class Handler(BaseHTTPRequestHandler):
    def log_message(self,*a):pass
    def do_POST(self):
        try:
            n=int(self.headers['Content-Length'])
            if not 0<n<46000000 or self.path!='/personal':raise ValueError()
            accept(json.loads(self.rfile.read(n)))
            self.send_response(204)
        except Exception:self.send_response(400)
        self.end_headers()

def start(api):
    global bridge
    bridge=api
    init()
    path=Path('/run/ladybird-folio-inbox/events.sock')
    path.unlink(missing_ok=True)
    server=Inbox(str(path),Handler)
    path.chmod(0o666)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    for audio in (True,False):threading.Thread(target=run,args=(audio,),daemon=True).start()
