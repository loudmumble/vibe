/**
 * The Library's own process. The main process starts it the first time the person asks
 * the Library for something slow, sends it one request at a time, and lets it end when it
 * has been idle. It holds no key and cannot make an entry.
 */

import { work, type WorkRequest } from './library-work';

process.on('message', (message: { id: number; request: WorkRequest }) => {
  if (!message || typeof message.id !== 'number') return;
  work(message.request).then(
    result => process.send?.({ id: message.id, ok: true, result }),
    error => process.send?.({ id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) }),
  );
});

// If the app goes away, so does this.
process.on('disconnect', () => process.exit(0));
