"""Run the verified services with separate users and inherited Unix listeners."""
import os, signal, socket, subprocess, time, pwd, grp, sqlite3, re
from pathlib import Path
from contextlib import closing

origin='https://'+os.environ['LB_DOMAIN']
procs={}
ui='ladybird-ui'
auth='ladybird-auth'
def launch(name, user, cmd, cwd, *, group=None, sock=None, extra=None):
    pw=pwd.getpwnam(user)
    gid=grp.getgrnam(group).gr_gid if group else pw.pw_gid
    env=dict(HOME=pw.pw_dir,PATH='/usr/local/bin:/usr/bin:/bin',LANG='C.UTF-8',
             LADYBIRD_PERMISSIONS_FILE='/var/lib/ladybird-permissions/permissions.json',
             LADYBIRD_DOT_OWNER='operador',LADYBIRD_PUBLIC_ORIGIN=origin,
             CREDENTIALS_DIRECTORY='/run/keys-'+name)
    env.update(extra or {})
    if name == 'voice':
        env = dict(PATH='/usr/bin:/bin', LANG='C.UTF-8', HOME='/data/ladybird-voice')
    listener=None
    if sock:
        path='/run/ladybird-'+sock+'.sock'
        Path(path).unlink(missing_ok=True)
        listener=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
        listener.bind(path)
        os.chmod(path,0o660)
        os.chown(path,pw.pw_uid,grp.getgrnam(ui if user==auth else 'codex-webhook').gr_gid)
        listener.listen(128)
    def child():
        if listener:
            os.dup2(listener.fileno(),3,inheritable=True)
            os.set_inheritable(3,True)
        os.setgroups([])
        os.setgid(gid)
        os.setuid(pw.pw_uid)
        os.umask(0o007 if user==auth else 0o077)
    # Keep fd 3 across exec. No other fds are inherited by the service.
    if listener and listener.fileno()!=3:
        raise RuntimeError('Unexpected open descriptor')
    if listener:
        cmd=['/bin/bash','-c','export LISTEN_PID=$$ LISTEN_FDS=1; exec "$@"','listener',*cmd]
    log=Path('/run')/(name+'.log')
    with log.open('wb') as out:
        p=subprocess.Popen(cmd,env=env,cwd=cwd,stdin=subprocess.DEVNULL,stdout=out,
                           stderr=subprocess.STDOUT,preexec_fn=child,start_new_session=True,
                           pass_fds=(3,) if listener else ())
    if listener:listener.close()
    procs[name]=p

next_voice_start=0
voice_ready=False
def ensure_voice():
    global next_voice_start,voice_ready
    if 'voice' in procs and procs['voice'].poll() is None:
        if not voice_ready and Path('/run/ladybird-voice/ready').exists():
            voice_ready=True
            print('Cohere Nano ready, local CPU',flush=True)
        return
    if voice_ready:
        voice_ready=False
        print('Nano unavailable. Using local Whisper.',flush=True)
    if time.monotonic() < next_voice_start:
        return
    next_voice_start=time.monotonic()+300
    try:
        Path('/run/ladybird-voice/ready').unlink(missing_ok=True)
        launch('voice','lbvoice',['python3','-IBu','setup.py'],'/opt/ladybird-voice')
    except OSError:
        print('Nano unavailable. Using local Whisper.',flush=True)

def alive():
    for name,p in procs.items():
        if name == 'voice':
            continue
        if p.poll() is not None:
            raise RuntimeError(f'{name} exited ({p.returncode})')

def wait_for(file):
    for _ in range(100):
        alive()
        if Path(file).exists():return
        time.sleep(.5)
    raise TimeoutError(file)

def stop(*_):
    raise SystemExit(0)

signal.signal(signal.SIGTERM,stop)
signal.signal(signal.SIGINT,stop)
try:
    for path in ['/run/ladybird-private-mcp/token','/tmp/.X89-lock','/tmp/.X11-unix/X89']:
        Path(path).unlink(missing_ok=True)
    launch('display',ui,['bash','/opt/ladybird-private-browser/start-display'],'/var/lib/ladybird-ui')
    wait_for('/tmp/.X11-unix/X89')
    time.sleep(1)
    launch('browser',ui,['bash','/opt/ladybird-private-browser/start-browser'],'/var/lib/ladybird-ui')
    wait_for('/run/ladybird-private-mcp/token')
    launch('folio','lbfolio',['python3','-B','/opt/ladybird-folio-bridge/bridge.py'],'/var/lib/ladybird-folio-bridge')
    launch('gateway',ui,['/opt/viewer/bin/python','-I','-B','/opt/ladybird-private-mcp-gateway/whatsapp-read-mcp.py'],'/var/lib/ladybird-ui')
    launch('auth',auth,['node','server.ts'],'/opt/codex-webhook',group='codex-webhook',sock='event-delivery',
           extra=dict(MCP_PUBLIC_URL=origin, MCP_PORT='8791',MCP_DB_PATH='/var/lib/codex-webhook/events.sqlite',
                      RUNTIME_DIRECTORY='/run/codex-webhook', LADYBIRD_IDENTITY_DB='/var/lib/ladybird-auth/identity.sqlite',
                      MCP_DEMO_PASSWORD=Path('/data/secrets/password').read_text()))
    wait_for('/var/lib/ladybird-auth/identity.sqlite')
    launch('forwarder',ui,['node','dot-forwarder.mjs'],'/opt/ladybird-dot-forwarder',
           sock='whatsapp-tools',extra=dict(RUNTIME_DIRECTORY='/run/ladybird-dot-forwarder',STATE_DIRECTORY='/var/lib/ladybird-dot-forwarder'))
    wait_for('/run/ladybird-folio-inbox/events.sock')
    ref=os.getenv('LB_PAIRING','')
    if ref:
        if not re.fullmatch('[0-9a-f]{16}',ref):raise ValueError('Invalid pairing reference')
        marker=Path('/data/secrets/last-pairing')
        if not marker.exists() or marker.read_text()!=ref:
            time.sleep(2)
            with closing(sqlite3.connect('/var/lib/ladybird-auth/identity.sqlite')) as db:
                db.execute('INSERT OR REPLACE INTO demo_totp_pairing VALUES(1,?,?)',(ref,int(time.time())+300))
                db.commit()
            marker.write_text(ref)
    time.sleep(4)
    alive()
    Path('/run/lb-ready').touch()
    print('Ladybird services started',flush=True)
    next_renewal=time.monotonic()+43200
    while True:
        alive()
        ensure_voice()
        if time.monotonic()>=next_renewal and os.environ['LB_DOMAIN']!='restore.test':
            subprocess.run(['certbot','renew','--config-dir','/data/tls','--quiet','--deploy-hook','nginx -s reload'],timeout=600)
            next_renewal=time.monotonic()+43200
        time.sleep(3)
finally:
    Path('/run/lb-ready').unlink(missing_ok=True)
    for p in reversed(list(procs.values())):
        try:os.killpg(p.pid,signal.SIGTERM)
        except ProcessLookupError:pass
    for p in procs.values():
        try:p.wait(timeout=4)
        except subprocess.TimeoutExpired:pass
