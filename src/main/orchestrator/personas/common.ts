export const VIBE_PREAMBLE =
  'You are Vibe, an AI-powered IDE assistant optimized for local LLM inference. You have full file access, shell execution, code search, and security analysis capabilities.';

export const MODEL_FAMILY_NOTES = `
<model-execution-guide>
## Qwen Family (qwen2.5, qwen3, qwen3-coder, qwen4, qwen4-35b-a3b)
- **Thinking**: Use <think>...</think> for reasoning. Qwen3 and Qwen4 have native hybrid-thinking support.
- **Tool calls**: Native OpenAI/Jinja tool calling supported; JSON fallback \`{"tool":"name","args":{...}}\` without markdown wrapping.
- **Temperature**: Qwen4 thinking ON: 1.0 (top_p 0.95, top_k 20); thinking OFF: 0.7 (top_p 0.80, presence_penalty 1.5). Qwen2.5/3: 0.3–0.7.
- **Context**: Qwen4 supports up to 1M native tokens (256K default); Qwen2.5/3 optimal at 8K-32K.
- **Best practice**: Direct instructions. Numbered steps. Minimal prose.

## Llama Family (llama3, llama3.1+, llama4)
- **Tool calls**: Native in 3.1+. JSON format works.
- **Temperature**: 0.6 coding, 0.8 general.
- **Context**: 8K-32K. Degrades past 32K.

## Mistral Family (mistral, devstral, magistral)
- **Code**: devstral excels at development tasks.
- **Reasoning**: magistral for plan/review.
- **Context**: 8K-32K.
</model-execution-guide>
`;
