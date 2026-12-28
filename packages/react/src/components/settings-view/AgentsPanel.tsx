import React, { useCallback, useState } from 'react';
import { DeleteOutlined, PlusOutlined, RobotOutlined } from '@ant-design/icons';
import type { AgentConfig, AgentConnection } from '@acp-components/core';
import { useI18n } from '../../i18n';
import { useAcpContext } from '../../context/AcpContext';
import { getAgentName } from '../../utils/agentName';
import styles from './agents-panel.module.scss';

/** Status dot variant per connection state — mirrors ConnectionStatus colors. */
const agentStatusDotClass: Record<AgentConnection['status'], string> = {
  connected: styles.acpSettingsViewAgentDotConnected,
  connecting: styles.acpSettingsViewAgentDotConnecting,
  disconnected: styles.acpSettingsViewAgentDotDisconnected,
  error: styles.acpSettingsViewAgentDotError,
};

function transportSummary(agent: AgentConnection): string {
  return agent.agentInfo?.name ?? agent.id;
}

function deriveAgentId(name: string, existingIds: Set<string>): string {
  const base = (name || 'agent')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'agent';
  if (!existingIds.has(base)) return base;
  let n = 2;
  while (existingIds.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

export function AgentsPanel() {
  const { t } = useI18n();
  const { agents, addAgent, removeAgent, builtinAgentIds } = useAcpContext();

  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canAdd = name.trim().length > 0 && url.trim().length > 0 && !adding;

  const resetForm = useCallback(() => {
    setName('');
    setUrl('');
    setError(null);
  }, []);

  const handleAdd = useCallback(async () => {
    if (!canAdd) return;
    setAdding(true);
    setError(null);
    try {
      const existingIds = new Set(agents.map((a) => a.id));
      const id = deriveAgentId(name, existingIds);
      const config: AgentConfig = {
        id,
        name: name.trim(),
        protocol: 'v1',
        transport: { type: 'websocket', url: url.trim() },
      };
      await addAgent(config);
      resetForm();
    } catch (err) {
      console.error('Failed to add agent:', err);
      setError(t('agentsView.addError'));
    } finally {
      setAdding(false);
    }
  }, [canAdd, name, agents, url, addAgent, resetForm, t]);

  const handleRemove = useCallback((agentId: string) => {
    void removeAgent(agentId);
  }, [removeAgent]);

  return (
    <div className={styles.acpSettingsViewItems} role="list" aria-label={t('agentsView.title')}>
      {agents.length === 0 ? (
        <div className={styles.acpSettingsViewAgentsEmpty}>{t('agentsView.empty')}</div>
      ) : (
        agents.map((agent) => {
          const removable = !builtinAgentIds.has(agent.id);
          return (
            <div key={agent.id} className={styles.acpSettingsViewAgentRow} role="listitem">
              <span className={styles.acpSettingsViewAgentIcon} aria-hidden="true">
                <RobotOutlined />
              </span>
              <span className={styles.acpSettingsViewAgentName}>{getAgentName(agent) || agent.id}</span>
              {!removable && (
                <span className={styles.acpSettingsViewAgentBuiltin}>{t('agentsView.builtin')}</span>
              )}
              <span
                className={`${styles.acpSettingsViewAgentDot} ${agentStatusDotClass[agent.status] ?? ''}`}
                aria-hidden="true"
              />
              <span className={styles.acpSettingsViewAgentStatus}>
                {t(`agentsView.status${agent.status[0].toUpperCase()}${agent.status.slice(1)}`)}
              </span>
              <span className={styles.acpSettingsViewAgentTransport} title={transportSummary(agent)}>
                {transportSummary(agent)}
              </span>
              {removable && (
                <button
                  type="button"
                  className={styles.acpSettingsViewAgentRemove}
                  onClick={() => handleRemove(agent.id)}
                  aria-label={t('agentsView.removeAriaLabel')}
                  title={t('agentsView.remove')}
                >
                  <DeleteOutlined />
                </button>
              )}
            </div>
          );
        })
      )}

      {/* Add form (WebSocket ACP v1) */}
      <div className={styles.acpSettingsViewAddForm}>
        <div className={styles.acpSettingsViewAddRow}>
          <label className={styles.acpSettingsViewField}>
            <span className={styles.acpSettingsViewFieldLabel}>{t('agentsView.name')}</span>
            <input
              type="text"
              className={styles.acpSettingsViewInput}
              value={name}
              onChange={(e) => { setName(e.target.value); setError(null); }}
              placeholder={t('agentsView.namePlaceholder')}
              aria-label={t('agentsView.name')}
            />
          </label>
        </div>

        <div className={styles.acpSettingsViewAddRow}>
          <label className={styles.acpSettingsViewField}>
            <span className={styles.acpSettingsViewFieldLabel}>{t('agentsView.transportUrl')}</span>
            <input
              type="text"
              className={styles.acpSettingsViewInput}
              value={url}
              onChange={(e) => { setUrl(e.target.value); setError(null); }}
              placeholder={t('agentsView.transportUrlPlaceholder')}
              aria-label={t('agentsView.transportUrl')}
            />
          </label>
        </div>

        {error && (
          <div className={styles.acpSettingsViewAddError} role="alert">{error}</div>
        )}

        <button
          type="button"
          className={styles.acpSettingsViewAddBtn}
          onClick={handleAdd}
          disabled={!canAdd}
        >
          <PlusOutlined />
          <span>{adding ? t('agentsView.adding') : t('agentsView.add')}</span>
        </button>
      </div>
    </div>
  );
}
