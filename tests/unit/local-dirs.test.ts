import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareLocalDirs } from '../../src/core/local-dirs.js';
import { createLogger } from '../../src/core/logger.js';
import { OperationLedger } from '../../src/mcp/operation-ledger.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'local-dirs-')); });
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

const configFor = (cwd: string, baseUrl = 'http://bc/BC') => ({
  bc: { baseUrl }, stateDir: join(cwd, '.state'), logging: { level: 'info', channels: '', redactValues: false, dir: join(cwd, 'logs') },
});
// Not writable for any user, root included: the folder does not exist.
const unwritable = () => join(dir, 'missing');

describe('prepareLocalDirs', () => {
  it('keeps the defaults in a writable working directory, and the state out of Git', () => {
    const config = configFor(dir);
    expect(prepareLocalDirs(config, { env: {}, cwd: dir })).toEqual([]);
    expect(config.stateDir).toBe(join(dir, '.state'));
    expect(readFileSync(join(dir, '.state', '.gitignore'), 'utf8')).toBe('*\n');
    expect(readdirSync(dir)).toEqual(['.state']); // the write test leaves nothing behind
  });

  it('moves both defaults to the home directory when the working directory is not writable, one per BC URL', () => {
    const home = join(dir, 'home');
    const [a, b] = [configFor('/', 'http://a/BC'), configFor('/', 'http://b/BC')];
    expect(prepareLocalDirs(a, { env: {}, cwd: unwritable(), home })).toHaveLength(1);
    prepareLocalDirs(b, { env: {}, cwd: unwritable(), home });
    expect(a.stateDir.startsWith(join(home, '.bc-mcp'))).toBe(true);
    expect(a.logging.dir.startsWith(join(home, '.bc-mcp'))).toBe(true);
    expect(existsSync(a.stateDir)).toBe(true);
    expect(a.stateDir).not.toBe(b.stateDir);
  });

  it('never replaces a directory the user set', () => {
    const config = configFor(dir);
    prepareLocalDirs(config, { env: { STATE_DIR: 'x', LOG_DIR: 'y' }, cwd: unwritable(), home: join(dir, 'home') });
    expect(config.stateDir).toBe(join(dir, '.state'));
    expect(config.logging.dir).toBe(join(dir, 'logs'));
  });

  it('writes no .gitignore into a folder of the user that was there before', () => {
    const config = { ...configFor(dir), stateDir: join(dir, 'own') };
    mkdirSync(config.stateDir);
    prepareLocalDirs(config, { env: { STATE_DIR: config.stateDir }, cwd: dir });
    expect(readdirSync(config.stateDir)).toEqual([]);
  });

  it('reports a state directory that cannot be created instead of failing', () => {
    writeFileSync(join(dir, 'file'), '');
    const config = { ...configFor(dir), stateDir: join(dir, 'file', 'state') };
    expect(prepareLocalDirs(config, { env: { STATE_DIR: 'x' }, cwd: dir })[0]).toContain('Cannot create the state directory');
  });
});

it('the logger works without log files when its directory cannot be created', () => {
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  writeFileSync(join(dir, 'file'), '');
  const logger = createLogger({ level: 'info', channels: 'all', redactValues: false, dir: join(dir, 'file', 'logs') });
  logger.info('hello');
  logger.debug('protocol', 'hello');
  const written = stderr.mock.calls.map(c => String(c[0]));
  expect(written[0]).toContain('[LOGGER] no log files');
  expect(written[1]).toBe('[INFO] hello\n');
});

it.skipIf(process.platform === 'win32')('ledger files are readable by the user only', async () => {
  const ledger = new OperationLedger(dir);
  await ledger.claim('op', 'bc_write_data', 'digest');
  const modes = () => readdirSync(join(dir, 'operations')).map(f => statSync(join(dir, 'operations', f)).mode & 0o777);
  expect(new Set(modes())).toEqual(new Set([0o600]));
  await ledger.settle('op', { status: 'completed', result: {}, replaySafe: false });
  expect(modes()).toEqual([0o600]);
});
