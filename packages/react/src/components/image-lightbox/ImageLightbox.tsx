import React, { useEffect, useState } from 'react';
import {
  CloseOutlined,
  DownloadOutlined,
  ZoomInOutlined,
  ZoomOutOutlined,
} from '@ant-design/icons';
import { imageLightboxStore } from '../../hooks/useImageLightbox';
import styles from './image-lightbox.module.scss';

export function ImageLightbox() {
  const image = imageLightboxStore((s) => s.image);
  const close = imageLightboxStore((s) => s.close);
  const [zoom, setZoom] = useState(1);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    setZoom(1);
    setNaturalSize(null);
  }, [image?.src]);

  useEffect(() => {
    if (!image) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        setZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)));
      } else if (e.key === '-') {
        e.preventDefault();
        setZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)));
      } else if (e.key === '0') {
        e.preventDefault();
        setZoom(1);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [image, close]);

  if (!image) return null;

  const handleDownload = () => {
    const a = document.createElement('a');
    a.href = image.src;
    a.download = (image.alt && image.alt.replace(/[^a-zA-Z0-9._-]/g, '_')) || 'image.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  let imgStyle: React.CSSProperties | undefined;
  if (zoom !== 1) {
    if (naturalSize && naturalSize.w > 0 && naturalSize.h > 0 && typeof window !== 'undefined') {
      const maxW = window.innerWidth * 0.92;
      const maxH = Math.max(200, window.innerHeight - 96);
      const fitScale = Math.min(1, maxW / naturalSize.w, maxH / naturalSize.h);
      const baseW = naturalSize.w * fitScale;
      imgStyle = {
        width: `${Math.round(baseW * zoom)}px`,
        height: 'auto',
        maxWidth: 'none',
        maxHeight: 'none',
        cursor: zoom > 1 ? 'zoom-out' : 'zoom-in',
      };
    } else {
      imgStyle = {
        width: `${Math.round(zoom * 100)}%`,
        height: 'auto',
        maxWidth: 'none',
        maxHeight: 'none',
        cursor: zoom > 1 ? 'zoom-out' : 'zoom-in',
      };
    }
  }

  return (
    <div
      className={styles.acpImageLightbox}
      role="dialog"
      aria-modal="true"
      aria-label={image.alt || 'Image preview'}
      onClick={close}
    >
      <div className={styles.acpImageLightboxToolbar} onClick={(e) => e.stopPropagation()}>
        <span className={styles.acpImageLightboxCaption} title={image.alt}>
          {image.alt || 'Image'}
        </span>
        <div className={styles.acpImageLightboxActions}>
          <button
            type="button"
            className={styles.acpImageLightboxBtn}
            onClick={() => setZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
            title="Zoom out (-)"
            aria-label="Zoom out"
          >
            <ZoomOutOutlined />
          </button>
          <button
            type="button"
            className={styles.acpImageLightboxZoom}
            onClick={() => setZoom(1)}
            title="Reset zoom (0)"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            className={styles.acpImageLightboxBtn}
            onClick={() => setZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
            title="Zoom in (+)"
            aria-label="Zoom in"
          >
            <ZoomInOutlined />
          </button>
          <button
            type="button"
            className={styles.acpImageLightboxBtn}
            onClick={handleDownload}
            title="Download image"
            aria-label="Download image"
          >
            <DownloadOutlined />
          </button>
          <button
            type="button"
            className={styles.acpImageLightboxBtn}
            onClick={close}
            title="Close (Esc)"
            aria-label="Close"
          >
            <CloseOutlined />
          </button>
        </div>
      </div>
      <div className={styles.acpImageLightboxStage} onClick={close}>
        <img
          src={image.src}
          alt={image.alt || 'preview'}
          className={styles.acpImageLightboxImg}
          style={imgStyle}
          onLoad={(e) => {
            const img = e.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
            }
          }}
          onClick={(e) => {
            e.stopPropagation();
            setZoom((z) => (z === 1 ? 2 : 1));
          }}
        />
      </div>
    </div>
  );
}
