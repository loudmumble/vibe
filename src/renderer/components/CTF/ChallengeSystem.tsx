import React, { useState, useMemo } from 'react';
import { useGameStore } from '../../stores/gameStore';
import { CHALLENGES, Challenge } from '../../data/challengeData';

type DiffFilter = 'all' | Challenge['difficulty'];
type CatFilter  = 'all' | Challenge['category'];

const DIFF_COLOR: Record<string, string> = {
  beginner:     '#a6e3a1',
  intermediate: '#f9e2af',
  advanced:     '#fab387',
  expert:       '#f38ba8',
};

const CAT_ICON: Record<string, string> = {
  pwn: '💀', rev: '🔍', crypto: '🔑', web: '🌐', misc: '🗂️', forensics: '🧪',
};

const ChallengeSystem: React.FC = () => {
  const [selected,    setSelected]    = useState<Challenge | null>(null);
  const [diffFilter,  setDiffFilter]  = useState<DiffFilter>('all');
  const [catFilter,   setCatFilter]   = useState<CatFilter>('all');
  const [flagInput,   setFlagInput]   = useState('');
  const [hintIndex,   setHintIndex]   = useState(0);
  const [flagResult,  setFlagResult]  = useState<'correct' | 'wrong' | null>(null);
  const [setupLog,    setSetupLog]    = useState('');
  const [setupBusy,   setSetupBusy]   = useState(false);
  const [fileTab,     setFileTab]     = useState(0);

  const { stats, addXP, incrementAction, solveChallenge } = useGameStore();
  const solved: string[] = stats.solvedChallenges ?? [];

  const filtered = useMemo(() =>
    CHALLENGES.filter(c =>
      (diffFilter === 'all' || c.difficulty === diffFilter) &&
      (catFilter  === 'all' || c.category  === catFilter)
    ),
    [diffFilter, catFilter]
  );

  const openChallenge = (c: Challenge) => {
    setSelected(c);
    setFlagInput('');
    setFlagResult(null);
    setHintIndex(0);
    setSetupLog('');
    setFileTab(0);
  };

  const setupChallenge = async (c: Challenge) => {
    setSetupBusy(true);
    setSetupLog('');
    const dir = `/tmp/vibe_challenges/${c.id}`;
    let log = '';

    try {
      // Create challenge directory
      const mkdirR = await window.electronAPI.execute(`mkdir -p "${dir}"`);
      log += `> mkdir -p ${dir}\n${mkdirR.stdout ?? ''}${mkdirR.stderr ?? ''}\n`;

      // Write challenge files
      for (const file of c.files) {
        const writePath = `${dir}/${file.name}`;
        await window.electronAPI.writeFile(writePath, file.content);
        log += `> created ${writePath}\n`;
      }

      // For PWN/REV challenges with a Makefile, try to compile
      if (c.files.some(f => f.name === 'Makefile')) {
        const makeR = await window.electronAPI.execute('make', dir);
        log += `> make\n${makeR.stdout ?? ''}${makeR.stderr ?? ''}\n`;
      }

      log += `\n✓ Challenge setup at ${dir}\nOpen the Terminal, cd into that directory, and start solving!\n`;
    } catch (e: unknown) {
      log += `Error: ${e instanceof Error ? e.message : String(e)}\n`;
    }

    setSetupLog(log);
    setSetupBusy(false);
    incrementAction('exploitsBuilt');
  };

  const submitFlag = (c: Challenge) => {
    if (flagInput.trim() === c.flag) {
      setFlagResult('correct');
      if (!solved.includes(c.id)) {
        addXP(c.xpReward, `Challenge: ${c.name}`);
        if (typeof solveChallenge === 'function') solveChallenge(c.id);
      }
    } else {
      setFlagResult('wrong');
    }
  };

  const revealHint = () => {
    if (selected && hintIndex < selected.hints.length - 1) {
      setHintIndex(i => i + 1);
      addXP(-10, 'Hint penalty'); // small XP cost per hint
    }
  };

  const DIFFS: DiffFilter[] = ['all', 'beginner', 'intermediate', 'advanced', 'expert'];
  const CATS:  CatFilter[]  = ['all', 'pwn', 'rev', 'crypto', 'web', 'misc', 'forensics'];

  return (
    <div className="flex flex-col h-full bg-base text-text">
      {selected ? (
        // ─── Challenge Detail ────────────────────────────────────────────────
        <div className="flex flex-col h-full">
          <div className="flex items-center gap-2 px-3 py-2 bg-mantle border-b border-surface0 flex-shrink-0">
            <button onClick={() => setSelected(null)} className="text-subtext0 hover:text-text text-xs">
              ← Back
            </button>
            <span className="text-sm font-bold">{CAT_ICON[selected.category]} {selected.name}</span>
            <span
              className="text-xs px-1.5 py-0.5 rounded border ml-1"
              style={{ color: DIFF_COLOR[selected.difficulty], borderColor: DIFF_COLOR[selected.difficulty] + '44' }}
            >
              {selected.difficulty}
            </span>
            {solved.includes(selected.id) && (
              <span className="text-xs text-green ml-1">✓ Solved</span>
            )}
            <span className="ml-auto text-xs text-yellow">+{selected.xpReward} XP</span>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-4 min-h-0">
            {/* Description */}
            <div>
              <p className="text-sm text-subtext1 mb-2">{selected.description}</p>
              <p className="text-xs italic text-subtext0">{selected.backstory}</p>
            </div>

            {/* Challenge Files */}
            <div>
              <div className="text-xs font-bold text-subtext0 mb-2">CHALLENGE FILES</div>
              <div className="flex gap-1 mb-2 flex-wrap">
                {selected.files.map((f, i) => (
                  <button
                    key={i}
                    onClick={() => setFileTab(i)}
                    className={`text-xs px-2 py-0.5 rounded border ${fileTab === i ? 'border-mauve text-mauve' : 'border-surface1 text-subtext0 hover:border-surface2'}`}
                  >
                    {f.name}
                  </button>
                ))}
              </div>
              {selected.files[fileTab] && (
                <pre className="bg-crust rounded-lg p-3 text-xs overflow-auto max-h-56 text-subtext1 font-mono leading-relaxed">
                  {selected.files[fileTab].content}
                </pre>
              )}
            </div>

            {/* Setup Button */}
            <div>
              <button
                onClick={() => setupChallenge(selected)}
                disabled={setupBusy}
                className="px-3 py-1.5 bg-blue/20 text-blue border border-blue/30 rounded text-xs hover:bg-blue/30 disabled:opacity-50"
              >
                {setupBusy ? '⏳ Setting up…' : '⚡ Setup Challenge in /tmp'}
              </button>
              {setupLog && (
                <pre className="mt-2 bg-crust rounded p-2 text-xs text-subtext1 max-h-32 overflow-auto">
                  {setupLog}
                </pre>
              )}
            </div>

            {/* Hints */}
            <div>
              <div className="text-xs font-bold text-subtext0 mb-2">HINTS (–10 XP each)</div>
              <div className="space-y-2">
                {selected.hints.slice(0, hintIndex + 1).map((hint, i) => (
                  <div key={i} className="bg-yellow/5 border border-yellow/20 rounded p-2">
                    <div className="text-xs text-yellow font-bold mb-1">Hint {i + 1}</div>
                    <p className="text-xs text-subtext1">{hint}</p>
                  </div>
                ))}
              </div>
              {hintIndex < selected.hints.length - 1 && (
                <button
                  onClick={revealHint}
                  className="mt-2 text-xs text-yellow hover:underline"
                >
                  Reveal next hint (hint {hintIndex + 2}/{selected.hints.length})
                </button>
              )}
            </div>

            {/* Solve Notes */}
            {solved.includes(selected.id) && (
              <div className="bg-green/5 border border-green/20 rounded p-3">
                <div className="text-xs font-bold text-green mb-1">📖 Solve Notes</div>
                <p className="text-xs text-subtext1">{selected.solveNotes}</p>
              </div>
            )}

            {/* Flag Submission */}
            <div className="border-t border-surface0 pt-4">
              <div className="text-xs font-bold text-subtext0 mb-2">SUBMIT FLAG</div>
              <div className="flex gap-2">
                <input
                  value={flagInput}
                  onChange={e => setFlagInput(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && submitFlag(selected)}
                  placeholder="VIBE{...}"
                  className={`flex-1 bg-surface0 border rounded px-2 py-1.5 text-sm font-mono outline-none ${
                    flagResult === 'correct' ? 'border-green' :
                    flagResult === 'wrong'   ? 'border-red' :
                    'border-surface1 focus:border-mauve'
                  }`}
                />
                <button
                  onClick={() => submitFlag(selected)}
                  className="px-3 py-1.5 bg-mauve/20 text-mauve border border-mauve/30 rounded text-xs hover:bg-mauve/30"
                >
                  Submit
                </button>
              </div>
              {flagResult === 'correct' && (
                <div className="mt-2 text-sm text-green font-bold">
                  🎉 Correct! +{selected.xpReward} XP
                </div>
              )}
              {flagResult === 'wrong' && (
                <div className="mt-2 text-xs text-red">✗ Incorrect flag. Try again.</div>
              )}
            </div>
          </div>
        </div>
      ) : (
        // ─── Challenge List ──────────────────────────────────────────────────
        <>
          <div className="flex-shrink-0 px-3 py-2 bg-mantle border-b border-surface0">
            <div className="flex items-center gap-2 mb-2">
              <span className="font-bold text-sm">🏆 Challenges</span>
              <span className="text-xs text-subtext0">
                {solved.length} / {CHALLENGES.length} solved
              </span>
            </div>

            {/* Progress bar */}
            <div className="w-full bg-surface1 rounded-full h-1 mb-2">
              <div
                className="h-1 bg-green rounded-full transition-all"
                style={{ width: `${(solved.length / CHALLENGES.length) * 100}%` }}
              />
            </div>

            {/* Filters */}
            <div className="flex gap-1 mb-1 flex-wrap">
              {DIFFS.map(d => (
                <button
                  key={d}
                  onClick={() => setDiffFilter(d)}
                  className={`text-xs px-1.5 py-0.5 rounded border ${diffFilter === d ? 'border-current' : 'border-surface1 text-subtext0 hover:border-surface2'}`}
                  style={diffFilter === d && d !== 'all' ? { color: DIFF_COLOR[d], borderColor: DIFF_COLOR[d] } : undefined}
                >
                  {d === 'all' ? 'All Difficulty' : d}
                </button>
              ))}
            </div>
            <div className="flex gap-1 flex-wrap">
              {CATS.map(c => (
                <button
                  key={c}
                  onClick={() => setCatFilter(c)}
                  className={`text-xs px-1.5 py-0.5 rounded border ${catFilter === c ? 'border-mauve text-mauve' : 'border-surface1 text-subtext0 hover:border-surface2'}`}
                >
                  {c === 'all' ? 'All Cats' : `${CAT_ICON[c]} ${c}`}
                </button>
              ))}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-3 space-y-2 min-h-0">
            {filtered.length === 0 && (
              <div className="text-xs text-subtext0 text-center mt-8">No challenges match filters.</div>
            )}
            {filtered.map(c => {
              const isSolved = solved.includes(c.id);
              return (
                <button
                  key={c.id}
                  onClick={() => openChallenge(c)}
                  className={`w-full text-left p-3 rounded-lg border transition-all hover:bg-surface0 ${
                    isSolved ? 'border-green/30 bg-green/5' : 'border-surface1 bg-surface0/30 hover:border-surface2'
                  }`}
                >
                  <div className="flex items-center gap-2 mb-1">
                    <span className="text-base">{CAT_ICON[c.category]}</span>
                    <span className="font-medium text-sm flex-1">{c.name}</span>
                    {isSolved && <span className="text-green text-xs">✓ Solved</span>}
                    <span className="text-xs text-yellow">{c.xpReward} XP</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span
                      className="text-xs px-1.5 py-0.5 rounded"
                      style={{ color: DIFF_COLOR[c.difficulty], background: DIFF_COLOR[c.difficulty] + '15' }}
                    >
                      {c.difficulty}
                    </span>
                    <span className="text-xs text-subtext0">{c.category}</span>
                    <span className="text-xs text-subtext0 flex-1 truncate">{c.description}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
};

export default ChallengeSystem;
