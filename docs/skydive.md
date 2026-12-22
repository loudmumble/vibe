# Skydive for local llama.cpp

In the Pi Orchestrator, select **Check compatibility** next to Dictate, then enable **Skydive**. Speak, then select **Stop mic** to finish. **Cancel** discards the recording. The default is off. Regular Dictate only fills the input and remains available with other providers.

Use an existing local Whisper installation and a dedicated loopback llama.cpp server with an idle slot and one loaded model. The agent assignment must match that model. Skydive accepts text-only history and prompts. It uses the Pi session and saves one final question and answer. It does not run tools, follow slash commands, attach files, or switch providers. Use ordinary chat for those workflows. Standard Ollama and cloud chat APIs are unsupported.

Vibe records up to 30 seconds locally and asks for microphone noise suppression where available. This cannot isolate a speaker from other voices. Local Whisper periodically transcribes the accumulated audio. Only text and tokens go to the configured loopback server. Cancellation stops new requests. The server may retain previously evaluated tokens in its cache.

The server must expose `/v1/models`, `/slots`, `/apply-template`, `/tokenize`, and native `/completion`. Vibe leaves the user turn open while recording. It pins an idle slot, requests zero generated tokens for partials and constrains sampling to an empty grammar. Some builds sample one end marker even with a zero budget. Vibe rejects any provisional answer text or other sampled tokens. Final generation uses the same template, model and slot. Vibe withholds the answer if cache telemetry does not confirm reuse into the dictated part of the prompt. A slot number cannot exclude other clients, so do not share this server during a recording. If a clip ends before a live prefill succeeds, Vibe keeps the final transcript in the composer for review.

## Local verification

Run `npx --no-install vitest run Skydive pi-agent-loop` for simulated capture and protocol tests. The optional real-model test requires the existing Vibe llama.cpp server configuration and an explicitly named model already loaded there. It uses synthetic text and does not access the microphone.

```sh
VIBE_SKYDIVE_LIVE=1 VIBE_SKYDIVE_MODEL='loaded-model-id' npx --no-install vitest run src/main/orchestrator/skydive.test.ts
```

For a full recording check, verify that the server evaluates a partial with zero predicted tokens before Stop, then generates once on the same slot after Stop. Check the final response’s cached token count against the tokenized prompt before the spoken words. Confirm one saved turn and no generation on Cancel.
