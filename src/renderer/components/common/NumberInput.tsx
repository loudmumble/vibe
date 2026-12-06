import React, { useEffect, useRef, useState } from 'react';

/**
 * Robust controlled numeric input.
 *
 * Fixes the project-wide `value={number}` + `onChange={Number(e.target.value)}`
 * antipattern, which made fields un-clearable, desynced leading zeros (0 → "02"),
 * had no blank-on-blur default, and let the stepper "count haywire".
 *
 * Behavior:
 *  - String-backed local state → you can backspace to empty / type partial values
 *    freely while focused (no snap-back to 0).
 *  - On change: propagates the parsed number live (unclamped) so typing + the
 *    native steppers stay responsive without fighting the cursor.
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
  onFocus,
  onBlur,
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

  return (
    <input
      {...rest}
      type="number"
      inputMode="decimal"
      min={min}
      max={max}
      step={step}
      value={text}
      disabled={disabled}
      onFocus={(e) => {
        focused.current = true;
        onFocus?.(e);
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
  );
};

export default NumberInput;
