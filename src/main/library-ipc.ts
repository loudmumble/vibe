/**
 * Library IPC: the Library panel's way to the Library (see library/library-core.ts).
 *
 * Nothing here runs until the panel first asks for something: the Library is made on the
 * first call, and its own process is started only for slow work (fetching and
 * searching). No model is ever asked to write anything here. Nothing here is offered to an agent as a tool, and nothing is put into an
 * agent's prompt: the only way an entry reaches an agent is the person copying it there.
 *
 * The same holds for review (library/library-review.ts): no agent is told what has or has
 * not been read, and no agent can mark a file read or put one back. Those are calls the
 * panel makes, one file and one click at a time.
 *
 * `library:approve` is the one call that makes an entry. It is made by the panel, for a
 * click on Approve or Save. The key that seals entries is kept in this process, wrapped by
 * the operating system's keyring where there is one (`keyProtected`). Where there is not,
 * the key is an ordinary file that any program running as this person could read: the
 * seal then still shows accidents and careless edits, and the panel says that it cannot
 * show more.
 */

import { app, dialog, ipcMain, safeStorage, BrowserWindow } from 'electron';
import * as os from 'os';
import * as path from 'path';
import log from 'electron-log';
import { Library, loadKey } from './library/library-manager';
import type { EntryDraft, SourceKind } from './library/library-core';

let library: Library | null = null;
let keyProtected = false;

function theLibrary(): Library {
  if (library) return library;
  const dir = path.join(os.homedir(), '.vibe', 'library');
  let wrap: { seal: (key: Buffer) => Buffer; open: (stored: Buffer) => Buffer } | undefined;
  try {
    if (safeStorage.isEncryptionAvailable()) {
      wrap = {
        seal: key => safeStorage.encryptString(key.toString('base64')),
        open: stored => Buffer.from(safeStorage.decryptString(stored), 'base64'),
      };
    }
  } catch (e) {
    log.warn('[library] the keyring could not be asked:', e);
  }
  const loaded = loadKey(dir, wrap);
  keyProtected = loaded.protected;
  library = new Library({ dir, key: loaded.key, workerPath: path.join(__dirname, 'library', 'library-worker.js'), execPath: process.execPath });
  return library;
}

/** Shared lazy Library accessor for orchestrator read/search and raw source ingestion tools. */
export function getLibraryInstance(): Library {
  return theLibrary();
}

const refused = (e: unknown): { ok: false; error: string } => ({ ok: false, error: e instanceof Error ? e.message : String(e) });

/**
 * Wraps one request, turning anything that goes wrong into words for the panel. (Each
 * channel is registered with a plain `ipcMain.handle('name', ...)` below, so that the
 * check that every channel the panel calls is answered can find it.)
 */
function answer<A extends unknown[]>(fn: (lib: Library, ...args: A) => unknown | Promise<unknown>) {
  return async (_e: unknown, ...args: unknown[]) => {
    try {
      const result = await fn(theLibrary(), ...(args as A));
      return { ok: true, ...(result && typeof result === 'object' && !Array.isArray(result) ? result : { result }) };
    } catch (e) {
      return refused(e);
    }
  };
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

export function setupLibraryIPC(): void {
  ipcMain.handle('library:overview', answer(lib => ({ overview: lib.overview(), keyProtected, running: lib.running })));
  ipcMain.handle('library:history', answer(lib => lib.history()));
  ipcMain.handle('library:search', answer((lib, query: unknown) => lib.search(text(query)).then(hits => ({ hits }))));
  ipcMain.handle('library:source', answer((lib, id: unknown) => {
    const found = lib.sourceText(text(id));
    if (!found) throw new Error('That source is no longer in the Library.');
    return found;
  }));

  // Bringing a source in: each of these runs once, for one click.
  ipcMain.handle('library:add-page', answer((lib, url: unknown) => lib.addPage(text(url)).then(source => ({ source }))));
  ipcMain.handle('library:add-wikipedia', answer((lib, query: unknown) => lib.addWikipedia(text(query)).then(source => ({ source }))));
  ipcMain.handle('library:add-file', answer(async lib => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const options = { title: 'Add one of your own documents to the Library', properties: ['openFile' as const] };
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (picked.canceled || !picked.filePaths[0]) return { source: null };
    return { source: await lib.addFile(picked.filePaths[0]) };
  }));
  ipcMain.handle('library:recheck', answer((lib, id: unknown) => lib.recheck(text(id))));
  ipcMain.handle('library:set-kind', answer((lib, id: unknown, kind: unknown) => ({ source: lib.setKind(text(id), text(kind) as SourceKind) })));
  ipcMain.handle('library:remove-source', answer((lib, id: unknown) => { lib.removeSource(text(id)); return {}; }));

  // Something the person has begun and will finish later. It is not an entry.
  ipcMain.handle('library:save-draft', answer((lib, content: unknown) => ({ draft: lib.saveDraft(content as EntryDraft) })));
  ipcMain.handle('library:reject', answer((lib, id: unknown) => { lib.reject(text(id)); return {}; }));

  // The person's alone.
  ipcMain.handle('library:approve', answer((lib, content: unknown, from: unknown) => {
    const f = (from && typeof from === 'object' ? from : {}) as { proposal?: unknown; replaces?: unknown };
    return { entry: lib.approve(content as EntryDraft, { proposal: text(f.proposal) || undefined, replaces: text(f.replaces) || undefined }) };
  }));
  ipcMain.handle('library:remove-entry', answer((lib, id: unknown) => { lib.removeEntry(text(id)); return {}; }));
  ipcMain.handle('library:for-agent', answer((lib, id: unknown) => ({ text: lib.forAgent(text(id)) })));

  // Review: what has changed in a project since the person last read it. Looking and
  // showing change nothing. The other four are each made by the panel for one click, and
  // each acts on one file: there is no call that accepts or puts back several.
  ipcMain.handle('library:review-look', answer((lib, root: unknown, thorough: unknown) => lib.reviewLook(text(root), thorough === true).then(look => ({ look }))));
  ipcMain.handle('library:review-diff', answer((lib, root: unknown, file: unknown) => lib.reviewDiff(text(root), text(file)).then(diff => ({ diff }))));
  ipcMain.handle('library:review-start', answer((lib, root: unknown) => lib.reviewStart(text(root))));
  ipcMain.handle('library:review-understood', answer((lib, root: unknown, file: unknown, seen: unknown) => lib.reviewUnderstood(text(root), text(file), text(seen)).then(() => ({}))));
  ipcMain.handle('library:review-put-back', answer((lib, root: unknown, file: unknown, seen: unknown) => lib.reviewPutBack(text(root), text(file), text(seen))));
  ipcMain.handle('library:review-question', answer((lib, root: unknown, file: unknown, seen: unknown, note: unknown) => lib.reviewQuestion(text(root), text(file), text(seen), text(note)).then(() => ({}))));
  ipcMain.handle('library:review-stop', answer((lib, root: unknown) => lib.reviewStop(text(root)).then(() => ({}))));

  app.on('before-quit', () => library?.stop());
}
