/**
 * autoresearch-presets.ts — Curated, read-only evaluation presets for AutoResearch.
 *
 * Each preset provides a safe local-only test/benchmark command, metric name,
 * metric extraction regex (1 numeric capture group), and optimization direction.
 * None of these presets push, publish, or invoke external network mutations.
 */

export interface AutoResearchEvalPreset {
  id: string;
  label: string;
  ecosystem: string;
  description: string;
  evalCommand: string;
  metricName: string;
  metricRegex: string;
  metricDirection: 'lower' | 'higher';
  sampleOutput: string;
}

export const AUTORESEARCH_EVAL_PRESETS: readonly AutoResearchEvalPreset[] = [
  {
    id: 'vitest-pass-count',
    label: 'Vitest Passing Tests',
    ecosystem: 'Node / TypeScript',
    description: 'Maximize passing Vitest test count (runs local vitest without watch mode).',
    evalCommand: 'npx vitest run',
    metricName: 'tests_passed',
    metricRegex: 'Tests\\s+(\\d+)\\s+passed',
    metricDirection: 'higher',
    sampleOutput: 'Tests  42 passed (42)',
  },
  {
    id: 'pytest-pass-count',
    label: 'Pytest Passing Tests',
    ecosystem: 'Python',
    description: 'Maximize passing pytest test count.',
    evalCommand: 'pytest -q',
    metricName: 'pytest_passed',
    metricRegex: '(\\d+)\\s+passed',
    metricDirection: 'higher',
    sampleOutput: '18 passed in 0.42s',
  },
  {
    id: 'cargo-test-pass',
    label: 'Cargo Test Passing',
    ecosystem: 'Rust',
    description: 'Maximize passing Rust cargo test count.',
    evalCommand: 'cargo test',
    metricName: 'cargo_passed',
    metricRegex: 'test result: ok\\.\\s+(\\d+)\\s+passed',
    metricDirection: 'higher',
    sampleOutput: 'test result: ok. 27 passed; 0 failed; 0 ignored',
  },
  {
    id: 'go-bench-ns',
    label: 'Go Benchmark (ns/op)',
    ecosystem: 'Go',
    description: 'Minimize nanoseconds per operation from `go test -bench`.',
    evalCommand: 'go test -bench=. -benchtime=1s ./...',
    metricName: 'ns_per_op',
    metricRegex: '([0-9]+(?:\\.[0-9]+)?)\\s+ns/op',
    metricDirection: 'lower',
    sampleOutput: 'BenchmarkParse-8   100000   124.5 ns/op',
  },
  {
    id: 'val-bpb-ml',
    label: 'ML Validation Loss / BPB',
    ecosystem: 'Python / ML',
    description: 'Minimize validation bits-per-byte (`val_bpb`) printed by a training script.',
    evalCommand: 'python3 train.py --eval-only',
    metricName: 'val_bpb',
    metricRegex: 'val_bpb[:\\s=]+([0-9]+(?:\\.[0-9]+)?)',
    metricDirection: 'lower',
    sampleOutput: 'step 100 | val_bpb: 1.0842',
  },
];

/** Extract the numeric metric matched by a preset's regex, or null when missing/invalid. */
export function extractPresetMetric(preset: AutoResearchEvalPreset, output: string): number | null {
  if (!output || typeof output !== 'string') return null;
  try {
    const re = new RegExp(preset.metricRegex, 'm');
    const match = re.exec(output);
    if (!match || !match[1]) return null;
    const value = Number.parseFloat(match[1]);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

export function getAutoResearchPresetById(id: string): AutoResearchEvalPreset | undefined {
  return AUTORESEARCH_EVAL_PRESETS.find((p) => p.id === id);
}
