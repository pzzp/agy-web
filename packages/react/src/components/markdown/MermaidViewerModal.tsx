import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CloseOutlined,
  CompressOutlined,
  DownloadOutlined,
  ZoomInOutlined,
  ZoomOutOutlined,
} from '@ant-design/icons';
import { useI18n } from '../../i18n';
import styles from './mermaid-viewer-modal.module.scss';

export interface MermaidViewerModalProps {
  open: boolean;
  svg: string;
  theme: 'light' | 'dark';
  onClose: () => void;
}

const MIN_SCALE = 0.2;
const MAX_SCALE = 6;
const ZOOM_STEP = 1.25;

function clampScale(s: number): number {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, s));
}

/**
 * Parse intrinsic dimensions from a Mermaid SVG string (`viewBox` preferred,
 * falling back to explicit `width`/`height` attributes).
 */
export function parseSvgIntrinsicSize(svg: string): { width: number; height: number } | null {
  const vbMatch = /viewBox\s*=\s*["']\s*([+-]?[\d.]+)[,\s]+([+-]?[\d.]+)[,\s]+([+-]?[\d.]+)[,\s]+([+-]?[\d.]+)\s*["']/i.exec(
    svg,
  );
  if (vbMatch) {
    const w = Number(vbMatch[3]);
    const h = Number(vbMatch[4]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return { width: w, height: h };
    }
  }
  const openTag = /<svg\b[^>]*>/i.exec(svg)?.[0];
  if (!openTag) return null;
  const wMatch = /\bwidth\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i.exec(openTag);
  const hMatch = /\bheight\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i.exec(openTag);
  if (wMatch && hMatch) {
    const w = Number(wMatch[1]);
    const h = Number(hMatch[1]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return { width: w, height: h };
    }
  }
  return null;
}

/**
 * Normalize Mermaid's root `<svg>` tag for unconstrained vector zooming in the
 * modal (drops `max-width` inline clamps and locks explicit intrinsic px size
 * when `viewBox` is known so CSS transforms scale crisply without clipping).
 */
function prepareSvgForModal(svg: string, size: { width: number; height: number } | null): string {
  return svg.replace(/<svg\b([^>]*)>/i, (_full, rawAttrs: string) => {
    let attrs = rawAttrs
      .replace(/\sstyle\s*=\s*"([^"]*)"/i, (_m, styleVal: string) => {
        const cleaned = styleVal.replace(/max-width\s*:[^;]+;?/gi, '').trim();
        return cleaned ? ` style="${cleaned}"` : '';
      })
      .replace(/\sstyle\s*=\s*'([^']*)'/i, (_m, styleVal: string) => {
        const cleaned = styleVal.replace(/max-width\s*:[^;]+;?/gi, '').trim();
        return cleaned ? ` style='${cleaned}'` : '';
      });
    if (size) {
      attrs = attrs
        .replace(/\swidth\s*=\s*["'][^"']*["']/i, '')
        .replace(/\sheight\s*=\s*["'][^"']*["']/i, '');
      attrs += ` width="${Math.round(size.width)}" height="${Math.round(size.height)}"`;
    }
    return `<svg${attrs}>`;
  });
}

export function MermaidViewerModal({ open, svg, theme, onClose }: MermaidViewerModalProps) {
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const stageRef = useRef<HTMLDivElement>(null);

  const intrinsicSize = useMemo(() => parseSvgIntrinsicSize(svg), [svg]);
  const modalSvg = useMemo(() => prepareSvgForModal(svg, intrinsicSize), [svg, intrinsicSize]);

  const [transform, setTransform] = useState<{ scale: number; x: number; y: number }>({
    scale: 1,
    x: 0,
    y: 0,
  });
  const [dragging, setDragging] = useState(false);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);

  const computeFitScale = useCallback((): number => {
    const stage = stageRef.current;
    const stageW = stage?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 1000);
    const stageH = stage?.clientHeight || (typeof window !== 'undefined' ? window.innerHeight - 56 : 700);
    if (!intrinsicSize || stageW <= 0 || stageH <= 0) return 1;
    const padX = 64;
    const padY = 64;
    const availW = Math.max(120, stageW - padX);
    const availH = Math.max(120, stageH - padY);
    const fit = Math.min(availW / intrinsicSize.width, availH / intrinsicSize.height);
    // Upscale small diagrams cleanly so labels are legible, capped at 2.2x on open.
    return clampScale(Math.min(2.2, Math.max(0.35, +fit.toFixed(3))));
  }, [intrinsicSize]);

  const resetToFit = useCallback(() => {
    setTransform({ scale: computeFitScale(), x: 0, y: 0 });
  }, [computeFitScale]);

  const resetToActualSize = useCallback(() => {
    setTransform({ scale: 1, x: 0, y: 0 });
  }, []);

  const zoomByFactor = useCallback((factor: number) => {
    setTransform((prev) => ({
      ...prev,
      scale: clampScale(+(prev.scale * factor).toFixed(3)),
    }));
  }, []);

  // Initialize to a clean fit-to-viewport view whenever opened or SVG updates.
  useEffect(() => {
    if (!open) return;
    resetToFit();
  }, [open, svg, resetToFit]);

  // Keyboard shortcuts while open.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        zoomByFactor(ZOOM_STEP);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        zoomByFactor(1 / ZOOM_STEP);
      } else if (e.key === '0') {
        e.preventDefault();
        resetToFit();
      } else if (e.key === '1') {
        e.preventDefault();
        resetToActualSize();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose, zoomByFactor, resetToFit, resetToActualSize]);

  // Cursor-centered wheel zoom (registered non-passive so wheel does not scroll underlying page).
  useEffect(() => {
    if (!open) return;
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = stage.getBoundingClientRect();
      const cx = e.clientX - rect.left - rect.width / 2;
      const cy = e.clientY - rect.top - rect.height / 2;
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      setTransform((prev) => {
        const nextScale = clampScale(+(prev.scale * factor).toFixed(3));
        if (nextScale === prev.scale) return prev;
        const ratio = nextScale / prev.scale;
        return {
          scale: nextScale,
          x: cx - (cx - prev.x) * ratio,
          y: cy - (cy - prev.y) * ratio,
        };
      });
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [open]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      dragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        originX: transform.x,
        originY: transform.y,
        moved: false,
      };
      setDragging(true);
    },
    [transform.x, transform.y],
  );

  const handlePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) {
      drag.moved = true;
    }
    setTransform((prev) => ({
      ...prev,
      x: drag.originX + dx,
      y: drag.originY + dy,
    }));
  }, []);

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      e.currentTarget.releasePointerCapture?.(e.pointerId);
      const wasClick = !drag.moved;
      dragRef.current = null;
      setDragging(false);
      // Clicking bare backdrop outside the diagram closes the viewer.
      if (wasClick && e.target === stageRef.current) {
        onClose();
      }
    },
    [onClose],
  );

  const handleDoubleClick = useCallback(() => {
    const fit = computeFitScale();
    setTransform((prev) => {
      const nearFit = Math.abs(prev.scale - fit) < 0.08 && Math.abs(prev.x) < 10 && Math.abs(prev.y) < 10;
      return nearFit
        ? { scale: clampScale(Math.max(2, +(fit * 1.8).toFixed(2))), x: 0, y: 0 }
        : { scale: fit, x: 0, y: 0 };
    });
  }, [computeFitScale]);

  const handleDownloadSvg = useCallback(() => {
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `mermaid-diagram-${Date.now()}.svg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [svg]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className={`${styles.acpMermaidViewer}${theme === 'light' ? ` ${styles.acpMermaidViewerLight}` : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={isZh ? 'Mermaid 图表查看器' : 'Mermaid diagram viewer'}
    >
      <div className={styles.acpMermaidViewerToolbar}>
        <div className={styles.acpMermaidViewerTitleGroup}>
          <span className={styles.acpMermaidViewerTitle}>Mermaid</span>
          <span className={styles.acpMermaidViewerHint}>
            {isZh
              ? '滚轮缩放 · 拖拽平移 · 双击切换缩放 · Esc 关闭'
              : 'Wheel to zoom · Drag to pan · Double-click to toggle · Esc to close'}
          </span>
        </div>
        <div className={styles.acpMermaidViewerActions}>
          <button
            type="button"
            className={styles.acpMermaidViewerBtn}
            onClick={() => zoomByFactor(1 / ZOOM_STEP)}
            title={isZh ? '缩小 (-)' : 'Zoom out (-)'}
            aria-label={isZh ? '缩小' : 'Zoom out'}
          >
            <ZoomOutOutlined />
          </button>
          <button
            type="button"
            className={styles.acpMermaidViewerZoomReadout}
            onClick={resetToActualSize}
            title={isZh ? '恢复 100% 原始大小 (1)' : 'Reset to 100% (1)'}
          >
            {Math.round(transform.scale * 100)}%
          </button>
          <button
            type="button"
            className={styles.acpMermaidViewerBtn}
            onClick={() => zoomByFactor(ZOOM_STEP)}
            title={isZh ? '放大 (+)' : 'Zoom in (+)'}
            aria-label={isZh ? '放大' : 'Zoom in'}
          >
            <ZoomInOutlined />
          </button>
          <button
            type="button"
            className={styles.acpMermaidViewerTextBtn}
            onClick={resetToFit}
            title={isZh ? '适应窗口 (0)' : 'Fit to screen (0)'}
            aria-label={isZh ? '适应窗口' : 'Fit to screen'}
          >
            <CompressOutlined />
            <span>{isZh ? '适应' : 'Fit'}</span>
          </button>
          <button
            type="button"
            className={styles.acpMermaidViewerBtn}
            onClick={handleDownloadSvg}
            title={isZh ? '导出 SVG' : 'Download SVG'}
            aria-label={isZh ? '导出 SVG' : 'Download SVG'}
          >
            <DownloadOutlined />
          </button>
          <button
            type="button"
            className={styles.acpMermaidViewerBtn}
            onClick={onClose}
            title={isZh ? '关闭 (Esc)' : 'Close (Esc)'}
            aria-label={isZh ? '关闭' : 'Close'}
          >
            <CloseOutlined />
          </button>
        </div>
      </div>

      <div
        ref={stageRef}
        className={`${styles.acpMermaidViewerStage}${dragging ? ` ${styles.acpMermaidViewerStageDragging}` : ''}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onDoubleClick={handleDoubleClick}
      >
        <div
          className={styles.acpMermaidViewerCanvas}
          data-testid="mermaid-viewer-canvas"
          style={{
            transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
          }}
          dangerouslySetInnerHTML={{ __html: modalSvg }}
        />
      </div>
    </div>,
    document.body,
  );
}
