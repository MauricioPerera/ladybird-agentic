"""Materialize the verified service variants in the container. No user sessions in the image."""
import hashlib, json, os, re, secrets, shutil, subprocess, sys, tarfile
from pathlib import Path
sys.path.insert(0, '/src/Tools/PrivateMcpDot/Deployment')
import verify

state = Path('/data')
secrets_dir = state / 'secrets'
secrets_dir.mkdir(mode=0o700, exist_ok=True)
def secret(key, value):
    p = secrets_dir/key
    if not p.exists():
        with p.open('x') as f:
            f.write(value)
        p.chmod(0o600)
    return p.read_text()

def checked(value, pattern):
    if not re.fullmatch(pattern,value):
        raise ValueError('Invalid instance setting')
    return value

domain = checked(os.environ['LB_DOMAIN'],r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+')
if secret('host', domain) != domain:
    raise ValueError('This volume belongs to another origin')
if (domain == 'restore.test') != (os.getenv('LB_LAB') == '1'):
    raise ValueError('Test origin restricted to lab')
folio=checked(os.getenv('LB_FOLIO') or 'https://unconfigured.invalid',r'https://[a-z0-9]+[a-z0-9.-]*\.[a-z]{2,63}')
alias=secret('inbox', 'chat_'+secrets.token_hex(18))
values = dict(INBOX_ALIAS=checked(alias,r'chat_[a-f0-9]{36}'), VPS_LABEL='Ladybird',
              FOLIO_ORIGIN=folio, AUTHOR='Unconfigured', NEWSLETTER_NAME='Unconfigured',
              NEWSLETTER_PATH='/newsletters/unconfigured/')
params = {k:v.encode() for k,v in values.items()}
for service in ('codex-webhook','ladybird-private-mcp-gateway','ladybird-dot-forwarder','ladybird-private-browser','ladybird-folio-bridge','ladybird-voice'):
    dest = Path('/opt')/service
    for name, data in verify.expected(service, params):
        p = dest/name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        p.chmod(0o755 if name.startswith('start-') else 0o644)
    if (dest/'package-lock.json').exists():
        key=hashlib.sha256((dest/'package-lock.json').read_bytes()).hexdigest()
        cache=Path('/opt/npm-cache')/key
        if not (cache/'node_modules').exists():
            cache.mkdir(parents=True,exist_ok=True)
            for name in ['package.json','package-lock.json']:
                shutil.copyfile(dest/name,cache/name)
            subprocess.run(['npm','ci','--omit=dev','--no-audit','--no-fund','--ignore-scripts'],cwd=cache,check=True)
        if not (dest/'node_modules').exists():
            (dest/'node_modules').symlink_to(cache/'node_modules')

native=Path('/opt/ladybird-agentic/native-2e336a5-d990ad9/squashfs-root')
if not native.exists():
    target=native.with_name('staging')
    if target.exists():shutil.rmtree(target)
    with tarfile.open('/opt/assets/browser.tgz') as archive:
        archive.extractall(target,filter='data')
    verify.native(target)
    target.rename(native)
verify.native(native)
for key in ('ladybird-native-service','human-approval-token','attachment-link-key','ladybird-document-approval','gateway-token'):
    secret(key,secrets.token_hex(32))
secret('password',secrets.token_urlsafe(32))
secret('since',str(int(__import__('time').time())))
conf=Path('/etc/ladybird-private-ui')
conf.mkdir(mode=0o700,exist_ok=True)
(conf/'dot-forwarder.json').write_text(json.dumps(dict(topic='whatsapp',notBefore=int(secret('since','')))))
for service in ['ladybird-dot-forwarder','ladybird-folio-bridge']:
    (Path('/opt')/service/'personal.since').write_text(secret('since',''))
snippets=Path('/etc/nginx/snippets')
for f in (verify.ROOT/'nginx').glob('*.conf'):
    shutil.copyfile(f,snippets/f.name)
private=snippets/'ladybird-attachment-link-secret.nginx.conf'
private.write_text('secure_link_md5 "$secure_link_expires$uri $ladybird_attachment_grant '+secret('attachment-link-key','')+'";\n')
private.chmod(0o600)
