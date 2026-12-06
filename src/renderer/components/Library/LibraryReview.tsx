import React, { useCallback, useEffect, useState } from 'react';
import { CARD, CARD_TITLE, FIELD, LABEL, HELP, BTN_PRIMARY, BTN_GO, BTN_SMALL, ROW, PILL, WARN } from './libraryStyles';
import type { LibraryEntryView, LibraryReviewChange, LibraryReviewDiff, LibraryReviewLook } from '../../types/electron';

/**
 * Review: every file in the project that is not as the person last read it.
 *
 * It lists what differs from a record of the project, whoever made the difference. A
 * file leaves the list in one of two ways, each a click by the person on that one file:
 * "I have read this", or putting it back as it was. There is no way to clear several at
 * once, and nothing here is told to an agent. The folder is read when this tab is opened
 * and when Look again is chosen, never in the background.
 */

interface Props {
  root: string | null;
  /** Approved entries, to show the person's own notes beside the file they are about. */
  entries: LibraryEntryView[];
  onWriteNote: (file: string, rel: string) => void;
  onOpenEntry: (id: string) => void;
  onOpenFile?: (file: string) => void;
  /** How many files are unread, or null when that is not known. */
  onCount: (unread: number | null) => void;
  /** Called after anything is done, so the history shown elsewhere is fresh. */
  onChanged: () => void;
}

const STATE: Record<LibraryReviewChange['state'], { label: string; pill: string }> = {
  changed: { label: 'Changed', pill: 'bg-yellow/20 text-yellow' },
  added: { label: 'New', pill: 'bg-green/20 text-green' },
  removed: { label: 'Removed', pill: 'bg-red/20 text-red' },
};

/** The whole path of a file the record names. */
export const wholePath = (root: string, rel: string): string => `${root.replace(/[\\/]+$/, '')}/${rel}`;

function Lines({ diff }: { diff: LibraryReviewDiff }) {
  if (diff.unshown) return <p className={WARN}>{diff.unshown}</p>;
  if (diff.state === 'same') return <p className={HELP}>This file is now as you last read it.</p>;
  return (
    <div className="bg-surface0 rounded text-xs font-mono overflow-x-auto max-h-96 overflow-y-auto" data-testid="review-lines">
      {diff.rows.map((row, i) => row.kind === 'gap'
        ? <div key={i} className="px-3 py-1 text-subtext0 bg-mantle">{row.a} unchanged {row.a === 1 ? 'line' : 'lines'}</div>
        : (
          <div key={i} className={'flex ' + (row.kind === 'add' ? 'bg-green/10' : row.kind === 'del' ? 'bg-red/10' : '')}>
            <span className="w-10 shrink-0 text-right pr-2 text-subtext0 select-none">{row.a || ''}</span>
            <span className="w-10 shrink-0 text-right pr-2 text-subtext0 select-none">{row.b || ''}</span>
            <span className={'w-4 shrink-0 select-none ' + (row.kind === 'add' ? 'text-green' : row.kind === 'del' ? 'text-red' : 'text-subtext0')} aria-label={row.kind === 'add' ? 'added' : row.kind === 'del' ? 'removed' : undefined}>{row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ''}</span>
            <span className="whitespace-pre">{row.text || ' '}</span>
          </div>
        ))}
    </div>
  );
}

export default function LibraryReview({ root, entries, onWriteNote, onOpenEntry, onOpenFile, onCount, onChanged }: Props) {
  const api = window.electronAPI;
  const [look, setLook] = useState<LibraryReviewLook | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [diff, setDiff] = useState<LibraryReviewDiff | null>(null);
  const [asking, setAsking] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  // Putting back, starting again and stopping take two clicks on the same button.
  const [sure, setSure] = useState('');

  const read = useCallback(async (thorough = false): Promise<LibraryReviewLook | null> => {
    if (!root) { setLook(null); onCount(null); return null; }
    setBusy(thorough ? 'Reading every file' : 'Looking');
    try {
      const r = await api.libraryReviewLook(root, thorough);
      if (!r.ok || !r.look) { setError(r.error || 'The project could not be read.'); onCount(null); return null; }
      setLook(r.look);
      onCount(r.look.started ? r.look.changes.length : null);
      return r.look;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    } finally { setBusy(''); }
  }, [api, root, onCount]);

  // Opening the tab, or another project, reads the folder once.
  useEffect(() => { setOpen(null); setDiff(null); setError(''); setNote(''); void read(); }, [read]);

  const show = async (rel: string | null) => {
    setOpen(rel); setDiff(null); setSure(''); setError('');
    if (!rel || !root) return;
    const r = await api.libraryReviewDiff(root, rel);
    if (!r.ok || !r.diff) { setError(r.error || 'That file could not be shown.'); return; }
    setDiff(r.diff);
    setAsking(look?.changes.find(c => c.path === rel)?.question?.note ?? '');
  };

  /** Reads the folder again. A file open below is read again too, so what is shown is what is there. */
  const lookAgain = async (thorough: boolean) => {
    setError(''); setNote('');
    const seen = await read(thorough);
    if (open) await show(seen?.changes.some(c => c.path === open) ? open : null);
  };

  /** One thing the person asked for, on one file; then the folder is read again. */
  const act = async (doing: string, call: () => Promise<{ ok: boolean; error?: string }>, done: string, keepOpen = false) => {
    setBusy(doing); setError(''); setNote(''); setSure('');
    try {
      const r = await call();
      if (!r.ok) { setError(r.error || 'That did not work.'); return; }
      setNote(done);
      const rel = open;
      if (!keepOpen) { setOpen(null); setDiff(null); }
      await read();
      if (keepOpen && rel) await show(rel);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(''); }
  };

  const twice = (id: string, then: () => void) => () => { if (sure !== id) { setSure(id); return; } then(); };

  if (!root) return <div className={CARD}><h3 className={CARD_TITLE}>Review</h3><p className={HELP}>Open a project folder, and this tab can show you everything that changes in it.</p></div>;

  if (!look) return <div className={CARD}><h3 className={CARD_TITLE}>Review</h3>{error ? <p className={WARN} role="alert">{error}</p> : <p className={HELP} role="status">Looking...</p>}</div>;

  if (!look.started) {
    return (
      <div className={CARD} data-testid="review-start">
        <h3 className={CARD_TITLE}>Review</h3>
        <p className="text-sm mb-2">Keep a record of this project, and see every change to it until you have read it.</p>
        <p className={HELP + ' mb-3'}>
          Starting takes every file as it is now. From then on, any file that changes is listed here, whether an agent, a command or you changed it, until you say you have read it or you put it back as it was. One file at a time: there is no way to clear them all at once. Agents are not told what you have or have not read. The folder is read when you open this tab and when you choose Look again, never in the background. The record is kept outside the project, in your Library.
        </p>
        {error && <p className={WARN + ' mb-3'} role="alert">{error}</p>}
        <button className={BTN_GO} disabled={!!busy} onClick={() => void act('Reading the project', () => api.libraryReviewStart(root), 'The review has started. Nothing is unread.')}>Start reviewing this project</button>
        {busy && <p className={HELP + ' mt-2'} role="status">{busy}...</p>}
      </div>
    );
  }

  const openChange = look.changes.find(c => c.path === open) ?? null;
  const about = open ? entries.filter(e => e.approved && (e.entry.files ?? []).includes(wholePath(look.root, open))) : [];
  const questioned = look.changes.filter(c => c.question).length;

  return (
    <>
      <div className={CARD} data-testid="review-panel">
        <div className="flex items-center justify-between mb-2 gap-2 flex-wrap">
          <h3 className={CARD_TITLE + ' mb-0'}>{look.changes.length === 0 ? 'Nothing is unread' : `${look.changes.length} ${look.changes.length === 1 ? 'file is' : 'files are'} not as you last read ${look.changes.length === 1 ? 'it' : 'them'}`}</h3>
          <div className="flex gap-2 flex-wrap">
            <button className={BTN_SMALL} disabled={!!busy} onClick={() => void lookAgain(false)}>Look again</button>
            <button className={BTN_SMALL} disabled={!!busy} title="Slower. Opens every watched file, so that a change which kept a file's size and time is found too." onClick={() => void lookAgain(true)}>Look again, reading every file</button>
          </div>
        </div>
        <p className={HELP}>
          {look.watched} {look.watched === 1 ? 'file' : 'files'} watched since {(look.startedAt || '').slice(0, 10)}. {look.via === 'git' ? 'What your .gitignore leaves out is not watched, nor are the .git and .vibe folders.' : 'Folders such as node_modules, target, dist, .git and .vibe are not watched.'}
          {look.thorough ? ' Every watched file was read just now.' : ' Files whose size and time are as recorded were not opened: choose "reading every file" to be certain.'}
          {questioned > 0 ? ` ${questioned} ${questioned === 1 ? 'has' : 'have'} a question of yours on ${questioned === 1 ? 'it' : 'them'}.` : ''}
        </p>
        {look.tooMany && <p className={WARN + ' mt-2'}>This project has more files than a review watches. The rest are not listed here.</p>}
        {!look.intact && <p className={WARN + ' mt-2'} role="alert">The record of what you have read was changed outside Vibe. What is listed below cannot be relied on, and nothing can be marked read or put back from it. Start again to make a new record. Starting again takes every file as read, so check the project&apos;s recent changes some other way first.</p>}
        {error && <p className={WARN + ' mt-2'} role="alert">{error}</p>}
        {note && <p className="bg-green/5 text-green text-xs rounded px-3 py-2 mt-2">{note}</p>}
        {busy && <p className={HELP + ' mt-2'} role="status">{busy}...</p>}

        <div className="space-y-1 mt-3" data-testid="review-list">
          {look.changes.length === 0 && <p className={HELP}>Every watched file is as you last read it.</p>}
          {look.changes.map(c => (
            <div key={c.path}>
              <button className={ROW + ' w-full text-left gap-2'} aria-expanded={open === c.path} onClick={() => void show(open === c.path ? null : c.path)}>
                <span className="min-w-0 truncate text-sm font-mono">{c.path}</span>
                <span className="flex gap-1 shrink-0">
                  {c.question && <span className={PILL + 'bg-mauve/10 text-mauve'}>{c.question.stale ? 'Questioned, and changed since' : 'Questioned'}</span>}
                  <span className={PILL + STATE[c.state].pill}>{STATE[c.state].label}</span>
                </span>
              </button>
              {open === c.path && openChange && (
                <div className="bg-mantle border border-surface1 rounded p-3 mt-1 space-y-3" data-testid="review-open">
                  {!diff && !error && <p className={HELP} role="status">Reading the file...</p>}
                  {diff && (
                    <>
                      <p className={HELP}>
                        {diff.state === 'added' ? 'This file was not here when you last looked.' : diff.state === 'removed' ? 'This file is gone. These are the lines it held.' : diff.state === 'changed' ? `${diff.added} ${diff.added === 1 ? 'line' : 'lines'} added, ${diff.removed} removed, against the file as you last read it.` : ''}
                        {' '}Vibe cannot tell who made the change.
                      </p>
                      <Lines diff={diff} />
                      {about.length > 0 && (
                        <div data-testid="review-notes">
                          <span className={LABEL}>Your Library entries about this file</span>
                          <div className="space-y-1">
                            {about.map(e => (
                              <button key={e.entry.id} className={ROW + ' w-full text-left'} onClick={() => onOpenEntry(e.entry.id)}>
                                <span className="min-w-0">
                                  <span className="text-sm font-medium">{e.entry.title}</span>
                                  {!e.sealed && <span className={PILL + 'bg-red/20 text-red ml-2'}>Changed outside the Library</span>}
                                  <span className={HELP + ' block truncate'}>{e.entry.body}</span>
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                      <div>
                        <label className={LABEL} htmlFor="review-question">A question to keep on this file. It stays unread while you find the answer.</label>
                        <div className="flex gap-2">
                          <input id="review-question" className={FIELD + ' flex-1'} value={asking} onChange={e => setAsking(e.target.value)} placeholder="What you want answered before you accept this" />
                          <button className={BTN_SMALL} disabled={!!busy || !look.intact || asking.trim() === (openChange.question?.note ?? '')}
                            onClick={() => void act('Keeping your question', () => api.libraryReviewQuestion(root, c.path, diff.now, asking), asking.trim() ? 'Your question is kept on the file.' : 'The question was removed.', true)}>
                            {asking.trim() || !openChange.question ? 'Keep my question' : 'Remove my question'}
                          </button>
                        </div>
                      </div>
                      <div className="flex gap-2 flex-wrap">
                        <button className={BTN_GO} disabled={!!busy || !look.intact || diff.state === 'same'} data-testid="review-understood"
                          onClick={() => void act('Marking it read', () => api.libraryReviewUnderstood(root, c.path, diff.now), `"${c.path}" is taken as read, as it is now.`)}>
                          I have read this
                        </button>
                        <button className={BTN_SMALL} disabled={!!busy || !look.intact || !openChange.restorable || diff.state === 'same'} onBlur={() => setSure('')} data-testid="review-put-back"
                          title={openChange.restorable ? 'What is there now is set aside in your Library first, not thrown away.' : 'The record holds no copy of this file to put back.'}
                          onClick={twice(`back:${c.path}`, () => void act('Putting it back', () => api.libraryReviewPutBack(root, c.path, diff.now),
                            c.state === 'added' ? `"${c.path}" was removed. What it held is set aside in your Library.` : c.state === 'removed' ? `"${c.path}" was brought back.` : `"${c.path}" was put back as you last read it. What was there is set aside in your Library.`))}>
                          {sure === `back:${c.path}` ? 'Click again to confirm' : c.state === 'added' ? 'Remove this new file' : c.state === 'removed' ? 'Bring it back' : 'Put it back as it was'}
                        </button>
                        {onOpenFile && c.state !== 'removed' && <button className={BTN_SMALL} onClick={() => onOpenFile(wholePath(look.root, c.path))}>Open in the editor</button>}
                        <button className={BTN_SMALL} onClick={() => onWriteNote(wholePath(look.root, c.path), c.path)}>Write a Library entry about this file</button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      <div className={CARD}>
        <h3 className={CARD_TITLE}>The record</h3>
        <p className={HELP + ' mb-2'}>Each file you mark read or put back is written in the Library&apos;s History, with the time. The record and the copies it keeps are in your Library folder, not in the project.</p>
        <div className="flex gap-2 flex-wrap">
          <button className={BTN_SMALL} disabled={!!busy} onBlur={() => setSure('')}
            onClick={twice('again', () => void act('Reading the project', () => api.libraryReviewStart(root), 'A new record was made. Every file was taken as it is now.'))}>
            {sure === 'again' ? 'Click again: every file will be taken as read' : 'Start again from the files as they are now'}
          </button>
          <button className={BTN_SMALL} disabled={!!busy} onBlur={() => setSure('')}
            onClick={twice('stop', () => void act('Stopping', () => api.libraryReviewStop(root), 'The review was ended and its record removed. The project was not touched.'))}>
            {sure === 'stop' ? 'Click again to confirm' : 'Stop reviewing this project'}
          </button>
        </div>
      </div>
    </>
  );
}
