export function appendDictation(draft: string, transcript: string): string {
  const separator = /\S$/.test(draft) && /^\S/.test(transcript) ? ' ' : '';
  return draft + separator + transcript;
}
