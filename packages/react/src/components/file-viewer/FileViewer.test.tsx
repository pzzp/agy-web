import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileViewerStore } from '@acp-components/core';
import { PlatformContext } from '../../context/PlatformContext';
import type { Platform } from '../../context/PlatformContext';
import { SettingsContext } from '../../context/SettingsContext';
import { FileViewer } from './FileViewer';

interface MockModel {
  getValue: () => string;
  getLineCount: () => number;
  setValue: ReturnType<typeof vi.fn>;
  isDisposed: () => boolean;
  dispose: ReturnType<typeof vi.fn>;
  getFullModelRange: () => { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };
  pushEditOperations: ReturnType<typeof vi.fn>;
  pushStackElement: ReturnType<typeof vi.fn>;
  _setInternalValue: (v: string) => void;
}

const monacoHarness = vi.hoisted(() => {
  let changeListeners: Array<() => void> = [];
  let savedCommandHandler: (() => void) | null = null;
  let currentModel: MockModel | null = null;
  const createdModels: MockModel[] = [];
  const fakeViewState = { cursorState: [{ position: { lineNumber: 7, column: 3 } }] };
  const saveViewStateSpy = vi.fn(() => fakeViewState);
  const restoreViewStateSpy = vi.fn();

  function makeModel(initialValue: string): MockModel {
    let val = initialValue;
    let disposed = false;
    const model: MockModel = {
      getValue: () => val,
      getLineCount: () => val.split('\n').length,
      setValue: vi.fn((next: string) => {
        val = next;
      }),
      isDisposed: () => disposed,
      dispose: vi.fn(() => {
        disposed = true;
      }),
      getFullModelRange: () => ({
        startLineNumber: 1,
        startColumn: 1,
        endLineNumber: 1,
        endColumn: val.length + 1,
      }),
      pushEditOperations: vi.fn(
        (_before: unknown, edits: Array<{ text: string }>) => {
          if (edits[0]) val = edits[0].text;
          return null;
        },
      ),
      pushStackElement: vi.fn(),
      _setInternalValue: (next: string) => {
        val = next;
        for (const fn of changeListeners) fn();
      },
    };
    createdModels.push(model);
    return model;
  }

  const editorInstance = {
    getModel: () => currentModel,
    setModel: vi.fn((m: MockModel | null) => {
      currentModel = m;
    }),
    getValue: () => currentModel?.getValue() ?? '',
    saveViewState: saveViewStateSpy,
    restoreViewState: restoreViewStateSpy,
    updateOptions: vi.fn(),
    layout: vi.fn(),
    setPosition: vi.fn(),
    revealLineInCenter: vi.fn(),
    focus: vi.fn(),
    dispose: vi.fn(),
    addCommand: vi.fn((_keybinding: number, handler: () => void) => {
      savedCommandHandler = handler;
    }),
    onDidChangeModelContent: vi.fn((cb: () => void) => {
      changeListeners.push(cb);
      return {
        dispose: () => {
          changeListeners = changeListeners.filter((x) => x !== cb);
        },
      };
    }),
  };

  return {
    reset() {
      changeListeners = [];
      savedCommandHandler = null;
      currentModel = null;
      createdModels.length = 0;
      saveViewStateSpy.mockClear();
      restoreViewStateSpy.mockClear();
      editorInstance.setModel.mockClear();
      editorInstance.addCommand.mockClear();
      editorInstance.layout.mockClear();
      editorInstance.setPosition.mockClear();
      editorInstance.revealLineInCenter.mockClear();
      editorInstance.focus.mockClear();
    },
    editorInstance,
    triggerSaveShortcut() {
      savedCommandHandler?.();
    },
    getCurrentModel: () => currentModel,
    getCreatedModels: () => createdModels,
    fakeViewState,
    saveViewStateSpy,
    restoreViewStateSpy,
    monacoMock: {
      KeyMod: { CtrlCmd: 2048 },
      KeyCode: { KeyS: 49 },
      editor: {
        defineTheme: vi.fn(),
        setTheme: vi.fn(),
        setModelLanguage: vi.fn(),
        create: vi.fn(() => editorInstance),
        createModel: vi.fn((val: string) => makeModel(val)),
        createDiffEditor: vi.fn(),
      },
    },
  };
});

vi.mock('./loadMonaco', () => ({
  loadMonaco: async () => monacoHarness.monacoMock,
}));

function makePlatform(overrides: Partial<NonNullable<Platform['fs']>>): Platform {
  return {
    platform: 'web',
    os: 'linux',
    storage: () => ({
      getItem: async () => null,
      setItem: async () => {},
      removeItem: async () => {},
    }),
    fs: {
      readDirectory: async () => [],
      readFileContent: async () => 'v1',
      writeFileContent: async () => {},
      ...overrides,
    },
  };
}

describe('FileViewer Monaco sync & save guards', () => {
  beforeEach(() => {
    monacoHarness.reset();
    fileViewerStore.setState({
      openFiles: [
        {
          path: '/ws/app.ts',
          content: 'v1',
          language: 'typescript',
          loading: false,
          error: null,
        },
      ],
      activeFilePath: '/ws/app.ts',
      dirtyContents: {},
      revealLine: null,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('preserves user undo back to v1 when Ctrl+S save of v2 settles in flight (P1-2) and blocks overlapping Ctrl+S (P2-3)', async () => {
    let resolveWrite!: () => void;
    const writeFileContent = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveWrite = resolve;
        }),
    );

    render(
      <SettingsContext.Provider value={{ theme: 'dark', setTheme: () => {} }}>
        <PlatformContext.Provider value={makePlatform({ writeFileContent })}>
          <FileViewer />
        </PlatformContext.Provider>
      </SettingsContext.Provider>,
    );

    await waitFor(() => {
      expect(monacoHarness.getCurrentModel()?.getValue()).toBe('v1');
    });

    const model = monacoHarness.getCurrentModel()!;

    // User edits file to "v2"
    act(() => {
      model._setInternalValue('v2');
    });
    expect(fileViewerStore.getState().dirtyContents['/ws/app.ts']).toBe('v2');

    // Trigger rapid double Ctrl+S while save is in flight
    act(() => {
      monacoHarness.triggerSaveShortcut();
      monacoHarness.triggerSaveShortcut();
    });
    // P2-3: second overlapping Ctrl+S must be ignored while first is in flight
    expect(writeFileContent).toHaveBeenCalledTimes(1);
    expect(writeFileContent).toHaveBeenCalledWith('/ws/app.ts', 'v2');

    // While save("v2") is in flight, user presses Ctrl+Z (undo back to "v1"),
    // which matches the pre-save stored content ("v1") and clears dirtyContents!
    act(() => {
      model._setInternalValue('v1');
    });
    expect(fileViewerStore.getState().dirtyContents['/ws/app.ts']).toBeUndefined();

    // Now writeFileContent("v2") settles
    await act(async () => {
      resolveWrite();
      await Promise.resolve();
      await Promise.resolve();
    });

    // P1-2: disk/openFiles content updated to "v2", but live undo value "v1" MUST stay dirty
    // and the Monaco model MUST NOT be overwritten back to "v2"!
    expect(fileViewerStore.getState().openFiles[0]?.content).toBe('v2');
    expect(fileViewerStore.getState().dirtyContents['/ws/app.ts']).toBe('v1');
    expect(model.getValue()).toBe('v1');
    expect(model.setValue).not.toHaveBeenCalled();
  });

  it('uses pushEditOperations + viewState restore instead of setValue on external acp:fs-changed reload (P1-3)', async () => {
    const readFileContent = vi.fn(async () => 'v2-from-disk');

    render(
      <SettingsContext.Provider value={{ theme: 'dark', setTheme: () => {} }}>
        <PlatformContext.Provider value={makePlatform({ readFileContent })}>
          <FileViewer />
        </PlatformContext.Provider>
      </SettingsContext.Provider>,
    );

    await waitFor(() => {
      expect(monacoHarness.getCurrentModel()?.getValue()).toBe('v1');
    });

    const model = monacoHarness.getCurrentModel()!;
    monacoHarness.saveViewStateSpy.mockClear();
    monacoHarness.restoreViewStateSpy.mockClear();

    // Emit host file-watcher change event on the clean active file
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('acp:fs-changed', { detail: { filePath: '/ws/app.ts' } }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(model.getValue()).toBe('v2-from-disk');
    });
    expect(model.setValue).not.toHaveBeenCalled();
    expect(model.pushEditOperations).toHaveBeenCalledTimes(1);
    expect(model.pushStackElement).toHaveBeenCalled();
    expect(monacoHarness.saveViewStateSpy).toHaveBeenCalledTimes(1);
    expect(monacoHarness.restoreViewStateSpy).toHaveBeenCalledWith(monacoHarness.fakeViewState);
    expect(screen.getAllByText('app.ts').length).toBeGreaterThan(0);
  });

  it('waits for async file loading to finish before revealing and positioning on target line', async () => {
    const longContent = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n');
    fileViewerStore.setState({
      openFiles: [
        {
          path: '/ws/SIXCNRegisterInfo.cpp',
          content: '',
          language: 'cpp',
          loading: true,
          error: null,
        },
      ],
      activeFilePath: '/ws/SIXCNRegisterInfo.cpp',
      dirtyContents: {},
      revealLine: 188,
    });

    render(
      <SettingsContext.Provider value={{ theme: 'dark', setTheme: () => {} }}>
        <PlatformContext.Provider value={makePlatform({})}>
          <FileViewer />
        </PlatformContext.Provider>
      </SettingsContext.Provider>,
    );

    // Wait for Monaco to mount while the file is still loading.
    await waitFor(() => {
      expect(monacoHarness.monacoMock.editor.create).toHaveBeenCalled();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // Must NOT consume revealLine prematurely while content is still loading.
    expect(fileViewerStore.getState().revealLine).toBe(188);
    expect(monacoHarness.editorInstance.revealLineInCenter).not.toHaveBeenCalled();

    // Now the async file fetch finishes.
    act(() => {
      fileViewerStore.getState().setFileContent('/ws/SIXCNRegisterInfo.cpp', longContent);
    });

    await waitFor(() => {
      expect(monacoHarness.editorInstance.revealLineInCenter).toHaveBeenCalledWith(188);
    });
    expect(monacoHarness.editorInstance.setPosition).toHaveBeenCalledWith({
      lineNumber: 188,
      column: 1,
    });
    expect(fileViewerStore.getState().revealLine).toBeNull();
  });
});
