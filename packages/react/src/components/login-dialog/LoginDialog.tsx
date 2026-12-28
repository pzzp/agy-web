import React, { useState, useCallback, useRef } from 'react';
import { useAcpStore } from '../../hooks/useAcpStore';
import { useAcpContext } from '../../context/AcpContext';
import { authenticate as coreAuthenticate, acpStore } from '@acp-components/core';
import { useI18n } from '../../i18n';
import styles from './login-dialog.module.scss';

const AUTH_TIMEOUT_MS = 300_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Authentication timed out')), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  });
}

export function LoginDialog() {
  const pendingAuth = useAcpStore((s) => s.pendingAuth);
  const agents = useAcpStore((s) => s.agents);
  const { getClient, isReady } = useAcpContext();
  const { t } = useI18n();
  const [authenticating, setAuthenticating] = useState(false);
  const [error, setError] = useState(false);
  const cancelledRef = useRef(false);

  const doAuth = useCallback(async (methodId: string) => {
    if (!pendingAuth) return;
    const client = getClient(pendingAuth.agentId);
    if (!client) return;
    cancelledRef.current = false;
    setAuthenticating(true);
    setError(false);
    try {
      await withTimeout(coreAuthenticate(client, methodId), AUTH_TIMEOUT_MS);
    } catch {
      if (cancelledRef.current) return;
      setError(true);
    } finally {
      setAuthenticating(false);
    }
  }, [pendingAuth, getClient]);

  const handleCancel = useCallback(() => {
    cancelledRef.current = true;
    setAuthenticating(false);
    setError(false);
    acpStore.getState().clearAuthRequired();
  }, []);

  if (!pendingAuth || !isReady) return null;

  const agent = agents.get(pendingAuth.agentId);
  const authMethods = (agent?.authMethods ?? []).filter(
    (m) => (m as { type?: string }).type !== 'env_var',
  );

  return (
    <div className={styles.acpLoginDialogOverlay} role="dialog" aria-modal="true" aria-label={t('login.ariaLabel')}>
      <div className={styles.acpLoginDialog} tabIndex={-1}>
        <h3 className={styles.acpLoginDialogTitle}>{t('login.title')}</h3>
        <p className={styles.acpLoginDialogDesc}>{t('login.description')}</p>

        {error && (
          <p className={styles.acpLoginDialogError}>{t('login.error')}</p>
        )}

        <div className={styles.acpLoginDialogMethods}>
          {authMethods.map((method) => {
            const methodType = (method as { type?: string }).type;

            return (
              <button
                key={method.id}
                className={styles.acpLoginDialogMethod}
                onClick={() => doAuth(method.id)}
                disabled={authenticating}
              >
                <span className={styles.acpLoginDialogMethodName}>{method.name}</span>
                {method.description && (
                  <span className={styles.acpLoginDialogMethodDesc}>{method.description}</span>
                )}
                {methodType === 'terminal' && (
                  <span className={styles.acpLoginDialogMethodTag}>{t('login.methodTerminal')}</span>
                )}
              </button>
            );
          })}
        </div>

        <div className={styles.acpLoginDialogActions}>
          <button
            className={styles.acpLoginDialogCancelBtn}
            onClick={handleCancel}
          >
            {t('login.cancel')}
          </button>
        </div>
      </div>
    </div>
  );
}
