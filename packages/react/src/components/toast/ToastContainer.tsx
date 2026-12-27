import React from 'react';
import {
  CheckCircleFilled,
  CloseCircleFilled,
  CloseOutlined,
  ExclamationCircleFilled,
  InfoCircleFilled,
} from '@ant-design/icons';
import { dismissToast, useToasts } from '../../hooks/useToast';
import type { ToastKind } from '../../hooks/useToast';
import styles from './toast.module.scss';

function ToastIcon({ kind }: { kind: ToastKind }) {
  switch (kind) {
    case 'success':
      return <CheckCircleFilled className={styles.acpToastIconSuccess} />;
    case 'warning':
      return <ExclamationCircleFilled className={styles.acpToastIconWarning} />;
    case 'error':
      return <CloseCircleFilled className={styles.acpToastIconError} />;
    default:
      return <InfoCircleFilled className={styles.acpToastIconInfo} />;
  }
}

const toastKindClass: Record<ToastKind, string> = {
  info: '',
  success: '',
  warning: styles.acpToastWarning,
  error: styles.acpToastError,
};

export function ToastContainer() {
  const toasts = useToasts();
  if (toasts.length === 0) return null;

  return (
    <div className={styles.acpToastContainer} role="region" aria-live="polite" aria-label="Notifications">
      {toasts.map((item) => (
        <div
          key={item.id}
          className={`${styles.acpToast}${toastKindClass[item.kind] ? ` ${toastKindClass[item.kind]}` : ''}`}
          role="status"
        >
          <span className={styles.acpToastIcon} aria-hidden="true">
            <ToastIcon kind={item.kind} />
          </span>
          <span className={styles.acpToastMessage}>{item.message}</span>
          {item.actionLabel && item.onAction && (
            <button
              type="button"
              className={styles.acpToastAction}
              onClick={() => {
                item.onAction?.();
                dismissToast(item.id);
              }}
            >
              {item.actionLabel}
            </button>
          )}
          <button
            type="button"
            className={styles.acpToastClose}
            onClick={() => dismissToast(item.id)}
            aria-label="Dismiss notification"
          >
            <CloseOutlined />
          </button>
        </div>
      ))}
    </div>
  );
}
