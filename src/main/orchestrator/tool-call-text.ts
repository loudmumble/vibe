/**
 * tool-call-text.ts — tolerant parsing of the `<function=NAME>` tool-call text
 * format (Qwen3 / Qwen3-Coder family and the many fine-tunes built on them).
 *
 * The well-formed shape is
 *
 *   <tool_call>
 *   <function=bash>
 *   <parameter=command>ls -la</parameter>
 *   </function>
 *   </tool_call>
 *
 * but when a model writes tool calls as plain text (no server-side tool parser,
 * or a prompt that describes a different format) it regularly drifts from it:
 * the closing tags go missing or are replaced by `</bash>`, and parameters are
 * written as `<command>…</command>` instead of `<parameter=command>…`. The strict
 * matcher in AgentLoop.extractToolCallsFromText() rejects all of those, so the
 * call is silently treated as prose. This parser accepts them.
 *
 * Only `<function=…>` blocks naming a known tool are returned, so prose that
 * happens to mention the syntax does not become a tool call.
 */

export interface TextToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

const FUNCTION_OPEN = /<function=([A-Za-z0-9_.-]+)\s*>/g;
const BLOCK_END = /<\/function>|<\/tool_call>/;
const PARAMETER = /<parameter=([A-Za-z0-9_.-]+)\s*>([\s\S]*?)(?:<\/parameter>|(?=<parameter=)|$)/g;
const CHILD_TAG = /<([A-Za-z_][A-Za-z0-9_-]*)>([\s\S]*?)<\/\1>/g;
/** Stray closing tags left at the end of a value whose own close tag was missing. */
const TRAILING_CLOSERS = /(?:\s*<\/[A-Za-z0-9_=.-]+>)+\s*$/;

function cleanValue(raw: string): string {
  return raw.replace(TRAILING_CLOSERS, '').trim();
}

/**
 * Extract every `<function=NAME>` tool call from `text`.
 *
 * @param isKnownTool  gate: only names this accepts are returned
 * @param coerce       turns a raw parameter string into its value (e.g. JSON
 *                     numbers/arrays), keeping free-text params as strings
 */
export function extractFunctionTagToolCalls(
  text: string,
  isKnownTool: (name: string) => boolean,
  coerce: (name: string, value: string) => unknown,
): TextToolCall[] {
  const opens: Array<{ name: string; bodyStart: number; tagStart: number }> = [];
  FUNCTION_OPEN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FUNCTION_OPEN.exec(text)) !== null) {
    opens.push({ name: m[1], tagStart: m.index, bodyStart: m.index + m[0].length });
  }

  const calls: TextToolCall[] = [];
  for (let i = 0; i < opens.length; i++) {
    const { name, bodyStart } = opens[i];
    if (!isKnownTool(name)) continue;

    // The block runs to its closing tag, or — when that is missing — to the
    // next <function=…> or the end of the text.
    const limit = i + 1 < opens.length ? opens[i + 1].tagStart : text.length;
    let body = text.slice(bodyStart, limit);
    const end = BLOCK_END.exec(body);
    if (end) body = body.slice(0, end.index);

    const args: Record<string, unknown> = {};
    PARAMETER.lastIndex = 0;
    let p: RegExpExecArray | null;
    while ((p = PARAMETER.exec(body)) !== null) {
      args[p[1]] = coerce(p[1], cleanValue(p[2]));
      if (p[0].length === 0) PARAMETER.lastIndex++; // never loop on an empty match
    }

    // No <parameter=…> at all: the model wrote parameters as plain tags.
    if (Object.keys(args).length === 0) {
      CHILD_TAG.lastIndex = 0;
      let c: RegExpExecArray | null;
      while ((c = CHILD_TAG.exec(body)) !== null) {
        if (c[1] === name) continue;
        args[c[1]] = coerce(c[1], c[2].trim());
      }
    }

    calls.push({ name, arguments: args });
  }
  return calls;
}
