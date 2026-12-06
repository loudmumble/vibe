/**
 * Global type declarations for the main process.
 * Extends NodeJS.Global to add Vibe-specific properties.
 */

import type { SessionDB } from './orchestrator/session-db';

declare global {
  // eslint-disable-next-line no-var
  var __sessionDb: SessionDB | undefined;
}

// Extend globalThis type so TypeScript knows about __sessionDb
declare const globalThis: typeof globalThis & {
  __sessionDb: SessionDB | undefined;
};

export {};