/**
 * ProcessRegistry — a single teardown path for every long-lived child process
 * the app spawns (CLI bridges, gdb session, language servers, vibe-mux, the pry
 * MCP bridge, and in-flight bash/eval runs).
 *
 * Each spawner registers its child and unregisters it on exit; the app's
 * `will-quit` handler calls `killAll()` once as a catch-all so no child process
 * can outlive the app even if a feature-specific teardown is missed. Per-feature
 * abort/teardown still runs first — this registry is the safety net, not a
 * replacement for graceful shutdown.
 *
 * Implements FIX_PLAN §X1.
 */
import log from 'electron-log';

/**
 * Minimal shape shared by Node's `ChildProcess` and node-pty's `IPty`.
 * `kill` is declared with a `NodeJS.Signals` parameter (the common subset both
 * accept) and an `unknown` return (ChildProcess returns boolean, IPty void).
 */
export interface ManagedChild {
  kill(signal?: NodeJS.Signals): unknown;
  readonly pid?: number;
}

class ProcessRegistry {
  private readonly children = new Set<ManagedChild>();

  /** Track a child process. Returns the same child for convenient chaining. */
  register<T extends ManagedChild>(child: T): T {
    this.children.add(child);
    return child;
  }

  /** Stop tracking a child — call from its `exit`/`onExit` handler. */
  unregister(child: ManagedChild): void {
    this.children.delete(child);
  }

  /** Kill every tracked child. Called once on app teardown. Returns the count killed. */
  killAll(signal: NodeJS.Signals = 'SIGTERM'): number {
    let killed = 0;
    for (const child of this.children) {
      try {
        child.kill(signal);
        killed++;
      } catch {
        /* already exited */
      }
    }
    this.children.clear();
    if (killed > 0) {
      log.info(`[ProcessRegistry] Terminated ${killed} child process(es) on teardown.`);
    }
    return killed;
  }

  /** Number of currently-tracked children (diagnostics/tests). */
  get size(): number {
    return this.children.size;
  }
}

export const processRegistry = new ProcessRegistry();
