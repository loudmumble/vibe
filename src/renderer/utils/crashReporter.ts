import { logger } from './logger';

const log = logger.child('CrashReporter');

interface CrashReport {
  type: 'error' | 'unhandledrejection' | 'componentError';
  message: string;
  stack?: string;
  componentStack?: string;
  timestamp: string;
  url: string;
  userAgent: string;
}

class CrashReporter {
  private enabled: boolean;
  private endpoint?: string;

  constructor() {
    this.enabled = import.meta.env.PROD;
    this.endpoint = undefined;
  }

  configure(options: { enabled?: boolean; endpoint?: string }): void {
    if (options.enabled !== undefined) this.enabled = options.enabled;
    if (options.endpoint) this.endpoint = options.endpoint;
  }

  private createReport(data: Partial<CrashReport>): CrashReport {
    return {
      type: data.type || 'error',
      message: data.message || 'Unknown error',
      stack: data.stack,
      componentStack: data.componentStack,
      timestamp: new Date().toISOString(),
      url: window.location.href,
      userAgent: navigator.userAgent,
    };
  }

  private async sendReport(report: CrashReport): Promise<void> {
    log.error('Crash report:', report.message, report.stack);

    try {
      const api = (window as unknown as { electronAPI?: { reportCrash?: (payload: { code?: string; component?: string; message: string; stack?: string }) => Promise<unknown> } }).electronAPI;
      if (api?.reportCrash) {
        await api.reportCrash({
          code: report.type === 'unhandledrejection' ? 'VIBE-REJ' : 'VIBE-ERR',
          component: report.type,
          message: report.message,
          stack: [report.stack, report.componentStack].filter(Boolean).join('\n'),
        });
      }
    } catch {
      // Never throw inside crash reporter
    }

    if (!this.enabled || !this.endpoint) return;

    try {
      await fetch(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(report),
      });
    } catch {
      // Silently fail - don't crash the crash reporter
    }
  }

  reportError(error: Error, componentStack?: string): void {
    const report = this.createReport({
      type: 'componentError',
      message: error.message,
      stack: error.stack,
      componentStack,
    });
    this.sendReport(report);
  }

  reportUnhandledRejection(reason: unknown): void {
    const message = reason instanceof Error ? reason.message : String(reason);
    const stack = reason instanceof Error ? reason.stack : undefined;
    const report = this.createReport({
      type: 'unhandledrejection',
      message,
      stack,
    });
    this.sendReport(report);
  }

  init(): void {
    if (!this.enabled) return;

    window.addEventListener('error', (event) => {
      this.reportError(event.error || new Error(event.message));
    });

    window.addEventListener('unhandledrejection', (event) => {
      this.reportUnhandledRejection(event.reason);
    });

    log.info('Crash reporter initialized');
  }
}

export const crashReporter = new CrashReporter();
