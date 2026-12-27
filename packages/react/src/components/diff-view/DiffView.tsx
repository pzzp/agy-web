import React from 'react';
import { useI18n } from '../../i18n';
import styles from './diff-view.module.scss';

export interface DiffViewProps {
  diffs?: Array<{
    path: string;
    oldText?: string;
    newText: string;
    patchText?: string;
    fileType?: string;
  }>;
}

export function DiffView({ diffs = [] }: DiffViewProps) {
  const { t } = useI18n();
  if (diffs.length === 0) {
    return (
      <div className={styles.acpDiffView}>
        <div className={styles.acpDiffViewHeader}>{t('diff.title')}</div>
        <div className={styles.acpDiffViewEmptyState}>
          {t('diff.emptyState')}
        </div>
      </div>
    );
  }

  return (
    <div className={styles.acpDiffView}>
      <div className={styles.acpDiffViewHeader}>{t('diff.title')}</div>
      <div className={styles.acpDiffViewContent}>
        {diffs.map((diff, i) => (
          <div key={i} className={styles.acpDiffViewFile}>
            <div className={styles.acpDiffViewFilename}>{diff.path}</div>
            {diff.fileType && diff.fileType !== 'text' && (
              <div className={styles.acpDiffViewContext}>{diff.fileType}</div>
            )}
            {diff.patchText ? (
              <div className={styles.acpDiffViewPatch}>
                {diff.patchText.split('\n').map((line, li) => {
                  const cls = line.startsWith('@@')
                    ? styles.acpDiffViewHunk
                    : line.startsWith('+') && !line.startsWith('+++')
                      ? styles.acpDiffViewNew
                      : line.startsWith('-') && !line.startsWith('---')
                        ? styles.acpDiffViewOld
                        : styles.acpDiffViewContext;
                  return (
                    <div key={li} className={cls}>
                      {line || ' '}
                    </div>
                  );
                })}
              </div>
            ) : diff.oldText || diff.newText ? (
              <>
                {diff.oldText && (
                  <div className={styles.acpDiffViewOld}>- {diff.oldText}</div>
                )}
                <div className={styles.acpDiffViewNew}>+ {diff.newText}</div>
              </>
            ) : (
              <div className={styles.acpDiffViewContext}>{t('diff.emptyState')}</div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
