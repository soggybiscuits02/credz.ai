export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export interface Logger {
  debug(msg: string, meta?: unknown): void;
  info(msg: string, meta?: unknown): void;
  warn(msg: string, meta?: unknown): void;
  error(msg: string, meta?: unknown): void;
  child(name: string): Logger;
}

function fmtMeta(meta: unknown): string {
  if (meta === undefined) return '';
  if (meta instanceof Error) return ` ${meta.stack ?? meta.message}`;
  try {
    return ' ' + JSON.stringify(meta, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  } catch {
    return ' [unserializable]';
  }
}

export function createLogger(name: string, level: LogLevel = 'info'): Logger {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const emit = (lvl: LogLevel, msg: string, meta?: unknown) => {
    if (LEVELS[lvl] < threshold) return;
    const ts = new Date().toISOString().slice(11, 23);
    const line = `[${ts}] ${lvl.toUpperCase().padEnd(5)} ${name} — ${msg}${fmtMeta(meta)}`;
    if (lvl === 'error') console.error(line);
    else if (lvl === 'warn') console.warn(line);
    else console.log(line);
  };
  const logger: Logger = {
    debug: (m, x) => emit('debug', m, x),
    info: (m, x) => emit('info', m, x),
    warn: (m, x) => emit('warn', m, x),
    error: (m, x) => emit('error', m, x),
    child: (n) => createLogger(`${name}:${n}`, level),
  };
  return logger;
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
};

export function levelFromEnv(defaultLevel: LogLevel = 'info'): LogLevel {
  const v = (process.env.CREDZ_LOG_LEVEL ?? '').toLowerCase();
  if (v === 'debug' || v === 'info' || v === 'warn' || v === 'error' || v === 'silent') return v;
  return defaultLevel;
}
