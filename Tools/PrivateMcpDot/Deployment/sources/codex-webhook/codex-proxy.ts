import { createHash, randomBytes } from 'node:crypto';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { CodexConversations } from './codex-tools.ts';

const redirect = 'https://chatgpt.com/connector/oauth/demo_callback';

export function createCodexProxy(endpoint: URL, password: string): CodexConversations {
  if (endpoint.protocol !== 'https:' || endpoint.pathname !== '/mcp' || endpoint.search || endpoint.hash ||
      endpoint.username || endpoint.password || !/^[A-Za-z0-9_-]{43}$/.test(password)) {
    throw new Error('El enlace a Codex requiere un endpoint MCP HTTPS y el código de su demo');
  }
  const origin = endpoint.origin;
  let clientId: string | undefined;
  let access: { token: string; expires: number } | undefined;
  let authentication: Promise<string> | undefined;
  const request = (path: string, options?: RequestInit) => fetch(new URL(path, origin), {
    redirect: 'manual', signal: AbortSignal.timeout(12_000), ...options,
  });
  const json = (path: string, body: object, headers?: Record<string, string>) => request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const form = (path: string, fields: Record<string, string>, headers?: Record<string, string>) => request(path, {
    method: 'POST', headers, body: new URLSearchParams(fields),
  });

  async function login() {
    if (!clientId) {
      const response = await json('/register', { redirect_uris: [redirect], token_endpoint_auth_method: 'none' });
      if (response.status !== 201) throw new Error('Registro OAuth del VPS: HTTP ' + response.status);
      clientId = (await response.json()).client_id;
      if (!clientId) throw new Error('Falta el ID OAuth del VPS');
    }
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(16).toString('base64url');
    const query = new URLSearchParams({
      client_id: clientId, redirect_uri: redirect, resource: endpoint.href, scope: 'mcp:demo',
      response_type: 'code', state, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    const page = await request('/authorize?' + query);
    if (!page.ok) throw new Error('Autorización OAuth del VPS: HTTP ' + page.status);
    const id = (await page.text()).match(/name="id" value="([\w-]+)"/)?.[1];
    if (!id) throw new Error('Falta el consentimiento OAuth del VPS');
    const consent = await form('/demo/consent', { id, password }, { Origin: origin });
    if (consent.status !== 303) throw new Error('Consentimiento OAuth del VPS: HTTP ' + consent.status);
    const callback = new URL(consent.headers.get('location') ?? '');
    const code = callback.searchParams.get('code');
    if (callback.origin + callback.pathname !== redirect || callback.searchParams.get('state') !== state || !code) {
      throw new Error('Respuesta de autorización del VPS inválida');
    }
    const response = await form('/token', { grant_type: 'authorization_code', client_id: clientId,
      redirect_uri: redirect, resource: endpoint.href, code_verifier: verifier, code });
    if (!response.ok) throw new Error('Token OAuth del VPS: HTTP ' + response.status);
    const { access_token: token, expires_in: seconds } = await response.json();
    if (typeof token !== 'string' || typeof seconds !== 'number') throw new Error('Token OAuth del VPS inválido');
    access = { token, expires: Date.now() + seconds * 1000 - 30_000 };
    return token;
  }

  async function token() {
    if (access && access.expires > Date.now()) return access.token;
    authentication ??= login().finally(() => { authentication = undefined; });
    return authentication;
  }

  async function call(name: 'codex_send' | 'codex_result', args: object) {
    const send = (value: string) => json('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: args },
    }, { Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18', Authorization: 'Bearer ' + value });
    const firstToken = await token();
    let response = await send(firstToken);
    if (response.status === 401) {
      if (access?.token === firstToken) access = undefined;
      response = await send(await token());
    }
    if (!response.ok) throw new Error('MCP del VPS: HTTP ' + response.status);
    const { result, error } = await response.json();
    if (error || result?.isError) {
      const message = error?.message ?? result?.content?.[0]?.text ?? 'El VPS rechazó la llamada';
      throw new McpError(ErrorCode.InvalidParams, message);
    }
    if (!result?.structuredContent || typeof result.structuredContent !== 'object') {
      throw new Error('Respuesta MCP del VPS inválida');
    }
    return result.structuredContent as Record<string, unknown>;
  }

  return { send: (_owner, args) => call('codex_send', args), result: (_owner, args) => call('codex_result', args) };
}
