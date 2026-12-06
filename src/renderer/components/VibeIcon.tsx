/**
 * VibeIcon — the unified app icon component.
 *
 * A stylized waveform/equalizer that forms a "V" shape from its bar heights,
 * representing energy, flow state, and creative frequency.
 *
 * Usage:
 *   <VibeIcon size={16} />           — inline (sidebar, title bar)
 *   <VibeIcon size={48} glow />      — hero (welcome screen)
 *   <VibeIcon size={24} mono />      — subdued (secondary UI)
 */

interface VibeIconProps {
  size?: number;
  glow?: boolean;
  mono?: boolean;
  className?: string;
}

export function VibeIcon({ size = 16, glow = false, mono = false, className = '' }: VibeIconProps) {
  const s = size;
  // Bar heights form a waveform peak: tall→short→center(tallest)→short→tall
  const bars = [
    { x: 2, h: 12 },   // left tall
    { x: 5, h: 8 },    // left mid
    { x: 8, h: 14 },   // CENTER PEAK — the pulse/energy
    { x: 11, h: 8 },   // right mid
    { x: 14, h: 12 },  // right tall
  ];
  const barWidth = 1.8;
  const viewBox = '0 0 18 18';
  const cy = 9; // vertical center

  const color = mono ? 'currentColor' : '#cba6f7'; // mauve
  const accentColor = mono ? 'currentColor' : '#f5c2e7'; // pink for center peak

  return (
    <svg
      width={s}
      height={s}
      viewBox={viewBox}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      style={glow ? { filter: `drop-shadow(0 0 ${Math.max(4, s * 0.15)}px rgba(203,166,247,0.6))` } : undefined}
    >
      {bars.map((bar, i) => {
        const halfH = bar.h / 2;
        const isCenter = i === 2;
        return (
          <rect
            key={i}
            x={bar.x}
            y={cy - halfH}
            width={barWidth}
            height={bar.h}
            rx={barWidth / 2}
            fill={isCenter ? accentColor : color}
            opacity={isCenter ? 1 : 0.8 + i * 0.03}
          />
        );
      })}
    </svg>
  );
}

export default VibeIcon;
