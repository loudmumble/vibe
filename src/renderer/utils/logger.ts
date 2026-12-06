type LogLevel = 'debug' | 'info' | 'warn' | 'error';

interface LoggerConfig {
  level: LogLevel;
  prefix: string;
}

const LOG_LEVELS: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const COLORS: Record<LogLevel, string> = {
  debug: '#6c7086',
  info: '#89b4fa',
  warn: '#f9e2af',
  error: '#f38ba8',
};

class Logger {
  private config: LoggerConfig;

  constructor(config: Partial<LoggerConfig> = {}) {
    this.config = {
      level: config.level ?? (import.meta.env.DEV ? 'debug' : 'warn'),
      prefix: config.prefix ?? 'Vibe',
    };
  }

  private shouldLog(level: LogLevel): boolean {
    return LOG_LEVELS[level] >= LOG_LEVELS[this.config.level];
  }

  private formatMessage(level: LogLevel, message: string, ...args: unknown[]): string {
    const timestamp = new Date().toISOString().slice(11, 23);
    return `[${timestamp}] [${level.toUpperCase()}] [${this.config.prefix}] ${message}`;
  }

  debug(message: string, ...args: unknown[]): void {
    if (this.shouldLog('debug')) {
      console.log(`%c${this.formatMessage('debug', message)}`, `color: ${COLORS.debug}`, ...args);
    }
  }

  info(message: string, ...args: unknown[]): void {
    if (this.shouldLog('info')) {
      console.log(`%c${this.formatMessage('info', message)}`, `color: ${COLORS.info}`, ...args);
    }
  }

  warn(message: string, ...args: unknown[]): void {
    if (this.shouldLog('warn')) {
      console.warn(`%c${this.formatMessage('warn', message)}`, `color: ${COLORS.warn}`, ...args);
    }
  }

  error(message: string, ...args: unknown[]): void {
    if (this.shouldLog('error')) {
      console.error(`%c${this.formatMessage('error', message)}`, `color: ${COLORS.error}`, ...args);
    }
  }

  child(prefix: string): Logger {
    return new Logger({
      level: this.config.level,
      prefix: `${this.config.prefix}:${prefix}`,
    });
  }
}

export const logger = new Logger({ prefix: 'Vibe' });

export function createLogger(prefix: string): Logger {
  return new Logger({ prefix });
}
