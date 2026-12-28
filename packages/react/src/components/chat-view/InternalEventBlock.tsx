import React, { useState } from 'react';
import {
  CompressOutlined,
  FileTextOutlined,
  InfoCircleOutlined,
  MessageOutlined,
  RightOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons';
import type { Message } from '@acp-components/core';
import type {
  HostActiveRuleFile,
  HostSessionInternalEvent,
} from '../../context/PlatformContext';
import { Markdown } from '../markdown';
import styles from './chat-view.module.scss';

export function parseMessageStepIndex(msg?: Pick<Message, 'id' | 'protocolMessageId'>): number | null {
  if (!msg) return null;
  // ACP v1 message_chunk replay puts wire `messageId` (e.g. "step-2118") into
  // `msg.id` rather than `msg.protocolMessageId`; check both.
  const raw = msg.protocolMessageId ?? msg.id;
  if (!raw) return null;
  const m = /^step-(\d+)$/.exec(raw);
  return m ? Number(m[1]) : null;
}

export type RoundTimelineSegment =
  | { type: 'messages'; messages: Message[]; key: string }
  | { type: 'event'; event: HostSessionInternalEvent; key: string };

export function groupInternalEventsByRound(
  rounds: ReadonlyArray<{ userMessage?: Message; agentMessages: Message[]; serverIndex?: number }>,
  events: ReadonlyArray<HostSessionInternalEvent>,
  baseRoundIndex = 0,
): Map<number, HostSessionInternalEvent[]> {
  const map = new Map<number, HostSessionInternalEvent[]>();
  if (events.length === 0 || rounds.length === 0) return map;

  const roundServerIdx = (localIdx: number): number =>
    rounds[localIdx]?.serverIndex ?? baseRoundIndex + localIdx;

  const known: Array<{ localIdx: number; min: number; max: number }> = [];
  for (let i = 0; i < rounds.length; i++) {
    const r = rounds[i];
    let min = Infinity;
    let max = -Infinity;
    const uStep = parseMessageStepIndex(r.userMessage);
    if (uStep !== null) {
      min = Math.min(min, uStep);
      max = Math.max(max, uStep);
    }
    for (const am of r.agentMessages) {
      const s = parseMessageStepIndex(am);
      if (s !== null) {
        min = Math.min(min, s);
        max = Math.max(max, s);
      }
    }
    if (min <= max) {
      known.push({ localIdx: i, min, max });
    }
  }

  const maxGlobalIdx = roundServerIdx(rounds.length - 1);

  for (const ev of events) {
    let matchedGlobalIdx: number | null = null;

    if (known.length > 0) {
      const firstKnown = known[0];
      const lastKnown = known[known.length - 1];

      if (ev.stepIndex < firstKnown.min) {
        if (baseRoundIndex === 0) {
          matchedGlobalIdx = roundServerIdx(0);
        } else if (
          ev.turnStartStepIndex !== undefined
            ? firstKnown.min - ev.turnStartStepIndex <= 8
            : ev.kind === 'system_notice' && firstKnown.min - ev.stepIndex <= 5
        ) {
          matchedGlobalIdx = roundServerIdx(firstKnown.localIdx);
        } else {
          // Belongs to an unloaded earlier round before `baseRoundIndex`.
          continue;
        }
      } else if (ev.stepIndex > lastKnown.max) {
        const hasTrailingLiveRound = lastKnown.localIdx < rounds.length - 1;
        if (
          hasTrailingLiveRound &&
          (ev.turnStartStepIndex === undefined || ev.turnStartStepIndex > lastKnown.max)
        ) {
          // Place into the matching trailing live round (by timestamp when multiple exist).
          const evMs = ev.createdAt ? Date.parse(ev.createdAt) : NaN;
          let liveIdx = lastKnown.localIdx + 1;
          if (Number.isFinite(evMs)) {
            for (let i = lastKnown.localIdx + 1; i < rounds.length; i++) {
              const uTs = rounds[i].userMessage?.timestamp ?? 0;
              if (uTs > 0 && uTs <= evMs) liveIdx = i;
            }
          }
          matchedGlobalIdx = roundServerIdx(liveIdx);
        } else {
          matchedGlobalIdx = roundServerIdx(lastKnown.localIdx);
        }
      } else {
        for (let k = 0; k < known.length; k++) {
          const cur = known[k];
          if (ev.stepIndex >= cur.min && ev.stepIndex <= cur.max) {
            matchedGlobalIdx = roundServerIdx(cur.localIdx);
            break;
          }
          if (k + 1 < known.length) {
            const next = known[k + 1];
            if (ev.stepIndex > cur.max && ev.stepIndex < next.min) {
              const belongsToNext =
                ev.turnStartStepIndex !== undefined
                  ? ev.turnStartStepIndex > cur.max
                  : ev.kind === 'system_notice' ||
                    ev.userTurnIndex >= roundServerIdx(next.localIdx);
              matchedGlobalIdx = roundServerIdx(belongsToNext ? next.localIdx : cur.localIdx);
              break;
            }
          }
        }
      }
    } else {
      if (ev.userTurnIndex < baseRoundIndex) continue;
      let targetIdx = maxGlobalIdx;
      for (let i = 0; i < rounds.length; i++) {
        const srvIdx = roundServerIdx(i);
        if (srvIdx >= ev.userTurnIndex) {
          targetIdx = srvIdx;
          break;
        }
      }
      matchedGlobalIdx = targetIdx;
    }

    if (matchedGlobalIdx === null) continue;
    const list = map.get(matchedGlobalIdx);
    if (list) list.push(ev);
    else map.set(matchedGlobalIdx, [ev]);
  }
  return map;
}

export function interleaveRoundItems(
  agentMessages: Message[],
  roundEvents: HostSessionInternalEvent[],
): RoundTimelineSegment[] {
  if (roundEvents.length === 0) {
    return agentMessages.length > 0
      ? [{ type: 'messages', messages: agentMessages, key: `msgs-${agentMessages[0].id}` }]
      : [];
  }

  let lastStepMsgIdx = -1;
  for (let i = agentMessages.length - 1; i >= 0; i--) {
    if (parseMessageStepIndex(agentMessages[i]) !== null) {
      lastStepMsgIdx = i;
      break;
    }
  }

  const segments: RoundTimelineSegment[] = [];
  let evIdx = 0;
  let bucket: Message[] = [];

  const flushBucket = () => {
    if (bucket.length > 0) {
      segments.push({ type: 'messages', messages: bucket, key: `msgs-${bucket[0].id}` });
      bucket = [];
    }
  };

  for (let i = 0; i < agentMessages.length; i++) {
    const msg = agentMessages[i];
    const msgStep = parseMessageStepIndex(msg);
    if (msgStep !== null) {
      while (evIdx < roundEvents.length && roundEvents[evIdx].stepIndex < msgStep) {
        flushBucket();
        const ev = roundEvents[evIdx++];
        segments.push({ type: 'event', event: ev, key: `ev-${ev.stepIndex}-${ev.kind}` });
      }
    } else if (i > lastStepMsgIdx && msg.timestamp > 0) {
      // Live trailing message after replayed step-N messages: order by wall-clock timestamp.
      while (evIdx < roundEvents.length) {
        const evMs = roundEvents[evIdx].createdAt ? Date.parse(roundEvents[evIdx].createdAt!) : NaN;
        if (!Number.isFinite(evMs) || evMs > msg.timestamp) break;
        flushBucket();
        const ev = roundEvents[evIdx++];
        segments.push({ type: 'event', event: ev, key: `ev-${ev.stepIndex}-${ev.kind}` });
      }
    }
    bucket.push(msg);
  }
  flushBucket();

  while (evIdx < roundEvents.length) {
    const ev = roundEvents[evIdx++];
    segments.push({ type: 'event', event: ev, key: `ev-${ev.stepIndex}-${ev.kind}` });
  }
  return segments;
}

function formatShortTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function makeOneLinePreview(text: string, maxLen = 72): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}…`;
}

export interface InternalEventBlockProps {
  event: HostSessionInternalEvent;
  isZh: boolean;
  cwd?: string | null;
  onNavigateFile?: (path: string, line?: number | null) => void;
  onLoadFullContent?: (stepIndex: number) => Promise<string | null>;
}

export const InternalEventBlock = React.memo(function InternalEventBlock({
  event,
  isZh,
  cwd,
  onNavigateFile,
  onLoadFullContent,
}: InternalEventBlockProps) {
  const [expanded, setExpanded] = useState(false);
  const [fullContent, setFullContent] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);

  const handleToggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && event.truncated && fullContent === null && !loadingFull && onLoadFullContent) {
      setLoadingFull(true);
      void onLoadFullContent(event.stepIndex)
        .then((res) => {
          if (res !== null) setFullContent(res);
        })
        .catch(() => {})
        .finally(() => setLoadingFull(false));
    }
  };

  const timeStr = formatShortTime(event.createdAt);
  const bodyText = fullContent ?? event.content;

  let icon: React.ReactNode;
  let title: string;
  let metaText = '';
  let variantCls = '';

  if (event.kind === 'compaction') {
    icon = <CompressOutlined />;
    title = isZh ? '上下文压缩' : 'Context Compaction';
    const tokenParts: string[] = [];
    if (event.tokens?.input) tokenParts.push(`in ${event.tokens.input.toLocaleString()}`);
    if (event.tokens?.output) tokenParts.push(`out ${event.tokens.output.toLocaleString()}`);
    metaText = [timeStr, tokenParts.join(' / '), `#${event.stepIndex}`].filter(Boolean).join(' · ');
    variantCls = styles.acpInternalEventCompaction;
  } else if (event.kind === 'agent_message') {
    icon = <MessageOutlined />;
    const who = event.senderLabel || (event.sender ? event.sender.slice(0, 8) : 'Agent');
    title = isZh ? `Agent 消息 · ${who}` : `Agent message · ${who}`;
    metaText = [timeStr, `#${event.stepIndex}`].filter(Boolean).join(' · ');
    variantCls = styles.acpInternalEventAgentMsg;
  } else {
    icon = <InfoCircleOutlined />;
    title = isZh ? '系统通知' : 'System notice';
    metaText = [timeStr, `#${event.stepIndex}`].filter(Boolean).join(' · ');
    variantCls = styles.acpInternalEventNotice;
  }

  return (
    <div className={`${styles.acpInternalEvent} ${variantCls}`}>
      <button
        type="button"
        className={styles.acpInternalEventToggle}
        onClick={handleToggle}
        aria-expanded={expanded}
      >
        <span
          className={`${styles.acpInternalEventChevron}${
            expanded ? ` ${styles.acpInternalEventChevronOpen}` : ''
          }`}
        >
          <RightOutlined />
        </span>
        <span className={styles.acpInternalEventIcon}>{icon}</span>
        <span className={styles.acpInternalEventTitle}>{title}</span>
        {metaText && <span className={styles.acpInternalEventMeta}>{metaText}</span>}
        {!expanded && event.kind !== 'compaction' && (
          <span className={styles.acpInternalEventPreview}>
            {makeOneLinePreview(bodyText)}
          </span>
        )}
      </button>
      {expanded && (
        <div className={styles.acpInternalEventBody}>
          {loadingFull ? (
            <div className={styles.acpInternalEventLoading}>
              {isZh ? '正在加载完整内容…' : 'Loading full content…'}
            </div>
          ) : (
            <Markdown onNavigateFile={onNavigateFile} cwd={cwd}>
              {bodyText}
            </Markdown>
          )}
        </div>
      )}
    </div>
  );
});

export interface SystemRulesHeaderBarProps {
  rules: HostActiveRuleFile[];
  webPromptAppend?: string;
  isZh: boolean;
  cwd?: string | null;
  onNavigateFile?: (path: string, line?: number | null) => void;
}

export const SystemRulesHeaderBar = React.memo(function SystemRulesHeaderBar({
  rules,
  webPromptAppend,
  isZh,
  cwd,
  onNavigateFile,
}: SystemRulesHeaderBarProps) {
  const [expanded, setExpanded] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);

  const totalCount = rules.length + (webPromptAppend ? 1 : 0);
  if (totalCount === 0) return null;

  return (
    <div className={styles.acpSystemRulesWrap}>
      <div className={`${styles.acpInternalEvent} ${styles.acpInternalEventRules}`}>
        <button
          type="button"
          className={styles.acpInternalEventToggle}
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
        >
          <span
            className={`${styles.acpInternalEventChevron}${
              expanded ? ` ${styles.acpInternalEventChevronOpen}` : ''
            }`}
          >
            <RightOutlined />
          </span>
          <span className={styles.acpInternalEventIcon}>
            <SafetyCertificateOutlined />
          </span>
          <span className={styles.acpInternalEventTitle}>
            {isZh
              ? `系统规则与提示词 (${totalCount})`
              : `System rules & prompt context (${totalCount})`}
          </span>
          <span className={styles.acpInternalEventMeta}>
            {isZh
              ? `${rules.length} 份规则${webPromptAppend ? ' · 含网页附加提示词' : ''}`
              : `${rules.length} rule(s)${webPromptAppend ? ' · web prompt append' : ''}`}
          </span>
        </button>
        {expanded && (
          <div className={styles.acpSystemRulesBody}>
            <div className={styles.acpSystemRulesNote}>
              {isZh
                ? '注：agy 内置基础系统提示词由引擎动态组装且不落盘，此处展示当前工作区实际生效的用户规则与网页端追加提示词。'
                : 'Note: agy built-in base system prompt is assembled dynamically and not persisted; shown below are active user rules and web prompt appendix.'}
            </div>
            {rules.map((rule) => {
              const isOpen = openKey === rule.path;
              return (
                <div key={rule.path} className={styles.acpSystemRuleItem}>
                  <div className={styles.acpSystemRuleRow}>
                    <button
                      type="button"
                      className={styles.acpSystemRuleItemBtn}
                      onClick={() => setOpenKey(isOpen ? null : rule.path)}
                      aria-expanded={isOpen}
                    >
                      <span
                        className={`${styles.acpInternalEventChevron}${
                          isOpen ? ` ${styles.acpInternalEventChevronOpen}` : ''
                        }`}
                      >
                        <RightOutlined />
                      </span>
                      <FileTextOutlined />
                      <span className={styles.acpSystemRuleLabel}>{rule.label}</span>
                      <span className={styles.acpSystemRuleScope}>
                        {rule.scope === 'global' ? (isZh ? '全局' : 'global') : (isZh ? '工作区' : 'workspace')}
                      </span>
                    </button>
                    {onNavigateFile && (
                      <button
                        type="button"
                        className={styles.acpSystemRuleOpenFile}
                        onClick={() => onNavigateFile(rule.path)}
                        title={rule.path}
                      >
                        {isZh ? '打开文件' : 'Open'}
                      </button>
                    )}
                  </div>
                  {isOpen && (
                    <div className={styles.acpSystemRuleContent}>
                      <Markdown onNavigateFile={onNavigateFile} cwd={cwd}>
                        {rule.content}
                      </Markdown>
                    </div>
                  )}
                </div>
              );
            })}
            {webPromptAppend && (
              <div className={styles.acpSystemRuleItem}>
                <div className={styles.acpSystemRuleRow}>
                  <button
                    type="button"
                    className={styles.acpSystemRuleItemBtn}
                    onClick={() => setOpenKey(openKey === '__web_prompt__' ? null : '__web_prompt__')}
                    aria-expanded={openKey === '__web_prompt__'}
                  >
                    <span
                      className={`${styles.acpInternalEventChevron}${
                        openKey === '__web_prompt__' ? ` ${styles.acpInternalEventChevronOpen}` : ''
                      }`}
                    >
                      <RightOutlined />
                    </span>
                    <InfoCircleOutlined />
                    <span className={styles.acpSystemRuleLabel}>
                      {isZh ? '网页端附加系统提示词 (systemPrompt.append)' : 'Web systemPrompt.append'}
                    </span>
                    <span className={styles.acpSystemRuleScope}>web</span>
                  </button>
                </div>
                {openKey === '__web_prompt__' && (
                  <div className={styles.acpSystemRuleContent}>
                    <Markdown onNavigateFile={onNavigateFile} cwd={cwd}>
                      {webPromptAppend}
                    </Markdown>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
});
