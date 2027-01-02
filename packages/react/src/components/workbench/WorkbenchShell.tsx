import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PlusOutlined } from '@ant-design/icons';
import type { SessionId } from '@acp-components/core';
import { useActions } from '../../context/HotkeysContext';
import { Workbench } from './Workbench';
import type { WorkbenchProps } from './Workbench';
import { Sidebar } from '../sidebar/Sidebar';
import type { SidebarNavItem, SidebarViewId } from '../sidebar/Sidebar';
import { SessionView } from '../session-view/SessionView';
import { SkillView } from '../skill-view/SkillView';
import type { Skill } from '../skill-view/SkillView';
import { NewSessionView } from '../new-session-view';
import {
  SettingsView,
  SettingsSidebar,
  SETTINGS_SECTION_AGENTS,
  SETTINGS_SECTION_APPEARANCE,
  SETTINGS_SECTION_SKILLS,
} from '../settings-view';
import { useAcpStore } from '../../hooks/useAcpStore';
import { useSessions } from '../../hooks/useSessions';
import { dispatcherStore, ensureManagedTaskInStore } from '../../hooks/useDispatcher';
import { StagedTaskModal } from '../dispatcher/StagedTaskModal';
import { usePollSessionsActivity } from '../../hooks/useSessionActivity';
import { useSessionNotifications } from '../../hooks/useSessionNotifications';
import { useSessionSnapshotPersistence } from '../../utils/sessionCache';
import { DEFAULT_PANEL_WIDTH, workbenchUiStore } from '../../hooks/useWorkbenchUi';
import { showToast } from '../../hooks/useToast';
import { usePlatform } from '../../context/PlatformContext';
import { useI18n } from '../../i18n';
import { GlobalCommandPalette } from '../global-palette/GlobalCommandPalette';
import { ImageLightbox } from '../image-lightbox/ImageLightbox';
import { ToastContainer } from '../toast/ToastContainer';
import styles from './workbench-shell.module.scss';

// ---------------------------------------------------------------------------
// Built-in view ids — owned by WorkbenchShell (the component that configures
// the built-in nav items + main views). The sidebar is a pure renderer and
// does not know these values.
// ---------------------------------------------------------------------------
export const SIDEBAR_VIEW_SESSIONS = 'sessions';
export const SIDEBAR_VIEW_SKILLS = 'skills';
export const SIDEBAR_VIEW_NEW_SESSION = 'new-session';
export const SIDEBAR_VIEW_SETTINGS = 'settings';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * A host-injected nav item + main-area view. Appears after the built-in Skill
 * entry in the sidebar nav, and its `content` renders in the main area when
 * active. If you only want to add a sidebar entry without a main-area view,
 * set `content` to `null`.
 */
export interface WorkbenchNavItem {
  /** Stable unique id (must not collide with the built-ins) */
  id: SidebarViewId;
  /** Sidebar nav button label */
  label: string;
  /** Optional leading icon */
  icon?: React.ReactNode;
  /** Main-area content shown when this item is active */
  content?: React.ReactNode;
  /** Disable the nav button (still visible, not activatable) */
  disabled?: boolean;
}

export interface WorkbenchShellProps {
  /**
   * Active session id — passed through to the built-in SessionView. Defaults
   * to the store's `activeSessionId`. Pass `null` to opt out of auto-tracking.
   */
  sessionId?: SessionId | null;

  // ── Host-injected nav + views ────────────────────────────────────────
  /** Extra nav items appended to the sidebar (after the built-in Skill entry). */
  navItems?: WorkbenchNavItem[];

  // ── Workbench passthrough ────────────────────────────────────────────
  /** Extra class on the root */
  className?: string;
  /** Passthrough to <Workbench> for sidebar/panel sizing. */
  sidebarWidth?: WorkbenchProps['sidebarWidth'];
  onSidebarWidthChange?: WorkbenchProps['onSidebarWidthChange'];
  /** Optional callback invoked when the active main/sidebar view changes. */
  onActiveViewChange?: (view: SidebarViewId) => void;
}

// ---------------------------------------------------------------------------
// WorkbenchShell
// ---------------------------------------------------------------------------
export function WorkbenchShell({
  sessionId,
  navItems = [],
  className,
  sidebarWidth,
  onSidebarWidthChange,
  onActiveViewChange,
}: WorkbenchShellProps) {
  const { t, i18n } = useI18n();
  const platform = usePlatform();
  const { selectSession } = useSessions();
  const storeSessionId = useAcpStore((s) => s.activeSessionId);
  const resolvedSessionId = sessionId === undefined ? storeSessionId : sessionId;
  const pendingFocusSessionId = dispatcherStore((s) => s.pendingFocusSessionId);

  // Hydrate Dispatcher state and subscribe to real-time SSE task/focus events
  // regardless of sidebar state or active view.
  useEffect(() => {
    const adapter = platform.dispatcher;
    if (!adapter) return;
    void dispatcherStore.getState().hydrateFromServer(adapter);
    const unsub = adapter.subscribeEvents?.((ev) => {
      dispatcherStore.getState().handleHostEvent(ev, adapter);
    });
    return () => {
      unsub?.();
    };
  }, [platform.dispatcher]);

  // Honor Dispatcher Agent focus requests for active real sessions.
  useEffect(() => {
    if (!pendingFocusSessionId) return;
    const sid = pendingFocusSessionId;
    dispatcherStore.getState().clearPendingFocusSession();
    const task = dispatcherStore.getState().tasks.find((t) => t.sessionId === sid);
    if (task) {
      ensureManagedTaskInStore(task);
    }
    void selectSession(sid);
    setCurrent(SIDEBAR_VIEW_SESSIONS);
  }, [pendingFocusSessionId, selectSession]);

  // ── Active view ──────────────────────────────────────────────────────
  // Owned entirely by WorkbenchShell; opens directly in sessions view when a
  // session is already active at mount (e.g. restored on reload) to avoid
  // flashing the new-session landing screen, and defaults to new-session
  // otherwise.
  const [current, setCurrent] = useState<SidebarViewId>(() =>
    resolvedSessionId ? SIDEBAR_VIEW_SESSIONS : SIDEBAR_VIEW_NEW_SESSION,
  );
  const [globalPaletteOpen, setGlobalPaletteOpen] = useState(false);
  const sidebarCollapsed = workbenchUiStore((s) => s.sidebarCollapsed);
  const toggleSidebarCollapsed = workbenchUiStore((s) => s.toggleSidebarCollapsed);
  const panelWidth = workbenchUiStore((s) => s.panelWidth);
  const setPanelWidth = workbenchUiStore((s) => s.setPanelWidth);
  const hasMountedSessionViewRef = useRef(false);
  const sessionViewWrapRef = useRef<HTMLDivElement>(null);
  const prevViewRef = useRef<SidebarViewId>(current);
  if (current === SIDEBAR_VIEW_SESSIONS) {
    hasMountedSessionViewRef.current = true;
  }
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 768px)').matches
      : false,
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 768px)');
    const onChange = () => setIsMobileViewport(mq.matches);
    onChange();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }, []);

  const effectiveSidebarCollapsed = isMobileViewport ? false : sidebarCollapsed;

  // Keep background session activity polling, notifications & IndexedDB snapshot
  // persistence alive regardless of sidebar collapse or active view.
  usePollSessionsActivity(platform.sessionInspector);
  useSessionNotifications();
  useSessionSnapshotPersistence();

  // Sync active workbench view into workbenchUiStore so background notifications
  // know when the user is away from the Sessions view (e.g. in Settings/Skills).
  // Also blur hidden controls & dismiss open overlays when leaving Sessions view.
  useEffect(() => {
    workbenchUiStore.getState().setActiveWorkbenchView(current);
    const prevView = prevViewRef.current;
    prevViewRef.current = current;
    if (prevView === SIDEBAR_VIEW_SESSIONS && current !== SIDEBAR_VIEW_SESSIONS) {
      if (typeof document !== 'undefined') {
        const activeEl = document.activeElement as HTMLElement | null;
        if (activeEl && sessionViewWrapRef.current?.contains(activeEl)) {
          activeEl.blur?.();
        }
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('acp:view-change', { detail: { from: prevView, to: current } }),
        );
      }
    }
  }, [current]);

  // Notify host when the user/app switches views after initial mount.
  const isFirstViewRender = useRef(true);
  useEffect(() => {
    if (isFirstViewRender.current) {
      isFirstViewRender.current = false;
      return;
    }
    onActiveViewChange?.(current);
  }, [current, onActiveViewChange]);

  // Active settings sub-section. Only meaningful while
  // `current === SIDEBAR_VIEW_SETTINGS`; survives leaving/entering settings
  // so returning to a section keeps your place.
 const [settingsSection, setSettingsSection] = useState<string>(
   SETTINGS_SECTION_APPEARANCE,
 );
  // --- Global actions: switch between built-in views ---
  // Registered via `useActions`, the single source of truth for app-level
  // shortcuts: on desktop hosts with a native menu bar the actions appear
  // as real menu items (accelerator owned by the OS), while on web they
  // fall back to a webview keydown listener. Either path routes to the
  // same handler, so the experience is identical across platforms.
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const hasWebTerminal = Boolean(platform.webTerminal);
  const actionBindings = useMemo(
    () => [
      {
        id: 'new-session',
        shortcut: 'Mod+1',
        handler: () => setCurrent(SIDEBAR_VIEW_NEW_SESSION),
        label: t('shortcuts.newSession'),
        submenu: t('shortcuts.file'),
      },
      {
        id: 'skills',
        shortcut: 'Mod+2',
        handler: () => {
          setSettingsSection(SETTINGS_SECTION_SKILLS);
          setCurrent(SIDEBAR_VIEW_SETTINGS);
        },
        label: t('shortcuts.skills'),
        submenu: t('shortcuts.file'),
      },
      {
        id: 'settings',
        shortcut: 'Mod+,',
        handler: () => setCurrent(SIDEBAR_VIEW_SETTINGS),
        label: t('shortcuts.settings'),
        submenu: t('shortcuts.file'),
      },
      {
        id: 'command-palette',
        shortcut: 'Mod+K',
        allowInInput: true,
        when: (e: KeyboardEvent) => {
          const inXterm = Boolean((e.target as HTMLElement | null)?.closest?.('.xterm'));
          return !(inXterm && e.ctrlKey && !e.metaKey);
        },
        handler: () => setGlobalPaletteOpen((v) => !v),
        label: isZh ? '打开全局命令与文件面板' : 'Open Global Command & File Palette',
        submenu: t('shortcuts.file'),
      },
      {
        id: 'toggle-sidebar',
        shortcut: 'Mod+B',
        when: (e: KeyboardEvent) =>
          !(e.target as HTMLElement | null)?.closest?.('.xterm'),
        handler: () => workbenchUiStore.getState().toggleSidebarCollapsed(),
        label: isZh ? '折叠 / 展开左侧侧边栏' : 'Toggle Left Sidebar Rail',
        submenu: t('shortcuts.file'),
      },
      {
        id: 'toggle-terminal',
        shortcut: 'Ctrl+`',
        allowInInput: true,
        enabled: hasWebTerminal,
        handler: () => {
          setCurrent(SIDEBAR_VIEW_SESSIONS);
          workbenchUiStore.getState().toggleTerminal();
        },
        label: isZh ? '切换内嵌终端面板' : 'Toggle Embedded Terminal',
        submenu: t('shortcuts.file'),
      },
      {
        id: 'search-workspace',
        shortcut: 'Mod+Shift+F',
        allowInInput: true,
        when: (e: KeyboardEvent) =>
          !(e.target as HTMLElement | null)?.closest?.('.xterm'),
        handler: () => {
          setCurrent(SIDEBAR_VIEW_SESSIONS);
          workbenchUiStore.getState().openRightPanel('search');
        },
        label: isZh ? '打开全局代码内容搜索' : 'Search Workspace Content',
        submenu: t('shortcuts.file'),
      },
    ],
    [t, isZh, hasWebTerminal],
  );
  useActions(actionBindings);

 // Selecting a session in the sidebar's SessionList flips the store's
  // activeSessionId. When that happens while the main area is showing a
  // non-session view (Skills, New Session, or Settings), switch back to the
  // session view — clicking a session means "show me this conversation".
  useEffect(() => {
    if (
      storeSessionId &&
      (current === SIDEBAR_VIEW_SKILLS ||
        current === SIDEBAR_VIEW_NEW_SESSION ||
        current === SIDEBAR_VIEW_SETTINGS)
    ) {
      setCurrent(SIDEBAR_VIEW_SESSIONS);
    }
    // Only react to session changes, not to `current` (this effect drives
    // `current`, so depending on it would loop).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeSessionId]);

  // ── Sidebar nav items ─────────────────────────────────────────────────
  // The built-in entries for the NORMAL sidebar (New Session / Skills + host
  // items). The settings-mode sidebar is a separate <SettingsSidebar> with its
  // own nav (Back + section list sourced from SETTINGS_SECTIONS), so this list
  // only feeds the non-settings sidebar.
  const sidebarNavItems: SidebarNavItem[] = useMemo(
    () => [
      {
        id: SIDEBAR_VIEW_NEW_SESSION,
        label: t('sidebar.navNewSession'),
        icon: <PlusOutlined />,
      },
      ...navItems.map((it) => ({
        id: it.id,
        label: it.label,
        icon: it.icon,
        disabled: it.disabled,
      })),
    ],
    [navItems, t],
  );

  const handleSelectSkill = useCallback(
    (skill: Skill) => {
      const cmd = `/${skill.name} `;
      if (resolvedSessionId) {
        workbenchUiStore.getState().insertToComposer(resolvedSessionId, cmd, 'append');
        setCurrent(SIDEBAR_VIEW_SESSIONS);
        showToast({ kind: 'info', message: `Inserted /${skill.name}` });
      } else {
        void platform.clipboard?.writeText(cmd).catch(() => {});
        showToast({ kind: 'info', message: `Copied /${skill.name}` });
        setCurrent(SIDEBAR_VIEW_NEW_SESSION);
      }
    },
    [resolvedSessionId, platform],
  );

  // ── Main area: resolve the non-session view when `current` is not sessions ─
  const secondaryContent = useMemo(() => {
    if (current === SIDEBAR_VIEW_SESSIONS) return null;
    if (current === SIDEBAR_VIEW_SKILLS) {
      return (
        <SkillView
          className={styles.acpWorkbenchShellMainSkillView}
          onSelect={handleSelectSkill}
        />
      );
    }
    if (current === SIDEBAR_VIEW_NEW_SESSION) {
      return (
        <NewSessionView
          onSubmitted={() => setCurrent(SIDEBAR_VIEW_SESSIONS)}
          onAddAgent={() => {
            setSettingsSection(SETTINGS_SECTION_AGENTS);
            setCurrent(SIDEBAR_VIEW_SETTINGS);
          }}
        />
      );
    }
    if (current === SIDEBAR_VIEW_SETTINGS) {
      return (
        <SettingsView
          activeSection={settingsSection}
          onSelectSkill={handleSelectSkill}
          className={styles.acpWorkbenchShellMainSettingsView}
        />
      );
    }
    // Host-injected view: look up content from navItems.
    const injected = navItems.find((it) => it.id === current);
    return injected?.content ?? null;
  }, [
    current,
    navItems,
    settingsSection,
    handleSelectSkill,
  ]);

  // ── Sidebar: pick the dedicated settings sidebar while in settings mode,
  // the normal workspace sidebar otherwise. Two separate components keep each
  // path self-contained — no shared router, sentinel ids, or region overrides.
  const sidebar =
    current === SIDEBAR_VIEW_SETTINGS ? (
      <SettingsSidebar
        activeSection={settingsSection}
        onBack={() =>
          setCurrent(
            resolvedSessionId ? SIDEBAR_VIEW_SESSIONS : SIDEBAR_VIEW_NEW_SESSION,
          )
        }
        onSelectSection={setSettingsSection}
      />
    ) : (
      <Sidebar
        activeView={current}
        onActiveViewChange={setCurrent}
        navItems={sidebarNavItems}
        onSelectSession={() => setCurrent(SIDEBAR_VIEW_SESSIONS)}
        onOpenSettings={() => setCurrent(SIDEBAR_VIEW_SETTINGS)}
        collapsed={effectiveSidebarCollapsed}
        onToggleCollapse={isMobileViewport ? undefined : toggleSidebarCollapsed}
      />
    );

  return (
    <>
      <Workbench
        className={className}
        sidebar={sidebar}
        sidebarCollapsed={current === SIDEBAR_VIEW_SETTINGS ? false : effectiveSidebarCollapsed}
        main={
          <div
            className={styles.acpWorkbenchShellMain}
            role="region"
            aria-label={t('workbenchShell.mainAriaLabel')}
          >
            {hasMountedSessionViewRef.current && (
              <div
                ref={sessionViewWrapRef}
                style={{
                  display: current === SIDEBAR_VIEW_SESSIONS ? 'flex' : 'none',
                  flex: '1 1 0',
                  minWidth: 0,
                  minHeight: 0,
                  height: '100%',
                  width: '100%',
                }}
              >
                <SessionView
                  sessionId={resolvedSessionId}
                  panelWidth={panelWidth}
                  defaultPanelWidth={DEFAULT_PANEL_WIDTH}
                  maxPanelWidth={680}
                  onPanelWidthChange={setPanelWidth}
                />
              </div>
            )}
            {secondaryContent}
          </div>
        }
        sidebarWidth={sidebarWidth}
        onSidebarWidthChange={onSidebarWidthChange}
      />
      <GlobalCommandPalette
        open={globalPaletteOpen}
        onClose={() => setGlobalPaletteOpen(false)}
        onNavigateView={(view) => {
          if (view === 'new-session') setCurrent(SIDEBAR_VIEW_NEW_SESSION);
          else if (view === 'skills') {
            setSettingsSection(SETTINGS_SECTION_SKILLS);
            setCurrent(SIDEBAR_VIEW_SETTINGS);
          } else if (view === 'settings') setCurrent(SIDEBAR_VIEW_SETTINGS);
          else setCurrent(SIDEBAR_VIEW_SESSIONS);
        }}
      />
      <StagedTaskModal onStarted={() => setCurrent(SIDEBAR_VIEW_SESSIONS)} />
      <ImageLightbox />
      <ToastContainer />
    </>
  );
}
