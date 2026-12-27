import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { FileTreeNode } from '@acp-components/core';
import { FILE_DRAG_MIME } from '../../constants';
import { FileTree } from './FileTree';

const sampleTree: FileTreeNode[] = [
  {
    name: 'src',
    path: '/ws/src',
    kind: 'directory',
    expanded: true,
    loaded: true,
    children: [
      { name: 'index.ts', path: '/ws/src/index.ts', kind: 'file' },
    ],
  },
  { name: 'README.md', path: '/ws/README.md', kind: 'file' },
];

describe('FileTree OS drag-and-drop upload', () => {
  it('uploads dropped external files directly into the hovered directory', async () => {
    const onDropFiles = vi.fn();
    render(
      <FileTree
        files={sampleTree}
        workspaceCwd="/ws"
        onDropFiles={onDropFiles}
      />,
    );

    const srcRow = screen.getByText('src').closest('[role="treeitem"]') as HTMLElement;
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });

    fireEvent.dragOver(srcRow, {
      dataTransfer: { types: ['Files'], dropEffect: 'none' } as unknown as DataTransfer,
    });
    fireEvent.drop(srcRow, {
      dataTransfer: { types: ['Files'], files: [file] } as unknown as DataTransfer,
    });

    await vi.waitFor(() => {
      expect(onDropFiles).toHaveBeenCalledTimes(1);
    });
    expect(onDropFiles).toHaveBeenCalledWith('/ws/src', [{ file }]);
  });

  it('uploads dropped external files on a file row into that file’s parent directory', async () => {
    const onDropFiles = vi.fn();
    render(
      <FileTree
        files={sampleTree}
        workspaceCwd="/ws"
        onDropFiles={onDropFiles}
      />,
    );

    const fileRow = screen.getByText('index.ts').closest('[role="treeitem"]') as HTMLElement;
    const file = new File(['abc'], 'helper.ts', { type: 'text/plain' });

    fireEvent.drop(fileRow, {
      dataTransfer: { types: ['Files'], files: [file] } as unknown as DataTransfer,
    });

    await vi.waitFor(() => {
      expect(onDropFiles).toHaveBeenCalledTimes(1);
    });
    expect(onDropFiles).toHaveBeenCalledWith('/ws/src', [{ file }]);
  });

  it('uploads dropped external files on the empty tree body into workspaceCwd', async () => {
    const onDropFiles = vi.fn();
    render(
      <FileTree
        files={sampleTree}
        workspaceCwd="/ws"
        onDropFiles={onDropFiles}
      />,
    );

    const treeBody = screen.getByRole('tree');
    const file = new File(['root'], 'root.txt', { type: 'text/plain' });

    fireEvent.drop(treeBody, {
      dataTransfer: { types: ['Files'], files: [file] } as unknown as DataTransfer,
    });

    await vi.waitFor(() => {
      expect(onDropFiles).toHaveBeenCalledTimes(1);
    });
    expect(onDropFiles).toHaveBeenCalledWith('/ws', [{ file }]);
  });

  it('ignores internal file-tree drags carrying FILE_DRAG_MIME', () => {
    const onDropFiles = vi.fn();
    render(
      <FileTree
        files={sampleTree}
        workspaceCwd="/ws"
        onDropFiles={onDropFiles}
      />,
    );

    const srcRow = screen.getByText('src').closest('[role="treeitem"]') as HTMLElement;
    fireEvent.drop(srcRow, {
      dataTransfer: {
        types: ['Files', FILE_DRAG_MIME],
        files: [new File(['x'], 'x.txt')],
      } as unknown as DataTransfer,
    });

    expect(onDropFiles).not.toHaveBeenCalled();
  });
});
