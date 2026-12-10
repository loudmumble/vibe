import React, { useEffect, useRef, useState } from 'react';

/**
 * Robust controlled numeric input.
 *
 * Fixes the project-wide `value={number}` + `onChange={Number(e.target.value)}`
 * antipattern, which made fields un-clearable, desynced leading zeros (0 → "02"),
 * had no blank-on-blur default, and let the native Chromium spin-button repeat
 * timer run away when React re-rendered during mousedown.
 *
 * Behavior:
 *  - String-backed local state → you can backspace to empty / type partial values
 *    freely while focused (no snap-back to 0).
 *  - Native browser spin buttons are hidden and replaced with explicit single-click
 *    ▲/▼ buttons (one increment/decrement per click — never runs away).
 *  - On change: propagates the parsed number live (unclamped) so typing stays
 *    responsive without fighting the cursor.
 *  - On blur: blank/invalid → `defaultValue` (falls back to `min`, else 0); then
 *    clamps to [min, max] and re-renders the normalized string (kills "02" → "2").
 *  - External `value` changes only re-sync the text when NOT focused, so it never
 *    overwrites what the user is typing.
 */
export interface NumberInputProps
  extends Omit<
    React.InputHTMLAttributes<HTMLInputElement>,
    'value' | 'onChange' | 'min' | 'max' | 'step' | 'type'
  > {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  /** Value used when the field is left blank/invalid on blur. Defaults to `min`, else 0. */
  defaultValue?: number;
  onChange: (n: number) => void;
}

export const NumberInput: React.FC<NumberInputProps> = ({
  value,
  min,
  max,
  step,
  defaultValue,
  onChange,
  disabled,
  className,
  style,
  onFocus,
  onBlur,
  onKeyDown,
  ...rest
}) => {
  const [text, setText] = useState<string>(() =>
    value === null || value === undefined || Number.isNaN(value) ? '' : String(value),
  );
  const focused = useRef(false);

  // Sync external value → text, but never while the user is editing (don't fight typing).
  useEffect(() => {
    if (!focused.current) {
      setText(value === null || value === undefined || Number.isNaN(value) ? '' : String(value));
    }
  }, [value]);

  const clamp = (n: number): number => {
    let r = n;
    if (min !== undefined && r < min) r = min;
    if (max !== undefined && r > max) r = max;
    return r;
  };

  const fallback = (): number =>
    defaultValue !== undefined ? defaultValue : min !== undefined ? min : 0;

  const stepDelta = typeof step === 'number' && Number.isFinite(step) && step > 0 ? step : 1;

  const stepBy = (direction: 1 | -1): void => {
    if (disabled) return;
    const raw = text.trim();
    const current = raw === '' ? fallback() : Number(raw);
    const base = Number.isNaN(current) ? fallback() : current;
    // Avoid floating-point drift on fractional steps (e.g. 0.1 + 0.2)
    const precision = stepDelta < 1 ? Math.max(0, (String(stepDelta).split('.')[1] ?? '').length) : 0;
    const rawNext = base + direction * stepDelta;
    const rounded = precision > 0 ? Number(rawNext.toFixed(precision)) : rawNext;
    const next = clamp(rounded);
    setText(String(next));
    onChange(next);
  };

  const hasFullWidth = typeof className === 'string' && /\bw-full\b/.test(className);
  const wrapperClass = `relative inline-flex items-center${hasFullWidth ? ' w-full' : ''}`;
  const inputClass =
    `${className ?? ''} pr-4 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none`.trim();

  return (
    <span className={wrapperClass}>
      <input
        {...rest}
        type="number"
        inputMode="decimal"
        min={min}
        max={max}
        step={step}
        value={text}
        disabled={disabled}
        className={inputClass}
        style={style}
        onFocus={(e) => {
          focused.current = true;
          onFocus?.(e);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            stepBy(1);
            return;
          }
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            stepBy(-1);
            return;
          }
          onKeyDown?.(e);
        }}
        onChange={(e) => {
          const raw = e.target.value;
          setText(raw);
          if (raw.trim() === '') return; // allow empty while typing; resolved on blur
          const n = Number(raw);
          if (!Number.isNaN(n)) onChange(n); // live, unclamped — clamp happens on blur
        }}
        onBlur={(e) => {
          focused.current = false;
          const raw = text.trim();
          let n = raw === '' ? fallback() : Number(raw);
          if (Number.isNaN(n)) n = fallback();
          n = clamp(n);
          setText(String(n)); // normalize: "02" → "2", apply clamp
          onChange(n);
          onBlur?.(e);
        }}
      />
      {!disabled && (
        <span className="absolute right-0.5 inset-y-0.5 flex flex-col justify-center w-3.5 select-none">
          <button
            type="button"
            tabIndex={-1}
            aria-label="Increment"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => stepBy(1)}
            className="flex-1 flex items-center justify-center text-[7px] leading-none text-subtext0 hover:text-text hover:bg-surface1/60 rounded-t cursor-pointer"
          >
            ▲
          </button>
          <button
            type="button"
            tabIndex={-1}
            aria-label="Decrement"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => stepBy(-1)}
            className="flex-1 flex items-center justify-center text-[7px] leading-none text-subtext0 hover:text-text hover:bg-surface1/60 rounded-b cursor-pointer"
          >
            ▼
          </button>
        </span>
      )}
    </span>
  );
};

export default NumberInput;
