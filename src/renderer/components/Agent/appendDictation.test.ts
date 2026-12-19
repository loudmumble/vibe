import { expect, it } from 'vitest';
import { appendDictation } from './appendDictation';

it.each(['', '  ', 'words  ', 'notes\t', 'first\n\n', '```js\n'])('preserves draft %j exactly', draft => {
  expect(appendDictation(draft, 'next')).toBe(draft + 'next');
});
it('inserts only a missing separator', () => {
  expect(appendDictation('one', 'two')).toBe('one two');
  expect(appendDictation('one', ' two')).toBe('one two');
  expect(appendDictation('one', '')).toBe('one');
});
