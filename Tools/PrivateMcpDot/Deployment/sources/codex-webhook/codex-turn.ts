import { DatabaseSync } from 'node:sqlite';
import { executeCodexTurnUnit } from './codex-webhook.ts';

const runId = process.argv[2];
const dbPath = process.env.MCP_DB_PATH;
if (!runId || !dbPath) throw new Error('Se requieren el ID del turno y MCP_DB_PATH');

const db = new DatabaseSync(dbPath);
try {
  await executeCodexTurnUnit(db, runId, process.env.MCP_CODEX_WORKDIR ?? process.cwd());
} finally {
  db.close();
}
