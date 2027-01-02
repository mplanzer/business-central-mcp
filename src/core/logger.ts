import { mkdirSync, createWriteStream, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import type { LoggingConfig } from './config.js';

export interface Logger {
  info(msg: string, context?: Record<string, unknown>): void;
  warn(msg: string, context?: Record<string, unknown>): void;
  error(msg: string, context?: Record<string, unknown>): void;
  debug(channel: string, msg: string, context?: Record<string, unknown>): void;
}

type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const LEVELS: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

export function createLogger(config: LoggingConfig): Logger {
  const stderrLevel = LEVELS[config.level as LogLevel] ?? LEVELS.info;
  const enabledChannels = new Set(config.channels ? config.channels.split(',').map(c => c.trim()) : []);

  // Logging to stderr is enough to work with: a directory that cannot be written must not keep the
  // server from starting, nor crash it later.
  let writable = true;
  try {
    mkdirSync(config.dir, { recursive: true });
  } catch (e) {
    writable = false;
    process.stderr.write(`[LOGGER] no log files: ${(e as Error).message}\n`);
  }
  const openLog = (name: string): WriteStream | undefined => {
    if (!writable) return undefined;
    const stream = createWriteStream(join(config.dir, name), { flags: 'a' });
    // A write failure after startup (ENOSPC, EACCES, deleted dir) emits 'error';
    // without a listener that is an uncaught exception that crashes the process.
    stream.on('error', (e) => { process.stderr.write(`[LOGGER] ${name} write error: ${e.message}\n`); });
    return stream;
  };
  const serverLog = openLog('server.log');
  const protocolLog = openLog('protocol.log');

  function writeStderr(level: LogLevel, msg: string): void {
    if (LEVELS[level] >= stderrLevel) {
      process.stderr.write(`[${level.toUpperCase()}] ${msg}\n`);
    }
  }

  function writeLog(stream: WriteStream | undefined, level: LogLevel, msg: string, context?: Record<string, unknown>): void {
    if (!stream) return;
    const entry = JSON.stringify({ timestamp: new Date().toISOString(), level, msg, ...context });
    stream.write(entry + '\n');
  }

  return {
    info(msg, context) { writeStderr('info', msg); writeLog(serverLog, 'info', msg, context); },
    warn(msg, context) { writeStderr('warn', msg); writeLog(serverLog, 'warn', msg, context); },
    error(msg, context) { writeStderr('error', msg); writeLog(serverLog, 'error', msg, context); },
    debug(channel, msg, context) {
      if (enabledChannels.has(channel) || enabledChannels.has('all')) {
        const target = channel === 'protocol' ? protocolLog : serverLog;
        writeLog(target, 'debug', `[${channel}] ${msg}`, context);
      }
    },
  };
}

export function createNullLogger(): Logger {
  const noop = () => {};
  return { info: noop, warn: noop, error: noop, debug: noop };
}
