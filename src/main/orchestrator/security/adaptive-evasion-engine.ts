import { EvasionMutation } from '../types';

export class AdaptiveEvasionEngine {
  private defenseMap: Map<string, { technique: string; probability: number }[]>;

  constructor() {
    this.defenseMap = this.buildDefenseMap();
  }

  public mutateTechnique(techniqueId: string, detectedDefenses: string[]): EvasionMutation | null {
    const defenseLower = detectedDefenses.map(d => d.toLowerCase());
    const mutations: { mutated: string; bypass: string; conf: number }[] = [];

    // Ported mutation rules from aisec-suite
    const rules: Record<string, { match: string; mutated: string; bypass: string; conf: number }[]> = {
      defender: [
        { match: 'powershell', mutated: 'csharp_inline', bypass: 'amsi_script_block_logging', conf: 0.9 },
        { match: 'process_injection', mutated: 'module_stomping', bypass: 'atp_memory_scan', conf: 0.85 },
        { match: 'mimikatz', mutated: 'bof_sekurlsa', bypass: 'signature_detection', conf: 0.88 },
        { match: 'shellcode', mutated: 'encrypted_shellcode_loader', bypass: 'realtime_protection', conf: 0.82 },
      ],
      amsi: [
        { match: 'powershell', mutated: 'amsi_bypass_then_execute', bypass: 'amsi', conf: 0.92 },
        { match: 'script', mutated: 'obfuscated_script', bypass: 'amsi_content_scan', conf: 0.85 },
      ],
      crowdstrike: [
        { match: 'process_injection', mutated: 'indirect_syscalls_injection', bypass: 'userland_hooks', conf: 0.78 },
        { match: 'powershell', mutated: 'unmanaged_powershell', bypass: 'managed_clr_monitoring', conf: 0.76 },
        { match: 'credential_dump', mutated: 'nanodump', bypass: 'lsass_protection', conf: 0.72 },
      ],
      sentinelone: [
        { match: 'process_injection', mutated: 'module_stomping', bypass: 'behavioral_detection', conf: 0.83 },
        { match: 'shellcode', mutated: 'syscall_randomized_loader', bypass: 'userland_hooks', conf: 0.77 },
      ],
    };

    for (const defense of defenseLower) {
      for (const [product, productRules] of Object.entries(rules)) {
        if (defense.includes(product)) {
          for (const rule of productRules) {
            if (techniqueId.toLowerCase().includes(rule.match)) {
              mutations.push(rule);
            }
          }
        }
      }
    }

    if (mutations.length > 0) {
      mutations.sort((a, b) => b.conf - a.conf);
      const best = mutations[0];
      return {
        originalTechnique: techniqueId,
        mutatedTechnique: best.mutated,
        defenseBypassed: best.bypass,
        confidenceScore: best.conf,
      };
    }

    // Generic fallback if defense is known but no specific technique match
    for (const defense of defenseLower) {
      const chain = this.getEvasionChain(defense);
      if (chain && chain.length > 0) {
        return {
          originalTechnique: techniqueId,
          mutatedTechnique: chain[0].technique,
          defenseBypassed: `generic_evasion_for_${defense}`,
          confidenceScore: chain[0].probability,
        };
      }
    }

    return null;
  }

  public getEvasionChain(product: string) {
    const key = product.toLowerCase();
    for (const [p, chain] of this.defenseMap.entries()) {
      if (key.includes(p)) return chain;
    }
    return null;
  }

  private buildDefenseMap() {
    return new Map([
      ['crowdstrike', [
        { technique: 'sleep_obfuscation_ekko', probability: 0.85 },
        { technique: 'indirect_syscalls', probability: 0.78 },
        { technique: 'thread_stack_spoof', probability: 0.72 },
      ]],
      ['defender', [
        { technique: 'amsi_patch', probability: 0.92 },
        { technique: 'etw_blind', probability: 0.88 },
        { technique: 'clm_escape', probability: 0.81 },
      ]],
      ['sentinelone', [
        { technique: 'module_stomping', probability: 0.83 },
        { technique: 'syscall_randomization', probability: 0.77 },
        { technique: 'unhook_ntdll', probability: 0.71 },
      ]],
    ]);
  }
}
