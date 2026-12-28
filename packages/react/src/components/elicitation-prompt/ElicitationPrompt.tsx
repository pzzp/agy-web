import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckOutlined, LinkOutlined, QuestionCircleOutlined } from '@ant-design/icons';
import type { SessionId } from '@acp-components/core';
import { useElicitation } from '../../hooks/useElicitation';
import { PlatformContext } from '../../context/PlatformContext';
import { useI18n } from '../../i18n';
import styles from './elicitation-prompt.module.scss';

export interface ElicitationPromptProps {
  sessionId: SessionId | null;
}

interface ParsedOption {
  value: string;
  title: string;
  description?: string;
}

type FieldKind = 'single_select' | 'multi_select' | 'boolean' | 'number' | 'integer' | 'string';

interface ParsedField {
  key: string;
  kind: FieldKind;
  title: string;
  description?: string;
  required: boolean;
  options?: ParsedOption[];
  defaultValue?: string | number | boolean | string[];
  format?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
}

function parseEnumOptions(raw: Record<string, unknown>): ParsedOption[] | null {
  if (Array.isArray(raw.oneOf) && raw.oneOf.length > 0) {
    const out: ParsedOption[] = [];
    for (const item of raw.oneOf) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.const !== 'string') continue;
      out.push({
        value: rec.const,
        title: typeof rec.title === 'string' && rec.title.trim() ? rec.title : rec.const,
        description: typeof rec.description === 'string' && rec.description.trim() ? rec.description : undefined,
      });
    }
    if (out.length > 0) return out;
  }
  if (Array.isArray(raw.enum) && raw.enum.length > 0) {
    const names = Array.isArray(raw.enumNames) ? raw.enumNames : [];
    const out: ParsedOption[] = [];
    for (let i = 0; i < raw.enum.length; i++) {
      const val = raw.enum[i];
      if (typeof val !== 'string') continue;
      const label = typeof names[i] === 'string' && (names[i] as string).trim() ? (names[i] as string) : val;
      out.push({ value: val, title: label });
    }
    if (out.length > 0) return out;
  }
  return null;
}

function parseMultiOptions(raw: Record<string, unknown>): ParsedOption[] | null {
  const items = raw.items;
  if (!items || typeof items !== 'object' || Array.isArray(items)) return null;
  const rec = items as Record<string, unknown>;
  if (Array.isArray(rec.anyOf) && rec.anyOf.length > 0) {
    const out: ParsedOption[] = [];
    for (const item of rec.anyOf) {
      if (!item || typeof item !== 'object') continue;
      const opt = item as Record<string, unknown>;
      if (typeof opt.const !== 'string') continue;
      out.push({
        value: opt.const,
        title: typeof opt.title === 'string' && opt.title.trim() ? opt.title : opt.const,
        description: typeof opt.description === 'string' && opt.description.trim() ? opt.description : undefined,
      });
    }
    if (out.length > 0) return out;
  }
  return parseEnumOptions(rec);
}

function parseSchemaFields(schema: Record<string, unknown>): {
  schemaTitle?: string;
  schemaDescription?: string;
  fields: ParsedField[];
} {
  const schemaTitle = typeof schema.title === 'string' && schema.title.trim() ? schema.title.trim() : undefined;
  const schemaDescription =
    typeof schema.description === 'string' && schema.description.trim()
      ? schema.description.trim()
      : undefined;
  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((v): v is string => typeof v === 'string')
      : [],
  );
  const props =
    schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : {};

  const fields: ParsedField[] = [];
  for (const [key, rawVal] of Object.entries(props)) {
    if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
    const raw = rawVal as Record<string, unknown>;
    const rawType = typeof raw.type === 'string' ? raw.type : 'string';
    const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : key;
    const description =
      typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : undefined;
    const required = requiredSet.has(key);

    if (rawType === 'array') {
      const options = parseMultiOptions(raw);
      if (options) {
        fields.push({
          key,
          kind: 'multi_select',
          title,
          description,
          required,
          options,
          defaultValue: Array.isArray(raw.default)
            ? raw.default.filter((v): v is string => typeof v === 'string')
            : undefined,
          minItems: typeof raw.minItems === 'number' ? raw.minItems : undefined,
          maxItems: typeof raw.maxItems === 'number' ? raw.maxItems : undefined,
        });
        continue;
      }
    }

    if (rawType === 'boolean') {
      fields.push({
        key,
        kind: 'boolean',
        title,
        description,
        required,
        defaultValue: typeof raw.default === 'boolean' ? raw.default : false,
      });
      continue;
    }

    if (rawType === 'number' || rawType === 'integer') {
      fields.push({
        key,
        kind: rawType,
        title,
        description,
        required,
        defaultValue: typeof raw.default === 'number' ? raw.default : undefined,
        minimum: typeof raw.minimum === 'number' ? raw.minimum : undefined,
        maximum: typeof raw.maximum === 'number' ? raw.maximum : undefined,
      });
      continue;
    }

    const singleOptions = parseEnumOptions(raw);
    if (singleOptions) {
      fields.push({
        key,
        kind: 'single_select',
        title,
        description,
        required,
        options: singleOptions,
        defaultValue: typeof raw.default === 'string' ? raw.default : undefined,
      });
      continue;
    }

    fields.push({
      key,
      kind: 'string',
      title,
      description,
      required,
      defaultValue: typeof raw.default === 'string' ? raw.default : undefined,
      format: typeof raw.format === 'string' ? raw.format : undefined,
      minLength: typeof raw.minLength === 'number' ? raw.minLength : undefined,
      maxLength: typeof raw.maxLength === 'number' ? raw.maxLength : undefined,
    });
  }

  return { schemaTitle, schemaDescription, fields };
}

function buildInitialDraft(fields: ParsedField[]): Record<string, string | boolean | string[]> {
  const draft: Record<string, string | boolean | string[]> = {};
  for (const f of fields) {
    if (f.kind === 'multi_select') {
      draft[f.key] = Array.isArray(f.defaultValue) ? [...f.defaultValue] : [];
    } else if (f.kind === 'boolean') {
      draft[f.key] = typeof f.defaultValue === 'boolean' ? f.defaultValue : false;
    } else if (f.kind === 'number' || f.kind === 'integer') {
      draft[f.key] = typeof f.defaultValue === 'number' ? String(f.defaultValue) : '';
    } else {
      draft[f.key] = typeof f.defaultValue === 'string' ? f.defaultValue : '';
    }
  }
  return draft;
}

function validateAndSerialize(
  fields: ParsedField[],
  draft: Record<string, string | boolean | string[]>,
  isZh: boolean,
): { ok: true; content: Record<string, string | number | boolean | string[]> } | { ok: false; error: string } {
  const content: Record<string, string | number | boolean | string[]> = {};
  for (const f of fields) {
    const raw = draft[f.key];
    if (f.kind === 'multi_select') {
      const arr = Array.isArray(raw) ? raw : [];
      if (f.required && arr.length === 0) {
        return { ok: false, error: isZh ? `请至少选择一项：${f.title}` : `Select at least one option for "${f.title}"` };
      }
      if (f.minItems !== undefined && arr.length < f.minItems) {
        return {
          ok: false,
          error: isZh
            ? `「${f.title}」至少需要选择 ${f.minItems} 项`
            : `"${f.title}" requires at least ${f.minItems} selection(s)`,
        };
      }
      if (f.maxItems !== undefined && arr.length > f.maxItems) {
        return {
          ok: false,
          error: isZh
            ? `「${f.title}」最多选择 ${f.maxItems} 项`
            : `"${f.title}" allows at most ${f.maxItems} selection(s)`,
        };
      }
      if (arr.length > 0 || f.required) {
        content[f.key] = arr;
      }
    } else if (f.kind === 'boolean') {
      content[f.key] = Boolean(raw);
    } else if (f.kind === 'number' || f.kind === 'integer') {
      const str = typeof raw === 'string' ? raw.trim() : '';
      if (!str) {
        if (f.required) {
          return { ok: false, error: isZh ? `请填写数字：${f.title}` : `Enter a number for "${f.title}"` };
        }
        continue;
      }
      const num = Number(str);
      if (Number.isNaN(num) || !Number.isFinite(num)) {
        return { ok: false, error: isZh ? `「${f.title}」必须是有效数字` : `"${f.title}" must be a valid number` };
      }
      if (f.kind === 'integer' && !Number.isInteger(num)) {
        return { ok: false, error: isZh ? `「${f.title}」必须是整数` : `"${f.title}" must be an integer` };
      }
      if (f.minimum !== undefined && num < f.minimum) {
        return { ok: false, error: isZh ? `「${f.title}」不能小于 ${f.minimum}` : `"${f.title}" must be >= ${f.minimum}` };
      }
      if (f.maximum !== undefined && num > f.maximum) {
        return { ok: false, error: isZh ? `「${f.title}」不能大于 ${f.maximum}` : `"${f.title}" must be <= ${f.maximum}` };
      }
      content[f.key] = num;
    } else {
      const str = typeof raw === 'string' ? raw : '';
      if (f.required && !str.trim()) {
        return {
          ok: false,
          error: isZh
            ? f.kind === 'single_select'
              ? `请选择一项：${f.title}`
              : `请填写：${f.title}`
            : f.kind === 'single_select'
              ? `Please choose an option for "${f.title}"`
              : `Please fill in "${f.title}"`,
        };
      }
      if (str.length > 0) {
        if (f.minLength !== undefined && str.length < f.minLength) {
          return {
            ok: false,
            error: isZh
              ? `「${f.title}」至少需要 ${f.minLength} 个字符`
              : `"${f.title}" must be at least ${f.minLength} characters`,
          };
        }
        if (f.maxLength !== undefined && str.length > f.maxLength) {
          return {
            ok: false,
            error: isZh
              ? `「${f.title}」不能超过 ${f.maxLength} 个字符`
              : `"${f.title}" must be at most ${f.maxLength} characters`,
          };
        }
        content[f.key] = str;
      } else if (f.required) {
        content[f.key] = str;
      }
    }
  }
  return { ok: true, content };
}

function inputTypeForFormat(format?: string): string {
  switch (format) {
    case 'email':
      return 'email';
    case 'uri':
      return 'url';
    case 'date':
      return 'date';
    case 'date-time':
      return 'datetime-local';
    default:
      return 'text';
  }
}

export function ElicitationPrompt({ sessionId }: ElicitationPromptProps) {
  const { pendingElicitations, currentRequest, accept, decline, cancel } = useElicitation(sessionId);
  const platform = React.useContext(PlatformContext);
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const cardRef = useRef<HTMLDivElement>(null);
  const answeredIdRef = useRef<string | null>(null);

  const parsed = useMemo(() => {
    if (!currentRequest || currentRequest.mode !== 'form') {
      return { schemaTitle: undefined, schemaDescription: undefined, fields: [] as ParsedField[] };
    }
    return parseSchemaFields(currentRequest.schema);
  }, [currentRequest]);

  const [draft, setDraft] = useState<Record<string, string | boolean | string[]>>({});
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    answeredIdRef.current = null;
    setValidationError(null);
    if (currentRequest?.mode === 'form') {
      setDraft(buildInitialDraft(parsed.fields));
    } else {
      setDraft({});
    }
    if (!currentRequest || !cardRef.current) return;
    const active = document.activeElement as HTMLElement | null;
    const userIsTyping = Boolean(
      active &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.isContentEditable ||
          active.closest?.('.xterm')),
    );
    if (!userIsTyping) {
      cardRef.current.focus();
    }
  }, [currentRequest, parsed.fields]);

  if (!currentRequest || !sessionId) return null;

  const queueTotal = pendingElicitations.length;

  const submitOnce = (action: () => void) => {
    if (answeredIdRef.current === currentRequest.id) return;
    answeredIdRef.current = currentRequest.id;
    action();
  };

  const handleSubmitForm = () => {
    if (currentRequest.mode !== 'form') {
      submitOnce(() => accept(currentRequest.id));
      return;
    }
    const res = validateAndSerialize(parsed.fields, draft, isZh);
    if (!res.ok) {
      setValidationError(res.error);
      return;
    }
    setValidationError(null);
    submitOnce(() => accept(currentRequest.id, res.content));
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.repeat) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      submitOnce(() => cancel(currentRequest.id));
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      e.stopPropagation();
      handleSubmitForm();
    }
  };

  const headerTitle =
    currentRequest.mode === 'form'
      ? parsed.schemaTitle || currentRequest.message || (isZh ? '请选择或确认' : 'Input required')
      : isZh
        ? '需要外部操作确认'
        : 'External action required';

  const headerDesc =
    currentRequest.mode === 'form'
      ? parsed.schemaTitle && currentRequest.message && currentRequest.message !== parsed.schemaTitle
        ? currentRequest.message
        : parsed.schemaDescription
      : currentRequest.message;

  const isSafeExternalUrl = (rawUrl: string): boolean => {
    try {
      const parsedUrl = new URL(rawUrl);
      return parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:';
    } catch {
      return false;
    }
  };

  const openExternalUrl = (url: string) => {
    if (!isSafeExternalUrl(url)) return;
    if (platform?.dialogs?.openLink) {
      platform.dialogs.openLink(url);
    } else if (typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  };

  return (
    <div
      className={styles.acpElicitationPrompt}
      role="dialog"
      aria-label={headerTitle}
    >
      <div
        className={styles.acpElicitationPromptCard}
        ref={cardRef}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <div className={styles.acpElicitationPromptHead}>
          <h3 className={styles.acpElicitationPromptTitle}>
            <QuestionCircleOutlined className={styles.acpElicitationPromptIcon} />
            <span>{headerTitle}</span>
          </h3>
          {queueTotal > 1 && (
            <span className={styles.acpElicitationPromptQueue}>1 / {queueTotal}</span>
          )}
        </div>

        {headerDesc && <p className={styles.acpElicitationPromptDesc}>{headerDesc}</p>}

        <div className={styles.acpElicitationPromptBody}>
          {currentRequest.mode === 'url' ? (
            (() => {
              const urlAllowed = isSafeExternalUrl(currentRequest.url);
              return (
                <div className={styles.acpElicitationPromptUrlBox}>
                  <span className={styles.acpElicitationPromptUrlText} title={currentRequest.url}>
                    {currentRequest.url}
                  </span>
                  <button
                    type="button"
                    className={styles.acpElicitationPromptUrlOpen}
                    disabled={!urlAllowed}
                    title={
                      urlAllowed
                        ? undefined
                        : isZh
                          ? '仅允许打开 http:// 或 https:// 链接'
                          : 'Only http:// and https:// URLs are allowed'
                    }
                    onClick={() => openExternalUrl(currentRequest.url)}
                  >
                    <LinkOutlined />
                    <span>{isZh ? '打开链接' : 'Open link'}</span>
                  </button>
                </div>
              );
            })()
          ) : (
            parsed.fields.map((field) => {
              const val = draft[field.key];
              return (
                <div key={field.key} className={styles.acpElicitationPromptField}>
                  {field.kind !== 'boolean' && (
                    <div className={styles.acpElicitationPromptFieldHead}>
                      <span className={styles.acpElicitationPromptFieldLabel}>
                        {field.title}
                        {field.required && <span className={styles.acpElicitationPromptRequired}>*</span>}
                      </span>
                      {field.kind === 'multi_select' && (
                        <span className={styles.acpElicitationPromptFieldHint}>
                          {isZh ? '可多选' : 'Multi-select'}
                        </span>
                      )}
                    </div>
                  )}
                  {field.description && field.kind !== 'boolean' && (
                    <p className={styles.acpElicitationPromptFieldDesc}>{field.description}</p>
                  )}

                  {field.kind === 'single_select' && field.options && (
                    <div className={styles.acpElicitationPromptOptions} role="radiogroup" aria-label={field.title}>
                      {field.options.map((opt) => {
                        const selected = val === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            className={`${styles.acpElicitationPromptOption}${
                              selected ? ` ${styles.acpElicitationPromptOptionSelected}` : ''
                            }`}
                            onClick={() => {
                              setValidationError(null);
                              setDraft((prev) => ({ ...prev, [field.key]: opt.value }));
                            }}
                          >
                            <span
                              className={`${styles.acpElicitationPromptIndicator}${
                                selected ? ` ${styles.acpElicitationPromptIndicatorChecked}` : ''
                              }`}
                            >
                              {selected && <CheckOutlined />}
                            </span>
                            <span className={styles.acpElicitationPromptOptionText}>
                              <span className={styles.acpElicitationPromptOptionTitle}>{opt.title}</span>
                              {opt.description && (
                                <span className={styles.acpElicitationPromptOptionDesc}>{opt.description}</span>
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {field.kind === 'multi_select' && field.options && (
                    <div className={styles.acpElicitationPromptOptions} role="group" aria-label={field.title}>
                      {field.options.map((opt) => {
                        const arr = Array.isArray(val) ? val : [];
                        const selected = arr.includes(opt.value);
                        const atMax =
                          !selected && field.maxItems !== undefined && arr.length >= field.maxItems;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            role="checkbox"
                            aria-checked={selected}
                            disabled={atMax}
                            className={`${styles.acpElicitationPromptOption}${
                              selected ? ` ${styles.acpElicitationPromptOptionSelected}` : ''
                            }`}
                            onClick={() => {
                              setValidationError(null);
                              setDraft((prev) => {
                                const prevArr = Array.isArray(prev[field.key])
                                  ? (prev[field.key] as string[])
                                  : [];
                                const nextArr = prevArr.includes(opt.value)
                                  ? prevArr.filter((v) => v !== opt.value)
                                  : [...prevArr, opt.value];
                                return { ...prev, [field.key]: nextArr };
                              });
                            }}
                          >
                            <span
                              className={`${styles.acpElicitationPromptIndicator} ${styles.acpElicitationPromptIndicatorSquare}${
                                selected ? ` ${styles.acpElicitationPromptIndicatorChecked}` : ''
                              }`}
                            >
                              {selected && <CheckOutlined />}
                            </span>
                            <span className={styles.acpElicitationPromptOptionText}>
                              <span className={styles.acpElicitationPromptOptionTitle}>{opt.title}</span>
                              {opt.description && (
                                <span className={styles.acpElicitationPromptOptionDesc}>{opt.description}</span>
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {field.kind === 'boolean' && (
                    <label className={styles.acpElicitationPromptBoolRow}>
                      <input
                        type="checkbox"
                        checked={Boolean(val)}
                        onChange={(e) => {
                          setValidationError(null);
                          setDraft((prev) => ({ ...prev, [field.key]: e.target.checked }));
                        }}
                      />
                      <span>
                        <strong>{field.title}</strong>
                        {field.description ? ` — ${field.description}` : ''}
                      </span>
                    </label>
                  )}

                  {(field.kind === 'number' || field.kind === 'integer') && (
                    <input
                      type="number"
                      step={field.kind === 'integer' ? '1' : 'any'}
                      min={field.minimum}
                      max={field.maximum}
                      className={styles.acpElicitationPromptInput}
                      value={typeof val === 'string' ? val : ''}
                      placeholder={field.description || (isZh ? '输入数字…' : 'Enter a number…')}
                      onChange={(e) => {
                        setValidationError(null);
                        setDraft((prev) => ({ ...prev, [field.key]: e.target.value }));
                      }}
                    />
                  )}

                  {field.kind === 'string' && (
                    <input
                      type={inputTypeForFormat(field.format)}
                      className={styles.acpElicitationPromptInput}
                      value={typeof val === 'string' ? val : ''}
                      placeholder={field.description || (isZh ? '输入内容…' : 'Enter response…')}
                      onChange={(e) => {
                        setValidationError(null);
                        setDraft((prev) => ({ ...prev, [field.key]: e.target.value }));
                      }}
                    />
                  )}
                </div>
              );
            })
          )}
        </div>

        {validationError && (
          <div className={styles.acpElicitationPromptError} role="alert">
            {validationError}
          </div>
        )}

        <div className={styles.acpElicitationPromptFooter}>
          <span className={styles.acpElicitationPromptHint}>
            {isZh ? 'Ctrl+Enter 提交 · Esc 取消' : 'Ctrl+Enter Submit · Esc Cancel'}
          </span>
          <div className={styles.acpElicitationPromptActions}>
            <button
              type="button"
              className={`${styles.acpElicitationPromptBtn} ${styles.acpElicitationPromptBtnSecondary}`}
              onClick={() => submitOnce(() => decline(currentRequest.id))}
            >
              {isZh ? '跳过 / 拒绝' : 'Decline'}
            </button>
            <button
              type="button"
              className={`${styles.acpElicitationPromptBtn} ${styles.acpElicitationPromptBtnPrimary}`}
              onClick={handleSubmitForm}
            >
              {currentRequest.mode === 'url'
                ? isZh ? '我已完成' : 'Done'
                : isZh ? '确认提交' : 'Submit'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
