import React, { useCallback, useEffect, useState } from 'react';
import { CARD, CARD_TITLE, FIELD, LABEL, HELP, BTN_PRIMARY, BTN_GO, BTN_SMALL, ROW, PILL, WARN } from './libraryStyles';
import type {
  LibraryOverview, LibraryEntryView, LibrarySourceSummary, LibrarySourceKind, LibraryHistoryLine, LibraryHit, LibraryQuote, LibraryContent,
} from '../../types/electron';
import LibraryReview from './LibraryReview';

/**
 * The Library: reference entries the person has approved, each beside the sources it
 * rests on. Every word of an entry is typed or quoted by the person: no model writes
 * here. Nothing is fetched until a button asks for it, and nothing is handed to an agent
 * unless the person copies it there.
 *
 * The Review tab (LibraryReview.tsx) lists every file of the open project that is not as
 * the person last read it, and an entry can be written about a file from there.
 */

const KINDS: { id: LibrarySourceKind; label: string; note: string; pill: string }[] = [
  { id: 'yours', label: 'Your own documents', note: 'Written by you or your project. For this project it outranks everything else.', pill: 'bg-green/20 text-green' },
  { id: 'official', label: 'Official documentation', note: 'Published by whoever makes the thing described. Usually right about it, and can lag behind it.', pill: 'bg-blue/10 text-blue' },
  { id: 'reference', label: 'Reference works', note: 'An encyclopedia or similar, such as Wikipedia. Broad and usually sound; anyone may have edited it, so check what matters.', pill: 'bg-mauve/10 text-mauve' },
  { id: 'other', label: 'Other pages', note: 'A page of unknown standing. Use it for leads, not as proof.', pill: 'bg-surface1 text-subtext1' },
];
const kind = (id: LibrarySourceKind) => KINDS.find(k => k.id === id) ?? KINDS[3];
const day = (iso?: string) => (iso ? iso.slice(0, 10) : '');

type Tab = 'entries' | 'sources' | 'waiting' | 'review' | 'history';
type Editing = { content: LibraryContent; proposal?: string; replaces?: string; draftedBy: string; backTo?: Tab } | null;

/** One line saying what an entry rests on, from what was checked. */
export function supportLine(view: LibraryEntryView): string {
  const { supports, differs, unfound } = view.support;
  const parts = KINDS.filter(k => supports[k.id] > 0).map(k => `${supports[k.id]} ${k.label.toLowerCase()}`);
  const said = parts.length ? `Backed by ${parts.join(', ')}` : 'No source backs this yet';
  return `${said}${differs ? `. ${differs} quoted ${differs === 1 ? 'source differs' : 'sources differ'}` : ''}${unfound ? `. ${unfound} ${unfound === 1 ? 'quote' : 'quotes'} could not be found in ${unfound === 1 ? 'its source' : 'their sources'}` : ''}.`;
}

function Quotes({ view }: { view: LibraryEntryView }) {
  if (!view.quotes.length) return <p className={HELP}>This entry quotes no source. It rests on your word alone.</p>;
  return (
    <div className="space-y-2" data-testid="library-quotes">
      {view.quotes.map((q, i) => (
        <div key={i} className="bg-surface0 rounded px-3 py-2">
          <div className="flex items-center gap-2 flex-wrap mb-1">
            {q.source && <span className={PILL + kind(q.source.kind).pill} title={kind(q.source.kind).note}>{kind(q.source.kind).label}</span>}
            {q.stance === 'differs' && <span className={PILL + 'bg-yellow/20 text-yellow'}>Differs</span>}
            {!q.source && <span className={PILL + 'bg-red/20 text-red'}>The source is gone</span>}
            {q.source && !q.sourceIntact && <span className={PILL + 'bg-red/20 text-red'}>The source was changed outside the Library</span>}
            {q.source && q.sourceIntact && !q.found && <span className={PILL + 'bg-red/20 text-red'}>Not found in the source</span>}
            {q.source && q.sourceIntact && q.found && <span className={PILL + 'bg-green/20 text-green'}>Found in the source</span>}
          </div>
          <p className="text-sm text-text">&ldquo;{q.text}&rdquo;</p>
          {q.source && (
            <p className={HELP}>
              {q.source.title}, fetched {day(q.source.fetchedAt)}. <span className="break-all">{q.source.permanent || q.source.from}</span>
            </p>
          )}
        </div>
      ))}
    </div>
  );
}

interface Props {
  /** The open project's folder, for the Review tab. */
  currentPath?: string | null;
  onOpenFile?: (filePath: string) => void;
}

export default function LibraryPanel({ currentPath = null, onOpenFile }: Props) {
  const api = window.electronAPI;
  // How many files of the project are unread, once the Review tab has looked.
  const [unread, setUnread] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab>(() => {
    try {
      const pending = sessionStorage.getItem('vibe_library_initial_tab');
      if (pending && (['entries', 'sources', 'waiting', 'review', 'history'] as string[]).includes(pending)) {
        sessionStorage.removeItem('vibe_library_initial_tab');
        return pending as Tab;
      }
    } catch { /* ignore */ }
    return 'entries';
  });
  const [overview, setOverview] = useState<LibraryOverview | null>(null);
  const [keyProtected, setKeyProtected] = useState(true);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [reading, setReading] = useState<{ source: LibrarySourceSummary; text: string } | null>(null);
  const [history, setHistory] = useState<{ lines: LibraryHistoryLine[]; brokenAt: number | null } | null>(null);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<LibraryHit[] | null>(null);
  const [address, setAddress] = useState('');
  const [subject, setSubject] = useState('');
  // Removing takes two clicks on the same button: the first asks, the second does it.
  const [sure, setSure] = useState('');

  const refresh = useCallback(async () => {
    try {
      const r = await api.libraryOverview();
      if (!r.ok || !r.overview) { setError(r.error || 'The Library could not be opened.'); return; }
      setOverview(r.overview);
      setKeyProtected(!!r.keyProtected);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The Library could not be opened.');
    }
  }, [api]);

  // Opening the panel reads what is kept. It fetches nothing.
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    if (tab !== 'history') return;
    void api.libraryHistory()
      .then(r => {
        if (r.ok && r.lines) setHistory({ lines: r.lines, brokenAt: r.brokenAt ?? null });
        else setError(r.error || 'The Library history could not be loaded.');
      })
      .catch(e => {
        setError(e instanceof Error ? e.message : 'The Library history could not be loaded.');
      });
  }, [tab, overview, api]);

  // Allow external panels (e.g. ArenaCheckpointBar "Open in Library Review") to switch Library sub-tab.
  useEffect(() => {
    const validTabs: Tab[] = ['entries', 'sources', 'waiting', 'review', 'history'];
    const handleOpenTab = (e: Event) => {
      const detail = (e as CustomEvent<{ tab?: Tab; panel?: string }>).detail;
      if (detail?.tab && validTabs.includes(detail.tab)) {
        if (e.type === 'vibe:switch-panel' && detail.panel !== 'library') return;
        setTab(detail.tab);
        setOpen(null);
        setReading(null);
      }
    };
    window.addEventListener('vibe:library-open-tab', handleOpenTab);
    window.addEventListener('vibe:switch-panel', handleOpenTab);
    return () => {
      window.removeEventListener('vibe:library-open-tab', handleOpenTab);
      window.removeEventListener('vibe:switch-panel', handleOpenTab);
    };
  }, []);

  /** Runs one request the person asked for, saying what is happening and what went wrong. */
  const act = async <T extends { ok: boolean; error?: string }>(doing: string, call: () => Promise<T>, done?: (r: T) => string | void): Promise<T | null> => {
    setBusy(doing); setError(''); setNote('');
    try {
      const r = await call();
      if (!r.ok) { setError(r.error || 'That did not work.'); return null; }
      const said = done?.(r);
      if (said) setNote(said);
      await refresh();
      return r;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      setBusy('');
    }
  };

  const view = (id: string | null) => overview?.entries.find(e => e.entry.id === id) ?? overview?.drafts.find(e => e.entry.id === id) ?? null;
  const sourceTitle = (id: string) => overview?.sources.find(s => s.id === id)?.title ?? 'a source that is gone';

  const startEdit = (v: LibraryEntryView | null) => {
    setEditing(v
      ? { content: { title: v.entry.title, body: v.entry.body, quotes: v.entry.quotes.map(q => ({ ...q })), files: [...(v.entry.files ?? [])] }, draftedBy: v.entry.draftedBy, ...(v.approved ? { replaces: v.entry.id } : { proposal: v.entry.id }) }
      : { content: { title: '', body: '', quotes: [] }, draftedBy: 'you' });
    setReading(null);
  };

  /** From the Review tab: an entry about one file, for the person to write. */
  const startNote = (file: string, rel: string) => {
    setEditing({ content: { title: rel, body: '', quotes: [], files: [file] }, draftedBy: 'you', backTo: 'review' });
    setReading(null);
  };

  const quoteSelection = (stance: LibraryQuote['stance']) => {
    if (!reading || !editing) return;
    const chosen = (window.getSelection()?.toString() || '').replace(/\s+/g, ' ').trim();
    if (!chosen) { setError('Select the words to quote in the source below first.'); return; }
    setError('');
    setEditing({ ...editing, content: { ...editing.content, quotes: [...editing.content.quotes, { sourceId: reading.source.id, text: chosen, stance }] } });
  };

  const readSource = async (id: string) => {
    try {
      const r = await api.librarySource(id);
      if (r.ok && r.source) setReading({ source: r.source, text: r.text || '' }); else setError(r.error || 'That source could not be opened.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That source could not be opened.');
    }
  };

  const copyForAgent = async (id: string) => {
    try {
      const r = await api.libraryForAgent(id);
      if (!r.ok || !r.text) { setError(r.error || 'That entry cannot be handed on.'); return; }
      try { await navigator.clipboard.writeText(r.text); setNote('Copied. Paste it into the agent\'s box to give it this entry and its sources.'); }
      catch { setError('The entry could not be copied to the clipboard.'); }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That entry cannot be handed on.');
    }
  };

  const runSearch = async () => {
    if (!query.trim()) return;
    setError('');
    try {
      const r = await api.librarySearch(query);
      if (!r.ok) {
        setError(r.error || 'Search failed.');
        setHits([]);
        return;
      }
      setHits(r.hits || []);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Search failed.');
      setHits([]);
    }
  };

  const entries = overview?.entries ?? [];
  const drafts = overview?.drafts ?? [];
  const sources = overview?.sources ?? [];
  const changed = entries.filter(e => !e.sealed || overview?.unaccounted.includes(e.entry.id));

  // ---- the editor: where the person writes or approves ----
  if (editing) {
    const c = editing.content;
    const set = (patch: Partial<LibraryContent>) => setEditing({ ...editing, content: { ...c, ...patch } });
    return (
      <div className="h-full overflow-y-auto p-4 space-y-4 bg-base text-text" data-testid="library-editor">
        <div className={CARD}>
          <h3 className={CARD_TITLE}>{editing.replaces ? 'Change this entry' : editing.proposal ? 'Finish your draft' : 'Write an entry'}</h3>
          <label className={LABEL} htmlFor="library-title">Title</label>
          <input id="library-title" className={FIELD + ' w-full mb-3'} value={c.title} onChange={e => set({ title: e.target.value })} placeholder="What this entry is about" />
          <label className={LABEL} htmlFor="library-body">What it says</label>
          <textarea id="library-body" className={FIELD + ' w-full h-40 mb-3'} value={c.body} onChange={e => set({ body: e.target.value })} placeholder="In plain words. Quote the sources below for anything that matters." />
          {(c.files ?? []).length > 0 && (
            <div className="mb-3" data-testid="library-about">
              <span className={LABEL}>The files this entry is about. It is shown beside them in Review.</span>
              <div className="space-y-1">
                {(c.files ?? []).map(f => (
                  <div key={f} className={ROW}>
                    <span className="text-xs font-mono break-all">{f}</span>
                    <button className={BTN_SMALL} onClick={() => set({ files: (c.files ?? []).filter(x => x !== f) })}>Remove</button>
                  </div>
                ))}
              </div>
            </div>
          )}
          <div className="flex items-center justify-between mb-1">
            <span className={LABEL}>Quotes from sources ({c.quotes.length})</span>
          </div>
          {c.quotes.length === 0 && <p className={HELP + ' mb-2'}>None yet. Open a source below, select the words, and choose Quote.</p>}
          <div className="space-y-2 mb-3">
            {c.quotes.map((q, i) => (
              <div key={i} className={ROW}>
                <div className="min-w-0">
                  <p className="text-sm">&ldquo;{q.text}&rdquo;</p>
                  <p className={HELP}>{q.stance === 'differs' ? 'Differs. ' : ''}{sourceTitle(q.sourceId)}</p>
                </div>
                <button className={BTN_SMALL} onClick={() => set({ quotes: c.quotes.filter((_, n) => n !== i) })}>Remove</button>
              </div>
            ))}
          </div>
          {error && <p className={WARN + ' mb-3'} role="alert">{error}</p>}
          <div className="flex gap-2 flex-wrap">
            <button className={BTN_GO} disabled={!!busy || !c.title.trim() || !c.body.trim()} data-testid="library-approve"
              onClick={async () => {
                const r = await act('Saving', () => api.libraryApprove(c, { proposal: editing.proposal, replaces: editing.replaces }), () => 'Saved as an entry.');
                if (r) { setEditing(null); setReading(null); setTab(editing.backTo ?? 'entries'); setOpen(editing.backTo ? null : r.entry?.entry.id ?? null); }
              }}>
              {editing.replaces ? 'Save the change' : 'Save as an entry'}
            </button>
            {!editing.replaces && !editing.proposal && (
              <button className={BTN_SMALL} disabled={!!busy || !c.title.trim() || !c.body.trim()}
                onClick={async () => { if (await act('Keeping', () => api.librarySaveDraft(c), () => 'Kept as a draft, waiting for you.')) { setEditing(null); setReading(null); setTab('waiting'); } }}>
                Keep as a draft for later
              </button>
            )}
            <button className={BTN_SMALL} onClick={() => { setEditing(null); setReading(null); setError(''); }}>Cancel</button>
          </div>
        </div>

        <div className={CARD}>
          <h3 className={CARD_TITLE}>Sources</h3>
          {sources.length === 0 && <p className={HELP}>There are no sources yet. Cancel, and add one under Sources.</p>}
          <div className="space-y-1">
            {sources.map(s => (
              <div key={s.id} className={ROW}>
                <span className="text-sm truncate"><span className={PILL + kind(s.kind).pill}>{kind(s.kind).label}</span> {s.title}</span>
                <button className={BTN_SMALL} aria-label={`Open ${s.title}`} onClick={() => void readSource(s.id)}>{reading?.source.id === s.id ? 'Open below' : 'Open'}</button>
              </div>
            ))}
          </div>
          {reading && (
            <div className="mt-3">
              <div className="flex items-center gap-2 mb-2 flex-wrap">
                <button className={BTN_PRIMARY} onClick={() => quoteSelection('supports')}>Quote what is selected</button>
                <button className={BTN_SMALL} onClick={() => quoteSelection('differs')}>Quote it as differing</button>
                <span className={HELP}>{reading.source.title}</span>
              </div>
              <pre className="bg-surface0 rounded p-3 text-xs whitespace-pre-wrap max-h-96 overflow-y-auto select-text" data-testid="library-source-text">{reading.text}</pre>
            </div>
          )}
        </div>
      </div>
    );
  }

  const openView = view(open);

  return (
    <div className="h-full overflow-y-auto p-4 space-y-4 bg-base text-text" data-testid="library-panel">
      <div className={CARD}>
        <div className="flex items-center justify-between mb-2">
          <h3 className={CARD_TITLE + ' mb-0'}>Library</h3>
          <button className={BTN_PRIMARY} onClick={() => startEdit(null)}>Write an entry</button>
        </div>
        <p className={HELP}>Reference entries written by you, each with the sources it rests on. No model writes here. Nothing is fetched until you ask, and nothing here reaches an agent unless you copy it there.</p>
        <div className="flex gap-2 mt-3">
          <input className={FIELD + ' flex-1'} value={query} placeholder="Search entries and sources" aria-label="Search the Library"
            onChange={e => { setQuery(e.target.value); if (!e.target.value.trim()) setHits(null); }}
            onKeyDown={e => { if (e.key === 'Enter' && query.trim()) void runSearch(); }} />
          <button className={BTN_SMALL} disabled={!query.trim()} onClick={() => void runSearch()}>Search</button>
        </div>
        {hits && (
          <div className="mt-3 space-y-1" data-testid="library-hits">
            {hits.length === 0 && <p className={HELP}>Nothing in the Library has those words.</p>}
            {hits.map(h => (
              <button key={h.where + h.id} className={ROW + ' w-full text-left'} onClick={() => {
                if (h.where === 'source') { setTab('sources'); void readSource(h.id); } else { setTab(h.where === 'entry' ? 'entries' : 'waiting'); setOpen(h.id); }
              }}>
                <span className="min-w-0">
                  <span className="text-sm">{h.title}</span> <span className={PILL + 'bg-surface1 text-subtext1'}>{h.where === 'entry' ? 'Entry' : h.where === 'draft' ? 'Draft' : 'Source'}</span>
                  <span className={HELP + ' block truncate'}>{h.snippet}</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </div>

      {!keyProtected && <p className={WARN}>This computer has no keyring for Vibe to use, so the key that marks entries as approved is an ordinary file. The Library still shows accidental and careless changes, but a program running as you could forge an approval.</p>}
      {(overview?.historyBrokenAt ?? null) !== null && <p className={WARN} role="alert">The Library&apos;s history was altered outside the Library, from line {overview?.historyBrokenAt}. What it says from there on cannot be relied on.</p>}
      {changed.length > 0 && <p className={WARN} role="alert">{changed.length === 1 ? 'One entry was' : `${changed.length} entries were`} changed outside the Library and {changed.length === 1 ? 'is' : 'are'} no longer approved: {changed.map(e => `"${e.entry.title}"`).join(', ')}. Open {changed.length === 1 ? 'it' : 'each'} and save it again if it is right, or remove it.</p>}
      {error && <p className={WARN} role="alert">{error}</p>}
      {note && <p className="bg-green/5 text-green text-xs rounded px-3 py-2">{note}</p>}
      {busy && <p className={HELP} role="status">{busy}...</p>}

      <div className="flex gap-2 flex-wrap" role="tablist">
        {([['entries', `Entries (${entries.length})`], ['sources', `Sources (${sources.length})`], ['waiting', `Waiting for you (${drafts.length})`], ['review', unread === null ? 'Review' : `Review (${unread} unread)`], ['history', 'History']] as [Tab, string][]).map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? BTN_PRIMARY : BTN_SMALL + ' py-2'} onClick={() => { setTab(id); setOpen(null); setReading(null); }}>{label}</button>
        ))}
      </div>

      {(tab === 'entries' || tab === 'waiting') && (
        <div className={CARD}>
          <h3 className={CARD_TITLE}>{tab === 'entries' ? 'Entries' : 'Drafts waiting for you'}</h3>
          {tab === 'entries' && entries.length === 0 && <p className={HELP}>No entries yet. Add a source, then write an entry that quotes it.</p>}
          {tab === 'waiting' && drafts.length === 0 && <p className={HELP}>Nothing is waiting. A draft appears here when you keep something you are writing for later.</p>}
          <div className="space-y-1">
            {(tab === 'entries' ? entries : drafts).map(v => (
              <div key={v.entry.id}>
                <button className={ROW + ' w-full text-left'} aria-expanded={open === v.entry.id} onClick={() => setOpen(open === v.entry.id ? null : v.entry.id)}>
                  <span className="min-w-0">
                    <span className="text-sm font-medium">{v.entry.title}</span>
                    <span className={HELP + ' block'}>{v.approved ? `Written by you, saved ${day(v.entry.approvedAt)}` : `Your draft, ${day(v.entry.createdAt)}`}. {supportLine(v)}</span>
                  </span>
                  {v.approved && !v.sealed && <span className={PILL + 'bg-red/20 text-red'}>Changed outside the Library</span>}
                </button>
                {open === v.entry.id && openView && (
                  <div className="bg-mantle border border-surface1 rounded p-3 mt-1 space-y-3" data-testid="library-open">
                    {openView.approved && !openView.sealed && <p className={WARN}>This entry&apos;s file is not as you approved it. It will not be handed to an agent. If what it says is right, choose Change and save it; otherwise remove it.</p>}
                    <p className="text-sm whitespace-pre-wrap">{openView.entry.body}</p>
                    {(openView.entry.files ?? []).length > 0 && <p className={HELP + ' break-all'}>About: {(openView.entry.files ?? []).join(', ')}</p>}
                    <p className={HELP}>{supportLine(openView)}</p>
                    <Quotes view={openView} />
                    <div className="flex gap-2 flex-wrap">
                      {openView.approved
                        ? <button className={BTN_PRIMARY} disabled={!openView.sealed} title="Copies this entry and its sources, to paste into an agent's box" onClick={() => void copyForAgent(openView.entry.id)}>Copy for the agent</button>
                        : <button className={BTN_GO} onClick={() => startEdit(openView)}>Finish and save</button>}
                      {openView.approved && <button className={BTN_SMALL} onClick={() => startEdit(openView)}>Change</button>}
                      <button className={BTN_SMALL} disabled={!!busy} onBlur={() => setSure('')}
                        onClick={() => {
                          if (sure !== openView.entry.id) { setSure(openView.entry.id); return; }
                          setSure('');
                          void act('Removing', () => (openView.approved ? api.libraryRemoveEntry(openView.entry.id) : api.libraryReject(openView.entry.id)), () => { setOpen(null); return openView.approved ? 'The entry was removed.' : 'The draft was turned down.'; });
                        }}>
                        {sure === openView.entry.id ? 'Click again to confirm' : openView.approved ? 'Remove' : 'Turn down'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === 'sources' && (
        <>
          <div className={CARD}>
            <h3 className={CARD_TITLE}>Add a source</h3>
            <p className={HELP + ' mb-3'}>Each of these fetches once, now, and keeps the words as they were. Vibe does not go back to a page unless you ask it to check again.</p>
            <label className={LABEL} htmlFor="library-address">A web page</label>
            <div className="flex gap-2 mb-3">
              <input id="library-address" className={FIELD + ' flex-1'} value={address} onChange={e => setAddress(e.target.value)} placeholder="https://..." />
              <button className={BTN_SMALL} disabled={!!busy || !address.trim()} onClick={() => void act('Fetching the page', () => api.libraryAddPage(address), r => { setAddress(''); return `Kept "${r.source?.title}".`; })}>Fetch</button>
            </div>
            <label className={LABEL} htmlFor="library-subject">A Wikipedia article</label>
            <div className="flex gap-2 mb-3">
              <input id="library-subject" className={FIELD + ' flex-1'} value={subject} onChange={e => setSubject(e.target.value)} placeholder="A subject, such as: semantic versioning" />
              <button className={BTN_SMALL} disabled={!!busy || !subject.trim()} onClick={() => void act('Asking Wikipedia', () => api.libraryAddWikipedia(subject), r => { setSubject(''); return `Kept "${r.source?.title}", with the address of the exact version read.`; })}>Look up</button>
            </div>
            <button className={BTN_SMALL} disabled={!!busy} onClick={() => void act('Reading the file', () => api.libraryAddFile(), r => (r.source ? `Kept "${r.source.title}" as one of your own documents.` : undefined))}>Add one of your own documents...</button>
          </div>

          <div className={CARD}>
            <h3 className={CARD_TITLE}>Sources, most trusted first</h3>
            {sources.length === 0 && <p className={HELP}>No sources yet.</p>}
            {KINDS.filter(k => sources.some(s => s.kind === k.id)).map(k => (
              <div key={k.id} className="mb-3">
                <p className="text-xs font-semibold text-subtext1">{k.label}</p>
                <p className={HELP + ' mb-1'}>{k.note}</p>
                <div className="space-y-1">
                  {sources.filter(s => s.kind === k.id).map(s => (
                    <div key={s.id} className="bg-surface0 rounded px-3 py-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm">{s.title}</span>
                        {!s.intact && <span className={PILL + 'bg-red/20 text-red'}>Changed outside the Library</span>}
                      </div>
                      <p className={HELP + ' break-all'}>Fetched {day(s.fetchedAt)}, {s.words} words{s.cut ? ' (the page was longer; the rest was not kept)' : ''}, quoted by {s.quotedBy} {s.quotedBy === 1 ? 'entry' : 'entries'}. {s.permanent || s.from}</p>
                      <div className="flex gap-2 flex-wrap mt-1">
                        <button className={BTN_SMALL} onClick={() => void readSource(s.id)}>Read</button>
                        <button className={BTN_SMALL} disabled={!!busy} aria-label={`Check ${s.title} again`} onClick={() => void act('Checking again', () => api.libraryRecheck(s.id), r => (r.same ? `"${s.title}" still reads the same.` : `"${s.title}" has changed since it was fetched. What you kept is untouched; the new wording is kept beside it as "${r.newer?.title}".`))}>Check it again</button>
                        <select className={FIELD + ' py-1 text-xs'} value={s.kind} aria-label={`What kind of source ${s.title} is`} onChange={e => void act('Marking', () => api.librarySetKind(s.id, e.target.value as LibrarySourceKind))}>
                          {KINDS.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
                        </select>
                        <button className={BTN_SMALL} disabled={!!busy} onBlur={() => setSure('')}
                          onClick={() => {
                            if (sure !== s.id) { setSure(s.id); return; }
                            setSure('');
                            void act('Removing', () => api.libraryRemoveSource(s.id), () => 'The source was removed.');
                          }}>
                          {sure === s.id ? 'Click again to confirm' : 'Remove'}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
            {reading && (
              <div className="mt-2">
                <div className="flex items-center justify-between mb-1">
                  <span className={LABEL}>{reading.source.title}</span>
                  <button className={BTN_SMALL} onClick={() => setReading(null)}>Close</button>
                </div>
                <pre className="bg-surface0 rounded p-3 text-xs whitespace-pre-wrap max-h-96 overflow-y-auto select-text" data-testid="library-source-text">{reading.text}</pre>
              </div>
            )}
          </div>

        </>
      )}

      {tab === 'review' && (
        <LibraryReview root={currentPath} entries={entries} onWriteNote={startNote} onOpenFile={onOpenFile} onCount={setUnread} onChanged={() => void refresh()}
          onOpenEntry={id => { setTab('entries'); setOpen(id); }} />
      )}

      {tab === 'history' && (
        <div className={CARD}>
          <h3 className={CARD_TITLE}>History</h3>
          <p className={HELP + ' mb-2'}>Everything the Library has kept, changed or removed, in order. Each line is tied to the one before it, so a line altered or taken out shows.</p>
          {history && history.brokenAt === null && history.lines.length > 0 && <p className="bg-green/5 text-green text-xs rounded px-3 py-2 mb-2">The history is whole: {history.lines.length} {history.lines.length === 1 ? 'line' : 'lines'}, none altered.</p>}
          {history && history.lines.length === 0 && <p className={HELP}>Nothing has happened yet.</p>}
          <div className="space-y-1" data-testid="library-history">
            {(history?.lines ?? []).slice().reverse().map((l, idx) => {
              const isCorrupted = l.n === -1;
              const isUnreliable = isCorrupted || (history?.brokenAt !== null && history !== null && l.n >= history.brokenAt);
              return (
                <div
                  key={isCorrupted ? `corrupted-${idx}` : `line-${l.n}`}
                  className={isCorrupted ? `${ROW} border border-red/40 bg-red/10` : ROW}
                  data-corrupted={isCorrupted ? 'true' : undefined}
                >
                  <span className="text-sm flex items-center gap-1.5 flex-wrap">
                    {isCorrupted && <span className={PILL + 'bg-red/20 text-red'}>Corrupted line</span>}
                    <span>{l.action}: {l.title}</span>
                  </span>
                  <span className={isUnreliable ? 'text-xs text-red' : HELP}>
                    {l.at ? l.at.slice(0, 16).replace('T', ' ') : ''}
                    {isCorrupted
                      ? ' (corrupted — cannot be relied on)'
                      : isUnreliable
                        ? ' (cannot be relied on)'
                        : ''}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
