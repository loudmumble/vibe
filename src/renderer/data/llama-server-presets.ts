/**
 * llama-server-presets.ts
 *
 * Optimized llama-server startup commands for different use cases.
 * Each preset is tailored for specific Vibe agent tasks to maximize
 * model performance, VRAM utilization, and inference quality.
 *
 * Usage: Copy the command and run in terminal before connecting Vibe.
 */

export interface LlamaServerPreset {
  id: string;
  name: string;
  description: string;
  category: 'coding' | 'agentic' | 'reasoning' | 'general' | 'embedding' | 'vision';
  thinking: 'on' | 'off' | 'auto';
  command: string;
  notes: string[];
  vramRequirement: string;
  recommendedModels: string[];
}

export const LLAMA_SERVER_PRESETS: LlamaServerPreset[] = [
  // ═══════════════════════════════════════════════════════════════════════════════
  // CODING TASKS - Optimized for code generation, editing, and analysis
  // ═══════════════════════════════════════════════════════════════════════════════
  {
    id: 'coding-fast',
    name: 'Coding — Fast Output',
    description: 'Optimized for rapid code generation with thinking OFF. Maximizes tokens/second for coding tasks where CoT overhead isn\'t needed.',
    category: 'coding',
    thinking: 'off',
    command: `llama-server \\
  -hf unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0 \\
  --port 11435 \\
  --host 0.0.0.0 \\
  --ctx-size 32768 \\
  --batch-size 4096 \\
  --ubatch-size 2048 \\
  --n-gpu-layers 999 \\
  --flash-attn on \\
  --parallel 1 \\
  --slots \\
  --cache-type-k q8_0 \\
  --cache-type-v q8_0 \\
  --reasoning off \\
  --fit on`,
    notes: [
      'Smaller context (32K) loads faster and uses less VRAM',
      'Larger batch sizes (4096/2048) maximize GPU utilization for code',
      'Reasoning OFF eliminates CoT overhead — code models don\'t need it',
      'Best for: code generation, refactoring, debugging, file edits',
    ],
    vramRequirement: '~22GB (Q8_0 35B)',
    recommendedModels: [
      'unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0',
      'unsloth/Qwen3-coder-30B-A3B-GGUF:Q8_0',
      'bartowski/Qwen2.5-Coder-32B-Instruct-GGUF:Q4_K_M',
    ],
  },
  {
    id: 'coding-deep',
    name: 'Coding — Deep Analysis',
    description: 'For complex code analysis, architecture review, and multi-file refactoring where larger context is needed.',
    category: 'coding',
    thinking: 'auto',
    command: `llama-server \\
  -hf unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0 \\
  --port 11435 \\
  --host 0.0.0.0 \\
  --ctx-size 65536 \\
  --batch-size 2048 \\
  --ubatch-size 1024 \\
  --n-gpu-layers 999 \\
  --flash-attn on \\
  --parallel 1 \\
  --slots \\
  --cache-type-k q8_0 \\
  --cache-type-v q8_0 \\
  --reasoning auto \\
  --fit on`,
    notes: [
      'Larger context (64K) for multi-file analysis',
      'Reduced batch sizes to accommodate larger context in VRAM',
      'Reasoning AUTO lets model decide when CoT helps',
      'Best for: architecture review, codebase analysis, large refactors',
    ],
    vramRequirement: '~28GB (Q8_0 35B)',
    recommendedModels: [
      'unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0',
      'unsloth/Qwen3.6-27B-GGUF:Q8_0',
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════════
  // AGENTIC / COMPUTER USE - Optimized for tool calling and agent workflows
  // ═══════════════════════════════════════════════════════════════════════════════
  {
    id: 'agentic-reliable',
    name: 'Agentic — Reliable Tool Calling',
    description: 'Optimized for Vibe\'s agentic workflows. Maximizes tool call accuracy and multi-step reasoning reliability.',
    category: 'agentic',
    thinking: 'on',
    command: `llama-server \\
  -hf unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0 \\
  --port 11435 \\
  --host 0.0.0.0 \\
  --ctx-size 262144 \\
  --batch-size 2048 \\
  --ubatch-size 1024 \\
  --n-gpu-layers 999 \\
  --flash-attn on \\
  --parallel 1 \\
  --slots \\
  --cache-type-k q8_0 \\
  --cache-type-v q8_0 \\
  --reasoning on \\
  --image-min-tokens 1024 \\
  --fit on`,
    notes: [
      'Full context (256K) for long agent conversations with history',
      'Thinking ON enables CoT for complex multi-step planning',
      'Smaller batches to fit massive context in VRAM',
      'image-min-tokens reserved for vision tasks if needed',
      'Best for: orchestrator agents, complex research, multi-tool workflows',
    ],
    vramRequirement: '~30GB (Q8_0 35B)',
    recommendedModels: [
      'unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0',
      'unsloth/Qwen3.5-35B-A3B-GGUF:Q8_0',
      'bartowski/Qwen3-235B-A22B-Instruct-2507-GGUF:Q4_K_M (2x GPU)',
    ],
  },
  {
    id: 'agentic-fast',
    name: 'Agentic — Fast Iteration',
    description: 'Balance between tool calling reliability and speed. Good for iterative development where quick feedback matters.',
    category: 'agentic',
    thinking: 'auto',
    command: `llama-server \\
  -hf unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0 \\
  --port 11435 \\
  --host 0.0.0.0 \\
  --ctx-size 65536 \\
  --batch-size 4096 \\
  --ubatch-size 2048 \\
  --n-gpu-layers 999 \\
  --flash-attn on \\
  --parallel 1 \\
  --slots \\
  --cache-type-k q8_0 \\
  --cache-type-v q8_0 \\
  --reasoning auto \\
  --fit on`,
    notes: [
      'Moderate context (64K) — enough for most agent tasks',
      'Larger batches for faster inference',
      'Reasoning AUTO — model uses CoT only when needed',
      'Best for: iterative coding, quick fixes, standard agent tasks',
    ],
    vramRequirement: '~26GB (Q8_0 35B)',
    recommendedModels: [
      'unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0',
      'unsloth/Qwen3.6-9B-GGUF:Q8_0 (faster, less capable)',
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════════
  // REASONING / THINKING - Optimized for complex problem-solving with CoT
  // ═══════════════════════════════════════════════════════════════════════════════
  {
    id: 'reasoning-full',
    name: 'Reasoning — Full CoT',
    description: 'Maximum reasoning capability with extended thinking. For complex math, logic, security analysis, and research.',
    category: 'reasoning',
    thinking: 'on',
    command: `llama-server \\
  -hf unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0 \\
  --port 11435 \\
  --host 0.0.0.0 \\
  --ctx-size 131072 \\
  --batch-size 1024 \\
  --ubatch-size 512 \\
  --n-gpu-layers 999 \\
  --flash-attn on \\
  --parallel 1 \\
  --slots \\
  --cache-type-k q8_0 \\
  --cache-type-v q8_0 \\
  --reasoning on \\
  --image-min-tokens 4096 \\
  --fit on`,
    notes: [
      'Large reasoning token budget (image-min-tokens 4096)',
      'Smaller batches to maximize VRAM for thinking tokens',
      'Thinking ON with full budget for deep CoT',
      'Best for: CTF challenges, exploit development, math proofs, research',
    ],
    vramRequirement: '~32GB (Q8_0 35B)',
    recommendedModels: [
      'unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0',
      'unsloth/Qwen3.5-32B-Thinking-GGUF:Q8_0',
      'bartowski/DeepSeek-R1-Distill-Qwen-32B-GGUF:Q4_K_M',
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════════
  // GENERAL CHAT - Balanced defaults for everyday use
  // ═══════════════════════════════════════════════════════════════════════════════
  {
    id: 'general-balanced',
    name: 'General — Balanced',
    description: 'Good all-around preset for chat, Q&A, and mixed workloads. Balanced speed and quality.',
    category: 'general',
    thinking: 'auto',
    command: `llama-server \\
  -hf unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0 \\
  --port 11435 \\
  --host 0.0.0.0 \\
  --ctx-size 32768 \\
  --batch-size 2048 \\
  --ubatch-size 1024 \\
  --n-gpu-layers 999 \\
  --flash-attn on \\
  --parallel 1 \\
  --slots \\
  --cache-type-k q8_0 \\
  --cache-type-v q8_0 \\
  --reasoning auto \\
  --fit on`,
    notes: [
      'Standard context (32K) — fast loading, good for most tasks',
      'Moderate batch sizes for balanced throughput',
      'Reasoning AUTO for flexibility',
      'Best for: general chat, Q&A, mixed workloads',
    ],
    vramRequirement: '~22GB (Q8_0 35B)',
    recommendedModels: [
      'unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0',
      'unsloth/Qwen3.6-9B-GGUF:Q8_0 (faster)',
      'bartowski/Qwen3-8B-GGUF:Q4_K_M (4GB VRAM)',
    ],
  },
  {
    id: 'general-low-vram',
    name: 'General — Low VRAM (4-8GB)',
    description: 'For smaller GPUs. Uses quantized smaller models with reduced context.',
    category: 'general',
    thinking: 'off',
    command: `llama-server \\
  -hf unsloth/Qwen3.6-4B-GGUF:Q4_K_M \\
  --port 11435 \\
  --host 0.0.0.0 \\
  --ctx-size 8192 \\
  --batch-size 1024 \\
  --ubatch-size 512 \\
  --n-gpu-layers 999 \\
  --flash-attn on \\
  --parallel 1 \\
  --slots \\
  --reasoning off \\
  --fit on`,
    notes: [
      'Small model (4B) fits in 4GB VRAM',
      'Minimal context (8K) for low VRAM',
      'Reasoning OFF for speed on small models',
      'Best for: testing, low-end GPUs, embedded systems',
    ],
    vramRequirement: '~4GB (Q4_K_M 4B)',
    recommendedModels: [
      'unsloth/Qwen3.6-4B-GGUF:Q4_K_M',
      'unsloth/Qwen3.6-2B-GGUF:Q4_K_M',
      'unsloth/Qwen3.5-0.8B-GGUF:Q4_K_M (CPU only)',
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════════
  // EMBEDDING - For semantic search and RAG
  // ═══════════════════════════════════════════════════════════════════════════════
  {
    id: 'embedding',
    name: 'Embeddings — Vector Generation',
    description: 'For generating embeddings with --embedding flag. Disables causal LM, maximizes embedding throughput.',
    category: 'embedding',
    thinking: 'off',
    command: `llama-server \\
  -hf bartowski/Qwen3.5-Embedding-0.6B-GGUF:Q8_0 \\
  --port 11436 \\
  --host 0.0.0.0 \\
  --ctx-size 8192 \\
  --batch-size 4096 \\
  --ubatch-size 2048 \\
  --n-gpu-layers 999 \\
  --flash-attn on \\
  --parallel 4 \\
  --slots \\
  --embedding \\
  --fit on`,
    notes: [
      'Use --embedding flag (disables causal LM)',
      'Dedicated embedding model recommended',
      'Higher parallelism (4) for batch embedding',
      'Separate port from chat model',
      'Best for: semantic search, RAG, code search',
    ],
    vramRequirement: '~2GB (Q8_0 0.6B)',
    recommendedModels: [
      'bartowski/Qwen3.5-Embedding-0.6B-GGUF:Q8_0',
      'nomic-ai/nomic-embed-text-v1.5-GGUF:Q8_0',
      'mixedbread-ai/mxbai-embed-large-v1-GGUF:Q8_0',
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════════
  // VISION - For image analysis tasks
  // ═══════════════════════════════════════════════════════════════════════════════
  {
    id: 'vision',
    name: 'Vision — Image Analysis',
    description: 'Optimized for multimodal models with image input capability.',
    category: 'vision',
    thinking: 'auto',
    command: `llama-server \\
  -hf unsloth/Qwen3.6-VL-35B-A3B-GGUF:Q8_0 \\
  --port 11435 \\
  --host 0.0.0.0 \\
  --ctx-size 65536 \\
  --batch-size 2048 \\
  --ubatch-size 1024 \\
  --n-gpu-layers 999 \\
  --flash-attn on \\
  --parallel 1 \\
  --slots \\
  --cache-type-k q8_0 \\
  --cache-type-v q8_0 \\
  --reasoning auto \\
  --image-min-tokens 2048 \\
  --fit on`,
    notes: [
      'Requires VL (Vision-Language) model variant',
      'image-min-tokens reserves budget for image tokens',
      'Vision processing is token-heavy — larger reservation helps',
      'Best for: screenshot analysis, UI understanding, document parsing',
    ],
    vramRequirement: '~32GB (Q8_0 35B VL)',
    recommendedModels: [
      'unsloth/Qwen3.6-VL-35B-A3B-GGUF:Q8_0',
      'bartowski/Qwen2.5-VL-32B-Instruct-GGUF:Q4_K_M',
    ],
  },
];

// ─── Parameter Reference ───────────────────────────────────────────────────────

export const PARAMETER_REFERENCE = [
  {
    param: '--ctx-size',
    description: 'Context window size in tokens',
    impact: 'Higher = more history but slower load + more VRAM',
    recommendation: '32768 for coding, 65536 for agentic, 131072+ for deep reasoning',
  },
  {
    param: '--batch-size',
    description: 'Prompt processing batch size',
    impact: 'Higher = faster prompt processing, more VRAM',
    recommendation: '4096 for coding, 2048 for agentic, 1024 for reasoning',
  },
  {
    param: '--ubatch-size',
    description: 'Physical micro-batch size (sub-batch of batch-size)',
    impact: 'Affects parallel prompt processing efficiency',
    recommendation: 'Half of batch-size typically optimal',
  },
  {
    param: '--n-gpu-layers',
    description: 'Number of layers to offload to GPU',
    impact: '999 = offload everything to GPU (max speed)',
    recommendation: '999 for full GPU, lower if OOM',
  },
  {
    param: '--flash-attn',
    description: 'Flash Attention 2 support',
    impact: 'Significantly faster attention, less VRAM',
    recommendation: 'Always on if GPU supports it',
  },
  {
    param: '--parallel',
    description: 'Number of parallel inference slots',
    impact: 'Higher = multiple concurrent requests, more VRAM',
    recommendation: '1 for single user, 2-4 for API serving',
  },
  {
    param: '--cache-type-k',
    description: 'KV cache quantization for keys',
    impact: 'q8_0 reduces VRAM ~50% with minimal quality loss',
    recommendation: 'q8_0 for most cases, q4_0 for low VRAM',
  },
  {
    param: '--cache-type-v',
    description: 'KV cache quantization for values',
    impact: 'q8_0 reduces VRAM ~50% with minimal quality loss',
    recommendation: 'q8_0 for most cases, q4_0 for low VRAM',
  },
  {
    param: '--reasoning',
    description: 'Control thinking/reasoning output',
    impact: 'on = CoT enabled, off = no CoT, auto = model decides',
    recommendation: 'off for coding, on for agentic, auto for general',
  },
  {
    param: '--image-min-tokens',
    description: 'Minimum tokens reserved for image processing',
    impact: 'Higher = better image understanding, less for text',
    recommendation: '1024-4096 depending on image detail needs',
  },
  {
    param: '--fit',
    description: 'Auto-fit to available VRAM',
    impact: 'Automatically adjusts layers to fit GPU',
    recommendation: 'Always on unless you need exact layer control',
  },
  {
    param: '--embedding',
    description: 'Enable embedding mode (disables LM)',
    impact: 'Optimized for vector generation, not text generation',
    recommendation: 'Only for embedding models, separate server instance',
  },
];

// ─── VRAM Calculator ──────────────────────────────────────────────────────────

/**
 * Estimate VRAM usage for a given model size and context.
 * Rough estimates for Q8_0 quantization with KV cache quantization.
 */
export function estimateVRAM(modelParamsB: number, ctxSize: number): string {
  // Model weights: ~1 byte per param for Q8_0
  const modelVRAM = modelParamsB;
  // KV cache: ~2 bytes per param per context token (q8_0 cache)
  const kvCache = (modelParamsB * ctxSize * 2) / 1e9;
  // Overhead
  const overhead = 1;

  const total = modelVRAM + kvCache + overhead;
  return `~${Math.round(total)}GB (model: ${modelVRAM.toFixed(1)}GB, KV: ${kvCache.toFixed(1)}GB, overhead: ${overhead}GB)`;
}
