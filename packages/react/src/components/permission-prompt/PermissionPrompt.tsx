import { useEffect, useMemo, useRef, useState } from 'react';
import { CodeOutlined, FileTextOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import { usePermission } from '../../hooks/usePermission';
import type { SessionId } from '@acp-components/core';
import { useI18n } from '../../i18n';
import styles from './permission-prompt.module.scss';

export interface PermissionPromptProps {
  sessionId: SessionId | null;
}

function extractFormattedPreview(rawInput: unknown): { kind: 'command' | 'file' | 'json'; text: string } | null {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return rawInput != null ? { kind: 'json', text: String(rawInput) } : null;
  }
  const rec = rawInput as Record<string, unknown>;
  for (const key of ['CommandLine', 'command', 'cmd']) {
    if (typeof rec[key] === 'string' && rec[key].trim()) {
      return { kind: 'command', text: `$ ${rec[key].trim()}` };
    }
  }
  for (const key of ['Path', 'path', 'TargetFile', 'filePath']) {
    if (typeof rec[key] === 'string' && rec[key].trim()) {
      return { kind: 'file', text: rec[key].trim() };
    }
  }
  return { kind: 'json', text: JSON.stringify(rawInput, null, 2) };
}

export function PermissionPrompt({ sessionId }: PermissionPromptProps) {
  const { pendingPermissions, currentRequest, respond, deny } = usePermission(sessionId);
  const cardRef = useRef<HTMLDivElement>(null);
  const answeredRequestRef = useRef<typeof currentRequest | null>(null);
  const [showRawArgs, setShowRawArgs] = useState(false);
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;

  useEffect(() => {
    setShowRawArgs(false);
    answeredRequestRef.current = null;
    if (!currentRequest || !cardRef.current) return;
    // Never steal focus while the user is actively typing in an input, textarea,
    // or terminal — prevents an accidental Enter keystroke from approving a tool call.
    const active = document.activeElement as HTMLElement | null;
    const userIsTyping = Boolean(
      active &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.isContentEditable ||
          active.closest?.('.xterm')),
    );
    if (!userIsTyping) {
      cardRef.current.focus();
    }
  }, [currentRequest]);

  const allowOnceOption = useMemo(() => {
    if (!currentRequest) return null;
    // Prefer allow_once on Enter; never auto-pick allow_always for safety.
    return currentRequest.options.find((o) => o.kind === 'allow_once') ?? null;
  }, [currentRequest]);

  const denyOption = useMemo(() => {
    if (!currentRequest) return null;
    return currentRequest.options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always') ?? null;
  }, [currentRequest]);

  const preview = useMemo(
    () => (currentRequest ? extractFormattedPreview(currentRequest.toolCall.rawInput) : null),
    [currentRequest],
  );

  if (!currentRequest || !sessionId) return null;

  const isAllowKind = (kind: string) => kind === 'allow_once' || kind === 'allow_always';
  const queueTotal = pendingPermissions.length;

  const submitOnce = (action: () => void) => {
    if (answeredRequestRef.current === currentRequest) return;
    answeredRequestRef.current = currentRequest;
    action();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.repeat) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      submitOnce(() => {
        if (denyOption) respond(sessionId, denyOption.optionId);
        else deny(sessionId);
      });
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && allowOnceOption) {
      e.preventDefault();
      e.stopPropagation();
      submitOnce(() => respond(sessionId, allowOnceOption.optionId));
    }
  };

  return (
    <div className={styles.acpPermissionPrompt} role="dialog" aria-label={t('permission.ariaLabel')}>
      <div
        className={styles.acpPermissionPromptCard}
        ref={cardRef}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <div className={styles.acpPermissionPromptHead}>
          <h3 className={styles.acpPermissionPromptTitle}>
            <SafetyCertificateOutlined className={styles.acpPermissionPromptIcon} />
            <span>{currentRequest.title || t('permission.title')}</span>
          </h3>
          {queueTotal > 1 && (
            <span className={styles.acpPermissionPromptQueue}>
              1 / {queueTotal}
            </span>
          )}
        </div>
        <p className={styles.acpPermissionPromptDesc}>
          {currentRequest.description || t('permission.description')}
        </p>
        <div className={styles.acpPermissionPromptTool}>
          <div className={styles.acpPermissionPromptToolRow}>
            <span className={styles.acpPermissionPromptToolName}>
              {preview?.kind === 'command' ? <CodeOutlined /> : preview?.kind === 'file' ? <FileTextOutlined /> : null}{' '}
              {currentRequest.toolCall.title}
            </span>
            {preview && preview.kind !== 'json' && (
              <button
                type="button"
                className={styles.acpPermissionPromptRawToggle}
                onClick={() => setShowRawArgs((v) => !v)}
              >
                {showRawArgs ? (isZh ? '隐藏参数' : 'Hide args') : (isZh ? '原始参数' : 'Raw args')}
              </button>
            )}
          </div>
          {preview && (
            <pre className={styles.acpPermissionPromptToolArgs}>
              {showRawArgs && currentRequest.toolCall.rawInput != null
                ? JSON.stringify(currentRequest.toolCall.rawInput, null, 2)
                : preview.text}
            </pre>
          )}
        </div>
        <div className={styles.acpPermissionPromptFooter}>
          <span className={styles.acpPermissionPromptHint}>
            {allowOnceOption
              ? isZh ? 'Ctrl+Enter 允许一次 · Esc 拒绝' : 'Ctrl+Enter Allow once · Esc Deny'
              : isZh ? 'Esc 拒绝' : 'Esc Deny'}
          </span>
          <div className={styles.acpPermissionPromptActions}>
            {currentRequest.options.map((option) => (
              <button
                key={option.optionId}
                type="button"
                className={`${styles.acpPermissionPromptBtn} ${
                  isAllowKind(option.kind)
                    ? styles.acpPermissionPromptBtnAllow
                    : styles.acpPermissionPromptBtnDeny
                }`}
                onClick={() => submitOnce(() => respond(sessionId, option.optionId))}
              >
                {option.name}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
