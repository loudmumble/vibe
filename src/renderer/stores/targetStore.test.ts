import { beforeEach, describe, expect, it } from 'vitest';
import {
  parseGdbCrashOutput,
  useTargetStore,
  type TargetGadget,
} from './targetStore';

describe('targetStore', () => {
  beforeEach(() => {
    useTargetStore.getState().reset();
  });

  describe('setTarget', () => {
    it('sets binaryPath and metadata', () => {
      useTargetStore.getState().setTarget('/tmp/vuln', {
        arch: 'x86_64',
        bits: 64,
        protections: { nx: true, pie: false, canary: false, relro: 'Partial' },
      });

      const state = useTargetStore.getState();
      expect(state.binaryPath).toBe('/tmp/vuln');
      expect(state.arch).toBe('x86_64');
      expect(state.bits).toBe(64);
      expect(state.protections).toEqual({
        nx: true,
        pie: false,
        canary: false,
        relro: 'Partial',
      });
    });

    it('resets stale symbols, breakpoints, selectedFunction, crashContext, and gadgets when switching targets', () => {
      const store = useTargetStore.getState();
      store.setTarget('/tmp/binary_a', { arch: 'x86_64', bits: 64 });
      store.setSymbols([{ name: 'vuln', address: '0x401186', size: 64 }]);
      store.addBreakpoint('vuln');
      store.selectFunction({ name: 'vuln', address: '0x401186', decompiled: 'void vuln() {}' });
      store.recordCrash({ signal: 'SIGSEGV', faultingAddress: '0x41414141', capturedAt: 12345 });
      store.setGadgets([{ address: '0x401234', instructions: 'pop rdi ; ret' }]);

      store.setTarget('/tmp/binary_b', { arch: 'aarch64', bits: 64 });

      const next = useTargetStore.getState();
      expect(next.binaryPath).toBe('/tmp/binary_b');
      expect(next.arch).toBe('aarch64');
      expect(next.bits).toBe(64);
      expect(next.protections).toBeNull();
      expect(next.symbols).toEqual([]);
      expect(next.breakpoints).toEqual([]);
      expect(next.selectedFunction).toBeNull();
      expect(next.crashContext).toBeNull();
      expect(next.gadgets).toEqual([]);
    });

    it('preserves existing session data when re-setting the same binaryPath with updated metadata', () => {
      const store = useTargetStore.getState();
      store.setTarget('/tmp/binary_a', { arch: 'x86_64' });
      store.addBreakpoint('main');
      store.setTarget('/tmp/binary_a', { bits: 64, protections: { nx: true } });

      const next = useTargetStore.getState();
      expect(next.binaryPath).toBe('/tmp/binary_a');
      expect(next.arch).toBe('x86_64');
      expect(next.bits).toBe(64);
      expect(next.protections).toEqual({ nx: true });
      expect(next.breakpoints).toEqual(['main']);
    });
  });

  describe('breakpoints', () => {
    it('deduplicates trimmed non-empty breakpoints and supports removal', () => {
      const store = useTargetStore.getState();
      store.addBreakpoint('  main  ');
      store.addBreakpoint('main');
      store.addBreakpoint('0x401186');
      store.addBreakpoint('   ');
      store.addBreakpoint('');

      expect(useTargetStore.getState().breakpoints).toEqual(['main', '0x401186']);

      store.removeBreakpoint(' main ');
      expect(useTargetStore.getState().breakpoints).toEqual(['0x401186']);

      store.removeBreakpoint('0x401186');
      expect(useTargetStore.getState().breakpoints).toEqual([]);
    });
  });

  describe('parseGdbCrashOutput', () => {
    it('parses realistic GDB SIGSEGV output with registers and backtrace', () => {
      const gdbOutput = `
Program received signal SIGSEGV, Segmentation fault.
0x0000000000401186 in vuln () at vuln.c:14
14      strcpy(buf, input);
(gdb) info registers
rax            0x0                 0
rbx            0x7fffffffe1c8      140737488347592
rcx            0x7ffff7e1b990      140737352153488
rdx            0x4141414141414141  4702111234474983745
rsi            0x7fffffffdf00      140737488346880
rdi            0x7fffffffde80      140737488346752
rbp            0x4141414141414141  0x4141414141414141
rsp            0x7fffffffdec8      0x7fffffffdec8
rip            0x401186            0x401186 <vuln+34>
(gdb) bt
#0  0x0000000000401186 in vuln () at vuln.c:14
#1  0x00000000004011c2 in main (argc=2, argv=0x7fffffffe1c8) at vuln.c:22
(gdb)
`;

      const parsed = parseGdbCrashOutput(gdbOutput);
      expect(parsed).not.toBeNull();
      expect(parsed?.signal).toBe('SIGSEGV');
      expect(parsed?.faultingAddress).toBe('0x0000000000401186');
      expect(parsed?.registers).toMatchObject({
        rax: '0x0',
        rbx: '0x7fffffffe1c8',
        rcx: '0x7ffff7e1b990',
        rdx: '0x4141414141414141',
        rsi: '0x7fffffffdf00',
        rdi: '0x7fffffffde80',
        rbp: '0x4141414141414141',
        rsp: '0x7fffffffdec8',
        rip: '0x401186',
      });
      expect(parsed?.backtrace).toEqual([
        '#0  0x0000000000401186 in vuln () at vuln.c:14',
        '#1  0x00000000004011c2 in main (argc=2, argv=0x7fffffffe1c8) at vuln.c:22',
      ]);
      expect(parsed?.rawOutput).toBe(gdbOutput);
      expect(typeof parsed?.capturedAt).toBe('number');
    });

    it('returns null when no crash signal is present', () => {
      const normalOutput = `
Breakpoint 1, main () at vuln.c:20
20      vuln();
(gdb)
`;
      expect(parseGdbCrashOutput(normalOutput)).toBeNull();
      expect(parseGdbCrashOutput('')).toBeNull();
    });
  });

  describe('buildAgentContextPrompt', () => {
    it('returns empty string when store is empty', () => {
      expect(useTargetStore.getState().buildAgentContextPrompt()).toBe('');
    });

    it('formats structured markdown with target info, truncated decompiled code, crash, and top 10 gadgets', () => {
      const store = useTargetStore.getState();
      store.setTarget('/opt/challenges/ropme', {
        arch: 'x86_64',
        bits: 64,
        protections: { nx: true, pie: false, canary: false, relro: 'Full' },
      });
      store.addBreakpoint('vuln');
      store.addBreakpoint('0x401190');

      const longDecompiled = 'void vuln() {\n' + '  char buf[64];\n'.repeat(200) + '}';
      store.selectFunction({
        name: 'vuln',
        address: '0x401186',
        decompiled: longDecompiled,
      });

      store.recordCrash({
        signal: 'SIGSEGV',
        faultingAddress: '0x0000000000401186',
        registers: { rip: '0x401186', rsp: '0x7fffffffdec8', rbp: '0x4141414141414141' },
        backtrace: ['#0  0x0000000000401186 in vuln ()'],
        capturedAt: Date.now(),
      });

      const gadgets: TargetGadget[] = Array.from({ length: 15 }, (_, i) => ({
        address: `0x4012${(i + 10).toString(16)}`,
        instructions: `pop r${i} ; ret`,
      }));
      store.setGadgets(gadgets);

      const prompt = useTargetStore.getState().buildAgentContextPrompt();

      expect(prompt).toContain('## Active Target Context');
      expect(prompt).toContain('/opt/challenges/ropme');
      expect(prompt).toContain('x86_64 / 64-bit');
      expect(prompt).toContain('NX: enabled');
      expect(prompt).toContain('PIE: disabled');
      expect(prompt).toContain('Canary: disabled');
      expect(prompt).toContain('RELRO: Full');
      expect(prompt).toContain('### Selected Function: `vuln` (0x401186)');
      expect(prompt).toContain('// ... (truncated)');
      expect(prompt).toContain('### Breakpoints');
      expect(prompt).toContain('`vuln`');
      expect(prompt).toContain('`0x401190`');
      expect(prompt).toContain('### Crash Context');
      expect(prompt).toContain('SIGSEGV');
      expect(prompt).toContain('rip=0x401186');
      expect(prompt).toContain('#0  0x0000000000401186 in vuln ()');
      expect(prompt).toContain('### Top Gadgets (10 of 15)');
      expect(prompt).toContain('pop r0 ; ret');
      expect(prompt).toContain('pop r9 ; ret');
      expect(prompt).not.toContain('pop r10 ; ret');
    });
  });
});
