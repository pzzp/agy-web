import { useSessionConfigOptions } from '../../hooks/useSession';
import { showToast } from '../../hooks/useToast';
import { useAcpContext } from '../../context/AcpContext';
import { setSessionConfigOption, acpStore } from '@acp-components/core';
import type { SessionId, SessionConfigOption, SessionConfigSelectOptions, SessionConfigSelectGroup } from '@acp-components/core';
import { isDraftSessionId, setDraftConfigOverride } from '../../utils/draftSessions';
import { Select } from '../select';
import type { SelectOption, SelectOptionGroup } from '../select';
import styles from './session-config-panel.module.scss';

export interface SessionConfigPanelProps {
  sessionId: SessionId | null;
  /** Optional fallback agentId when configuring a subagent not listed in top-level workspaces. */
  agentIdOverride?: string | null;
}

function isGrouped(options: SessionConfigSelectOptions): options is SessionConfigSelectGroup[] {
  return options.length > 0 && 'options' in options[0];
}

function mapOptions(options: SessionConfigSelectOptions): (SelectOption | SelectOptionGroup)[] {
  if (isGrouped(options)) {
    return options.map((group) => ({
      label: group.name,
      options: group.options.map((o) => ({ value: o.value, label: o.name })),
    }));
  }
  return options.map((o) => ({ value: o.value, label: o.name }));
}

export function SessionConfigPanel({ sessionId, agentIdOverride }: SessionConfigPanelProps) {
  const configOptions = useSessionConfigOptions(sessionId);
  const { getClient } = useAcpContext();

  if (!sessionId || configOptions.length === 0) return null;

  const state = acpStore.getState();
  let agentId: string | undefined;
  for (const [, ws] of state.workspaces) {
    const meta = ws.sessions.get(sessionId);
    if (meta) { agentId = meta.agentId; break; }
  }
  const resolvedAgentId = agentId ?? agentIdOverride ?? undefined;
  const client = resolvedAgentId ? getClient(resolvedAgentId) : null;

  const handleChange = async (configId: string, value: string | boolean) => {
    if (!sessionId) return;
    if (isDraftSessionId(sessionId)) {
      setDraftConfigOverride(sessionId, configId, value);
      return;
    }
    if (!client) return;
    try {
      await setSessionConfigOption(client, sessionId, configId, value);
    } catch (err) {
      showToast({
        kind: 'error',
        message: err instanceof Error && err.message ? err.message : 'Failed to update session option',
      });
    }
  };

  return (
    <div className={styles.acpSessionConfigPanel}>
      {configOptions.map((opt: SessionConfigOption) => (
        <div key={opt.id} className={styles.acpSessionConfigItem}>
          {opt.type === 'boolean' ? (
            <div className={styles.acpSessionConfigToggle}>
              <button
                id={`config-${opt.id}`}
                role="switch"
                aria-checked={opt.currentValue}
                aria-label={opt.name}
                className={`${styles.acpSessionConfigSwitch} ${opt.currentValue ? styles.acpSessionConfigSwitchOn : ''}`}
                onClick={() => handleChange(opt.id, !opt.currentValue)}
              >
                <span className={styles.acpSessionConfigSwitchKnob} />
              </button>
            </div>
          ) : (
            <Select
              id={`config-${opt.id}`}
              options={mapOptions(opt.options)}
              value={opt.currentValue as string}
              onChange={(value) => handleChange(opt.id, value)}
              aria-label={opt.name}
              borderless
            />
          )}
          {opt.description && (
            <span className={styles.acpSessionConfigDescription}>{opt.description}</span>
          )}
        </div>
      ))}
    </div>
  );
}
