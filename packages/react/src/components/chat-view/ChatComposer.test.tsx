import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React, { useState } from 'react';
import { ChatComposer } from './ChatComposer';
import type { ChatComposerProps } from './ChatComposer';
import { PlatformContext } from '../../context/PlatformContext';
import { __resetComposerStorageForTests } from '../../hooks/useComposerStorage';
import { __resetAttachmentHistoryForTests } from '../../utils/attachmentHistory';

/** Stateful wrapper so keyboard-driven value changes are observable. */
function Controlled({
  initial = '',
  ...rest
}: Partial<ChatComposerProps> & { initial?: string }) {
  const [v, setV] = useState(initial);
  const onSend = rest.onSend ?? (async () => {});
  return (
    <ChatComposer
      availableCommands={rest.availableCommands}
      history={rest.history}
      onSent={rest.onSent}
      onCancel={rest.onCancel}
      promptCapabilities={rest.promptCapabilities}
      disabled={rest.disabled}
      placeholder={rest.placeholder}
      isStreaming={rest.isStreaming ?? false}
      allowSendWhileStreaming={rest.allowSendWhileStreaming}
      value={v}
      onChange={(val) => {
        setV(val);
        rest.onChange?.(val);
      }}
      onSend={onSend}
      onSteer={rest.onSteer}
      queuedCount={rest.queuedCount}
    />
  );
}

describe('ChatComposer', () => {
  it('renders a single action button that becomes cancel only while streaming with an empty composer', () => {
    const onCancel = vi.fn();
    const { unmount } = render(
      <Controlled
        initial=""
        isStreaming
        allowSendWhileStreaming
        onCancel={onCancel}
        onSteer={async () => {}}
        queuedCount={1}
      />,
    );

    // Streaming + empty input: single button is Cancel (no separate Send or Steer button)
    const cancelBtn = screen.getByRole('button', { name: /cancel|取消/i });
    expect(cancelBtn).toBeDefined();
    expect(screen.queryByRole('button', { name: /send|发送/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /steer|插话/i })).toBeNull();
    fireEvent.click(cancelBtn);
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Typing content switches the single button to Send
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'follow up' } });
    expect(screen.getByRole('button', { name: /send|发送/i })).toBeDefined();
    expect(screen.queryByRole('button', { name: /cancel|取消/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /steer|插话/i })).toBeNull();

    // Clearing content switches the single button back to Cancel
    fireEvent.change(textarea, { target: { value: '   ' } });
    expect(screen.getByRole('button', { name: /cancel|取消/i })).toBeDefined();
    expect(screen.queryByRole('button', { name: /send|发送/i })).toBeNull();
    unmount();
  });
  afterEach(() => {
    // Flush any pending React scheduler microtasks from the auto-resize
    // effect so they do not race past the jsdom teardown (React 19 + jsdom
    // throws a spurious "window is not defined" otherwise).
  });

  it('calls onSend when Enter is pressed (no shift)', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { unmount } = render(
      <ChatComposer
        value="hello"
        onChange={() => {}}
        onSend={onSend}
        isStreaming={false}
      />,
    );
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false });
    await vi.waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });
    unmount();
  });

  it('does NOT call onSend when Shift+Enter is pressed', () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { unmount } = render(
      <ChatComposer
        value="hello"
        onChange={() => {}}
        onSend={onSend}
        isStreaming={false}
      />,
    );
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    unmount();
  });

  it('calls onSteer (not onSend) when Ctrl+Enter is pressed with input', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const onSteer = vi.fn().mockResolvedValue(undefined);
    const { unmount } = render(
      <ChatComposer
        value="hello steer"
        onChange={() => {}}
        onSend={onSend}
        onSteer={onSteer}
        isStreaming={true}
      />,
    );
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    await vi.waitFor(() => {
      expect(onSteer).toHaveBeenCalledTimes(1);
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(onSteer.mock.calls[0][0]).toEqual([
      { type: 'text', text: 'hello steer', _meta: null, annotations: null },
    ]);
    unmount();
  });

  it('flushes queued messages on Ctrl+Enter even when composer input is empty', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const onSteer = vi.fn().mockResolvedValue(undefined);
    const { unmount } = render(
      <ChatComposer
        value=""
        onChange={() => {}}
        onSend={onSend}
        onSteer={onSteer}
        queuedCount={2}
        isStreaming={true}
      />,
    );
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    await vi.waitFor(() => {
      expect(onSteer).toHaveBeenCalledTimes(1);
    });
    expect(onSteer).toHaveBeenCalledWith([]);
    expect(onSend).not.toHaveBeenCalled();
    unmount();
  });

  it('is a no-op on Ctrl+Enter when both input and queue are empty', () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const onSteer = vi.fn().mockResolvedValue(undefined);
    const { unmount } = render(
      <ChatComposer
        value="   "
        onChange={() => {}}
        onSend={onSend}
        onSteer={onSteer}
        queuedCount={0}
        isStreaming={true}
      />,
    );
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    expect(onSteer).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    unmount();
  });

  it('shows the drop overlay when files are dragged over', () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { container, unmount } = render(
      <ChatComposer
        value=""
        onChange={() => {}}
        onSend={onSend}
        isStreaming={false}
      />,
    );
    // CSS Modules hashes the class name, so use container.firstChild to
    // get the root div that carries the drag handlers.
    const root = container.firstChild as HTMLElement;
    expect(root).not.toBeNull();
    fireEvent.dragOver(root, {
      dataTransfer: { types: ['Files'] } as unknown as DataTransfer,
    });
    expect(screen.getByText('composer.dropFiles')).toBeDefined();
    unmount();
  });

  it('attaches a file on drop and calls onSend with a resource_link block', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { container, unmount } = render(
      <ChatComposer
        value=""
        onChange={() => {}}
        onSend={onSend}
        isStreaming={false}
      />,
    );
    const root = container.firstChild as HTMLElement;
    const file = new File(['hello'], 'test.txt', { type: 'text/plain' });
    fireEvent.drop(root, {
      dataTransfer: { files: [file], types: ['Files'] } as unknown as DataTransfer,
    });
    // After dropping a file, the send button should be enabled.
    const sendBtn = screen.getByRole('button', { name: 'composer.sendAriaLabel' });
    expect(sendBtn.hasAttribute('disabled')).toBe(false);
    fireEvent.click(sendBtn);
    await vi.waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });
    const blocks = onSend.mock.calls[0][0];
    expect(blocks.some((b: any) => b.type === 'resource_link')).toBe(true);
    unmount();
  });

  it('attaches a pasted image file', () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { unmount } = render(
      <ChatComposer
        value=""
        onChange={() => {}}
        onSend={onSend}
        isStreaming={false}
      />,
    );
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    const file = new File(['img'], 'paste.png', { type: 'image/png' });
    fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => file }],
      } as unknown as DataTransfer,
    });
    // After pasting a file, the send button should be enabled.
    const sendBtn = screen.getByRole('button', { name: 'composer.sendAriaLabel' });
    expect(sendBtn.hasAttribute('disabled')).toBe(false);
    unmount();
  });

  it('disables send when empty and no files attached', () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { unmount } = render(
      <ChatComposer
        value=""
        onChange={() => {}}
        onSend={onSend}
        isStreaming={false}
      />,
    );
    const sendBtn = screen.getByRole('button', { name: 'composer.sendAriaLabel' });
    expect(sendBtn.hasAttribute('disabled')).toBe(true);
    unmount();
  });
});

describe('ChatComposer — arrow keys preserve caret editing', () => {
  it('does NOT hijack ArrowUp or ArrowDown to cycle prompt history', () => {
    const { unmount } = render(<Controlled initial="draft text" history={['first', 'second']} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: 'ArrowUp' });
    expect(textarea.value).toBe('draft text');
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    expect(textarea.value).toBe('draft text');
    unmount();
  });

  it('does NOT overwrite empty composer on ArrowUp even when history is provided', () => {
    const { unmount } = render(<Controlled history={['first', 'second']} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: 'ArrowUp' });
    expect(textarea.value).toBe('');
    unmount();
  });

  it('calls onSent with the text after a successful send', async () => {
    const onSent = vi.fn();
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { unmount } = render(<Controlled initial="hello" onSend={onSend} onSent={onSent} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await vi.waitFor(() => expect(onSent).toHaveBeenCalledWith('hello'));
    unmount();
  });
});

describe('ChatComposer — queue while streaming', () => {
  it('still calls onSend on Enter while streaming (host decides queueing)', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { unmount } = render(
      <Controlled initial="queued" isStreaming onSend={onSend} onCancel={() => {}} />,
    );
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    unmount();
  });
});

describe('ChatComposer — slash commands', () => {
  it('inserts the selected slash command on Enter instead of sending immediately', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    const onSend = vi.fn().mockResolvedValue(undefined);
    const commands = [
      { name: 'plan', description: 'Plan carefully' },
      { name: 'daily-report', description: 'Daily summary' },
    ];
    const { unmount } = render(
      <Controlled availableCommands={commands} onSend={onSend} />,
    );
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '/pl' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(textarea.value).toBe('/plan ');
    expect(onSend).not.toHaveBeenCalled();

    // User types arguments and presses Enter to send
    fireEvent.change(textarea, { target: { value: '/plan build feature' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    unmount();
  });

  it('triggers slash command autocomplete after a newline', () => {
    Element.prototype.scrollIntoView = vi.fn();
    const commands = [{ name: 'compact', description: 'Compact context' }];
    const { unmount } = render(<Controlled availableCommands={commands} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'first line\n/comp' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(textarea.value).toBe('first line\n/compact ');
    unmount();
  });

  it('queues on Enter, steers on Ctrl+Enter, and stops on double Escape while streaming', async () => {
    const onCancel = vi.fn();
    const onSend = vi.fn().mockResolvedValue(undefined);
    const onSteer = vi.fn().mockResolvedValue(undefined);
    const { unmount } = render(
      <Controlled initial="follow up" isStreaming onSend={onSend} onSteer={onSteer} onCancel={onCancel} />,
    );
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSteer).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    await vi.waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));

    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
    unmount();
  });
});

describe('ChatComposer — session isolation', () => {
  beforeEach(() => {
    __resetComposerStorageForTests();
  });

  it('isolates attached files per sessionId and restores them when switching back', () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { container, rerender, unmount } = render(
      <ChatComposer
        sessionId="sess-a"
        value=""
        onChange={() => {}}
        onSend={onSend}
        isStreaming={false}
      />,
    );

    const root = container.firstChild as HTMLElement;
    const fileA = new File(['alpha'], 'alpha.txt', { type: 'text/plain' });
    fireEvent.drop(root, {
      dataTransfer: { files: [fileA], types: ['Files'] } as unknown as DataTransfer,
    });
    expect(screen.getByText('alpha.txt')).toBeDefined();

    // Switch to Session B: alpha.txt must NOT leak into Session B.
    rerender(
      <ChatComposer
        sessionId="sess-b"
        value=""
        onChange={() => {}}
        onSend={onSend}
        isStreaming={false}
      />,
    );
    expect(screen.queryByText('alpha.txt')).toBeNull();

    const fileB = new File(['beta'], 'beta.txt', { type: 'text/plain' });
    fireEvent.drop(root, {
      dataTransfer: { files: [fileB], types: ['Files'] } as unknown as DataTransfer,
    });
    expect(screen.getByText('beta.txt')).toBeDefined();

    // Switch back to Session A: alpha.txt is restored, beta.txt is hidden.
    rerender(
      <ChatComposer
        sessionId="sess-a"
        value=""
        onChange={() => {}}
        onSend={onSend}
        isStreaming={false}
      />,
    );
    expect(screen.getByText('alpha.txt')).toBeDefined();
    expect(screen.queryByText('beta.txt')).toBeNull();
    unmount();
  });

  it('keeps arrow keys inert across session switches without leaking prior drafts', () => {
    const onChange = vi.fn();
    const { rerender, unmount } = render(
      <ChatComposer
        sessionId="sess-a"
        value="draft A"
        onChange={onChange}
        onSend={async () => {}}
        history={['old prompt']}
        isStreaming={false}
      />,
    );
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: 'ArrowUp' });
    expect(onChange).not.toHaveBeenCalled();

    rerender(
      <ChatComposer
        sessionId="sess-b"
        value="draft B"
        onChange={onChange}
        onSend={async () => {}}
        history={['old prompt']}
        isStreaming={false}
      />,
    );
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    expect(onChange).not.toHaveBeenCalled();
    unmount();
  });
});

describe('ChatComposer — embeddedContext upload & inline text delivery', () => {
  beforeEach(() => {
    __resetComposerStorageForTests();
    __resetAttachmentHistoryForTests();
  });

  it('uploads dropped text files to .acp-uploads and sends resource.text (not resource.blob)', async () => {
    const uploadFile = vi.fn(async (dir: string, file: File) => ({
      path: `${dir}/${file.name}`,
      size: file.size,
    }));
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { container, unmount } = render(
      <PlatformContext.Provider value={{ fs: { uploadFile } } as never}>
        <ChatComposer
          sessionId="sess-embed-txt"
          workspaceCwd="/ws/project"
          promptCapabilities={{ embeddedContext: true }}
          value="check this"
          onChange={() => {}}
          onSend={onSend}
          isStreaming={false}
        />
      </PlatformContext.Provider>,
    );

    const root = container.firstChild as HTMLElement;
    const file = new File(['line 1\nline 2'], 'analysis.md', { type: 'text/markdown' });
    fireEvent.drop(root, {
      dataTransfer: { files: [file], types: ['Files'] } as unknown as DataTransfer,
    });
    fireEvent.click(screen.getByRole('button', { name: 'composer.sendAriaLabel' }));

    await vi.waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });
    expect(uploadFile).toHaveBeenCalledWith('/ws/project/.acp-uploads', file);
    const blocks = onSend.mock.calls[0][0] as Array<Record<string, any>>;
    const resBlock = blocks.find((b) => b.type === 'resource');
    expect(resBlock).toBeDefined();
    expect(resBlock?.resource.uri).toBe('file:///ws/project/.acp-uploads/analysis.md');
    expect(resBlock?.resource.blob).toBeUndefined();
    expect(resBlock?.resource.text).toContain('[Attached file: /ws/project/.acp-uploads/analysis.md]');
    expect(resBlock?.resource.text).toContain('line 1\nline 2');
    unmount();
  });

  it('uploads dropped binary/PDF files to .acp-uploads and sends an on-disk path resource.text pointer', async () => {
    const uploadFile = vi.fn(async (dir: string, file: File) => ({
      path: `${dir}/${file.name}`,
      size: file.size,
    }));
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { container, unmount } = render(
      <PlatformContext.Provider value={{ fs: { uploadFile } } as never}>
        <ChatComposer
          sessionId="sess-embed-pdf"
          workspaceCwd="/ws/project"
          promptCapabilities={{ embeddedContext: true }}
          value="summarize"
          onChange={() => {}}
          onSend={onSend}
          isStreaming={false}
        />
      </PlatformContext.Provider>,
    );

    const root = container.firstChild as HTMLElement;
    const pdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00])], 'paper.pdf', {
      type: 'application/pdf',
    });
    fireEvent.drop(root, {
      dataTransfer: { files: [pdf], types: ['Files'] } as unknown as DataTransfer,
    });
    fireEvent.click(screen.getByRole('button', { name: 'composer.sendAriaLabel' }));

    await vi.waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });
    expect(uploadFile).toHaveBeenCalledWith('/ws/project/.acp-uploads', pdf);
    const blocks = onSend.mock.calls[0][0] as Array<Record<string, any>>;
    const resBlock = blocks.find((b) => b.type === 'resource');
    expect(resBlock).toBeDefined();
    expect(resBlock?.resource.uri).toBe('file:///ws/project/.acp-uploads/paper.pdf');
    expect(resBlock?.resource.blob).toBeUndefined();
    expect(resBlock?.resource.text).toContain('/ws/project/.acp-uploads/paper.pdf');
    expect(resBlock?.resource.text).toContain('read_file');
    unmount();
  });

  it('clears sent attachments immediately on dispatch while preserving a newer file added mid-upload', async () => {
    let resolveUpload!: (v: { path: string; size: number }) => void;
    const uploadFile = vi.fn(
      () =>
        new Promise<{ path: string; size: number }>((resolve) => {
          resolveUpload = resolve;
        }),
    );
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { container, unmount } = render(
      <PlatformContext.Provider value={{ fs: { uploadFile } } as never}>
        <ChatComposer
          sessionId="sess-clear-sent"
          workspaceCwd="/ws/project"
          promptCapabilities={{ embeddedContext: true }}
          value="first msg"
          onChange={() => {}}
          onSend={onSend}
          isStreaming={false}
        />
      </PlatformContext.Provider>,
    );

    const root = container.firstChild as HTMLElement;
    const file1 = new File(['one'], 'first.txt', { type: 'text/plain' });
    fireEvent.drop(root, {
      dataTransfer: { files: [file1], types: ['Files'] } as unknown as DataTransfer,
    });
    expect(screen.getByText('first.txt')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'composer.sendAriaLabel' }));
    await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(1));

    // Attach a second file while first upload is still in flight
    const file2 = new File(['two'], 'second.txt', { type: 'text/plain' });
    fireEvent.drop(root, {
      dataTransfer: { files: [file2], types: ['Files'] } as unknown as DataTransfer,
    });
    expect(screen.getByText('second.txt')).toBeDefined();

    resolveUpload({ path: '/ws/project/.acp-uploads/first.txt', size: 3 });

    await vi.waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('first.txt')).toBeNull();
    });
    expect(screen.getByText('second.txt')).toBeDefined();
    unmount();
  });

  it('clears a pasted image after preview loads so it never reappears on session switch or re-sends on next turn', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { rerender, unmount } = render(
      <ChatComposer
        sessionId="sess-img-clear"
        value="first with image"
        onChange={() => {}}
        onSend={onSend}
        isStreaming={false}
      />,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'bug.png', {
      type: 'image/png',
    });
    fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => pngFile }],
      } as unknown as DataTransfer,
    });

    // Wait for async FileReader preview thumbnail to finish loading (this previously
    // replaced the wrapper object and caused sessionAttachmentsCache to retain the image).
    await vi.waitFor(() => {
      expect(screen.getByRole('img', { name: 'bug.png' })).toBeDefined();
    });

    fireEvent.click(screen.getByRole('button', { name: 'composer.sendAriaLabel' }));
    await vi.waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('bug.png')).toBeNull();
    });
    expect(onSend.mock.calls[0][0].some((b: { type: string }) => b.type === 'image')).toBe(true);

    // Switch to another session and back: bug.png must stay cleared.
    rerender(
      <ChatComposer
        sessionId="sess-other"
        value=""
        onChange={() => {}}
        onSend={onSend}
        isStreaming={false}
      />,
    );
    rerender(
      <ChatComposer
        sessionId="sess-img-clear"
        value="second text only"
        onChange={() => {}}
        onSend={onSend}
        isStreaming={false}
      />,
    );
    expect(screen.queryByText('bug.png')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'composer.sendAriaLabel' }));
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1][0].some((b: { type: string }) => b.type === 'image')).toBe(false);
    unmount();
  });

  it('remembers sent pasted images and uploaded files in the attachment history popover and allows one-click re-attach', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { container, unmount } = render(
      <ChatComposer
        sessionId="sess-hist"
        value="send attachments"
        onChange={() => {}}
        onSend={onSend}
        isStreaming={false}
      />,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    const root = container.firstChild as HTMLElement;
    const imgFile = new File([new Uint8Array([1, 2, 3, 4])], 'shot.png', { type: 'image/png' });
    const txtFile = new File(['notes'], 'notes.txt', { type: 'text/plain' });

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => imgFile }],
      } as unknown as DataTransfer,
    });
    fireEvent.drop(root, {
      dataTransfer: { files: [txtFile], types: ['Files'] } as unknown as DataTransfer,
    });

    fireEvent.click(screen.getByRole('button', { name: 'composer.sendAriaLabel' }));
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    // Open recent attachments popover
    const historyBtn = screen.getByRole('button', { name: /recent files|最近发送/i });
    await vi.waitFor(() => {
      expect(historyBtn.textContent).toContain('2');
    });
    fireEvent.click(historyBtn);

    expect(screen.getByRole('dialog')).toBeDefined();
    expect(screen.getByText('shot.png')).toBeDefined();
    expect(screen.getByText('notes.txt')).toBeDefined();

    // Filter to images only
    fireEvent.click(screen.getByRole('tab', { name: /images|图片/i }));
    expect(screen.getByText('shot.png')).toBeDefined();
    expect(screen.queryByText('notes.txt')).toBeNull();

    // Click saved image to re-attach into composer
    fireEvent.click(screen.getByText('shot.png'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('shot.png')).toBeDefined();
    unmount();
  });
});
