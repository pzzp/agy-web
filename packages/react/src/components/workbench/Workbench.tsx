import React, { useState } from 'react';
import { MenuOutlined } from '@ant-design/icons';
import { useI18n } from '../../i18n';
import { useResizable } from '../../hooks/useResizable';
import { ResizeHandle } from './ResizeHandle';
import styles from './workbench.module.scss';

export interface WorkbenchProps {
  sidebar?: React.ReactNode;
  main?: React.ReactNode;
  className?: string;
  /** Initial sidebar width in pixels (default: 260) */
  sidebarWidth?: number;
  /** Minimum sidebar width (default: 180) */
  minSidebarWidth?: number;
  /** Maximum sidebar width (default: 480) */
  maxSidebarWidth?: number;
  /** Called when sidebar width changes during drag */
  onSidebarWidthChange?: (width: number) => void;
  /** Collapse desktop sidebar to a compact 52px icon rail */
  sidebarCollapsed?: boolean;
}

export function Workbench({
  sidebar,
  main,
  className,
  sidebarWidth = 260,
  minSidebarWidth = 180,
  maxSidebarWidth = 480,
  onSidebarWidthChange,
  sidebarCollapsed = false,
}: WorkbenchProps) {
  const { t } = useI18n();
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);

  const sidebarResize = useResizable({
    initialWidth: sidebarWidth,
    minWidth: minSidebarWidth,
    maxWidth: maxSidebarWidth,
    direction: 'left',
    onChange: onSidebarWidthChange,
  });

  return (
    <div
      className={`${styles.acpWorkbench}${className ? ` ${className}` : ''}`}
      role="application"
      aria-label={t('workbench.ariaLabel')}
    >
      <button
        type="button"
        className={styles.acpWorkbenchMobileMenuBtn}
        onClick={() => setMobileDrawerOpen((v) => !v)}
        aria-label="Toggle sidebar"
        aria-expanded={mobileDrawerOpen}
      >
        <MenuOutlined />
      </button>
      {mobileDrawerOpen && (
        <div
          className={styles.acpWorkbenchMobileBackdrop}
          onClick={() => setMobileDrawerOpen(false)}
          aria-hidden="true"
        />
      )}
      <aside
        className={`${styles.acpWorkbenchSidebar}${
          mobileDrawerOpen ? ` ${styles.acpWorkbenchSidebarMobileOpen}` : ''
        }${sidebarCollapsed ? ` ${styles.acpWorkbenchSidebarCollapsed}` : ''}${
          sidebarResize.isResizing ? ` ${styles.acpWorkbenchSidebarResizing}` : ''
        }`}
        role="complementary"
        style={{ width: sidebarCollapsed ? 52 : sidebarResize.width }}
        onClick={(e) => {
          // Close mobile drawer after picking a session/nav item
          if (mobileDrawerOpen && (e.target as HTMLElement).closest('[role="option"], nav button')) {
            setMobileDrawerOpen(false);
          }
        }}
      >
        {sidebar}
      </aside>
      {!sidebarCollapsed && (
        <div className={styles.acpWorkbenchResizeWrap}>
          <ResizeHandle
            {...sidebarResize.handleProps}
            isResizing={sidebarResize.isResizing}
            aria-label={t('workbench.resizeSidebar')}
            aria-valuenow={sidebarResize.width}
            aria-valuemin={minSidebarWidth}
            aria-valuemax={maxSidebarWidth}
          />
        </div>
      )}
      <main className={styles.acpWorkbenchMain} role="main">
        {main}
      </main>
    </div>
  );
}
