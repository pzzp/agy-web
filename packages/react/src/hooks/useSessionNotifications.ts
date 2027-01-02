import { useEffect, useRef } from 'react';
import { acpStore, sessionStore } from '@acp-components/core';
import { usePlatform } from '../context/PlatformContext';
import { useI18n } from '../i18n';
import { sessionPrefsStore } from './useSessionPrefs';
import { isQuickChatSessionId, quickChatStore } from './useQuickChat';
import {
  dispatcherStore,
  findManagedTaskBySessionId,
  isDispatcherSessionId,
} from './useDispatcher';
import { sessionActivityStore } from './useSessionActivity';
import { sessionUnreadStore } from './useSessionUnread';
import { workbenchUiStore } from './useWorkbenchUi';

/**
 * Watches session streaming, running background tasks, running subagents, and
 * incoming permission requests across all sessions, updating `document.title`
 * (including active session title) and dispatching browser notifications when
 * the tab is in the background.
 */
export function useSessionNotifications(): void {
  const platform = usePlatform();
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const baseTitleRef = useRef<string>(
    typeof document !== 'undefined' && document.title ? document.title : 'AGY Web',
  );
  const prevStateRef = useRef<Map<string, { active: boolean; permCount: number }>>(new Map());
  const badgePrefixRef = useRef<string>('');

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const baseTitle =
      baseTitleRef.current.replace(/^(?:●|⚠|⟳)\s*\[[^\]]+\]\s*/, '') || 'AGY Web';
    baseTitleRef.current = baseTitle;

    const getSessionLabel = (sid: string): string => {
      if (isQuickChatSessionId(sid)) {
        return isZh ? '临时会话' : 'Quick Chat';
      }
      if (isDispatcherSessionId(sid)) {
        return isZh ? '总控台' : 'Dispatcher';
      }
      const managedTask = findManagedTaskBySessionId(sid);
      if (managedTask?.title) return managedTask.title;
      const custom = sessionPrefsStore.getState().titles[sid];
      if (custom) return custom;
      for (const ws of acpStore.getState().workspaces.values()) {
        const meta = ws.sessions.get(sid);
        if (meta?.title) return meta.title;
      }
      return sid.slice(0, 8);
    };

    const applyTitle = () => {
      const activeId = acpStore.getState().activeSessionId;
      const activeLabel = activeId ? getSessionLabel(activeId) : null;
      const suffix = activeLabel
        ? `${activeLabel} — ${baseTitleRef.current}`
        : baseTitleRef.current;
      const nextTitle = badgePrefixRef.current ? `${badgePrefixRef.current} ${suffix}` : suffix;
      if (document.title !== nextTitle) {
        document.title = nextTitle;
      }
    };

    const labels = isZh
      ? {
          approvalBadge: '⚠ [待审批]',
          runningBadge: '⟳ [运行中]',
          doneBadge: '● [已完成]',
          approvalTitle: '需要权限确认',
          doneTitle: '任务已完成',
        }
      : {
          approvalBadge: '⚠ [Approval]',
          runningBadge: '⟳ [Running]',
          doneBadge: '● [Done]',
          approvalTitle: 'Permission Required',
          doneTitle: 'Task Completed',
        };

    const readSessionNotifyState = (
      data:
        | {
            isStreaming: boolean;
            isLoadingHistory: boolean;
            pendingPermissions: readonly unknown[];
            subagents: ReadonlyMap<string, { state?: { state?: string } | null }>;
          }
        | undefined,
      hostAct: {
        activePrompt?: boolean;
        runningTasks?: number;
        runningSubagents?: number;
        pendingPermission?: boolean;
      } | undefined,
    ) => {
      let nativeActiveSub = false;
      if (data) {
        for (const sub of data.subagents.values()) {
          if (sub.state?.state === 'running' || sub.state?.state === 'requires_action') {
            nativeActiveSub = true;
            break;
          }
        }
      }
      const permCount =
        (data?.pendingPermissions.length ?? 0) +
        (hostAct?.pendingPermission && !(data?.pendingPermissions.length) ? 1 : 0);
      const active = Boolean(
        data?.isStreaming ||
        nativeActiveSub ||
        hostAct?.activePrompt ||
        (hostAct?.runningTasks ?? 0) > 0 ||
        (hostAct?.runningSubagents ?? 0) > 0,
      );
      return { active, nativeActiveSub, permCount, isLoadingHistory: Boolean(data?.isLoadingHistory) };
    };

    const computeSessionNotifySig = (
      sessions: ReadonlyMap<
        string,
        {
          isStreaming: boolean;
          isLoadingHistory: boolean;
          pendingPermissions: readonly unknown[];
          subagents: ReadonlyMap<string, { state?: { state?: string } | null }>;
        }
      >,
    ): string => {
      const parts: string[] = [];
      for (const [sid, data] of sessions) {
        const st = readSessionNotifyState(data, undefined);
        if (data.isStreaming || st.isLoadingHistory || st.permCount > 0 || st.nativeActiveSub) {
          parts.push(
            `${sid}:${data.isStreaming ? 1 : 0}:${st.isLoadingHistory ? 1 : 0}:${st.permCount}:${st.nativeActiveSub ? 1 : 0}`,
          );
        }
      }
      return parts.join('|');
    };

    let initialized = false;

    const evaluate = () => {
      const sessState = sessionStore.getState();
      const actState = sessionActivityStore.getState().bySession;
      const allIds = new Set<string>([
        ...sessState.sessions.keys(),
        ...Object.keys(actState),
        ...prevStateRef.current.keys(),
      ]);

      let anyActive = false;
      let anyPendingPerm = false;

      for (const sid of allIds) {
        const data = sessState.sessions.get(sid);
        const hostAct = actState[sid];
        const { active, permCount, isLoadingHistory } = readSessionNotifyState(data, hostAct);

        if (active) anyActive = true;
        if (permCount > 0) anyPendingPerm = true;

        const prev = prevStateRef.current.get(sid);
        const prevPermCount = prev?.permCount ?? 0;
        if ((prev || initialized) && permCount > prevPermCount) {
          const latestPerm = data?.pendingPermissions[data.pendingPermissions.length - 1];
          badgePrefixRef.current = labels.approvalBadge;
          applyTitle();
          if (document.hidden && workbenchUiStore.getState().desktopNotifications) {
            void platform.dialogs?.notify(
              labels.approvalTitle,
              latestPerm?.title || getSessionLabel(sid),
            );
          }
        } else if (prev && prev.active && !active && !isLoadingHistory) {
          const currentActiveId = acpStore.getState().activeSessionId;
          const notViewingSessions =
            workbenchUiStore.getState().activeWorkbenchView !== 'sessions';
          if (sid !== currentActiveId || document.hidden || notViewingSessions) {
            sessionUnreadStore.getState().markUnread(sid);
          }
          if (document.hidden) {
            badgePrefixRef.current = labels.doneBadge;
            applyTitle();
            if (workbenchUiStore.getState().desktopNotifications) {
              void platform.dialogs?.notify(labels.doneTitle, getSessionLabel(sid));
            }
          }
        }
        if (!active && permCount === 0 && !data && !hostAct) {
          prevStateRef.current.delete(sid);
        } else {
          prevStateRef.current.set(sid, { active, permCount });
        }
      }
      initialized = true;

      if (anyPendingPerm) {
        badgePrefixRef.current = labels.approvalBadge;
        applyTitle();
      } else if (anyActive) {
        badgePrefixRef.current = labels.runningBadge;
        applyTitle();
      } else if (!document.hidden && badgePrefixRef.current !== '') {
        badgePrefixRef.current = '';
        applyTitle();
      } else {
        applyTitle();
      }
    };

    // Fast-path signature seeded from initial sessionStore state so streaming
    // text/thought chunks short-circuit without skipping active->idle transitions.
    let lastSessionNotifySig = computeSessionNotifySig(sessionStore.getState().sessions);

    const unsubSess = sessionStore.subscribe((state) => {
      const nextSig = computeSessionNotifySig(state.sessions);
      if (nextSig === lastSessionNotifySig) return;
      lastSessionNotifySig = nextSig;
      evaluate();
    });
    const unsubAct = sessionActivityStore.subscribe(evaluate);
    const unsubAcp = acpStore.subscribe(() => {
      const state = acpStore.getState();
      const activeId = state.activeSessionId;
      if (
        activeId &&
        !document.hidden &&
        workbenchUiStore.getState().activeWorkbenchView === 'sessions'
      ) {
        sessionUnreadStore.getState().markRead(activeId);
      }
      const knownIds = new Set<string>();
      for (const ws of state.workspaces.values()) {
        for (const sid of ws.sessions.keys()) knownIds.add(sid);
      }
      if (knownIds.size > 0) {
        sessionUnreadStore.getState().pruneUnknown(knownIds);
      }
      applyTitle();
    });
    let prevView = workbenchUiStore.getState().activeWorkbenchView;
    const unsubUi = workbenchUiStore.subscribe((state) => {
      if (state.activeWorkbenchView !== prevView) {
        prevView = state.activeWorkbenchView;
        if (prevView === 'sessions' && !document.hidden) {
          const activeId = acpStore.getState().activeSessionId;
          if (activeId) sessionUnreadStore.getState().markRead(activeId);
        }
      }
    });
    const unsubPrefs = sessionPrefsStore.subscribe(applyTitle);
    const unsubQuickChat = quickChatStore.subscribe(applyTitle);
    const unsubDispatcher = dispatcherStore.subscribe(applyTitle);

    evaluate();

    const clearOnFocus = () => {
      if (!document.hidden) {
        const activeId = acpStore.getState().activeSessionId;
        if (activeId && workbenchUiStore.getState().activeWorkbenchView === 'sessions') {
          sessionUnreadStore.getState().markRead(activeId);
        }
        if (badgePrefixRef.current.startsWith('●')) {
          badgePrefixRef.current = '';
          applyTitle();
        }
      }
    };

    document.addEventListener('visibilitychange', clearOnFocus);
    window.addEventListener('focus', clearOnFocus);

    return () => {
      unsubSess();
      unsubAct();
      unsubAcp();
      unsubUi();
      unsubPrefs();
      unsubQuickChat();
      unsubDispatcher();
      document.removeEventListener('visibilitychange', clearOnFocus);
      window.removeEventListener('focus', clearOnFocus);
      document.title = baseTitleRef.current;
    };
  }, [platform.dialogs, isZh]);
}
