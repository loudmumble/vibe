import { create } from 'zustand';

export interface TargetProtections {
  nx?: boolean;
  pie?: boolean;
  canary?: boolean;
  relro?: string;
}

export interface TargetSymbol {
  name: string;
  address: string;
  size?: number;
}

export interface TargetSelectedFunction {
  name: string;
  address?: string;
  decompiled?: string;
}

export interface TargetCrashContext {
  signal?: string;
  faultingAddress?: string;
  registers?: Record<string, string>;
  backtrace?: string[];
  rawOutput?: string;
  capturedAt: number;
}

export interface TargetGadget {
  address: string;
  instructions: string;
}

export interface TargetStoreState {
  binaryPath: string | null;
  arch: string | null;
  bits: 32 | 64 | null;
  protections: TargetProtections | null;
  symbols: TargetSymbol[];
  breakpoints: string[];
  selectedFunction: TargetSelectedFunction | null;
  crashContext: TargetCrashContext | null;
  gadgets: TargetGadget[];

  setTarget: (
    binaryPath: string,
    meta?: { arch?: string; bits?: 32 | 64; protections?: TargetProtections },
  ) => void;
  setProtections: (protections: TargetProtections) => void;
  setSymbols: (symbols: TargetSymbol[]) => void;
  selectFunction: (fn: TargetSelectedFunction | null) => void;
  addBreakpoint: (addrOrSym: string) => void;
  removeBreakpoint: (addrOrSym: string) => void;
  recordCrash: (ctx: TargetCrashContext) => void;
  setGadgets: (gadgets: TargetGadget[]) => void;
  buildAgentContextPrompt: () => string;
  reset: () => void;
}

const CRASH_SIGNAL_RE = /\b(SIGSEGV|SIGABRT|SIGILL|SIGBUS|SIGFPE)\b/;
const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const REGISTER_NAMES = [
  'rip',
  'rsp',
  'rbp',
  'rax',
  'rbx',
  'rcx',
  'rdx',
  'rdi',
  'rsi',
  'eip',
  'esp',
  'ebp',
  'pc',
  'sp',
] as const;

const REGISTER_LINE_RE = new RegExp(
  `\\b(${REGISTER_NAMES.join('|')})\\b\\s*(?:[:=]\\s*|\\s+)(0x[0-9a-fA-F]+)`,
  'gi',
);

const DECOMPILED_SNIPPET_MAX_CHARS = 1500;
const MAX_PROMPT_GADGETS = 10;

export function parseGdbCrashOutput(raw: string): TargetCrashContext | null {
  if (!raw || typeof raw !== 'string') return null;

  const clean = raw.replace(ANSI_ESCAPE_RE, '');
  const signalMatch = clean.match(CRASH_SIGNAL_RE);
  if (!signalMatch) return null;

  const signal = signalMatch[1];
  const lines = clean.split(/\r?\n/);

  const registers: Record<string, string> = {};
  const backtrace: string[] = [];
  let faultingAddress: string | undefined;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (/^#\d+\s+/.test(trimmed)) {
      backtrace.push(trimmed);
    }

    if (!faultingAddress) {
      const stopAddrMatch = trimmed.match(/^(0x[0-9a-fA-F]+)\s+in\b/);
      if (stopAddrMatch) {
        faultingAddress = stopAddrMatch[1];
      }
    }

    REGISTER_LINE_RE.lastIndex = 0;
    let regMatch: RegExpExecArray | null;
    while ((regMatch = REGISTER_LINE_RE.exec(trimmed)) !== null) {
      const regName = regMatch[1].toLowerCase();
      registers[regName] = regMatch[2];
    }
  }

  if (!faultingAddress) {
    const afterSignal = clean.slice(signalMatch.index ?? 0);
    const addrMatch = afterSignal.match(/\b(0x[0-9a-fA-F]+)\b/);
    if (addrMatch) {
      faultingAddress = addrMatch[1];
    } else {
      faultingAddress = registers.rip ?? registers.eip ?? registers.pc;
    }
  }

  const ctx: TargetCrashContext = {
    signal,
    rawOutput: raw,
    capturedAt: Date.now(),
  };

  if (faultingAddress) {
    ctx.faultingAddress = faultingAddress;
  }
  if (Object.keys(registers).length > 0) {
    ctx.registers = registers;
  }
  if (backtrace.length > 0) {
    ctx.backtrace = backtrace;
  }

  return ctx;
}

const INITIAL_STATE = {
  binaryPath: null as string | null,
  arch: null as string | null,
  bits: null as 32 | 64 | null,
  protections: null as TargetProtections | null,
  symbols: [] as TargetSymbol[],
  breakpoints: [] as string[],
  selectedFunction: null as TargetSelectedFunction | null,
  crashContext: null as TargetCrashContext | null,
  gadgets: [] as TargetGadget[],
};

export const useTargetStore = create<TargetStoreState>()((set, get) => ({
  ...INITIAL_STATE,

  setTarget: (binaryPath, meta) =>
    set((state) => {
      const isDifferentTarget = state.binaryPath !== binaryPath;
      if (isDifferentTarget) {
        return {
          binaryPath,
          arch: meta?.arch ?? null,
          bits: meta?.bits ?? null,
          protections: meta?.protections ? { ...meta.protections } : null,
          symbols: [],
          breakpoints: [],
          selectedFunction: null,
          crashContext: null,
          gadgets: [],
        };
      }
      return {
        binaryPath,
        arch: meta?.arch ?? state.arch,
        bits: meta?.bits ?? state.bits,
        protections: meta?.protections
          ? { ...(state.protections ?? {}), ...meta.protections }
          : state.protections,
      };
    }),

  setProtections: (protections) => set({ protections: { ...protections } }),

  setSymbols: (symbols) => set({ symbols: [...symbols] }),

  selectFunction: (fn) => set({ selectedFunction: fn ? { ...fn } : null }),

  addBreakpoint: (addrOrSym) =>
    set((state) => {
      const normalized = addrOrSym.trim();
      if (!normalized || state.breakpoints.includes(normalized)) {
        return state;
      }
      return { breakpoints: [...state.breakpoints, normalized] };
    }),

  removeBreakpoint: (addrOrSym) =>
    set((state) => {
      const normalized = addrOrSym.trim();
      return {
        breakpoints: state.breakpoints.filter((bp) => bp !== normalized),
      };
    }),

  recordCrash: (ctx) => set({ crashContext: { ...ctx } }),

  setGadgets: (gadgets) => set({ gadgets: [...gadgets] }),

  buildAgentContextPrompt: () => {
    const state = get();
    const sections: string[] = [];

    if (
      !state.binaryPath &&
      !state.arch &&
      !state.bits &&
      !state.protections &&
      !state.selectedFunction &&
      state.breakpoints.length === 0 &&
      !state.crashContext &&
      state.gadgets.length === 0
    ) {
      return '';
    }

    sections.push('## Active Target Context');

    if (state.binaryPath) {
      sections.push(`- **Binary**: \`${state.binaryPath}\``);
    }

    if (state.arch || state.bits) {
      const archParts: string[] = [];
      if (state.arch) archParts.push(state.arch);
      if (state.bits) archParts.push(`${state.bits}-bit`);
      sections.push(`- **Architecture**: ${archParts.join(' / ')}`);
    }

    if (state.protections) {
      const p = state.protections;
      const flags: string[] = [];
      if (typeof p.nx === 'boolean') flags.push(`NX: ${p.nx ? 'enabled' : 'disabled'}`);
      if (typeof p.pie === 'boolean') flags.push(`PIE: ${p.pie ? 'enabled' : 'disabled'}`);
      if (typeof p.canary === 'boolean') flags.push(`Canary: ${p.canary ? 'enabled' : 'disabled'}`);
      if (p.relro) flags.push(`RELRO: ${p.relro}`);
      if (flags.length > 0) {
        sections.push(`- **Protections**: ${flags.join(', ')}`);
      }
    }

    if (state.selectedFunction) {
      const fn = state.selectedFunction;
      const header = fn.address
        ? `### Selected Function: \`${fn.name}\` (${fn.address})`
        : `### Selected Function: \`${fn.name}\``;
      const fnLines = [header];
      if (fn.decompiled) {
        const snippet =
          fn.decompiled.length > DECOMPILED_SNIPPET_MAX_CHARS
            ? `${fn.decompiled.slice(0, DECOMPILED_SNIPPET_MAX_CHARS)}\n// ... (truncated)`
            : fn.decompiled;
        fnLines.push('```c', snippet, '```');
      }
      sections.push(fnLines.join('\n'));
    }

    if (state.breakpoints.length > 0) {
      sections.push(
        `### Breakpoints\n${state.breakpoints.map((bp) => `- \`${bp}\``).join('\n')}`,
      );
    }

    if (state.crashContext) {
      const crash = state.crashContext;
      const crashLines: string[] = ['### Crash Context'];
      if (crash.signal) {
        crashLines.push(`- **Signal**: ${crash.signal}`);
      }
      if (crash.faultingAddress) {
        crashLines.push(`- **Faulting Address**: \`${crash.faultingAddress}\``);
      }
      if (crash.registers && Object.keys(crash.registers).length > 0) {
        const regList = Object.entries(crash.registers)
          .map(([reg, val]) => `${reg}=${val}`)
          .join(', ');
        crashLines.push(`- **Registers**: \`${regList}\``);
      }
      if (crash.backtrace && crash.backtrace.length > 0) {
        crashLines.push(
          '- **Backtrace**:',
          '```',
          ...crash.backtrace,
          '```',
        );
      }
      sections.push(crashLines.join('\n'));
    }

    if (state.gadgets.length > 0) {
      const topGadgets = state.gadgets.slice(0, MAX_PROMPT_GADGETS);
      const gadgetLines = [
        `### Top Gadgets (${topGadgets.length} of ${state.gadgets.length})`,
        ...topGadgets.map((g) => `- \`${g.address}\`: \`${g.instructions}\``),
      ];
      sections.push(gadgetLines.join('\n'));
    }

    return sections.join('\n\n');
  },

  reset: () => set({ ...INITIAL_STATE }),
}));
