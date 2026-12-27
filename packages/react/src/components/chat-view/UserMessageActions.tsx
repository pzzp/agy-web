import React, { useState, useCallback, useEffect } from 'react';
import { CopyOutlined, CheckOutlined, EditOutlined, ForkOutlined, RollbackOutlined } from '@ant-design/icons';
import { useI18n } from '../../i18n';
import { usePlatform } from '../../context/PlatformContext';
import styles from './user-message.module.scss';

export interface UserMessageActionsProps {
  textContent: string;
  onEdit?: (text: string) => void;
  onForkHere?: () => void;
  onUnwindHere?: (text: string) => void;
}

export function UserMessageActions({
  textContent,
  onEdit,
  onForkHere,
  onUnwindHere,
}: UserMessageActionsProps) {
  const [copied, setCopied] = useState(false);
  const { t, i18n } = useI18n();
  const isZh = i18n.language?.startsWith('zh');
  const { clipboard } = usePlatform();

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const handleCopy = useCallback(async () => {
    // Delegated to the platform slice so hosts can back it with a native
    // clipboard (e.g. tauri-plugin-clipboard-manager) instead of the browser
    // API. Absent slice → no-op (the button stays a plain affordance).
    try {
      await clipboard?.writeText(textContent);
      setCopied(true);
    } catch {
      // clipboard write failed, silently ignore
    }
  }, [textContent, clipboard]);

  const handleEdit = useCallback(() => {
    onEdit?.(textContent);
  }, [textContent, onEdit]);

  return (
    <div className={styles.acpUserMessageActions}>
      <button
        className={`${styles.acpUserMessageActionBtn} ${copied ? styles.acpUserMessageActionBtnCopied : ''}`}
        onClick={handleCopy}
        aria-label={t('userMessage.copy')}
        title={t('userMessage.copy')}
      >
        {copied ? <CheckOutlined /> : <CopyOutlined />}
      </button>
      {onForkHere && (
        <button
          className={styles.acpUserMessageActionBtn}
          onClick={onForkHere}
          aria-label={isZh ? '从此消息之前分叉新会话' : 'Fork before this message'}
          title={isZh ? '从此消息之前分叉新会话' : 'Fork before this message'}
        >
          <ForkOutlined />
        </button>
      )}
      {onUnwindHere ? (
        <button
          className={styles.acpUserMessageActionBtn}
          onClick={() => onUnwindHere(textContent)}
          aria-label={isZh ? '回退到此轮并重新编辑' : 'Unwind to this turn and edit'}
          title={isZh ? '回退到此轮并重新编辑' : 'Unwind to this turn and edit'}
        >
          <RollbackOutlined />
        </button>
      ) : onEdit ? (
        <button
          className={styles.acpUserMessageActionBtn}
          onClick={handleEdit}
          aria-label={t('userMessage.edit')}
          title={t('userMessage.edit')}
        >
          <EditOutlined />
        </button>
      ) : null}
    </div>
  );
}
