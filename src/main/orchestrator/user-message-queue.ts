/**
 * UserMessageQueue — mid-run user follow-up queue.
 *
 * Lets the user send follow-up information or adjust instructions WHILE an agent
 * run is in flight, without waiting for the whole loop to finish. The renderer
 * queues messages here via `orchestrator:queue-message`; each in-process engine
 * (Pi, Legacy, Mythos) drains the queue at the top of every iteration and injects
 * the messages as user turns. The injected wrapper explicitly tells the model to
 * keep its current task list unless the follow-up actually changes requirements.
 *
 * Lifecycle: the queue is cleared when a run ends. Messages that were queued but
 * never injected (run finished first) are NOT lost — the renderer keeps its own
 * pending list and sends leftovers as a normal prompt once the run completes.
 */

class UserMessageQueue {
  private queues = new Map<string, string[]>();

  /** Add a message; returns its 1-based position in the scoped queue. */
  enqueue(message: string, scope = 'main'): number {
    let q = this.queues.get(scope);
    if (!q) {
      q = [];
      this.queues.set(scope, q);
    }
    q.push(message);
    return q.length;
  }

  /** Remove and return all queued messages for the given scope (FIFO order). */
  drain(scope = 'main'): string[] {
    const q = this.queues.get(scope);
    if (!q || q.length === 0) return [];
    this.queues.delete(scope);
    return q;
  }

  /** Non-destructive snapshot of the scoped queue. */
  list(scope = 'main'): string[] {
    const q = this.queues.get(scope);
    return q ? [...q] : [];
  }

  get size(): number {
    return this.queues.get('main')?.length ?? 0;
  }

  clear(scope = 'main'): void {
    this.queues.delete(scope);
  }
}

/** Singleton — scoped by slot/session ('main' for primary run, slotId for parallel slots). */
export const userMessageQueue = new UserMessageQueue();
