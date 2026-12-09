/**
 * Toast Notification System - global, non-blocking notifications.
 *
 * Usage:
 *   import { useToast } from '../Toast/ToastProvider';
 *   const toast = useToast();
 *   toast.success('Model connected successfully');
 *   toast.error('Failed to run benchmark');
 */

import React, { createContext, useContext, useState, useCallback, useRef, useEffect, useMemo } from 'react';

// --- Types ---

export type ToastVariant = 'success' | 'error' | 'warning' | 'info';

export interface ToastItem {
  id: string;
  variant: ToastVariant;
  title: string;
  message?: string;
  durationMs: number;
  createdAt: number;
  dismissing: boolean;
}

export interface ToastAPI {
  success: (title: string, message?: string, durationMs?: number) => void;
  error: (title: string, message?: string, durationMs?: number) => void;
  warning: (title: string, message?: string, durationMs?: number) => void;
  info: (title: string, message?: string, durationMs?: number) => void;
  dismiss: (id: string) => void;
  dismissAll: () => void;
}

// --- Constants ---

const MAX_TOASTS = 5;
const DEFAULT_DURATION_MS = 4000;
const DISMISS_ANIMATION_MS = 250;

const VARIANT_ICONS: Record<ToastVariant, string> = {
  success: '\u2713',
  error: '\u2717',
  warning: '\u26A0',
  info: '\u2139',
};

const VARIANT_COLORS: Record<ToastVariant, { icon: string; progress: string }> = {
  success: { icon: 'text-green', progress: 'bg-green' },
  error: { icon: 'text-red', progress: 'bg-red' },
  warning: { icon: 'text-yellow', progress: 'bg-yellow' },
  info: { icon: 'text-blue', progress: 'bg-blue' },
};

// --- Context ---

const ToastContext = createContext<ToastAPI | null>(null);

export function useToast(): ToastAPI {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return ctx;
}

// --- Provider ---

interface ToastProviderProps {
  children: React.ReactNode;
}

export const ToastProvider: React.FC<ToastProviderProps> = ({ children }) => {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const clearToastTimers = useCallback((id: string) => {
    const timer = timersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
    const removeKey = id + '_remove';
    const removeTimer = timersRef.current.get(removeKey);
    if (removeTimer) {
      clearTimeout(removeTimer);
      timersRef.current.delete(removeKey);
    }
  }, []);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const removeToast = useCallback((id: string) => {
    clearToastTimers(id);
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, [clearToastTimers]);

  const startDismiss = useCallback((id: string) => {
    clearToastTimers(id);
    setToasts((prev) =>
      prev.map((t) => (t.id === id ? { ...t, dismissing: true } : t)),
    );
    const removeTimer = setTimeout(() => removeToast(id), DISMISS_ANIMATION_MS);
    timersRef.current.set(id + '_remove', removeTimer);
  }, [clearToastTimers, removeToast]);

  const addToast = useCallback(
    (variant: ToastVariant, title: string, message?: string, durationMs?: number) => {
      const id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
      const duration = durationMs !== undefined ? durationMs : DEFAULT_DURATION_MS;

      const toast: ToastItem = {
        id,
        variant,
        title,
        message,
        durationMs: duration,
        createdAt: Date.now(),
        dismissing: false,
      };

      setToasts((prev) => {
        const next = [...prev, toast];
        if (next.length > MAX_TOASTS) {
          const removed = next.shift();
          if (removed) {
            clearToastTimers(removed.id);
          }
        }
        return next;
      });

      if (duration > 0) {
        const timer = setTimeout(() => startDismiss(id), duration);
        timersRef.current.set(id, timer);
      }
    },
    [clearToastTimers, startDismiss],
  );

  const dismissAll = useCallback(() => {
    for (const timer of timersRef.current.values()) {
      clearTimeout(timer);
    }
    timersRef.current.clear();
    setToasts([]);
  }, []);

  const api: ToastAPI = useMemo(() => ({
    success: (title, message, duration) => addToast('success', title, message, duration),
    error: (title, message, duration) => addToast('error', title, message, duration !== undefined ? duration : 6000),
    warning: (title, message, duration) => addToast('warning', title, message, duration),
    info: (title, message, duration) => addToast('info', title, message, duration),
    dismiss: startDismiss,
    dismissAll,
  }), [addToast, startDismiss, dismissAll]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="toast-container" aria-live="polite">
        {toasts.map((toast) => (
          <ToastItemView
            key={toast.id}
            toast={toast}
            onDismiss={() => startDismiss(toast.id)}
          />
        ))}
      </div>
    </ToastContext.Provider>
  );
};

// --- Toast Item Render ---

interface ToastItemViewProps {
  toast: ToastItem;
  onDismiss: () => void;
}

const ToastItemView: React.FC<ToastItemViewProps> = ({ toast, onDismiss }) => {
  const colors = VARIANT_COLORS[toast.variant];
  const icon = VARIANT_ICONS[toast.variant];
  const variantClass = 'toast-item-' + toast.variant;
  const animClass = toast.dismissing ? 'animate-toast-out' : 'animate-toast-in';

  return (
    <div
      className={'toast-item ' + variantClass + ' ' + animClass + ' relative overflow-hidden'}
      role="alert"
    >
      <span className={'text-lg flex-shrink-0 mt-0.5 ' + colors.icon}>{icon}</span>
      <div className="flex-1 min-w-0">
        <div className="text-sm font-medium text-text">{toast.title}</div>
        {toast.message && (
          <div className="text-xs text-subtext0 mt-0.5 break-words">{toast.message}</div>
        )}
      </div>
      <button
        onClick={onDismiss}
        className="flex-shrink-0 text-overlay0 hover:text-text transition-colors text-sm p-0.5"
        aria-label="Dismiss"
      >
        {'\u2715'}
      </button>
      {toast.durationMs > 0 && !toast.dismissing && (
        <div
          className={'toast-progress ' + colors.progress}
          style={{
            animationDuration: toast.durationMs + 'ms',
            width: '100%',
          }}
        />
      )}
    </div>
  );
};

export default ToastProvider;
