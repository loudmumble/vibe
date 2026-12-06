import React, { useEffect, useRef } from 'react';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'danger' | 'warning' | 'info';
  onConfirm: () => void;
  onCancel: () => void;
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  variant = 'danger',
  onConfirm,
  onCancel,
}) => {
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (open && cancelRef.current) {
      cancelRef.current.focus();
    }
  }, [open]);

  useEffect(() => {
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && open) {
        onCancel();
      }
    };
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [open, onCancel]);

  if (!open) return null;

  const variantStyles = {
    danger: {
      icon: '⚠️',
      iconBg: 'bg-red/20',
      iconText: 'text-red',
      confirmBg: 'bg-red hover:bg-red/80',
      confirmText: 'text-white',
    },
    warning: {
      icon: '⚠️',
      iconBg: 'bg-yellow/20',
      iconText: 'text-yellow',
      confirmBg: 'bg-yellow hover:bg-yellow/80',
      confirmText: 'text-black',
    },
    info: {
      icon: 'ℹ️',
      iconBg: 'bg-blue/20',
      iconText: 'text-blue',
      confirmBg: 'bg-blue hover:bg-blue/80',
      confirmText: 'text-white',
    },
  };

  const styles = variantStyles[variant];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="bg-surface0 rounded-lg shadow-xl max-w-md w-full mx-4 overflow-hidden">
        <div className="p-6">
          <div className="flex items-start gap-4">
            <div className={`flex-shrink-0 w-10 h-10 rounded-full ${styles.iconBg} flex items-center justify-center`}>
              <span className={`text-xl ${styles.iconText}`}>{styles.icon}</span>
            </div>
            <div className="flex-1">
              <h3 className="text-lg font-semibold text-text">{title}</h3>
              <p className="mt-2 text-sm text-subtext0">{message}</p>
            </div>
          </div>
        </div>
        <div className="px-6 py-4 bg-surface1 flex justify-end gap-3">
          <button
            ref={cancelRef}
            onClick={onCancel}
            className="px-4 py-2 text-sm font-medium text-text bg-surface0 hover:bg-surface1 rounded-lg transition-colors"
          >
            {cancelLabel}
          </button>
          <button
            onClick={onConfirm}
            className={`px-4 py-2 text-sm font-medium rounded-lg transition-colors ${styles.confirmBg} ${styles.confirmText}`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};

export default ConfirmDialog;
