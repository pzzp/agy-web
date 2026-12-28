import { beforeEach, describe, expect, it } from 'vitest';
import {
  __resetAttachmentHistoryForTests,
  clearAttachmentHistory,
  getAttachmentHistorySnapshot,
  historyEntryToFile,
  MAX_ATTACHMENT_HISTORY,
  recordSentAttachments,
  removeAttachmentHistoryItem,
  setAttachmentHistoryIdbFactoryForTests,
} from './attachmentHistory';

describe('attachmentHistory', () => {
  beforeEach(() => {
    __resetAttachmentHistoryForTests();
    setAttachmentHistoryIdbFactoryForTests(null);
  });

  it('records pasted images and uploaded files newest-first and deduplicates identical content', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const paste1 = new File([pngBytes], 'screenshot-1000.png', { type: 'image/png' });
    const doc = new File(['hello report'], 'report.md', { type: 'text/markdown' });

    await recordSentAttachments([{ file: paste1, source: 'paste', sessionId: 's1' }]);
    await new Promise((r) => setTimeout(r, 5));
    await recordSentAttachments([{ file: doc, source: 'upload', sessionId: 's1' }]);

    let list = getAttachmentHistorySnapshot();
    expect(list).toHaveLength(2);
    expect(list[0].name).toBe('report.md');
    expect(list[0].source).toBe('upload');
    expect(list[1].name).toBe('screenshot-1000.png');
    expect(list[1].source).toBe('paste');

    // Re-pasting identical screenshot bytes with a new timestamped filename deduplicates and bumps to top
    await new Promise((r) => setTimeout(r, 5));
    const paste2 = new File([pngBytes], 'screenshot-2000.png', { type: 'image/png' });
    await recordSentAttachments([{ file: paste2, source: 'paste', sessionId: 's2' }]);

    list = getAttachmentHistorySnapshot();
    expect(list).toHaveLength(2);
    expect(list[0].name).toBe('screenshot-2000.png');
    expect(list[1].name).toBe('report.md');

    const rebuilt = historyEntryToFile(list[0]);
    expect(rebuilt.name).toBe('screenshot-2000.png');
    expect(rebuilt.type).toBe('image/png');
    expect(rebuilt.size).toBe(pngBytes.byteLength);
  });

  it('caps history at MAX_ATTACHMENT_HISTORY and supports removing or clearing entries', async () => {
    const batch = Array.from({ length: MAX_ATTACHMENT_HISTORY + 5 }, (_, idx) => ({
      file: new File([`content-${idx}`], `file-${idx}.txt`, { type: 'text/plain' }),
      source: 'upload' as const,
    }));
    await recordSentAttachments(batch);

    const list = getAttachmentHistorySnapshot();
    expect(list).toHaveLength(MAX_ATTACHMENT_HISTORY);
    expect(list[0].name).toBe(`file-${MAX_ATTACHMENT_HISTORY + 4}.txt`);

    await removeAttachmentHistoryItem(list[0].id);
    expect(getAttachmentHistorySnapshot()).toHaveLength(MAX_ATTACHMENT_HISTORY - 1);

    await clearAttachmentHistory();
    expect(getAttachmentHistorySnapshot()).toHaveLength(0);
  });
});
