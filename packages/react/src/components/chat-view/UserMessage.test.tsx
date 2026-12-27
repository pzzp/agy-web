import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Message } from '@acp-components/core';
import { UserMessage } from './UserMessage';

function makeMessage(content: unknown[]): Message {
  return {
    id: 'u1',
    role: 'user',
    timestamp: 1,
    parts: [{ type: 'content', content: content as never }],
  };
}

describe('UserMessage clickable attachments', () => {
  it('renders viewable resource and resource_link attachments as clickable buttons', () => {
    const onNavigateFile = vi.fn();
    const message = makeMessage([
      {
        type: 'resource',
        resource: {
          uri: 'file:///ws/.acp-uploads/exec_analysis.md',
          text: '# Analysis',
          mimeType: 'text/markdown',
        },
      },
      {
        type: 'resource_link',
        uri: 'file:///ws/docs/spec.pdf',
        name: 'spec.pdf',
        mimeType: 'application/pdf',
      },
      { type: 'text', text: 'please review' },
    ]);

    render(<UserMessage message={message} cwd="/ws" onNavigateFile={onNavigateFile} />);

    const mdBtn = screen.getByRole('button', { name: /exec_analysis\.md/i });
    const pdfBtn = screen.getByRole('button', { name: /spec\.pdf/i });

    fireEvent.click(mdBtn);
    expect(onNavigateFile).toHaveBeenCalledWith('/ws/.acp-uploads/exec_analysis.md', null);

    fireEvent.click(pdfBtn);
    expect(onNavigateFile).toHaveBeenCalledWith('/ws/docs/spec.pdf', null);
  });

  it('keeps non-viewable binary attachments non-clickable', () => {
    const onNavigateFile = vi.fn();
    const message = makeMessage([
      {
        type: 'resource',
        resource: {
          uri: 'file:///ws/.acp-uploads/archive.zip',
          text: '[Attached file saved at /ws/.acp-uploads/archive.zip]',
          mimeType: 'application/zip',
        },
      },
      {
        type: 'resource_link',
        uri: 'file:///ws/report.docx',
        name: 'report.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      },
    ]);

    render(<UserMessage message={message} cwd="/ws" onNavigateFile={onNavigateFile} />);

    expect(screen.queryByRole('button', { name: /archive\.zip/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /report\.docx/i })).toBeNull();
    expect(screen.getByText('archive.zip')).toBeDefined();
    expect(screen.getByText('report.docx')).toBeDefined();
    expect(onNavigateFile).not.toHaveBeenCalled();
  });
});
