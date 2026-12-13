import winston from 'winston';
import { mkdirSync } from 'node:fs';
import { config } from './config/index.js';
import { redactSecrets } from './security/redact.js';

mkdirSync('logs', { recursive: true });

/** Scrubs tokens/keys from every log line before it is written anywhere. */
const redact = winston.format((info) => {
  info.message = redactSecrets(String(info.message));
  for (const key of Object.keys(info)) {
    const value = (info as Record<string, unknown>)[key];
    if (typeof value === 'string' && key !== 'level') (info as Record<string, unknown>)[key] = redactSecrets(value);
  }
  return info;
});

const lineFormat = winston.format.printf(({ level, message, timestamp, module, ...meta }) => {
  const extra = Object.keys(meta).length ? ` ${redactSecrets(JSON.stringify(meta))}` : '';
  return `${timestamp} ${level} [${module ?? 'app'}] ${message}${extra}`;
});

export const logger = winston.createLogger({
  level: config.logLevel,
  format: winston.format.combine(redact(), winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }), winston.format.errors({ stack: true })),
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(winston.format.colorize(), lineFormat),
      silent: process.env.CLAWD_QUIET_CONSOLE === '1',
    }),
    new winston.transports.File({ filename: 'logs/error.log', level: 'error', format: lineFormat, maxsize: 5_000_000, maxFiles: 3 }),
    new winston.transports.File({ filename: 'logs/combined.log', format: lineFormat, maxsize: 10_000_000, maxFiles: 3 }),
  ],
});

export function createLogger(module: string): winston.Logger {
  return logger.child({ module });
}

export function errMsg(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
