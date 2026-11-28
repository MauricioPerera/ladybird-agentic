import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

const application = readFileSync(new URL('../../Libraries/LibWebView/Application.cpp', import.meta.url), 'utf8');
const shim = application.match(/mcp_webmcp_shim_js = R"WEBMCP\(([\s\S]*?)\)WEBMCP"sv;/)?.[1];
assert.ok(shim, 'WebMCP shim source');
const nativeInvocationToken = 'test-native-invocation-token';
const nativeApiName = '__ladybirdWebMCPNative_test';
const shimIntegrityToken = 'test-shim-integrity-token';

function createDocument(forms = []) {
  const location = { href: 'https://example.test/flows', origin: 'https://example.test', protocol: 'https:', hostname: 'example.test' };
  const document = { querySelectorAll: (selector) => selector === 'form[toolname]' ? forms : [] };
  const readyEvents = [];
  const window = { isSecureContext: true, dispatchEvent(event) { readyEvents.push(event.type); } };
  const navigator = {};
  const bootstrap = `(function () {
    const __lbShimToken = ${JSON.stringify(shimIntegrityToken)};
    ${shim}
  }).call(null, { native_invocation_token: ${JSON.stringify(nativeInvocationToken)}, native_api_name: ${JSON.stringify(nativeApiName)} });`;
  runInContext(bootstrap, createContext({ CustomEvent: Event, document, window, navigator, location }));
  assert.equal(window.__ladybirdWebMCP, undefined);
  assert.ok(document.modelContext);
  assert.equal(document.modelContext, navigator.modelContext);
  assert.deepEqual(readyEvents, ['ladybird:webmcp-ready']);
  return { api: window[nativeApiName], modelContext: navigator.modelContext, location };
}

function register(modelContext, value, replace = false) {
  modelContext.registerTool({
    name: 'sample',
    description: 'Return a sample value',
    inputSchema: { type: 'object' },
    annotations: { consequentialHint: true },
    execute: () => ({ value }),
  }, { replace });
}

const nativeOptions = (inspectionTicket) => ({ inspectionTicket, nativeInvocationToken });
const approval = (inspectionTicket) => ({ ...nativeOptions(inspectionTicket), confirmConsequential: true });

test('page scripts cannot enumerate or invoke WebMCP tools', async () => {
  const { api, modelContext } = createDocument();
  let executionCount = 0;
  modelContext.registerTool({
    name: 'sample',
    annotations: { consequentialHint: true },
    execute: () => { executionCount += 1; },
  });

  assert.match(api.listTools().error, /native browser authorization/);
  assert.match(api.inspectTool('sample', 'page-ticket').error, /native browser authorization/);
  assert.match((await api.callTool('sample', {}, { inspectionTicket: 'page-ticket', confirmConsequential: true })).error, /native browser authorization/);
  assert.equal(executionCount, 0);
  assert.equal(api.listTools({ nativeInvocationToken }).tools[0].name, 'sample');
});

test('WebMCP approval is consumed by the matching registration exactly once', async () => {
  const { api, modelContext } = createDocument();
  register(modelContext, 'original');
  const inspection = api.inspectTool('sample', 'original-ticket', nativeOptions());
  assert.equal(inspection.consequential, true);
  assert.equal(inspection.shim_token, shimIntegrityToken);
  assert.equal((await api.callTool('sample', {}, approval('original-ticket'))).result.value, 'original');
  assert.match((await api.callTool('sample', {}, approval('original-ticket'))).error, /changed/);
});

test('WebMCP approval expires when a tool registration is replaced', async () => {
  const { api, modelContext } = createDocument();
  register(modelContext, 'first');
  api.inspectTool('sample', 'first-ticket', nativeOptions());
  register(modelContext, 'second', true);
  assert.match((await api.callTool('sample', {}, approval('first-ticket'))).error, /changed/);

  api.inspectTool('sample', 'current-ticket', nativeOptions());
  assert.equal((await api.callTool('sample', {}, approval('current-ticket'))).result.value, 'second');
});

test('a new WebMCP document at the same URL requires its own inspection', async () => {
  const before = createDocument();
  register(before.modelContext, 'before');
  before.api.inspectTool('sample', 'before-ticket', nativeOptions());

  const after = createDocument();
  register(after.modelContext, 'after');
  assert.equal(before.location.href, after.location.href);
  assert.match((await after.api.callTool('sample', {}, approval('before-ticket'))).error, /changed/);
});

test('WebMCP approval expires when a declarative form changes its submission target', async () => {
  const attributes = { toolname: 'sample', method: 'post', tooldescription: 'Sample form', toolautosubmit: '' };
  let submitted = false;
  const form = {
    getAttribute: (name) => attributes[name] ?? null,
    hasAttribute: (name) => Object.hasOwn(attributes, name),
    elements: [],
    action: 'https://example.test/original',
    target: '',
    enctype: 'application/x-www-form-urlencoded',
    requestSubmit() { submitted = true; },
  };
  const { api } = createDocument([form]);
  api.inspectTool('sample', 'form-ticket', nativeOptions());
  form.action = 'https://example.test/changed';
  assert.match((await api.callTool('sample', {}, approval('form-ticket'))).error, /changed/);
  assert.equal(submitted, false);
});
