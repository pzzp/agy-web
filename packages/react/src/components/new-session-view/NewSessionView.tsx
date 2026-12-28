import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RobotOutlined } from '@ant-design/icons';
import { probeAgentConfigOptions, sendPrompt, sessionStore, setSessionConfigOption } from '@acp-components/core';
import type { AvailableCommand, ContentBlock, PromptCapabilities, SessionId, SessionConfigOption, SessionConfigSelectOptions, SessionConfigSelectGroup } from '@acp-components/core';
import { useAcpContext } from '../../context/AcpContext';
import { usePlatform } from '../../context/PlatformContext';
import { useAcpStore } from '../../hooks/useAcpStore';
import { useSessions } from '../../hooks/useSessions';
import { useSkills } from '../../hooks/useSkills';
import { useWorkspaces } from '../../hooks/useWorkspaces';
import { showToast } from '../../hooks/useToast';
import { useI18n } from '../../i18n';
import { Select } from '../select';
import type { SelectOption, SelectOptionGroup } from '../select';
import { ChatComposer } from '../chat-view';
import { DirectoryPickerModal } from '../directory-picker/DirectoryPickerModal';
import { getAgentName } from '../../utils/agentName';
import styles from './new-session-view.module.scss';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface NewSessionViewProps {
  /** Extra class on the root */
  className?: string;
  /** Called after a session is created and the first prompt is sent. */
  onSubmitted?: (sessionId: SessionId) => void;
  /** Opens the host's agent-management surface from the empty state. */
  onAddAgent?: () => void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getWorkspaceName(cwd: string): string {
  const normalized = cwd.replace(/[/\\]+$/, '');
  const parts = normalized.split(/[/\\]/);
  return parts[parts.length - 1] || cwd;
}

/** Sentinel option value that opens the native folder picker instead of selecting. */
const PICK_FOLDER_VALUE = '__acp_pick_folder__';

/** Stable empty defaults so store selectors don't churn. */
const EMPTY_CONFIG_OPTIONS: SessionConfigOption[] = [];
const EMPTY_COMMANDS: AvailableCommand[] = [];

function isGroupedOptions(options: SessionConfigSelectOptions): options is SessionConfigSelectGroup[] {
  return options.length > 0 && 'options' in options[0];
}

/** Map ACP config select options → the shared <Select> options shape. */
function mapConfigOptions(
  options: SessionConfigSelectOptions,
  formatLabel?: (label: string) => string,
): (SelectOption | SelectOptionGroup)[] {
  const fmt = formatLabel ?? ((l: string) => l);
  if (isGroupedOptions(options)) {
    return options.map((group) => ({
      label: group.name,
      options: group.options.map((o) => ({ value: o.value, label: fmt(o.name) })),
    }));
  }
  return options.map((o) => ({ value: o.value, label: fmt(o.name) }));
}

function collectOptionValues(options: SessionConfigSelectOptions): Set<string> {
  const values = new Set<string>();
  if (isGroupedOptions(options)) {
    for (const group of options) {
      for (const o of group.options) values.add(o.value);
    }
  } else {
    for (const o of options) values.add(o.value);
  }
  return values;
}

/**
 * Find the first select-type config option whose `category` or `id` matches.
 * ACP lets agents expose model / thought_level / mode selectors as
 * configOptions; we drive the NewSessionView selectors off those.
 */
function findSelectByCategory(
  options: SessionConfigOption[],
  category: string,
): Extract<SessionConfigOption, { type: 'select' }> | undefined {
  return options.find(
    (o): o is Extract<SessionConfigOption, { type: 'select' }> =>
      o.type === 'select' && (o.category === category || o.id === category),
  );
}

// ---------------------------------------------------------------------------
// NewSessionView — Codex-style landing: centered hero + primary composer
// ---------------------------------------------------------------------------

export function NewSessionView({ className, onSubmitted, onAddAgent }: NewSessionViewProps) {
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const { getClient } = useAcpContext();
  const { dialogs, fs, os } = usePlatform();
  const openFilePicker = dialogs?.openFilePicker;
  const readDirectory = fs?.readDirectory;
  const createDirectory = fs?.createDirectory;
  const [dirPickerOpen, setDirPickerOpen] = useState(false);
  const agents = useAcpStore((s) => s.agents);
  const { workspaces, activeWorkspaceCwd, addWorkspace } = useWorkspaces();
  const { createSession, setActiveSession } = useSessions();

  const agentList = useMemo(() => Array.from(agents.values()), [agents]);
  const workspaceList = workspaces;

  // Defaults: active workspace (or first), first connected agent (or first).
  const defaultCwd = useMemo(() => {
    if (activeWorkspaceCwd) return activeWorkspaceCwd;
    return workspaceList[0]?.cwd ?? null;
  }, [activeWorkspaceCwd, workspaceList]);

  const defaultAgentId = useMemo(() => {
    const connected = agentList.find((a) => a.status === 'connected');
    return (connected ?? agentList[0])?.id ?? null;
  }, [agentList]);

  const [cwd, setCwd] = useState<string | null>(defaultCwd);
  const [agentId, setAgentId] = useState<string | null>(defaultAgentId);
  const [composerValue, setComposerValue] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  // Keep defaults in sync if the host hasn't connected agents / added
  // workspaces yet on first render.
  useEffect(() => {
    if (cwd === null && defaultCwd) setCwd(defaultCwd);
  }, [cwd, defaultCwd]);
  useEffect(() => {
    if (agentId === null && defaultAgentId) setAgentId(defaultAgentId);
  }, [agentId, defaultAgentId]);

  // Prompt capabilities of the currently-selected agent — drives the
  // attachment content-block shape (image / resource / link).
  const promptCapabilities = useAcpStore((s) => {
    if (!agentId) return undefined;
    return s.agents.get(agentId)?.capabilities?.promptCapabilities;
  }) as PromptCapabilities | undefined;

  // Agent-level cache of the most recently observed configOptions. ACP only
  // surfaces model/mode options after a session exists (NewSessionResponse),
  // so before the first session this is empty and the selectors stay hidden.
  const cachedConfigOptions = useAcpStore((s) =>
    agentId ? s.agents.get(agentId)?.configOptions : undefined,
  ) ?? EMPTY_CONFIG_OPTIONS;

  const cachedCommands = useAcpStore((s) =>
    agentId ? s.agents.get(agentId)?.availableCommands : undefined,
  ) ?? EMPTY_COMMANDS;
  const { agentSkills } = useSkills();

  const availableCommands = useMemo<AvailableCommand[]>(() => {
    const map = new Map<string, AvailableCommand>();
    for (const c of cachedCommands) {
      map.set(c.name, c);
    }
    for (const g of agentSkills) {
      for (const s of g.skills) {
        if (!map.has(s.name)) {
          map.set(s.name, {
            name: s.name,
            description: s.description ? `[skill] ${s.description}` : '[skill]',
          });
        }
      }
    }
    return map.size > 0 ? Array.from(map.values()) : EMPTY_COMMANDS;
  }, [cachedCommands, agentSkills]);

  const modelOption = useMemo(
    () => findSelectByCategory(cachedConfigOptions, 'model'),
    [cachedConfigOptions],
  );
  const thoughtOption = useMemo(
    () => findSelectByCategory(cachedConfigOptions, 'thought_level'),
    [cachedConfigOptions],
  );
  const modeOption = useMemo(
    () => findSelectByCategory(cachedConfigOptions, 'mode'),
    [cachedConfigOptions],
  );

  const [modelValue, setModelValue] = useState<string | null>(null);
  const [thoughtValue, setThoughtValue] = useState<string | null>(null);
  const [modeValue, setModeValue] = useState<string | null>(null);
  const modelProbeSeqRef = useRef(0);

  // Reset model/thought/mode selection when the agent changes — each agent has
  // its own option set, so stale values from another agent are meaningless.
  useEffect(() => {
    setModelValue(null);
    setThoughtValue(null);
    setModeValue(null);
  }, [agentId]);

  // Drop stale thought selection if switching models removed that option value.
  useEffect(() => {
    if (!thoughtValue) return;
    if (!thoughtOption || !collectOptionValues(thoughtOption.options).has(thoughtValue)) {
      setThoughtValue(null);
    }
  }, [thoughtOption, thoughtValue]);

  const handleModelChange = useCallback(
    (value: string) => {
      setModelValue(value);
      const activeAgentId = agentId ?? defaultAgentId;
      if (!activeAgentId || !modelOption) return;
      const client = getClient(activeAgentId);
      if (!client) return;
      const seq = ++modelProbeSeqRef.current;
      void probeAgentConfigOptions(client, activeAgentId, cwd ?? defaultCwd ?? undefined, {
        id: modelOption.id,
        value,
      }).then((updated) => {
        if (seq !== modelProbeSeqRef.current || !updated) return;
        const nextThought = findSelectByCategory(updated, 'thought_level');
        if (!nextThought) {
          setThoughtValue(null);
          return;
        }
        setThoughtValue((prev) =>
          prev && collectOptionValues(nextThought.options).has(prev) ? prev : null,
        );
      });
    },
    [agentId, defaultAgentId, modelOption, getClient, cwd, defaultCwd],
  );

  const hasAgent = agentList.length > 0;

  // Workspace change: the dropdown also carries a "pick a folder…" entry that
  // opens the native directory picker instead of selecting an existing one.
  // The picker may be absent on a minimal host — fall back to the first option.
  const pickFolder = useCallback(async (): Promise<string | null> => {
    if (!openFilePicker) return null;
    try {
      const dir = await openFilePicker({ directory: true });
      if (!dir) return null;
      addWorkspace(dir);
      setCwd(dir);
      return dir;
    } catch (err) {
      console.error('Failed to pick folder:', err);
      return null;
    }
  }, [openFilePicker, addWorkspace]);

  const handleWorkspaceChange = useCallback(
    (value: string) => {
      if (value === PICK_FOLDER_VALUE) {
        if (readDirectory) {
          setDirPickerOpen(true);
        } else {
          void pickFolder();
        }
        return;
      }
      setCwd(value);
    },
    [readDirectory, pickFolder],
  );

  // External send: create the session on submit, then send the first prompt
  // through the core action (the freshly created id isn't bound to a
  // usePrompt hook instance yet, so resolve the client the same way
  // useSessions/usePrompt do internally).
  const handleSend = useCallback(
    async (blocks: ContentBlock[]): Promise<boolean> => {
      const activeAgentId = agentId ?? defaultAgentId;
      if (!activeAgentId || submittingRef.current) return false;

      submittingRef.current = true;
      setSubmitting(true);
      try {
        let activeCwd: string | null = cwd ?? defaultCwd;
        if (!activeCwd) {
          if (readDirectory) {
            setDirPickerOpen(true);
            return false;
          }
          activeCwd = await pickFolder();
        }
        // A session must always belong to a workspace. Cancelling the picker
        // leaves the draft and attachments untouched so the user can try again later.
        if (!activeCwd) return false;

        const id = await createSession(activeAgentId, activeCwd);
        setActiveSession(id);
        const client = getClient(activeAgentId);
        if (client) {
          // Compare user overrides against the FRESHLY CREATED session's actual
          // configOptions (not the probe cache, which was mutated when picking a
          // model!) so explicit model/thought/mode selections are never skipped.
          const liveOptions = sessionStore.getState().sessions.get(id)?.configOptions ?? [];
          const liveModel = findSelectByCategory(liveOptions, 'model') ?? modelOption;
          const liveThought = findSelectByCategory(liveOptions, 'thought_level') ?? thoughtOption;
          const liveMode = findSelectByCategory(liveOptions, 'mode') ?? modeOption;
          try {
            const changedModel = Boolean(
              liveModel && modelValue && modelValue !== liveModel.currentValue,
            );
            if (liveModel && modelValue && changedModel) {
              await setSessionConfigOption(client, id, liveModel.id, modelValue);
            }
            const refreshedOpts = sessionStore.getState().sessions.get(id)?.configOptions ?? liveOptions;
            const currentThought = findSelectByCategory(refreshedOpts, 'thought_level') ?? liveThought;
            if (
              currentThought &&
              thoughtValue &&
              (thoughtValue !== currentThought.currentValue || changedModel)
            ) {
              await setSessionConfigOption(client, id, currentThought.id, thoughtValue);
            }
            if (liveMode && modeValue && modeValue !== liveMode.currentValue) {
              await setSessionConfigOption(client, id, liveMode.id, modeValue);
            }
          } catch (cfgErr) {
            console.warn('Failed to apply model/thought/mode selection:', cfgErr);
          }
          void sendPrompt(client, id, blocks).catch((err) => {
            console.error('Failed to send initial prompt:', err);
          });
        }
        setComposerValue('');
        onSubmitted?.(id);
        return true;
      } catch (err) {
        console.error('Failed to start new session:', err);
        showToast({
          kind: 'error',
          message:
            err instanceof Error && err.message
              ? err.message
              : isZh ? '发起新会话失败，请重试' : 'Failed to start session',
        });
        return false;
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [cwd, agentId, defaultCwd, defaultAgentId, readDirectory, pickFolder, createSession, setActiveSession, getClient, onSubmitted, modelOption, modelValue, thoughtOption, thoughtValue, modeOption, modeValue, isZh],
  );

  const rootCls = [styles.acpNewSessionView, className || '']
    .filter(Boolean)
    .join(' ');

  return (
    <div className={rootCls} role="application" aria-label={t('newSession.ariaLabel')}>
      <div className={styles.acpNewSessionViewInner}>
        <div className={styles.acpNewSessionViewHero}>
          <h1 className={styles.acpNewSessionViewTitle}>{t('newSession.title')}</h1>
          <p className={styles.acpNewSessionViewSubtitle}>{t('newSession.subtitle')}</p>
        </div>

        {!hasAgent ? (
          <div className={styles.acpNewSessionViewEmpty}>
            <p>{t('newSession.noAgents')}</p>
            {onAddAgent && (
              <button
                type="button"
                className={styles.acpNewSessionViewAddAgent}
                onClick={onAddAgent}
              >
                <RobotOutlined aria-hidden="true" />
                <span>{t('newSession.addAgent')}</span>
              </button>
            )}
          </div>
        ) : (
          <ChatComposer
            value={composerValue}
            onChange={setComposerValue}
            onSend={handleSend}
            isStreaming={submitting}
            promptCapabilities={promptCapabilities}
            availableCommands={availableCommands}
            placeholder={t('newSession.placeholder')}
            workspaceCwd={cwd}
            toolbarLeft={
              <>
                <Select
                  className={styles.acpNewSessionViewSelect}
                  borderless
                  aria-label={t('newSession.selectWorkspace')}
                  value={cwd ?? ''}
                  placeholder={t('newSession.selectWorkspacePlaceholder')}
                  onChange={handleWorkspaceChange}
                  options={[
                    ...workspaceList.map((ws) => ({
                      value: ws.cwd,
                      label: getWorkspaceName(ws.cwd),
                    })),
                    ...(openFilePicker || readDirectory
                      ? [{ value: PICK_FOLDER_VALUE, label: t('newSession.pickFolder') }]
                      : []),
                  ]}
                />
                {agentList.length > 1 && (
                  <Select
                    className={styles.acpNewSessionViewSelect}
                    borderless
                    aria-label={t('newSession.selectAgent')}
                    value={agentId ?? ''}
                    onChange={setAgentId}
                    options={agentList.map((a) => ({
                      value: a.id,
                      label: getAgentName(a),
                    }))}
                  />
                )}
                {modelOption && (
                  <Select
                    className={styles.acpNewSessionViewSelect}
                    borderless
                    aria-label={t('newSession.selectModel')}
                    value={modelValue ?? modelOption.currentValue}
                    onChange={handleModelChange}
                    options={mapConfigOptions(modelOption.options)}
                  />
                )}
                {thoughtOption && (
                  <Select
                    className={styles.acpNewSessionViewSelect}
                    borderless
                    aria-label={t('newSession.selectThoughtLevel')}
                    value={thoughtValue ?? thoughtOption.currentValue}
                    onChange={setThoughtValue}
                    options={mapConfigOptions(thoughtOption.options, (label) =>
                      t('newSession.thoughtLabel', { label }),
                    )}
                  />
                )}
                {modeOption && (
                  <Select
                    className={styles.acpNewSessionViewSelect}
                    borderless
                    aria-label={t('newSession.selectMode')}
                    value={modeValue ?? modeOption.currentValue}
                    onChange={setModeValue}
                    options={mapConfigOptions(modeOption.options)}
                  />
                )}
              </>
            }
          />
        )}
      </div>
      {readDirectory && (
        <DirectoryPickerModal
          open={dirPickerOpen}
          initialPath={cwd ?? defaultCwd ?? (os === 'windows' ? '' : '/')}
          readDirectory={readDirectory}
          createDirectory={createDirectory}
          onSelect={(dir) => {
            addWorkspace(dir);
            setCwd(dir);
          }}
          onClose={() => setDirPickerOpen(false)}
        />
      )}
    </div>
  );
}
