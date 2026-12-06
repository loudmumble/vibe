/**
 * ProgressDashboard — Analytics view for tutor progress.
 * Shows skill radar, streak calendar, per-track stats, and learning insights.
 */
import React from 'react';
import { TRACKS } from '../../data/courseData';
import { useTutorStore } from '../../stores/tutorStore';
import { useGameStore, calculateLevel } from '../../stores/gameStore';

function getTrackStats(trackId: string, completedLessons: string[], lessonProgress: Record<string, { attempts: number; hintsUsed: number; timeSpentMs: number }>) {
  const track = TRACKS.find((t) => t.id === trackId);
  if (!track) return null;
  const totalLessons = track.modules.reduce((s, m) => s + m.lessons.length, 0);
  const completed = track.modules.reduce(
    (s, m) => s + m.lessons.filter((l) => completedLessons.includes(l.id)).length, 0,
  );
  let totalTime = 0;
  let totalAttempts = 0;
  let totalHints = 0;
  for (const mod of track.modules) {
    for (const lesson of mod.lessons) {
      const lp = lessonProgress[lesson.id];
      if (lp) {
        totalTime += lp.timeSpentMs;
        totalAttempts += lp.attempts;
        totalHints += lp.hintsUsed;
      }
    }
  }
  return { trackId, name: track.language, icon: track.icon, color: track.color, totalLessons, completed, totalTime, totalAttempts, totalHints };
}

function formatDuration(ms: number): string {
  if (ms < 60_000) return '<1m';
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

// Simple SVG radar chart
const RadarChart: React.FC<{ data: Array<{ label: string; value: number; color: string }> }> = ({ data }) => {
  if (data.length < 3) return null;
  const cx = 100, cy = 100, r = 70;
  const n = data.length;
  const angleStep = (2 * Math.PI) / n;

  const points = data.map((d, i) => {
    const angle = -Math.PI / 2 + i * angleStep;
    const val = Math.max(0, Math.min(1, d.value));
    return {
      x: cx + r * val * Math.cos(angle),
      y: cy + r * val * Math.sin(angle),
      lx: cx + (r + 18) * Math.cos(angle),
      ly: cy + (r + 18) * Math.sin(angle),
      label: d.label,
      color: d.color,
    };
  });

  const polygon = points.map((p) => `${p.x},${p.y}`).join(' ');
  const gridLevels = [0.25, 0.5, 0.75, 1.0];

  return (
    <svg viewBox="0 0 200 200" className="w-full max-w-[220px]">
      {/* Grid */}
      {gridLevels.map((level) => {
        const gridPoints = Array.from({ length: n }, (_, i) => {
          const angle = -Math.PI / 2 + i * angleStep;
          return `${cx + r * level * Math.cos(angle)},${cy + r * level * Math.sin(angle)}`;
        }).join(' ');
        return (
          <polygon
            key={level}
            points={gridPoints}
            fill="none"
            stroke="var(--ctp-surface1)"
            strokeWidth={0.5}
          />
        );
      })}
      {/* Axes */}
      {points.map((p, i) => (
        <line key={i} x1={cx} y1={cy} x2={cx + r * Math.cos(-Math.PI / 2 + i * angleStep)}
          y2={cy + r * Math.sin(-Math.PI / 2 + i * angleStep)}
          stroke="var(--ctp-surface1)" strokeWidth={0.5} />
      ))}
      {/* Data polygon */}
      <polygon points={polygon} fill="var(--ctp-mauve)" fillOpacity={0.15}
        stroke="var(--ctp-mauve)" strokeWidth={1.5} />
      {/* Data points */}
      {points.map((p, i) => (
        <circle key={i} cx={p.x} cy={p.y} r={3} fill={p.color} />
      ))}
      {/* Labels */}
      {points.map((p, i) => (
        <text key={i} x={p.lx} y={p.ly} textAnchor="middle" dominantBaseline="middle"
          fill="var(--ctp-subtext0)" fontSize={8} fontWeight={500}>
          {p.label}
        </text>
      ))}
    </svg>
  );
};

// Streak calendar (last 28 days)
const StreakCalendar: React.FC<{ history: Array<{ completedAt: number }> }> = ({ history }) => {
  const today = new Date();
  const days: Array<{ date: string; count: number }> = [];
  for (let i = 27; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const dateStr = d.toISOString().slice(0, 10);
    const count = history.filter((h) => new Date(h.completedAt).toISOString().slice(0, 10) === dateStr).length;
    days.push({ date: dateStr, count });
  }

  return (
    <div className="flex gap-0.5 flex-wrap">
      {days.map((d) => (
        <div
          key={d.date}
          title={`${d.date}: ${d.count} lesson${d.count !== 1 ? 's' : ''}`}
          className="w-3 h-3 rounded-sm transition-colors"
          style={{
            backgroundColor: d.count === 0 ? 'var(--ctp-surface0)'
              : d.count === 1 ? 'var(--ctp-green)'
              : d.count === 2 ? 'var(--ctp-teal)'
              : 'var(--ctp-mauve)',
            opacity: d.count === 0 ? 0.4 : 1,
          }}
        />
      ))}
    </div>
  );
};

export const ProgressDashboard: React.FC = () => {
  const { completedLessons, lessonProgress, history } = useTutorStore();
  const { stats } = useGameStore();
  const { level, xpForNext, progress } = calculateLevel(stats.xp);

  const trackStats = TRACKS.map((t) => getTrackStats(t.id, completedLessons, lessonProgress)).filter(Boolean);
  const activeTrackStats = trackStats.filter((s) => s && s.completed > 0);

  const totalLessonsCompleted = completedLessons.length;
  const totalTime = Object.values(lessonProgress).reduce((s, lp) => s + (lp.timeSpentMs || 0), 0);
  const totalAttempts = Object.values(lessonProgress).reduce((s, lp) => s + (lp.attempts || 0), 0);
  const avgAttemptsPerLesson = totalLessonsCompleted > 0 ? (totalAttempts / totalLessonsCompleted).toFixed(1) : '0';

  // Radar data: top 6 tracks by completion
  const radarData = activeTrackStats
    .sort((a, b) => (b?.completed ?? 0) - (a?.completed ?? 0))
    .slice(0, 6)
    .map((s) => ({
      label: s!.icon,
      value: s!.completed / Math.max(1, s!.totalLessons),
      color: s!.color,
    }));

  return (
    <div className="p-6 space-y-6 max-w-3xl mx-auto">
      {/* Overview cards */}
      <div className="grid grid-cols-4 gap-3">
        {[
          { label: 'Level', value: String(level), sub: `${xpForNext} XP to next`, color: 'text-mauve' },
          { label: 'Lessons', value: String(totalLessonsCompleted), sub: `of ${TRACKS.reduce((s, t) => s + t.modules.reduce((s2, m) => s2 + m.lessons.length, 0), 0)}`, color: 'text-green' },
          { label: 'Time', value: formatDuration(totalTime), sub: 'total study time', color: 'text-blue' },
          { label: 'Streak', value: String(stats.streak), sub: 'days', color: 'text-peach' },
        ].map((card) => (
          <div key={card.label} className="bg-surface0 rounded-lg border border-surface1 p-3 text-center">
            <p className={`text-lg font-bold ${card.color}`}>{card.value}</p>
            <p className="text-[10px] text-overlay0 uppercase tracking-wide mt-0.5">{card.label}</p>
            <p className="text-[10px] text-subtext0 mt-0.5">{card.sub}</p>
          </div>
        ))}
      </div>

      {/* Skill Radar + Streak Calendar */}
      <div className="grid grid-cols-2 gap-4">
        {radarData.length >= 3 && (
          <div className="bg-surface0 rounded-lg border border-surface1 p-4">
            <h3 className="text-xs font-bold text-text uppercase tracking-wide mb-3">Skill Radar</h3>
            <div className="flex justify-center">
              <RadarChart data={radarData} />
            </div>
          </div>
        )}

        <div className="bg-surface0 rounded-lg border border-surface1 p-4">
          <h3 className="text-xs font-bold text-text uppercase tracking-wide mb-3">Activity (28 days)</h3>
          <StreakCalendar history={history} />
          <div className="mt-3 flex gap-3 text-[10px] text-overlay0">
            <span>Avg attempts/lesson: <span className="text-text font-medium">{avgAttemptsPerLesson}</span></span>
          </div>
        </div>
      </div>

      {/* Per-track breakdown */}
      <div className="bg-surface0 rounded-lg border border-surface1 p-4">
        <h3 className="text-xs font-bold text-text uppercase tracking-wide mb-3">Track Progress</h3>
        <div className="space-y-2">
          {trackStats.map((s) => s && (
            <div key={s.trackId} className="flex items-center gap-3">
              <span className="text-base w-6 text-center">{s.icon}</span>
              <span className="text-xs text-text font-medium w-20 truncate">{s.name}</span>
              <div className="flex-1 h-2 bg-surface1 rounded-full overflow-hidden">
                <div
                  className="h-full rounded-full transition-all duration-500"
                  style={{
                    width: `${(s.completed / Math.max(1, s.totalLessons)) * 100}%`,
                    backgroundColor: s.color,
                  }}
                />
              </div>
              <span className="text-xs text-subtext0 w-12 text-right">
                {s.completed}/{s.totalLessons}
              </span>
              {s.totalTime > 0 && (
                <span className="text-[10px] text-overlay0 w-12 text-right">
                  {formatDuration(s.totalTime)}
                </span>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
