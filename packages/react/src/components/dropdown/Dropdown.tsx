import React, {
  createContext,
  useContext,
  useState,
  useCallback,
  useRef,
  useEffect,
  useLayoutEffect,
  cloneElement,
  isValidElement,
} from 'react';
import { createPortal } from 'react-dom';
import styles from './dropdown.module.scss';

// =============================================================================
// Context
// =============================================================================

interface DropdownContextValue {
  open: boolean;
  toggle: () => void;
  close: () => void;
  triggerRef: React.RefObject<HTMLElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
  placement: DropdownPlacement;
}

const DropdownContext = createContext<DropdownContextValue | null>(null);

function useDropdownContext(): DropdownContextValue {
  const ctx = useContext(DropdownContext);
  if (!ctx) {
    throw new Error('Dropdown compound components must be used within <Dropdown>');
  }
  return ctx;
}

// =============================================================================
// Types
// =============================================================================

type DropdownPlacement = 'top-start' | 'top-end' | 'bottom-start' | 'bottom-end';

// =============================================================================
// Dropdown (root)
// =============================================================================

export interface DropdownProps {
  children: React.ReactNode;
  placement?: DropdownPlacement;
  className?: string;
}

function DropdownRoot({ children, placement = 'bottom-start', className }: DropdownProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  const close = useCallback(() => setOpen(false), []);
  const toggle = useCallback(() => setOpen((v) => !v), []);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const handleClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        contentRef.current && !contentRef.current.contains(target) &&
        triggerRef.current && !triggerRef.current.contains(target)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [open]);

  // Close on Escape or workbench view switch
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const handleViewChange = () => setOpen(false);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('acp:view-change', handleViewChange);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('acp:view-change', handleViewChange);
    };
  }, [open]);

  const ctx: DropdownContextValue = {
    open,
    toggle,
    close,
    triggerRef,
    contentRef,
    placement,
  };

  return (
    <DropdownContext.Provider value={ctx}>
      <div
        className={`${styles.acpDropdown}${className ? ` ${className}` : ''}`}
        data-acp-dropdown-open={open || undefined}
      >
        {children}
      </div>
    </DropdownContext.Provider>
  );
}

// =============================================================================
// Trigger
// =============================================================================

export interface DropdownTriggerProps {
  children: React.ReactNode;
  /** When true, clones child element and attaches ref/onClick directly (no wrapper button). */
  asChild?: boolean;
  className?: string;
}

function Trigger({ children, asChild = false, className }: DropdownTriggerProps) {
  const { open, toggle, triggerRef } = useDropdownContext();

  if (asChild && isValidElement(children)) {
    const child = children as React.ReactElement<{
      ref?: React.Ref<HTMLElement>;
      onClick?: (e: React.MouseEvent<HTMLElement>) => void;
      className?: string;
    }>;
    return cloneElement(child, {
      ref: triggerRef,
      onClick: (e: React.MouseEvent<HTMLElement>) => {
        child.props.onClick?.(e);
        toggle();
      },
      className: `${child.props.className ?? ''}${open ? ` ${styles.acpDropdownTriggerActive}` : ''}`.trim(),
    });
  }

  return (
    <button
      ref={triggerRef as React.RefObject<HTMLButtonElement>}
      type="button"
      className={`${styles.acpDropdownTrigger}${open ? ` ${styles.acpDropdownTriggerActive}` : ''}${className ? ` ${className}` : ''}`}
      onClick={toggle}
    >
      {children}
    </button>
  );
}

// =============================================================================
// Content (floating panel)
// =============================================================================

export interface DropdownContentProps {
  children: React.ReactNode;
  className?: string;
  /** Panel width in pixels. Default: 220 */
  width?: number;
}

function Content({ children, className, width = 220 }: DropdownContentProps) {
  const { open, close, triggerRef, contentRef, placement } = useDropdownContext();
  const [coords, setCoords] = useState<{ top?: number; bottom?: number; left: number; transformOrigin: string } | null>(null);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === 'undefined') return;
    const rect = trigger.getBoundingClientRect();
    const gap = 6;
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const contentHeight = contentRef.current?.offsetHeight || 220;

    const wantsTop = placement.startsWith('top');
    const wantsEnd = placement.endsWith('end');

    let left = wantsEnd ? rect.right - width : rect.left;
    left = Math.max(8, Math.min(left, vw - width - 8));

    const spaceBelow = vh - rect.bottom - gap;
    const spaceAbove = rect.top - gap;
    const placeTop = wantsTop
      ? spaceAbove >= contentHeight || spaceAbove >= spaceBelow
      : spaceBelow < contentHeight && spaceAbove > spaceBelow;

    if (placeTop) {
      setCoords({
        bottom: Math.max(8, vh - rect.top + gap),
        left,
        transformOrigin: wantsEnd ? 'bottom right' : 'bottom left',
      });
    } else {
      setCoords({
        top: Math.min(vh - 48, rect.bottom + gap),
        left,
        transformOrigin: wantsEnd ? 'top right' : 'top left',
      });
    }
  }, [placement, triggerRef, contentRef, width]);

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    updatePosition();
    // Re-measure once after first paint when contentHeight is known
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(updatePosition) : 0;
    const handleScroll = (e: Event) => {
      if (contentRef.current && e.target instanceof Node && contentRef.current.contains(e.target)) {
        return;
      }
      const trigger = triggerRef.current;
      if (trigger) {
        const rect = trigger.getBoundingClientRect();
        if (rect.bottom < 0 || rect.top > window.innerHeight) {
          close();
          return;
        }
      }
      updatePosition();
    };
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [open, updatePosition, close, contentRef, triggerRef]);

  if (!open) return null;

  const panel = (
    <div
      ref={contentRef}
      className={`${styles.acpDropdownContent}${className ? ` ${className}` : ''}`}
      style={{
        width,
        ...(coords
          ? {
              position: 'fixed',
              left: coords.left,
              top: coords.top,
              bottom: coords.bottom,
              right: 'auto',
              transformOrigin: coords.transformOrigin,
            }
          : {}),
      }}
      role="menu"
    >
      {children}
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(panel, document.body);
  }
  return panel;
}

// =============================================================================
// Section (grouped items with optional label)
// =============================================================================

export interface DropdownSectionProps {
  children: React.ReactNode;
  label?: string;
}

function Section({ children, label }: DropdownSectionProps) {
  return (
    <div className={styles.acpDropdownSection} role="group" aria-label={label}>
      {label && (
        <div className={styles.acpDropdownSectionLabel}>{label}</div>
      )}
      {children}
    </div>
  );
}

// =============================================================================
// Item (clickable row with icon / label / value / slot)
// =============================================================================

export interface DropdownItemProps {
  /** Icon element rendered on the left */
  icon?: React.ReactNode;
  /** Primary label text */
  label: React.ReactNode;
  /** Secondary value text rendered on the right (before children/chevron) */
  value?: React.ReactNode;
  disabled?: boolean;
  onClick?: () => void;
  /** Keep the dropdown open after clicking (e.g. toggle switches, multi-step confirmation) */
  keepOpen?: boolean;
  /** Extra slot on the right edge (e.g. toggle switch, badge) */
  children?: React.ReactNode;
  className?: string;
  /** ARIA role override. Default: "menuitem" */
  role?: string;
  /** For switch-like items */
  'aria-checked'?: boolean;
}

function Item({
  icon,
  label,
  value,
  disabled,
  onClick,
  keepOpen = false,
  children,
  className,
  role = 'menuitem',
  'aria-checked': ariaChecked,
}: DropdownItemProps) {
  const { close } = useDropdownContext();

  const handleClick = () => {
    if (disabled) return;
    onClick?.();
    if (!keepOpen) close();
  };

  return (
    <button
      type="button"
      className={`${styles.acpDropdownItem}${disabled ? ` ${styles.acpDropdownItemDisabled}` : ''}${className ? ` ${className}` : ''}`}
      onClick={handleClick}
      disabled={disabled}
      role={role}
      aria-checked={ariaChecked}
    >
      {icon && <span className={styles.acpDropdownItemIcon}>{icon}</span>}
      <span className={styles.acpDropdownItemLabel}>{label}</span>
      {value && <span className={styles.acpDropdownItemValue}>{value}</span>}
      {children}
    </button>
  );
}

// =============================================================================
// Submenu (hover-expandable group with nested items)
// =============================================================================

export interface DropdownSubmenuProps {
  icon?: React.ReactNode;
  label: React.ReactNode;
  value?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

function Submenu({ icon, label, value, children, className }: DropdownSubmenuProps) {
  const [expanded, setExpanded] = useState(false);
  const [submenuSide, setSubmenuSide] = useState<'right' | 'left' | 'inline'>('right');
  const groupRef = useRef<HTMLDivElement>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const expandedRef = useRef(false);
  const lastTouchAtRef = useRef(0);
  const hoverOpenedAtRef = useRef(0);

  const setExpandedSync = useCallback((next: boolean) => {
    expandedRef.current = next;
    setExpanded(next);
  }, []);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    };
  }, []);

  useLayoutEffect(() => {
    if (!expanded || !groupRef.current || typeof window === 'undefined') return;
    const rect = groupRef.current.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const submenuWidth = 140;
    if (rect.right + submenuWidth + 12 <= vw) {
      setSubmenuSide('right');
    } else if (rect.left - submenuWidth - 12 >= 0) {
      setSubmenuSide('left');
    } else {
      setSubmenuSide('inline');
    }
  }, [expanded]);

  const handleTouchStart = useCallback(() => {
    lastTouchAtRef.current = Date.now();
  }, []);

  const handleEnter = useCallback(() => {
    if (Date.now() - lastTouchAtRef.current < 700) return;
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    if (!expandedRef.current) {
      hoverOpenedAtRef.current = Date.now();
      setExpandedSync(true);
    }
  }, [setExpandedSync]);

  const handleLeave = useCallback(() => {
    if (Date.now() - lastTouchAtRef.current < 700) return;
    timeoutRef.current = setTimeout(() => {
      hoverOpenedAtRef.current = 0;
      setExpandedSync(false);
    }, 200);
  }, [setExpandedSync]);

  const handleSubEnter = useCallback(() => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
  }, []);

  const handleTriggerClick = useCallback(() => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    // If hover just opened this submenu (or mobile dispatched synthetic mouseenter
    // right before click), keep it open instead of immediately double-toggling shut.
    if (expandedRef.current && Date.now() - hoverOpenedAtRef.current < 400) {
      hoverOpenedAtRef.current = 0;
      return;
    }
    hoverOpenedAtRef.current = 0;
    setExpandedSync(!expandedRef.current);
  }, [setExpandedSync]);

  const submenuSideClass =
    submenuSide === 'left'
      ? ` ${styles.acpDropdownSubmenuLeft}`
      : submenuSide === 'inline'
        ? ` ${styles.acpDropdownSubmenuInline}`
        : '';

  return (
    <div
      ref={groupRef}
      className={`${styles.acpDropdownSubmenuGroup}${expanded ? ` ${styles.acpDropdownSubmenuGroupExpanded}` : ''}${className ? ` ${className}` : ''}`}
      onTouchStart={handleTouchStart}
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
    >
      <button
        type="button"
        className={styles.acpDropdownItem}
        role="menuitem"
        aria-haspopup="true"
        aria-expanded={expanded}
        onClick={handleTriggerClick}
      >
        {icon && <span className={styles.acpDropdownItemIcon}>{icon}</span>}
        <span className={styles.acpDropdownItemLabel}>{label}</span>
        {value && <span className={styles.acpDropdownItemValue}>{value}</span>}
        <span className={`${styles.acpDropdownChevron}${expanded ? ` ${styles.acpDropdownChevronExpanded}` : ''}`}>
          ›
        </span>
      </button>

      {expanded && (
        <div
          className={`${styles.acpDropdownSubmenu}${submenuSideClass}`}
          onMouseEnter={handleSubEnter}
          role="menu"
        >
          {children}
        </div>
      )}
    </div>
  );
}

// =============================================================================
// SubmenuItem — simplified item for use inside Submenu
// =============================================================================

export interface DropdownSubmenuItemProps {
  label: React.ReactNode;
  active?: boolean;
  onClick?: () => void;
  className?: string;
}

function SubmenuItem({ label, active, onClick, className }: DropdownSubmenuItemProps) {
  const { close } = useDropdownContext();

  const handleClick = () => {
    onClick?.();
    close();
  };

  return (
    <button
      type="button"
      className={`${styles.acpDropdownSubmenuItem}${active ? ` ${styles.acpDropdownSubmenuItemActive}` : ''}${className ? ` ${className}` : ''}`}
      onClick={handleClick}
      role="menuitem"
    >
      <span>{label}</span>
      {active && <span className={styles.acpDropdownSubmenuCheck}>✓</span>}
    </button>
  );
}

// =============================================================================
// Compose compound component
// =============================================================================

export const Dropdown = Object.assign(DropdownRoot, {
  Trigger,
  Content,
  Section,
  Item,
  Submenu,
  SubmenuItem,
});
