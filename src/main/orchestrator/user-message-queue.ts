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
  private queue: string[] = [];

  /** Add a message; returns its 1-based position in the queue. */
  enqueue(message: string): number {
    this.queue.push(message);
    return this.queue.length;
  }

  /** Remove and return all queued messages (FIFO order). */
  drain(): string[] {
    if (this.queue.length === 0) return [];
    const items = this.queue;
    this.queue = [];
    return items;
  }

  /** Non-destructive snapshot of the queue. */
  list(): string[] {
    return [...this.queue];
  }

  get size(): number {
    return this.queue.length;
  }

  clear(): void {
    this.queue = [];
  }
}

/** Singleton — one orchestrator run is active at a time (enforced by runLock in ipc.ts). */
export const userMessageQueue = new UserMessageQueue();
