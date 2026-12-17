import { DatabaseSync } from 'node:sqlite';
import { createCodexWebhook } from './codex-webhook.ts';

const dbPath = process.env.MCP_DB_PATH;
const secret = process.env.MCP_CODEX_WEBHOOK_SECRET;
if (!dbPath || !secret) throw new Error('Se requieren MCP_DB_PATH y MCP_CODEX_WEBHOOK_SECRET');

createCodexWebhook(new DatabaseSync(dbPath), {
  secret, workdir: process.env.MCP_CODEX_WORKDIR ?? process.cwd(), jobMode: 'worker',
  externalTurnUnits: process.env.MCP_CODEX_TURN_UNITS === '1',
});
console.info('codex_worker.ready');
