import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CsvTableView, parseDelimitedText } from './CsvTableView';

describe('parseDelimitedText', () => {
  it('parses RFC-4180 CSV with BOM, quoted commas, escaped quotes, newlines, and uneven rows', () => {
    const raw =
      '\uFEFF"Name","Notes","Score"\r\n' +
      '"Alice, A.","Said ""hi""\nline2",98.5\r\n' +
      'Bob,plain\r\n';
    const parsed = parseDelimitedText(raw, ',');
    expect(parsed.columnCount).toBe(3);
    expect(parsed.headers).toEqual(['Name', 'Notes', 'Score']);
    expect(parsed.rows).toEqual([
      ['Alice, A.', 'Said "hi"\nline2', '98.5'],
      ['Bob', 'plain', ''],
    ]);
  });

  it('parses TSV files using tab delimiter', () => {
    const parsed = parseDelimitedText('op\tbase\tnew\nmatmul\t100\t90\n', '\t');
    expect(parsed.headers).toEqual(['op', 'base', 'new']);
    expect(parsed.rows).toEqual([['matmul', '100', '90']]);
  });
});

describe('CsvTableView', () => {
  it('renders headers, row numbers, cells, and row/column counts', () => {
    render(
      <CsvTableView
        content={'op,cycles,delta\nfused_qknorm,1200,-5%\nmatmul,840,-2%\n'}
        isZh={true}
      />,
    );

    expect(screen.getByText('CSV')).toBeDefined();
    expect(screen.getByText('2 行 × 3 列')).toBeDefined();
    expect(screen.getByText('op')).toBeDefined();
    expect(screen.getByText('fused_qknorm')).toBeDefined();
    expect(screen.getByText('-5%')).toBeDefined();
  });

  it('caps initial rendering at 2000 rows and expands all rows on click', () => {
    const lines = ['id,val'];
    for (let i = 1; i <= 2005; i++) {
      lines.push(`row-${i},${i * 10}`);
    }
    render(<CsvTableView content={lines.join('\n')} isZh={true} />);

    expect(screen.getByText('row-2000')).toBeDefined();
    expect(screen.queryByText('row-2005')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /显示全部/ }));
    expect(screen.getByText('row-2005')).toBeDefined();
  });

  it('shows empty state for blank CSV content', () => {
    render(<CsvTableView content="" isZh={true} />);
    expect(screen.getByText('空表格文件')).toBeDefined();
  });
});
