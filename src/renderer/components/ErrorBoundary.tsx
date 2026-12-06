import React from 'react';

interface Props {
  children: React.ReactNode;
  name: string;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends React.Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error(`[ErrorBoundary: ${this.props.name}]`, error, info.componentStack);
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <div className="flex flex-col items-center justify-center h-full text-red p-4 text-sm gap-2">
          <div className="text-3xl">💥</div>
          <div className="font-medium">{this.props.name} crashed</div>
          <div className="text-xs text-subtext0 text-center max-w-xs">
            {this.state.error?.message ?? 'Unknown error'}
          </div>
          <button
            className="text-xs px-3 py-1.5 bg-red/20 border border-red/30 rounded hover:bg-red/30 mt-1"
            onClick={() => this.setState({ hasError: false, error: null })}
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
