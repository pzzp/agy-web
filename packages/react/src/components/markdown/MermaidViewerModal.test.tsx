import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MermaidViewerModal, parseSvgIntrinsicSize } from './MermaidViewerModal';

const SAMPLE_SVG =
  '<svg id="m1" viewBox="0 0 800 400" style="max-width: 800px;" width="100%"><rect width="800" height="400" /></svg>';

describe('MermaidViewerModal', () => {
  it('parses intrinsic dimensions from viewBox and width/height fallbacks', () => {
    expect(parseSvgIntrinsicSize(SAMPLE_SVG)).toEqual({ width: 800, height: 400 });
    expect(parseSvgIntrinsicSize('<svg width="320px" height="180px"></svg>')).toEqual({
      width: 320,
      height: 180,
    });
    expect(parseSvgIntrinsicSize('<svg></svg>')).toBeNull();
  });

  it('supports zoom in/out, 100% reset, fit reset, drag panning, and Escape close', () => {
    const onClose = vi.fn();
    render(<MermaidViewerModal open svg={SAMPLE_SVG} theme="dark" onClose={onClose} />);

    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeDefined();

    const canvas = screen.getByTestId('mermaid-viewer-canvas');
    // Reset to 100% via keyboard '1'
    fireEvent.keyDown(window, { key: '1' });
    expect(canvas.style.transform).toContain('scale(1)');

    // Zoom in button increases scale
    fireEvent.click(screen.getByRole('button', { name: /Zoom in|放大/ }));
    expect(canvas.style.transform).toContain('scale(1.25)');

    // Zoom out button returns to 100%
    fireEvent.click(screen.getByRole('button', { name: /Zoom out|缩小/ }));
    expect(canvas.style.transform).toContain('scale(1)');

    // Drag panning updates translate3d (use MouseEvent in jsdom where PointerEvent lacks clientX/clientY)
    const stage = canvas.parentElement as HTMLElement;
    fireEvent(
      stage,
      new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100, clientY: 100 }),
    );
    fireEvent(
      stage,
      new MouseEvent('pointermove', { bubbles: true, clientX: 160, clientY: 140 }),
    );
    fireEvent(
      stage,
      new MouseEvent('pointerup', { bubbles: true, clientX: 160, clientY: 140 }),
    );
    expect(canvas.style.transform).toContain('translate3d(60px, 40px, 0)');
    expect(onClose).not.toHaveBeenCalled();

    // Clicking Fit resets pan to (0, 0)
    fireEvent.click(screen.getByRole('button', { name: /Fit to screen|适应窗口/ }));
    expect(canvas.style.transform).toContain('translate3d(0px, 0px, 0)');

    // Wheel zoom scales smoothly
    fireEvent.keyDown(window, { key: '1' });
    fireEvent.wheel(stage, { deltaY: -100, clientX: 0, clientY: 0 });
    expect(canvas.style.transform).toContain('scale(1.15)');

    // Escape closes the modal
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('strips Mermaid max-width clamp so vector SVG scales cleanly', () => {
    render(<MermaidViewerModal open svg={SAMPLE_SVG} theme="light" onClose={() => {}} />);
    const svgEl = screen.getByTestId('mermaid-viewer-canvas').querySelector('svg');
    expect(svgEl).not.toBeNull();
    expect(svgEl?.getAttribute('style') ?? '').not.toContain('max-width');
    expect(svgEl?.getAttribute('width')).toBe('800');
    expect(svgEl?.getAttribute('height')).toBe('400');
  });
});
