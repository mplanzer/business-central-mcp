import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from './config.js';

/**
 * Create the state directory and keep it out of Git: it holds sign-in cookies and tokens, and by
 * default it lies in the user's project.
 *
 * STATE_DIR and LOG_DIR default to the working directory. An MCP client may start the server in one
 * that is not writable (`/` on macOS, per MCP's debugging guide); both then default to a folder in
 * the user's home, one per BC URL, so two connections never share a sign-in. A directory the user
 * set is never replaced. Returns what the user should know, for the log.
 */
export function prepareLocalDirs(
  config: Pick<AppConfig, 'stateDir' | 'logging'> & { bc: Pick<AppConfig['bc'], 'baseUrl'> },
  opts: { env?: NodeJS.ProcessEnv; cwd?: string; home?: string } = {},
): string[] {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const notices: string[] = [];

  if ((!env['STATE_DIR'] || !env['LOG_DIR']) && !isWritable(cwd)) {
    const id = createHash('sha256').update(config.bc.baseUrl.toLowerCase()).digest('hex').slice(0, 12);
    const base = join(opts.home ?? homedir(), '.bc-mcp', id);
    if (!env['STATE_DIR']) config.stateDir = join(base, 'state');
    if (!env['LOG_DIR']) config.logging.dir = join(base, 'logs');
    notices.push(`The working directory ${cwd} is not writable; using ${base} for what STATE_DIR and LOG_DIR do not set.`);
  }

  try {
    const created = mkdirSync(config.stateDir, { recursive: true, mode: 0o700 }) !== undefined;
    // A directory that was there before may be the user's own (STATE_DIR=.): leave it alone.
    if (created || !env['STATE_DIR']) ignoreInGit(config.stateDir);
  } catch (e) {
    notices.push(`Cannot create the state directory ${config.stateDir} (${(e as Error).message}): sign-ins and operationIds will not be kept.`);
  }
  return notices;
}

function ignoreInGit(dir: string): void {
  try {
    writeFileSync(join(dir, '.gitignore'), '*\n', { flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
}

/** Tried, not asked: access() reports Windows folders as writable whatever their permissions are. */
function isWritable(dir: string): boolean {
  try {
    rmdirSync(mkdtempSync(join(dir, '.bc-mcp-')));
    return true;
  } catch {
    return false;
  }
}
