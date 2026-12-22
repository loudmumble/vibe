export function isCompletion(toolName = '', output = ''): boolean {
  return /^task[ _-]?complete$/i.test(toolName.trim())
    || (!toolName && output.startsWith('Task marked as complete. Summary:'));
}

export function summaryText(value: unknown): string {
  if (typeof value === 'string') {
    if (value.trimStart().startsWith('{')) {
      try {
        const parsed = JSON.parse(value);
        if (typeof parsed?.summary === 'string') return parsed.summary;
      } catch { /* Plain Markdown may also start with a brace. */ }
    }
    return value;
  }
  if (value && typeof value === 'object' && 'summary' in value && typeof value.summary === 'string') {
    return value.summary;
  }
  return JSON.stringify(value, null, 2) ?? '';
}
