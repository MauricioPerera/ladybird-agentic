import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const topic = 'codex-vps';
const redirect = 'https://chatgpt.com/connector/oauth/demo_callback';
const origin = new URL(process.env.MCP_RENEW_ORIGIN);
const receiver = new URL(process.env.MCP_RENEW_RECEIVER);
if (origin.protocol !== 'https:' || receiver.protocol !== 'https:') {
  throw new Error('La renovación requiere HTTPS');
}
const resource = new URL('/mcp', origin).href;
const expectedId = process.env.MCP_RENEW_SUBSCRIPTION_ID;
if (!/^[a-f0-9]{64}$/.test(expectedId ?? '')) throw new Error('Falta el ID previsto de la suscripción');
const clientPath = join(process.env.STATE_DIRECTORY, 'client-id');
const credential = async (name) =>
  (await readFile(join(process.env.CREDENTIALS_DIRECTORY, name), 'utf8')).trim();
const [password, secret] = await Promise.all([credential('demo-password'), credential('signing-key')]);

const deadline = AbortSignal.timeout(75_000);
const request = (path, options) => fetch(new URL(path, origin), {
  redirect: 'manual', signal: deadline, ...options,
});
const json = (path, data, headers) => request(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data),
});
const form = (path, data, headers) => request(path, {
  method: 'POST', headers, body: new URLSearchParams(data),
});

async function registerClient() {
  const response = await json('/register', { redirect_uris: [redirect], token_endpoint_auth_method: 'none' });
  if (response.status !== 201) throw new Error('Registro OAuth HTTP ' + response.status);
  const { client_id: id } = await response.json();
  if (!id) throw new Error('Falta el ID del cliente OAuth');
  await writeFile(clientPath, id, { mode: 0o600 });
  return id;
}

let clientId;
try {
  clientId = (await readFile(clientPath, 'utf8')).trim();
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
clientId ||= await registerClient();

const verifier = randomBytes(32).toString('base64url');
const state = randomBytes(16).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const authorize = (id) => request('/authorize?' + new URLSearchParams({
  client_id: id, redirect_uri: redirect, resource, response_type: 'code', scope: 'mcp:demo', state,
  code_challenge: challenge, code_challenge_method: 'S256',
}));

let page = await authorize(clientId);
if (page.status === 400 && (await page.json().catch(() => null))?.error === 'invalid_client') {
  clientId = await registerClient();
  page = await authorize(clientId);
}
if (!page.ok) throw new Error('Autorización OAuth HTTP ' + page.status);
const id = (await page.text()).match(/name="id" value="([\w-]+)"/)?.[1];
if (!id) throw new Error('Falta el ID de consentimiento');
const consent = await form('/demo/consent', { id, password }, { Origin: origin.origin });
if (consent.status !== 303) throw new Error('Consentimiento OAuth HTTP ' + consent.status);
const callback = new URL(consent.headers.get('location'));
const code = callback.searchParams.get('code');
if (callback.origin + callback.pathname !== redirect || callback.searchParams.get('state') !== state || !code) {
  throw new Error('Respuesta de autorización OAuth inválida');
}
const tokenResponse = await form('/token', {
  grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirect,
  resource, code_verifier: verifier, code,
});
if (!tokenResponse.ok) throw new Error('Token OAuth HTTP ' + tokenResponse.status);
const { access_token: accessToken, refresh_token: refreshToken } = await tokenResponse.json();
if (!accessToken) throw new Error('Falta el token OAuth');

try {
  const response = await json('/mcp', {
    jsonrpc: '2.0', id: 1, method: 'events/subscribe',
    params: {
      name: 'demo.message.created', arguments: { topic },
      delivery: { mode: 'webhook', url: receiver.href, secret }, cursor: null,
    },
  }, {
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': '2025-06-18',
    Authorization: 'Bearer ' + accessToken,
  });
  if (!response.ok) throw new Error('Renovación MCP HTTP ' + response.status);
  const { result, error } = await response.json();
  if (error) throw new Error('Renovación MCP JSON-RPC ' + error.code + ' ' + (error.data?.reason ?? ''));
  if (result?.id !== expectedId || !(Date.parse(result.refreshBefore) > Date.now())) {
    throw new Error('La renovación devolvió un ID o vencimiento inesperado');
  }
  console.info('subscription.renewed', { topic, subscriptionId: result.id, refreshBefore: result.refreshBefore });
} finally {
  await Promise.allSettled([accessToken, refreshToken].filter(Boolean).map((token) =>
    form('/revoke', { client_id: clientId, token })));
}
