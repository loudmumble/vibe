// Minimal node-pty mock for testing main process modules without native bindings

export interface MockDisposable {
  dispose: () => void;
}

export interface MockIPty {
  pid: number;
  cols: number;
  rows: number;
  process: string;
  handleFlowControl: boolean;
  onData: (listener: (data: string) => void) => MockDisposable;
  onExit: (listener: (event: { exitCode: number; signal?: number }) => void) => MockDisposable;
  write: (data: string) => void;
  resize: (columns: number, rows: number) => void;
  clear: () => void;
  kill: (signal?: string) => void;
  pause: () => void;
  resume: () => void;
}

let nextPid = 10000;

export function spawn(
  file = 'sh',
  _args: string[] | string = [],
  options: { cols?: number; rows?: number } = {},
): MockIPty {
  const disposable: MockDisposable = { dispose: () => {} };
  return {
    pid: nextPid++,
    cols: options.cols ?? 80,
    rows: options.rows ?? 24,
    process: file,
    handleFlowControl: false,
    onData: () => disposable,
    onExit: () => disposable,
    write: () => {},
    resize: () => {},
    clear: () => {},
    kill: () => {},
    pause: () => {},
    resume: () => {},
  };
}

export default { spawn };
