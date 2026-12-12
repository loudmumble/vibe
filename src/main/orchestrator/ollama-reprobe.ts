/**
 * ollama-reprobe.ts — Lightweight background recovery probe that automatically
 * detects when Ollama starts *after* Vibe launched, refreshes models, and reassigns
 * agents without requiring a manual Apply click or app restart.
 *
 * Behavior:
 *  - Only polls when Ollama is enabled AND currently has 0 discovered models.
 *  - Uses bounded exponential backoff (baseIntervalMs → maxIntervalMs) and stops
 *    immediately once models are discovered or `stop()` is called.
 *  - Zero polling when Ollama is disabled or already connected.
 */

export interface OllamaReprobeDeps {
  isOllamaEnabled: () => boolean;
  getOllamaModelCount: () => number;
  probeOllama: () => Promise<number>;
  onRecovered?: (modelCount: number) => void;
  baseIntervalMs?: number;
  maxIntervalMs?: number;
  maxAttempts?: number;
}

export class OllamaAutoReprober {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private running = false;
  private attempts = 0;
  private readonly baseIntervalMs: number;
  private readonly maxIntervalMs: number;
  private readonly maxAttempts: number;

  constructor(private readonly deps: OllamaReprobeDeps) {
    this.baseIntervalMs = Math.max(50, deps.baseIntervalMs ?? 5_000);
    this.maxIntervalMs = Math.max(this.baseIntervalMs, deps.maxIntervalMs ?? 30_000);
    this.maxAttempts = Math.max(1, deps.maxAttempts ?? 60);
  }

  /**
   * Arm the recovery monitor if Ollama is enabled and currently has 0 models.
   * Returns `true` if a probe timer was scheduled, `false` otherwise.
   */
  startIfDisconnected(): boolean {
    if (this.stopped || this.timer !== null || this.running) return false;
    if (!this.deps.isOllamaEnabled()) return false;
    if (this.deps.getOllamaModelCount() > 0) return false;
    if (this.attempts >= this.maxAttempts) return false;

    const delay = Math.min(this.maxIntervalMs, this.baseIntervalMs * Math.pow(2, Math.min(this.attempts, 4)));
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, delay);
    if (typeof this.timer === 'object' && this.timer && 'unref' in this.timer) {
      (this.timer as NodeJS.Timeout).unref();
    }
    return true;
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    if (!this.deps.isOllamaEnabled() || this.deps.getOllamaModelCount() > 0) {
      this.stop();
      return;
    }

    this.running = true;
    this.attempts += 1;
    try {
      const count = await this.deps.probeOllama();
      if (this.stopped) return;
      if (count > 0) {
        this.deps.onRecovered?.(count);
        this.stop();
        return;
      }
    } catch {
      // Ollama still unavailable — retry with backoff until maxAttempts
    } finally {
      this.running = false;
    }

    if (!this.stopped && this.attempts < this.maxAttempts) {
      this.startIfDisconnected();
    }
  }

  /** Stop all future probes immediately. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Reset attempt counter (e.g. after user changes the Ollama endpoint) and re-arm if disconnected. */
  resetAndArm(): boolean {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.stopped = false;
    this.attempts = 0;
    return this.startIfDisconnected();
  }

  getAttemptCount(): number {
    return this.attempts;
  }

  isActive(): boolean {
    return !this.stopped && (this.timer !== null || this.running);
  }
}
