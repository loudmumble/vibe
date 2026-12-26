import { expect, it, vi } from 'vitest';
import { finishProviderImport } from './settings-import';
import { CONFIG_PATH } from '../ipc/shared';

const writes = vi.hoisted(() => vi.fn());
vi.mock('fs', async () => ({ ...await vi.importActual<typeof import('fs')>('fs'), writeFileSync: writes }));

it('writes legacy settings directly to their destination only for combined imports', () => {
  expect(finishProviderImport()).toEqual({ success: true });
  expect(writes).not.toHaveBeenCalled();
  expect(finishProviderImport({ theme: 'dark' })).toEqual({ success: true });
  expect(writes).toHaveBeenCalledExactlyOnceWith(CONFIG_PATH, JSON.stringify({ theme: 'dark' }, null, 2), { mode: 0o600 });
});

it('reports a partial import without touching providers or scheduling recovery', () => {
  writes.mockClear().mockImplementationOnce(() => { throw new Error('EACCES'); });
  expect(finishProviderImport({ theme: 'light' })).toEqual({ success: false, error: expect.stringContaining('Provider settings were applied') });
  expect(writes).toHaveBeenCalledTimes(1);
  expect(writes.mock.calls[0][0]).toBe(CONFIG_PATH);
});
