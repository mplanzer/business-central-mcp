// Shared by the read probes. Run from a checkout: STATE=<copy of a state dir> + BC_* env.
import { mkdtempSync, appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
export type Json = Record<string, any>;
export async function start(extra: Record<string, string> = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'bc-read-'));
  const trace = join(tmp, 'frames.jsonl');
  const env: Record<string, string> = { PATH: process.env.PATH!, HOME: process.env.HOME ?? '', STATE_DIR: resolve(process.env.STATE!), LOG_DIR: join(tmp, 'logs'), BC_TRACE_FRAMES: trace };
  for (const k of ['BC_BASE_URL', 'BC_AUTH', 'BC_CLIENT_ID', 'TZ']) if (process.env[k]) env[k] = process.env[k]!;
  Object.assign(env, extra);
  const client = new Client({ name: 'read-probe', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'src/stdio-server.ts'], env, stderr: 'ignore' }));
  await client.listTools(); // so callTool checks results against the output schemas
  const call = async (name: string, args: Json): Promise<Json> => {
    const at = Date.now();
    try {
      const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 300_000 }) as Json;
      const text = res.content?.[0]?.text ?? '{}';
      let body: Json; try { body = JSON.parse(text); } catch { body = { error: { code: 'NOT_JSON', message: text.slice(0, 300) } }; }
      Object.defineProperty(body, '_ms', { value: Date.now() - at }); Object.defineProperty(body, '_bytes', { value: text.length });
      return body;
    } catch (e) { const b = { error: { code: 'THROWN', message: String(e).slice(0, 500) } }; Object.defineProperty(b, '_ms', { value: Date.now() - at }); return b; }
  };
  return { client, call, trace, tmp };
}
export const head = (r: Json): Json => r.section ?? r.sections?.find((s: Json) => s.sectionId === 'header') ?? {};
export const errOf = (r: Json) => r.error ? `${r.error.code}: ${String(r.error.message).slice(0, 220)}` : '';
export { appendFileSync, readFileSync, join };
