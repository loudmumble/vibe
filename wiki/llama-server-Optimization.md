# llama-server Optimization Presets

Vibe includes optimized `llama-server` startup presets for different use cases. Access them in-app via **Models Panel → llama-server Presets → View**.

## Quick Start

```bash
# 1. Choose a preset from the list below (or use the in-app viewer)
# 2. Copy the command
# 3. Run in terminal before connecting Vibe
# 4. Connect Vibe to http://localhost:11435
```

## Preset Categories

### Coding Tasks

| Preset | Thinking | Context | Batch | Use Case |
|--------|----------|---------|-------|----------|
| **Fast Output** | OFF | 32K | 4096 | Code generation, refactoring, debugging |
| **Deep Analysis** | AUTO | 64K | 2048 | Architecture review, multi-file analysis |

**Recommended models:** `unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0`, `unsloth/Qwen3-coder-30B-A3B-GGUF:Q8_0`

### Agentic / Tool Calling

| Preset | Thinking | Context | Batch | Use Case |
|--------|----------|---------|-------|----------|
| **Reliable** | ON | 256K | 2048 | Orchestrator agents, complex research |
| **Fast Iteration** | AUTO | 64K | 4096 | Standard agent tasks, quick fixes |

**Recommended models:** `unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0`

### Reasoning / Thinking

| Preset | Thinking | Context | Batch | Use Case |
|--------|----------|---------|-------|----------|
| **Full CoT** | ON | 131K | 1024 | CTF, exploit dev, math proofs |

**Recommended models:** `unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0`, `bartowski/DeepSeek-R1-Distill-Qwen-32B-GGUF:Q4_K_M`

### General Chat

| Preset | Thinking | Context | Batch | Use Case |
|--------|----------|---------|-------|----------|
| **Balanced** | AUTO | 32K | 2048 | Chat, Q&A, mixed workloads |
| **Low VRAM** | OFF | 8K | 1024 | 4-8GB GPUs, testing |

**Recommended models:** `unsloth/Qwen3.6-9B-GGUF:Q8_0` (faster), `bartowski/Qwen3-8B-GGUF:Q4_K_M` (4GB VRAM)

### Embeddings

| Preset | Thinking | Context | Batch | Use Case |
|--------|----------|---------|-------|----------|
| **Vector Generation** | OFF | 8K | 4096 | Semantic search, RAG |

**Recommended models:** `bartowski/Qwen3.5-Embedding-0.6B-GGUF:Q8_0`

### Vision

| Preset | Thinking | Context | Batch | Use Case |
|--------|----------|---------|-------|----------|
| **Image Analysis** | AUTO | 64K | 2048 | Screenshot analysis, UI understanding |

**Recommended models:** `unsloth/Qwen3.6-VL-35B-A3B-GGUF:Q8_0`

## Flags Vibe relies on

| Flag | What Vibe does with it |
|------|------------------------|
| `--jinja` | Renders the model's own chat template, so `/props` reports `chat_template_caps.supports_tools` and Vibe uses **native tool calling** (OpenAI `tools` / structured `tool_calls`). Without it, tools are described in the prompt and parsed from text. |
| `--api-key <key>` | Protects the server. Enter the same key in Settings → Provider → llama.cpp → API key; a wrong or missing key is reported as such, not as "no models". |
| `--mmproj <projector.gguf>` | Loads a vision projector; `/props` then reports `modalities.vision` and Vibe sends pasted images. Without it Vibe tells the model an image could not be shown. |

With native tool calling a model often replies with tool calls and no text, so it reports its task
list through the `update_task_list` tool instead of a `<task_list>` block (see
[Tool System](Tool-System.md#update_task_list)).

## Key Parameters Explained

| Parameter | Description | Recommendation |
|-----------|-------------|----------------|
| `--ctx-size` | Context window | 32K coding, 64K agentic, 131K+ reasoning |
| `--batch-size` | Prompt processing batch | 4096 coding, 2048 agentic, 1024 reasoning |
| `--reasoning` | Thinking/CoT control | OFF for coding, ON for agentic, AUTO for general |
| `--cache-type-k/v` | KV cache quantization | q8_0 for most cases (50% VRAM savings) |
| `--flash-attn` | Flash Attention 2 | Always ON if GPU supports it |
| `--fit` | Auto-fit VRAM | Always ON unless exact layer control needed |

## VRAM Estimates (Q8_0 35B Model)

| Context | Estimated VRAM |
|---------|----------------|
| 8K | ~18GB |
| 32K | ~22GB |
| 64K | ~26GB |
| 131K | ~32GB |
| 256K | ~44GB |

## Example Commands

### Coding (Fast)
```bash
llama-server \
  -hf unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0 \
  --port 11435 --host 0.0.0.0 \
  --ctx-size 32768 --batch-size 4096 --ubatch-size 2048 \
  --n-gpu-layers 999 --flash-attn on --parallel 1 --slots \
  --cache-type-k q8_0 --cache-type-v q8_0 \
  --reasoning off --fit on
```

### Agentic (Reliable)
```bash
llama-server \
  -hf unsloth/Qwen3.6-35B-A3B-GGUF:Q8_0 \
  --port 11435 --host 0.0.0.0 \
  --ctx-size 262144 --batch-size 2048 --ubatch-size 1024 \
  --n-gpu-layers 999 --flash-attn on --parallel 1 --slots \
  --cache-type-k q8_0 --cache-type-v q8_0 \
  --reasoning on --image-min-tokens 1024 --fit on
```

### Low VRAM (4GB)
```bash
llama-server \
  -hf unsloth/Qwen3.6-4B-GGUF:Q4_K_M \
  --port 11435 --host 0.0.0.0 \
  --ctx-size 8192 --batch-size 1024 --ubatch-size 512 \
  --n-gpu-layers 999 --flash-attn on --parallel 1 --slots \
  --reasoning off --fit on
```

## Tips

1. **Thinking OFF for coding**: Code generation doesn't benefit from Chain-of-Thought reasoning; disabling it doubles tokens/second
2. **Use --fit on**: Automatically optimizes GPU layer offloading for your VRAM
3. **q8_0 cache**: KV cache quantization reduces VRAM ~50% with minimal quality impact
4. **Separate embedding server**: Run embedding models on a different port with `--embedding` flag
5. **Monitor with `--slots` & StatusBar `tok/s`**: Pass `--slots` on the server and watch Vibe's bottom StatusBar next to the context meter for live prompt-read and token-generation (`tok/s`) throughput metrics

---

*Last updated: December 2026*
