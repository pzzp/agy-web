import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent, screen } from '@testing-library/react';
import React from 'react';
import { Dropdown } from './Dropdown';

const { Trigger, Content, Item, Submenu, SubmenuItem } = Dropdown;

/** A standard dropdown mounted for most tests. */
function renderDropdown(overrides?: { onItem?: () => void; onSub?: () => void }) {
  return render(
    <Dropdown>
      <Trigger>Open</Trigger>
      <Content>
        <Item label="First" onClick={overrides?.onItem} />
        <Item label="Second" />
        <Submenu label="More">
          <SubmenuItem label="Deep" onClick={overrides?.onSub} />
        </Submenu>
      </Content>
    </Dropdown>,
  );
}

describe('Dropdown — open/close', () => {
  it('does not render content when closed', () => {
    renderDropdown();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.queryByText('First')).toBeNull();
  });

  it('toggles content on trigger click', () => {
    renderDropdown();
    fireEvent.click(screen.getByText('Open'));
    expect(screen.getByRole('menu')).toBeDefined();
    expect(screen.getByText('First')).toBeDefined();

    fireEvent.click(screen.getByText('Open'));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('closes on Escape', () => {
    renderDropdown();
    fireEvent.click(screen.getByText('Open'));
    expect(screen.queryByRole('menu')).not.toBeNull();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('closes on outside click', () => {
    renderDropdown();
    fireEvent.click(screen.getByText('Open'));
    expect(screen.queryByRole('menu')).not.toBeNull();

    // Click somewhere outside both trigger and content.
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('does not close on a click inside the content', () => {
    renderDropdown();
    fireEvent.click(screen.getByText('Open'));
    fireEvent.mouseDown(screen.getByRole('menu'));
    expect(screen.queryByRole('menu')).not.toBeNull();
  });
});

describe('Dropdown — Item', () => {
  it('invokes onClick and closes the menu by default', () => {
    const onItem = vi.fn();
    renderDropdown({ onItem });
    fireEvent.click(screen.getByText('Open'));
    fireEvent.click(screen.getByText('First'));
    expect(onItem).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('stays open on click when keepOpen is true', () => {
    const onToggle = vi.fn();
    render(
      <Dropdown>
        <Trigger>Open</Trigger>
        <Content>
          <Item label="Toggle" keepOpen onClick={onToggle} />
        </Content>
      </Dropdown>,
    );
    fireEvent.click(screen.getByText('Open'));
    fireEvent.click(screen.getByText('Toggle'));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeNull();
  });

  it('disabled Item does not fire onClick', () => {
    render(
      <Dropdown>
        <Trigger>Open</Trigger>
        <Content>
          <Item label="Nope" disabled onClick={() => { throw new Error('should not fire'); }} />
        </Content>
      </Dropdown>,
    );
    fireEvent.click(screen.getByText('Open'));
    const item = screen.getByText('Nope').closest('button')!;
    expect(item.disabled).toBe(true);
    fireEvent.click(item);
    // No error thrown → onClick skipped.
    expect(true).toBe(true);
  });
});

describe('Dropdown — Submenu', () => {
  it('expands on hover and SubmenuItem closes the menu after click', () => {
    const onSub = vi.fn();
    renderDropdown({ onSub });
    fireEvent.click(screen.getByText('Open'));

    // Hover the submenu label to expand it.
    fireEvent.mouseEnter(screen.getByText('More'));
    expect(screen.getByText('Deep')).toBeDefined();

    fireEvent.click(screen.getByText('Deep'));
    expect(onSub).toHaveBeenCalledTimes(1);
    // SubmenuItem auto-closes the dropdown.
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('keeps submenu open on immediate mouseEnter + click and toggles closed on a second click', () => {
    renderDropdown();
    fireEvent.click(screen.getByText('Open'));

    const moreBtn = screen.getByText('More').closest('button')!;
    fireEvent.mouseEnter(moreBtn);
    expect(screen.getByText('Deep')).toBeDefined();

    // Immediate click after mouseEnter (desktop hover+click or mobile tap) must NOT double-toggle shut
    fireEvent.click(moreBtn);
    expect(screen.getByText('Deep')).toBeDefined();

    // Subsequent explicit click toggles it closed
    fireEvent.click(moreBtn);
    expect(screen.queryByText('Deep')).toBeNull();
  });

  it('opens and closes cleanly on touch taps without synthetic mouseenter conflict', () => {
    renderDropdown();
    fireEvent.click(screen.getByText('Open'));

    const moreBtn = screen.getByText('More').closest('button')!;
    fireEvent.touchStart(moreBtn);
    fireEvent.mouseEnter(moreBtn);
    fireEvent.click(moreBtn);
    expect(screen.getByText('Deep')).toBeDefined();

    fireEvent.click(moreBtn);
    expect(screen.queryByText('Deep')).toBeNull();
  });
});

describe('Dropdown — compound guard', () => {
  it('throws when a compound child is used outside <Dropdown>', () => {
    // Silence the expected error output for this test.
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => render(<Trigger>Loose</Trigger>)).toThrow(/must be used within <Dropdown>/);
    spy.mockRestore();
  });
});
