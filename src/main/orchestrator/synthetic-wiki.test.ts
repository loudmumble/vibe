/**
 * SyntheticWiki read-back tests (FIX_PLAN E3). Pure-fs, runs under node/vitest.
 * Proves the read-back block the engines inject at prompt-build: top search
 * hits for the query + the wiki index, budget-capped, empty when no wiki.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { SyntheticWiki } from './synthetic-wiki';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'vibe-wiki-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('SyntheticWiki.buildReadBackBlock (E3 read-back wiring)', () => {
  it('returns empty when no wiki pages exist (no context bloat)', () => {
    const wiki = new SyntheticWiki(dir);
    expect(wiki.buildReadBackBlock('anything')).toBe('');
  });

  it('injects matching page hits for the query (read-back instead of re-derivation)', () => {
    const wiki = new SyntheticWiki(dir);
    wiki.writePage('Auth Flow', 'The auth flow uses mTLS peer certificates for channel-bound identity.');
    wiki.writePage('Billing', 'Stripe webhooks reconcile invoices nightly.');

    const block = wiki.buildReadBackBlock('how does authentication and mTLS identity work');
    expect(block).toContain('Project Knowledge Wiki');
    // The matching page is referenced by slug, with its content in the snippet.
    expect(block).toContain('auth-flow');
    expect(block.toLowerCase()).toContain('mtls');
    // The relevant page must outrank the unrelated one.
    const authIdx = block.indexOf('auth-flow');
    const billIdx = block.indexOf('billing');
    expect(authIdx).toBeGreaterThanOrEqual(0);
    if (billIdx >= 0) expect(authIdx).toBeLessThan(billIdx);
  });

  it('respects the char budget', () => {
    const wiki = new SyntheticWiki(dir);
    wiki.writePage('Big', 'lorem ipsum '.repeat(2000));
    const block = wiki.buildReadBackBlock('lorem', 500);
    expect(block.length).toBeLessThanOrEqual(500);
  });
});
