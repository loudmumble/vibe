/**
 * MojoDojo Bridge — connects MojoDojo benchmark/profile results to the
 * ModelManager's tier routing system.
 *
 * Reads benchmark data from MojoDojoClient, computes calibration scores,
 * and persists them to routing-calibration.json so the model manager can
 * use empirical data for tier assignment.
 *
 * Does NOT modify existing R4-1 functionality (detectPhase, getPhaseModel, etc.).
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { homedir } from 'os';
import { app } from 'electron';
import log from 'electron-log';
import type { MojoDojoClient } from './mojodojo-client';
import type { MojoDojoBenchmarkResult, MojoDojoProfileResult } from './mojodojo-client';
import type { ModelRole } from './model-manager';
import type { ExecutionPhase, CalibrationStatus, PhaseCalibration, RoutingCalibrationData } from './types';
import { CALIBRATION_STALE_THRESHOLD_MS } from './types';

// ─── Calibration Types ──────────────────────────────────────────────────────

export interface ModelCalibration {
  model: string;
  /** Overall score 0-100 from benchmark */
  overallScore: number;
  /** Per-suite scores from MojoDojo benchmark */
  suiteScores: Record<string, number>;
  /** Strength areas from profiling */
  strengths: string[];
  /** Weakness areas from profiling */
  weaknesses: string[];
  /** Suggested role based on calibration data */
  suggestedRole: ModelRole;
  /** Timestamp of last calibration */
  calibratedAt: string;
}

export interface CalibrationData {
  version: number;
  models: Record<string, ModelCalibration>;
  phaseCalibrations: PhaseCalibration[];
  mojoDojoVersion: string;
  benchmarkSuite: string;
  lastUpdated: string;
}
// ─── Constants ──────────────────────────────────────────────────────────────

const CALIBRATION_DIR = getCalibrationDir();
const CALIBRATION_FILE = join(CALIBRATION_DIR, 'routing-calibration.json');
const CALIBRATION_VERSION = 2;

/** Resolve calibration dir: prefer Electron's userData, fall back to .~/.vibe */
function getCalibrationDir(): string {
  try {
    return join(app.getPath('userData'), 'calibration');
  } catch (_err: unknown) {
    void _err;
    return join(homedir(), '.vibe');
  }
}

// ─── MojoDojoBridge ─────────────────────────────────────────────────────────

export class MojoDojoBridge {
  private client: MojoDojoClient;
  private calibration: CalibrationData;

  constructor(client: MojoDojoClient) {
    this.client = client;
    this.calibration = this.loadCalibration();
  }

  // ── Calibration Persistence ─────────────────────────────────────────────

  loadCalibration(): CalibrationData {
    try {
      if (existsSync(CALIBRATION_FILE)) {
        const raw = readFileSync(CALIBRATION_FILE, 'utf-8');
        const parsed = JSON.parse(raw) as CalibrationData;
        if (parsed.version === CALIBRATION_VERSION && parsed.models) {
          log.info('[MojoDojoBridge] Loaded calibration with ' + Object.keys(parsed.models).length + ' models');
          return parsed;
        }
        // Migrate from V1: V1 had no phaseCalibrations field
        if (parsed.version === 1 && parsed.models) {
          log.info('[MojoDojoBridge] Migrating calibration from V1 to V2');
          const migrated: CalibrationData = {
            ...parsed,
            version: CALIBRATION_VERSION,
            phaseCalibrations: parsed.phaseCalibrations ?? [],
            mojoDojoVersion: (parsed as CalibrationData).mojoDojoVersion ?? '',
            benchmarkSuite: (parsed as CalibrationData).benchmarkSuite ?? '',
          };
          return migrated;
        }
        log.info('[MojoDojoBridge] Calibration version mismatch — starting fresh');
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('[MojoDojoBridge] Failed to load calibration:', msg);
    }
    return { version: CALIBRATION_VERSION, models: {}, phaseCalibrations: [], mojoDojoVersion: '', benchmarkSuite: '', lastUpdated: new Date().toISOString() };
  }

  private saveCalibration(): void {
    try {
      if (!existsSync(CALIBRATION_DIR)) {
        mkdirSync(CALIBRATION_DIR, { recursive: true });
      }
      this.calibration.lastUpdated = new Date().toISOString();
      writeFileSync(CALIBRATION_FILE, JSON.stringify(this.calibration, null, 2), 'utf-8');
      log.info('[MojoDojoBridge] Saved calibration to ' + CALIBRATION_FILE);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[MojoDojoBridge] Failed to save calibration:', msg);
    }
  }

  // ── Calibration from Benchmark ──────────────────────────────────────────

  /**
   * Run a MojoDojo benchmark for a model and store the calibration result.
   * Returns the calibration entry for the model.
   */
  async calibrateFromBenchmark(
    model: string,
    suite: 'standard' | 'code' | 'reasoning' | 'pentest' = 'standard',
    ollamaUrl?: string,
  ): Promise<ModelCalibration> {
    if (!(await this.client.probe())) {
      throw new Error('MojoDojo is not connected — cannot calibrate');
    }

    log.info('[MojoDojoBridge] Starting calibration for model "' + model + '" with suite "' + suite + '"');

    // Run benchmark
    const benchmarkResult = await this.client.benchmark({ model, suite, ollamaUrl });

    // Try to get profile data too
    let profileResult: MojoDojoProfileResult | null = null;
    try {
      profileResult = await this.client.profile(model, ollamaUrl);
    } catch (profileErr: unknown) {
      const msg = profileErr instanceof Error ? profileErr.message : String(profileErr);
      log.warn('[MojoDojoBridge] Profile failed for "' + model + '": ' + msg);
    }

    // Build calibration entry
    const calibration = this.buildCalibration(model, benchmarkResult, profileResult);

    // Store and persist
    this.calibration.models[model] = calibration;
    this.saveCalibration();

    log.info(
      '[MojoDojoBridge] Calibrated "' + model + '": score=' + calibration.overallScore +
      ', role=' + calibration.suggestedRole,
    );

    return calibration;
  }

  /**
   * Import an existing MojoDojo benchmark result (e.g. from the benchmark panel)
   * into the calibration store without re-running the benchmark.
   */
  importBenchmarkResult(
    model: string,
    benchmarkResult: MojoDojoBenchmarkResult,
    profileResult?: MojoDojoProfileResult,
  ): ModelCalibration {
    const calibration = this.buildCalibration(model, benchmarkResult, profileResult ?? null);
    this.calibration.models[model] = calibration;
    this.saveCalibration();
    return calibration;
  }

  private buildCalibration(
    model: string,
    benchmark: MojoDojoBenchmarkResult,
    profile: MojoDojoProfileResult | null,
  ): ModelCalibration {
    const suiteScores: Record<string, number> = {};
    for (const result of benchmark.results) {
      suiteScores[result.name] = result.maxScore > 0
        ? Math.round((result.score / result.maxScore) * 100)
        : 0;
    }

    const suggestedRole = this.inferRole(benchmark, profile);

    return {
      model,
      overallScore: Math.round(benchmark.percentage),
      suiteScores,
      strengths: profile?.strengths ?? [],
      weaknesses: profile?.weaknesses ?? [],
      suggestedRole,
      calibratedAt: new Date().toISOString(),
    };
  }

  /**
   * Infer the best ModelRole for a model based on benchmark and profile data.
   * Uses score patterns to determine if the model is best at coding, reasoning,
   * security, or quick tasks.
   */
  private inferRole(
    benchmark: MojoDojoBenchmarkResult,
    profile: MojoDojoProfileResult | null,
  ): ModelRole {
    // If we have profile categories, use them
    if (profile && profile.categories) {
      const categories = profile.categories;
      const maxCategory = Object.entries(categories).reduce(
        (best, [cat, score]) => (score > best.score ? { cat, score } : best),
        { cat: '', score: -1 },
      );

      const categoryToRole: Record<string, ModelRole> = {
        coding: 'coding',
        code: 'coding',
        programming: 'coding',
        reasoning: 'reasoning',
        logic: 'reasoning',
        math: 'reasoning',
        security: 'security',
        pentest: 'security',
        general: 'quick',
        speed: 'quick',
      };

      const lowerCat = maxCategory.cat.toLowerCase();
      for (const [key, role] of Object.entries(categoryToRole)) {
        if (lowerCat.includes(key)) return role;
      }
    }

    // Fall back to benchmark suite analysis
    const suite = benchmark.suite.toLowerCase();
    if (suite === 'code') return 'coding';
    if (suite === 'reasoning') return 'reasoning';
    if (suite === 'pentest') return 'security';

    // Default based on overall score: high scores → reasoning, low → quick
    if (benchmark.percentage >= 70) return 'reasoning';
    if (benchmark.percentage >= 40) return 'coding';
    return 'quick';
  }

  // ── Calibration Queries ─────────────────────────────────────────────────

  getCalibration(model: string): ModelCalibration | undefined {
    return this.calibration.models[model];
  }

  getAllCalibrations(): Record<string, ModelCalibration> {
    return { ...this.calibration.models };
  }

  /**
   * Get the suggested role ordering for tier routing based on calibration data.
   * Returns models sorted by score for a given role, best first.
   */
  getRankedModelsForRole(role: ModelRole): Array<{ model: string; score: number }> {
    const entries = Object.values(this.calibration.models)
      .filter((cal) => cal.suggestedRole === role)
      .sort((a, b) => b.overallScore - a.overallScore)
      .map((cal) => ({ model: cal.model, score: cal.overallScore }));
    return entries;
  }

  /**
   * Merge calibration data into a preferences-compatible format.
   * Returns an ordered list of model names for a given role, sorted by
   * calibration score (best first). This can be used to inform the
   * ModelManager's role preference tables without modifying them directly.
   */
  mergeCalibrationIntoPreferences(role: ModelRole): string[] {
    return this.getRankedModelsForRole(role).map((entry) => entry.model);
  }

  /**
   * Remove calibration data for a model.
   */
  removeCalibration(model: string): boolean {
    if (this.calibration.models[model]) {
      delete this.calibration.models[model];
      this.saveCalibration();
      return true;
    }
    return false;
  }

  /**
   * Clear all calibration data.
   */
  clearCalibrations(): void {
    this.calibration.models = {};
    this.saveCalibration();
  }


  // ── Phase Calibration (RC4-3) ────────────────────────────────────────────

  /**
   * Build phase calibrations from all calibrated models.
   * Maps ExecutionPhase to the best-scoring model for that phase's role.
   * plan/revise -> reasoning, build -> coding, review -> quick
   */
  buildPhaseCalibrations(): PhaseCalibration[] {
    const phaseRoleMap: Record<ExecutionPhase, ModelRole> = {
      plan: 'reasoning',
      build: 'coding',
      review: 'quick',
      revise: 'reasoning',
    };

    const calibrations: PhaseCalibration[] = [];
    const mojoStatus = this.client.getStatus();
    const suite = this.calibration.benchmarkSuite || 'standard';

    for (const [phase, role] of Object.entries(phaseRoleMap) as Array<[ExecutionPhase, ModelRole]>) {
      const ranked = this.getRankedModelsForRole(role);
      if (ranked.length > 0) {
        const best = ranked[0];
        calibrations.push({
          phase,
          recommendedModel: best.model,
          recommendedProvider: '', // Will be resolved by ModelManager at lookup time
          score: best.score,
          benchmarkSuite: suite,
          calibratedAt: this.calibration.lastUpdated,
        });
      }
    }

    // Update stored phaseCalibrations
    this.calibration.phaseCalibrations = calibrations;
    this.calibration.mojoDojoVersion = mojoStatus.serverVersion || '';
    this.calibration.benchmarkSuite = suite;
    this.saveCalibration();

    return calibrations;
  }

  /**
   * Get the recommended model for a specific execution phase.
   * Returns undefined if no calibration exists for that phase.
   */
  getPhaseRecommendation(phase: ExecutionPhase): PhaseCalibration | undefined {
    return this.calibration.phaseCalibrations.find((pc) => pc.phase === phase);
  }

  /**
   * Get all phase calibrations.
   */
  getPhaseCalibrations(): PhaseCalibration[] {
    return [...this.calibration.phaseCalibrations];
  }

  /**
   * Check if calibration data is stale (older than 24h).
   */
  isCalibrationStale(): boolean {
    if (Object.keys(this.calibration.models).length === 0) return false; // No data = not stale, just absent
    const lastUpdated = new Date(this.calibration.lastUpdated).getTime();
    return Date.now() - lastUpdated > CALIBRATION_STALE_THRESHOLD_MS;
  }

  /**
   * Get the calibration status for UI display.
   */
  getCalibrationStatus(): CalibrationStatus {
    if (Object.keys(this.calibration.models).length === 0) return 'none';
    if (this.isCalibrationStale()) return 'stale';
    return 'fresh';
  }

  /**
   * Get the last calibration timestamp (ISO string) or null if none.
   */
  getLastCalibrationTime(): string | null {
    if (Object.keys(this.calibration.models).length === 0) return null;
    return this.calibration.lastUpdated;
  }

  /**
   * Get the best model name for a given role from calibration data.
   * Returns null if no calibrated model matches the role.
   */
  getBestModelForRole(role: ModelRole): string | null {
    const ranked = this.getRankedModelsForRole(role);
    return ranked.length > 0 ? ranked[0].model : null;
  }

  /**
   * Reload calibration data from disk (useful after external updates).
   */
  reloadCalibration(): void {
    this.calibration = this.loadCalibration();
  }

  /**
   * Get a serializable snapshot of the routing calibration data
   * for the RoutingCalibrationData type used in the model manager.
   */
  getRoutingCalibrationData(): RoutingCalibrationData | null {
    if (Object.keys(this.calibration.models).length === 0) return null;

    const modelScores: RoutingCalibrationData['modelScores'] = {};
    for (const [modelName, cal] of Object.entries(this.calibration.models)) {
      modelScores[modelName] = {
        overallScore: cal.overallScore,
        suggestedRole: cal.suggestedRole,
        calibratedAt: cal.calibratedAt,
      };
    }

    return {
      version: this.calibration.version,
      timestamp: this.calibration.lastUpdated,
      mojoDojoVersion: this.calibration.mojoDojoVersion,
      benchmarkSuite: this.calibration.benchmarkSuite,
      phaseCalibrations: this.getPhaseCalibrations(),
      modelScores,
    };
  }
}
