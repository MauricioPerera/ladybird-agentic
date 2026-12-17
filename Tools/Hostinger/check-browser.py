"""Prueba local. No envía mensajes ni usa sesiones de Dot."""
import json, time, urllib.request
from pathlib import Path

headers={'Content-Type':'application/json','Accept':'application/json, text/event-stream',
         'Authorization':'Bearer '+Path('/run/ladybird-private-mcp/token').read_text().strip(),
         'MCP-Protocol-Version':'2025-03-26'}
def rpc(method,params):
    body=dict(jsonrpc='2.0',method=method,params=params)
    if not method.startswith('notifications/'):body['id']=1
    req=urllib.request.Request('http://127.0.0.1:7334/mcp',headers=headers,data=json.dumps(body).encode())
    with urllib.request.urlopen(req,timeout=20) as response:
        if response.headers.get('Mcp-Session-Id'):headers['Mcp-Session-Id']=response.headers['Mcp-Session-Id']
        raw=response.read().decode()
        if not raw:return
        if 'text/event-stream' in response.headers.get('Content-Type',''):
            raw=next(line[5:] for line in raw.splitlines() if line.startswith('data:'))
        msg=json.loads(raw)
        if msg.get('error') or msg.get('result',{}).get('isError'):raise RuntimeError(method)
        return msg.get('result')
def tool(name,**args):
    result=rpc('tools/call',dict(name=name,arguments=args))
    return json.loads(result['content'][0]['text'])
rpc('initialize',dict(protocolVersion='2025-03-26',capabilities={},clientInfo=dict(name='Pioneros',version='1')))
rpc('notifications/initialized',{})
tools={t['name'] for t in rpc('tools/list',{})['tools']}
assert {'open_tab','close_tab','list_tabs'}<=tools
print('Herramientas nativas',len(tools))
tab=tool('open_tab',url='https://example.com/',container_id='personal',activate=False,wait_for_load=False)['tab_id']
try:
    for _ in range(40):
        if any(t['id']==tab and t.get('title')=='Example Domain' for t in tool('list_tabs')['tabs']):
            print('Título verificado · Example Domain')
            break
        time.sleep(1)
    else:raise RuntimeError('La página no terminó de cargar')
finally:
    tool('close_tab',tab_id=tab)
for _ in range(10):
    if all(t['id']!=tab for t in tool('list_tabs')['tabs']):break
    time.sleep(1)
else:raise RuntimeError('No se confirmó el cierre de la pestaña')
print('Pestaña de prueba cerrada')
