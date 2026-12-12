import React from 'react';

interface Props {
  children: React.ReactNode;
  name: string;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorCode: string;
  componentStack: string;
  copied: boolean;
  loggedPath: string | null;
}

function makeErrorCode(name: string, message: string): string {
  let hash = 2166136261;
  const seed = `${name}:${message}`;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `VIBE-UI-${((hash >>> 0) % 0xfffff).toString(16).toUpperCase().padStart(5, '0')}`;
}

export class ErrorBoundary extends React.Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, error: null, errorCode: '', componentStack: '', copied: false, loggedPath: null };
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error, copied: false };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    const errorCode = makeErrorCode(this.props.name, error.message || 'unknown');
    const componentStack = info.componentStack || '';
    this.setState({ errorCode, componentStack });
    console.error(`[ErrorBoundary: ${this.props.name}] (${errorCode})`, error, componentStack);

    // Best-effort redacted local crash log persistence (~/.vibe/crash.log)
    try {
      const api = (window as unknown as { electronAPI?: { reportCrash?: (payload: { code?: string; component?: string; message: string; stack?: string }) => Promise<{ success: boolean; logPath?: string }> } }).electronAPI;
      if (api?.reportCrash) {
        void api.reportCrash({
          code: errorCode,
          component: this.props.name,
          message: error.message || String(error),
          stack: [error.stack, componentStack].filter(Boolean).join('\n'),
        }).then((res) => {
          if (res?.success && res.logPath) {
            this.setState({ loggedPath: res.logPath });
          }
        }).catch(() => {});
      }
    } catch {
      // Never throw inside error boundary reporting
    }
  }

  private handleCopyDetails = (): void => {
    const details = [
      `Error Code: ${this.state.errorCode || 'VIBE-UI-ERR'}`,
      `Panel: ${this.props.name}`,
      `Message: ${this.state.error?.message ?? 'Unknown error'}`,
      this.state.error?.stack ? `\nStack:\n${this.state.error.stack}` : '',
      this.state.componentStack ? `\nComponent Stack:${this.state.componentStack}` : '',
    ].filter(Boolean).join('\n');
    navigator.clipboard?.writeText(details).then(() => {
      this.setState({ copied: true });
      setTimeout(() => this.setState({ copied: false }), 2000);
    }).catch(() => {});
  };

  render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <div className="flex flex-col items-center justify-center h-full text-red p-4 text-sm gap-2">
          <div className="text-3xl">💥</div>
          <div className="font-medium">{this.props.name} encountered an error</div>
          {this.state.errorCode && (
            <div className="text-[10px] font-mono px-2 py-0.5 rounded bg-surface0 text-subtext0">
              {this.state.errorCode}
            </div>
          )}
          <div className="text-xs text-subtext0 text-center max-w-sm break-words">
            {this.state.error?.message ?? 'Unknown error'}
          </div>
          <div className="text-[11px] text-subtext0 text-center max-w-sm">
            Try reloading this panel. If the issue persists, copy the redacted details or inspect{' '}
            <code className="font-mono text-text">{this.state.loggedPath || '~/.vibe/crash.log'}</code>.
          </div>
          <div className="flex items-center gap-2 mt-1">
            <button
              type="button"
              className="text-xs px-3 py-1.5 bg-red/20 border border-red/30 rounded hover:bg-red/30"
              onClick={() => this.setState({ hasError: false, error: null, errorCode: '', componentStack: '', copied: false })}
            >
              Retry Panel
            </button>
            <button
              type="button"
              className="text-xs px-3 py-1.5 bg-surface0 border border-surface1 text-text rounded hover:bg-surface1"
              onClick={this.handleCopyDetails}
            >
              {this.state.copied ? '✓ Copied' : 'Copy Error Details'}
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
