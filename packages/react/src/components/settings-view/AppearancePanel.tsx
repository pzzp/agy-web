import React, { useCallback, useState } from 'react';
import {
  BellOutlined,
  BgColorsOutlined,
  CodeOutlined,
  ColumnWidthOutlined,
  EyeOutlined,
  FileTextOutlined,
  FontSizeOutlined,
  GlobalOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { useI18n } from '../../i18n';
import { useSettings } from '../../context/SettingsContext';
import { usePlatform } from '../../context/PlatformContext';
import { workbenchUiStore } from '../../hooks/useWorkbenchUi';
import type { WorkDetailsMode, QueueFlushMode } from '../../hooks/useWorkbenchUi';
import { showToast } from '../../hooks/useToast';
import { readUiPref, setUiCookie, writeUiPref } from '../../utils/uiPrefs';
import styles from './appearance-panel.module.scss';

type FontPreset = 'sans' | 'system' | 'mono';
type SpacingPreset = 'standard' | 'comfortable' | 'wide';
type SizePreset = 'sm' | 'md' | 'lg';

// ---------------------------------------------------------------------------
// ToggleSwitch — small toggle pill for the theme row (SettingsView-specific)
// Mirrors the one in SettingsMenu so the two surfaces stay visually in sync.
// ---------------------------------------------------------------------------
function ToggleSwitch({ on }: { on: boolean }) {
  return (
    <span className={`${styles.acpSettingsViewToggle}${on ? ` ${styles.acpSettingsViewToggleOn}` : ''}`}>
      <span className={styles.acpSettingsViewToggleKnob} />
    </span>
  );
}

// ---------------------------------------------------------------------------
// AppearancePanel — theme + language + typography.
// ---------------------------------------------------------------------------
export function AppearancePanel() {
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const { theme, setTheme } = useSettings();
  const { storage } = usePlatform();

  const [fontPreset, setFontPreset] = useState<FontPreset>(() =>
    readUiPref('acp_font', 'acp:ui:font', 'sans', ['sans', 'system', 'mono'] as const),
  );
  const [spacingPreset, setSpacingPreset] = useState<SpacingPreset>(() =>
    readUiPref('acp_spacing', 'acp:ui:spacing', 'comfortable', ['standard', 'comfortable', 'wide'] as const),
  );
  const [sizePreset, setSizePreset] = useState<SizePreset>(() =>
    readUiPref('acp_font_size', 'acp:ui:font-size', 'md', ['sm', 'md', 'lg'] as const),
  );
  const workDetailsMode = workbenchUiStore((s) => s.workDetailsMode);
  const setWorkDetailsMode = workbenchUiStore((s) => s.setWorkDetailsMode);
  const queueFlushMode = workbenchUiStore((s) => s.queueFlushMode);
  const setQueueFlushMode = workbenchUiStore((s) => s.setQueueFlushMode);
  const desktopNotifications = workbenchUiStore((s) => s.desktopNotifications);
  const setDesktopNotifications = workbenchUiStore((s) => s.setDesktopNotifications);
  const terminalFontSize = workbenchUiStore((s) => s.terminalFontSize);
  const setTerminalFontSize = workbenchUiStore((s) => s.setTerminalFontSize);
  const webRichPromptEnabled = workbenchUiStore((s) => s.webRichPromptEnabled);
  const setWebRichPromptEnabled = workbenchUiStore((s) => s.setWebRichPromptEnabled);
  const webCustomPrompt = workbenchUiStore((s) => s.webCustomPrompt);
  const setWebCustomPrompt = workbenchUiStore((s) => s.setWebCustomPrompt);

  const currentLang = i18n.language?.startsWith('zh') ? 'zh-CN' : 'en-US';

  const toggleTheme = useCallback(() => {
    setTheme(theme === 'dark' ? 'light' : 'dark');
  }, [theme, setTheme]);

  const switchLanguage = useCallback((lang: string) => {
    i18n.changeLanguage(lang);
    setUiCookie('acp_locale', lang);
    storage('i18n').setItem('acp-i18n-locale', lang).catch(() => {});
  }, [i18n, storage]);

  const applyFont = useCallback((next: FontPreset) => {
    setFontPreset(next);
    document.body.setAttribute('data-acp-font', next);
    writeUiPref('acp_font', 'acp:ui:font', next);
  }, []);

  const applySpacing = useCallback((next: SpacingPreset) => {
    setSpacingPreset(next);
    document.body.setAttribute('data-acp-spacing', next);
    writeUiPref('acp_spacing', 'acp:ui:spacing', next);
  }, []);

  const applySize = useCallback((next: SizePreset) => {
    setSizePreset(next);
    document.body.setAttribute('data-acp-font-size', next);
    writeUiPref('acp_font_size', 'acp:ui:font-size', next);
  }, []);

  const toggleDesktopNotifications = useCallback(async () => {
    if (desktopNotifications) {
      setDesktopNotifications(false);
      return;
    }
    if (typeof Notification === 'undefined') {
      showToast({
        kind: 'warning',
        message: isZh ? '当前浏览器不支持系统通知' : 'Browser notifications are not supported',
      });
      return;
    }
    if (Notification.permission === 'denied') {
      showToast({
        kind: 'warning',
        message: isZh
          ? '系统通知权限已被拒绝，请在浏览器地址栏设置中开启'
          : 'Notification permission is blocked in browser settings',
      });
      return;
    }
    if (Notification.permission === 'default') {
      try {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') {
          showToast({
            kind: 'warning',
            message: isZh ? '未授予系统通知权限' : 'Notification permission was not granted',
          });
          return;
        }
      } catch {
        // Proceed with store flag if permission prompt throws
      }
    }
    setDesktopNotifications(true);
  }, [desktopNotifications, setDesktopNotifications, isZh]);

  return (
    <div className={styles.acpSettingsViewItems} role="list" aria-label={t('settingsView.sectionAppearance')}>
      {/* Theme */}
      <button
        type="button"
        className={styles.acpSettingsViewRow}
        onClick={toggleTheme}
        role="switch"
        aria-checked={theme === 'dark'}
      >
        <span className={styles.acpSettingsViewRowIcon} aria-hidden="true">
          <BgColorsOutlined />
        </span>
        <span className={styles.acpSettingsViewRowLabel}>{t('settingsView.theme')}</span>
        <span className={styles.acpSettingsViewRowValue}>
          {theme === 'dark' ? t('settingsView.themeDark') : t('settingsView.themeLight')}
        </span>
        <ToggleSwitch on={theme === 'dark'} />
      </button>

      {/* Language */}
      <div className={styles.acpSettingsViewRow}>
        <span className={styles.acpSettingsViewRowIcon} aria-hidden="true">
          <GlobalOutlined />
        </span>
        <span className={styles.acpSettingsViewRowLabel}>{t('settingsView.language')}</span>
        <div className={styles.acpSettingsViewLangOptions} role="group" aria-label={t('settingsView.language')}>
          <button
            type="button"
            className={`${styles.acpSettingsViewLangBtn}${currentLang === 'en-US' ? ` ${styles.acpSettingsViewLangBtnActive}` : ''}`}
            onClick={() => switchLanguage('en-US')}
            aria-pressed={currentLang === 'en-US'}
          >
            {t('settingsView.langEnglish')}
          </button>
          <button
            type="button"
            className={`${styles.acpSettingsViewLangBtn}${currentLang === 'zh-CN' ? ` ${styles.acpSettingsViewLangBtnActive}` : ''}`}
            onClick={() => switchLanguage('zh-CN')}
            aria-pressed={currentLang === 'zh-CN'}
          >
            {t('settingsView.langChinese')}
          </button>
        </div>
      </div>

      {/* Font Family */}
      <div className={styles.acpSettingsViewRow}>
        <span className={styles.acpSettingsViewRowIcon} aria-hidden="true">
          <FontSizeOutlined />
        </span>
        <span className={styles.acpSettingsViewRowLabel}>{isZh ? '字体风格' : 'Font'}</span>
        <div className={styles.acpSettingsViewLangOptions} role="group" aria-label="Font">
          {([
            ['sans', isZh ? 'Inter 现代' : 'Inter'],
            ['system', isZh ? '系统原生' : 'System'],
            ['mono', isZh ? '等宽字体' : 'Mono'],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`${styles.acpSettingsViewLangBtn}${fontPreset === id ? ` ${styles.acpSettingsViewLangBtnActive}` : ''}`}
              onClick={() => applyFont(id)}
              aria-pressed={fontPreset === id}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Letter Spacing */}
      <div className={styles.acpSettingsViewRow}>
        <span className={styles.acpSettingsViewRowIcon} aria-hidden="true">
          <ColumnWidthOutlined />
        </span>
        <span className={styles.acpSettingsViewRowLabel}>{isZh ? '字间距' : 'Letter Spacing'}</span>
        <div className={styles.acpSettingsViewLangOptions} role="group" aria-label="Letter Spacing">
          {([
            ['standard', isZh ? '标准' : 'Standard'],
            ['comfortable', isZh ? '舒适' : 'Comfortable'],
            ['wide', isZh ? '宽松' : 'Wide'],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`${styles.acpSettingsViewLangBtn}${spacingPreset === id ? ` ${styles.acpSettingsViewLangBtnActive}` : ''}`}
              onClick={() => applySpacing(id)}
              aria-pressed={spacingPreset === id}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Font Size */}
      <div className={styles.acpSettingsViewRow}>
        <span className={styles.acpSettingsViewRowIcon} aria-hidden="true">
          <FontSizeOutlined />
        </span>
        <span className={styles.acpSettingsViewRowLabel}>{isZh ? '对话字号' : 'Font Size'}</span>
        <div className={styles.acpSettingsViewLangOptions} role="group" aria-label="Font Size">
          {([
            ['sm', isZh ? '紧凑' : 'Small'],
            ['md', isZh ? '标准' : 'Medium'],
            ['lg', isZh ? '大号' : 'Large'],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`${styles.acpSettingsViewLangBtn}${sizePreset === id ? ` ${styles.acpSettingsViewLangBtnActive}` : ''}`}
              onClick={() => applySize(id)}
              aria-pressed={sizePreset === id}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Work Details Granularity */}
      <div className={styles.acpSettingsViewRow}>
        <span className={styles.acpSettingsViewRowIcon} aria-hidden="true">
          <EyeOutlined />
        </span>
        <span className={styles.acpSettingsViewRowLabel}>
          {isZh ? '过程详情粒度' : 'Work Details'}
        </span>
        <div className={styles.acpSettingsViewLangOptions} role="group" aria-label="Work Details">
          {([
            ['compact', isZh ? '精简' : 'Compact'],
            ['standard', isZh ? '标准' : 'Standard'],
            ['detailed', isZh ? '详细' : 'Detailed'],
            ['verbose', isZh ? '完整' : 'Verbose'],
          ] as ReadonlyArray<[WorkDetailsMode, string]>).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`${styles.acpSettingsViewLangBtn}${workDetailsMode === id ? ` ${styles.acpSettingsViewLangBtnActive}` : ''}`}
              onClick={() => setWorkDetailsMode(id)}
              aria-pressed={workDetailsMode === id}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Queue Flush Behavior */}
      <div className={styles.acpSettingsViewRow}>
        <span className={styles.acpSettingsViewRowIcon} aria-hidden="true">
          <ThunderboltOutlined />
        </span>
        <span className={styles.acpSettingsViewRowLabel}>
          {isZh ? '队列发送方式' : 'Queue Send Mode'}
        </span>
        <div className={styles.acpSettingsViewLangOptions} role="group" aria-label="Queue Send Mode">
          {([
            ['all', isZh ? '合并发送' : 'Send all together'],
            ['one-by-one', isZh ? '逐条发送' : 'One by one'],
          ] as ReadonlyArray<[QueueFlushMode, string]>).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`${styles.acpSettingsViewLangBtn}${queueFlushMode === id ? ` ${styles.acpSettingsViewLangBtnActive}` : ''}`}
              onClick={() => setQueueFlushMode(id)}
              aria-pressed={queueFlushMode === id}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Terminal Font Size */}
      <div className={styles.acpSettingsViewRow}>
        <span className={styles.acpSettingsViewRowIcon} aria-hidden="true">
          <CodeOutlined />
        </span>
        <span className={styles.acpSettingsViewRowLabel}>
          {isZh ? '终端字号' : 'Terminal Font Size'}
        </span>
        <div className={styles.acpSettingsViewLangOptions} role="group" aria-label="Terminal Font Size">
          {[12, 13, 14, 16].map((sz) => (
            <button
              key={sz}
              type="button"
              className={`${styles.acpSettingsViewLangBtn}${terminalFontSize === sz ? ` ${styles.acpSettingsViewLangBtnActive}` : ''}`}
              onClick={() => setTerminalFontSize(sz)}
              aria-pressed={terminalFontSize === sz}
            >
              {sz}px
            </button>
          ))}
        </div>
      </div>

      {/* Desktop Notifications */}
      <button
        type="button"
        className={styles.acpSettingsViewRow}
        onClick={() => void toggleDesktopNotifications()}
        role="switch"
        aria-checked={desktopNotifications}
      >
        <span className={styles.acpSettingsViewRowIcon} aria-hidden="true">
          <BellOutlined />
        </span>
        <span className={styles.acpSettingsViewRowLabel}>
          {isZh ? '后台完成 / 审批通知' : 'Desktop Notifications'}
        </span>
        <span className={styles.acpSettingsViewRowValue}>
          {desktopNotifications ? (isZh ? '已开启' : 'On') : (isZh ? '已关闭' : 'Off')}
        </span>
        <ToggleSwitch on={desktopNotifications} />
      </button>

      {/* Web Rich Markdown System Prompt */}
      <button
        type="button"
        className={styles.acpSettingsViewRow}
        onClick={() => setWebRichPromptEnabled(!webRichPromptEnabled)}
        role="switch"
        aria-checked={webRichPromptEnabled}
        title={
          isZh
            ? '仅对网页端新建会话生效（不影响 CLI）：提示模型优先使用 LaTeX 公式、带语言代码块、Mermaid 流程图与 GFM 表格'
            : 'Applies only to new web sessions (does not affect CLI): instructs the model to prefer LaTeX math, fenced code blocks, Mermaid diagrams, and GFM tables'
        }
      >
        <span className={styles.acpSettingsViewRowIcon} aria-hidden="true">
          <FileTextOutlined />
        </span>
        <span className={styles.acpSettingsViewRowLabel}>
          {isZh ? 'Web 富文本渲染提示词' : 'Web Rich Markdown Prompt'}
        </span>
        <span className={styles.acpSettingsViewRowValue}>
          {webRichPromptEnabled ? (isZh ? '已开启' : 'On') : (isZh ? '已关闭' : 'Off')}
        </span>
        <ToggleSwitch on={webRichPromptEnabled} />
      </button>

      <div className={styles.acpSettingsViewPromptBox}>
        <p className={styles.acpSettingsViewPromptHint}>
          {isZh
            ? '仅注入到网页端新建会话的系统提示词中（不影响 CLI），引导模型优先使用 LaTeX 公式、Mermaid 图表与标准代码块。下方可选填额外追加指令：'
            : 'Appended to system prompt for new web sessions only (CLI unaffected), encouraging LaTeX math, Mermaid diagrams, and fenced code blocks. Optional extra instructions:'}
        </p>
        <textarea
          className={styles.acpSettingsViewPromptInput}
          rows={3}
          value={webCustomPrompt}
          onChange={(e) => setWebCustomPrompt(e.target.value)}
          placeholder={
            isZh
              ? '可选：额外追加给网页端新会话的系统指令（留空则仅使用内置提示词）…'
              : 'Optional extra system instructions for new web sessions…'
          }
          aria-label={isZh ? '自定义网页端系统提示词' : 'Custom web system prompt appendix'}
        />
      </div>
    </div>
  );
}
