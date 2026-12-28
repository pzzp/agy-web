import React, { useMemo, useState } from 'react';
import { EyeInvisibleOutlined, EyeOutlined, FileTextOutlined, LinkOutlined } from '@ant-design/icons';
import type { Message, ContentBlock } from '@acp-components/core';
import { detectLanguage, fileViewerStore, isUserVisibleContent } from '@acp-components/core';
import { useOptionalFileNavigation } from '../../context/FileNavigationContext';
import { useI18n } from '../../i18n';
import { openImageLightbox } from '../../hooks/useImageLightbox';
import { parseFileLink } from '../../utils/fileLink';
import { maskSecrets } from '../../utils/secretMask';
import {
  isAudioPath,
  isImagePath,
  isPdfPath,
  isVideoPath,
  isViewableInFileViewer,
} from '../../utils/viewableFile';
import { Markdown } from '../markdown';
import { UserMessageActions } from './UserMessageActions';
import styles from './user-message.module.scss';

export interface UserMessageProps {
  message: Message;
  onEdit?: (text: string) => void;
  onForkHere?: () => void;
  onUnwindHere?: (text: string) => void;
  onNavigateFile?: (path: string, line?: number | null) => void;
  cwd?: string | null;
  hideActions?: boolean;
}

interface ParsedContent {
  textBlocks: ContentBlock[];
  attachmentBlocks: ContentBlock[];
  textContent: string;
}

function parseContent(message: Message): ParsedContent {
  const textBlocks: ContentBlock[] = [];
  const attachmentBlocks: ContentBlock[] = [];
  const texts: string[] = [];

  for (const part of message.parts) {
    if (part.type === 'content') {
      for (const block of part.content) {
        if (!isUserVisibleContent(block)) continue;
        if (block.type === 'text') {
          textBlocks.push(block);
          texts.push((block as { text: string }).text);
        } else {
          attachmentBlocks.push(block);
        }
      }
    }
  }

  return { textBlocks, attachmentBlocks, textContent: texts.join('\n') };
}

function decodeBase64Text(b64: string): string | null {
  try {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
      if (bytes[i] === 0) return null;
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

function isAbsoluteFilePath(filePath: string): boolean {
  return filePath.startsWith('/') || /^[a-zA-Z]:[/\\]/.test(filePath);
}

function renderAttachment(
  block: ContentBlock,
  index: number,
  options: {
    onNavigateFile?: (path: string, line?: number | null) => void;
    cwd?: string | null;
    isZh: boolean;
  },
) {
  const { onNavigateFile, cwd, isZh } = options;

  switch (block.type) {
    case 'image': {
      const img = block as { data: string; mimeType: string; uri?: string | null };
      const src = `data:${img.mimeType};base64,${img.data}`;
      return (
        <div
          key={img.uri || `img-${index}-${img.data.slice(0, 16)}`}
          className={`${styles.acpUserMessageAttachment} ${styles.acpUserMessageAttachmentImage}`}
        >
          <img
            src={src}
            alt={img.uri || 'image'}
            onClick={() => openImageLightbox(src, img.uri || 'image')}
            style={{ cursor: 'zoom-in' }}
          />
        </div>
      );
    }
    case 'resource': {
      const res = block as {
        resource: { uri: string; text?: string; blob?: string; mimeType?: string | null };
      };
      const rawName = res.resource.uri.split('/').pop() || res.resource.uri;
      let fileName = rawName;
      try {
        fileName = decodeURIComponent(rawName);
      } catch {
        // Keep raw name if malformed percent-encoding
      }
      const parsed = parseFileLink(res.resource.uri, cwd);
      const hasDiskPath = Boolean(
        parsed &&
        onNavigateFile &&
        (isAbsoluteFilePath(parsed.path) || !res.resource.uri.startsWith('file://')),
      );
      const targetPath = parsed?.path || fileName;
      const viewable = isViewableInFileViewer(targetPath, res.resource.mimeType);
      const isBinaryMedia =
        isImagePath(targetPath) ||
        isPdfPath(targetPath) ||
        isVideoPath(targetPath) ||
        isAudioPath(targetPath);
      const hasInlineText = typeof res.resource.text === 'string';
      const hasInlineTextBlob =
        !isBinaryMedia && typeof res.resource.blob === 'string' && res.resource.blob.length > 0;
      const canOpen = viewable && (hasDiskPath || hasInlineText || hasInlineTextBlob);

      const openInlineInViewer = (textContent: string) => {
        const viewer = fileViewerStore.getState();
        viewer.addTab(fileName, detectLanguage(fileName));
        viewer.setFileContent(fileName, textContent);
        viewer.setActiveFilePath(fileName);
      };

      const handleOpen = () => {
        if (hasDiskPath && parsed && onNavigateFile) {
          onNavigateFile(parsed.path, parsed.line);
          return;
        }
        if (hasInlineText && typeof res.resource.text === 'string') {
          openInlineInViewer(res.resource.text);
          return;
        }
        if (hasInlineTextBlob && typeof res.resource.blob === 'string') {
          const decoded = decodeBase64Text(res.resource.blob);
          if (decoded !== null) {
            openInlineInViewer(decoded);
          }
        }
      };

      const displayPath = parsed?.path || fileName;
      if (canOpen) {
        return (
          <button
            key={`${res.resource.uri}-${index}`}
            type="button"
            className={`${styles.acpUserMessageAttachment} ${styles.acpUserMessageAttachmentClickable}`}
            onClick={handleOpen}
            title={isZh ? `点击查看文件：${displayPath}` : `Click to view: ${displayPath}`}
          >
            <span><FileTextOutlined /></span>
            <span>{fileName}</span>
          </button>
        );
      }
      return (
        <div
          key={`${res.resource.uri}-${index}`}
          className={styles.acpUserMessageAttachment}
          title={
            viewable
              ? displayPath
              : isZh
                ? `${displayPath}（暂不支持在线预览此文件类型）`
                : `${displayPath} (preview not supported for this file type)`
          }
        >
          <span><FileTextOutlined /></span>
          <span>{fileName}</span>
        </div>
      );
    }
    case 'resource_link': {
      const link = block as { uri: string; name: string; mimeType?: string | null };
      const label = link.name || link.uri;
      const parsed = parseFileLink(link.uri, cwd);
      const hasDiskPath = Boolean(
        parsed &&
        onNavigateFile &&
        (isAbsoluteFilePath(parsed.path) || !link.uri.startsWith('file://')),
      );
      const viewable = isViewableInFileViewer(parsed?.path || label, link.mimeType);
      const displayPath = parsed?.path || link.uri;

      if (hasDiskPath && parsed && viewable) {
        return (
          <button
            key={`${link.uri}-${index}`}
            type="button"
            className={`${styles.acpUserMessageAttachment} ${styles.acpUserMessageAttachmentClickable}`}
            onClick={() => onNavigateFile!(parsed.path, parsed.line)}
            title={isZh ? `点击查看文件：${displayPath}` : `Click to view: ${displayPath}`}
          >
            <span><LinkOutlined /></span>
            <span>{label}</span>
          </button>
        );
      }
      return (
        <div
          key={`${link.uri}-${index}`}
          className={styles.acpUserMessageAttachment}
          title={
            viewable
              ? displayPath
              : isZh
                ? `${displayPath}（暂不支持在线预览此文件类型）`
                : `${displayPath} (preview not supported for this file type)`
          }
        >
          <span><LinkOutlined /></span>
          <span>{label}</span>
        </div>
      );
    }
    default:
      return null;
  }
}

export const UserMessage = React.memo(function UserMessage({
  message,
  onEdit,
  onForkHere,
  onUnwindHere,
  onNavigateFile,
  cwd,
  hideActions = false,
}: UserMessageProps) {
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const navCtx = useOptionalFileNavigation();
  const resolvedNavigateFile = onNavigateFile ?? navCtx?.onNavigateFile;
  const resolvedCwd = cwd ?? navCtx?.cwd;
  const [secretsRevealed, setSecretsRevealed] = useState(false);

  const { textBlocks, attachmentBlocks, textContent } = useMemo(
    () => parseContent(message),
    [message],
  );

  const maskedBlocks = useMemo(() => {
    let totalSecrets = 0;
    const items = textBlocks.map((block) => {
      const raw = (block as { text: string }).text;
      const res = maskSecrets(raw);
      totalSecrets += res.count;
      return { raw, masked: res.masked };
    });
    return { items, totalSecrets };
  }, [textBlocks]);

  return (
    <div className={styles.acpUserMessage}>
      <div className={styles.acpUserMessageBubble}>
        {attachmentBlocks.length > 0 && (
          <div className={styles.acpUserMessageAttachments}>
            {attachmentBlocks.map((block, idx) =>
              renderAttachment(block, idx, {
                onNavigateFile: resolvedNavigateFile,
                cwd: resolvedCwd,
                isZh,
              }),
            )}
          </div>
        )}
        {maskedBlocks.items.map((entry, i) => (
          <Markdown key={i} onNavigateFile={resolvedNavigateFile} cwd={resolvedCwd}>
            {secretsRevealed ? entry.raw : entry.masked}
          </Markdown>
        ))}
        {maskedBlocks.totalSecrets > 0 && (
          <div className={styles.acpUserMessageSecretBar}>
            <button
              type="button"
              className={styles.acpUserMessageSecretBtn}
              onClick={() => setSecretsRevealed((v) => !v)}
            >
              {secretsRevealed ? <EyeInvisibleOutlined /> : <EyeOutlined />}
              <span>
                {secretsRevealed
                  ? isZh ? '隐藏敏感凭证' : 'Hide secrets'
                  : isZh
                    ? `已遮罩 ${maskedBlocks.totalSecrets} 处敏感凭证 · 点击显示`
                    : `${maskedBlocks.totalSecrets} secret${maskedBlocks.totalSecrets > 1 ? 's' : ''} masked · Reveal`}
              </span>
            </button>
          </div>
        )}
      </div>
      {!hideActions && textContent && (onEdit || onForkHere || onUnwindHere) && (
        <UserMessageActions
          textContent={textContent}
          onEdit={onEdit}
          onForkHere={onForkHere}
          onUnwindHere={onUnwindHere}
        />
      )}
      {message.stopReason && (
        <div className={styles.acpUserMessageStopReason}>{t(`stopReason.${message.stopReason}`)}</div>
      )}
    </div>
  );
});
