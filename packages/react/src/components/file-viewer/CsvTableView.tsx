import React, { useMemo, useState } from 'react';
import { StickyScrollTable } from '../markdown/StickyScrollTable';
import styles from './file-viewer.module.scss';

export interface ParsedDelimitedTable {
  headers: string[];
  rows: string[][];
  columnCount: number;
}

/**
 * RFC-4180 compliant CSV/TSV parser supporting quoted fields, escaped quotes
 * (`""`), embedded newlines, CRLF/LF endings, and optional UTF-8 BOM.
 */
export function parseDelimitedText(
  raw: string,
  delimiter: ',' | '\t' = ',',
): ParsedDelimitedTable {
  const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  if (!text) {
    return { headers: [], rows: [], columnCount: 0 };
  }

  const allRows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      row.push(field);
      field = '';
      allRows.push(row);
      row = [];
      if (text[i + 1] === '\n') i++;
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      allRows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    allRows.push(row);
  }

  // Drop trailing empty lines produced by trailing newline(s) at EOF.
  while (
    allRows.length > 0 &&
    allRows[allRows.length - 1].length === 1 &&
    allRows[allRows.length - 1][0] === ''
  ) {
    allRows.pop();
  }

  if (allRows.length === 0) {
    return { headers: [], rows: [], columnCount: 0 };
  }

  let columnCount = 0;
  for (const r of allRows) {
    if (r.length > columnCount) columnCount = r.length;
  }

  const pad = (r: string[]): string[] => {
    if (r.length === columnCount) return r;
    const out = r.slice();
    while (out.length < columnCount) out.push('');
    return out;
  };

  const headers = pad(allRows[0]);
  const rows = allRows.slice(1).map(pad);
  return { headers, rows, columnCount };
}

const INITIAL_ROW_LIMIT = 2000;

export interface CsvTableViewProps {
  content: string;
  delimiter?: ',' | '\t';
  isZh?: boolean;
}

export const CsvTableView = React.memo(function CsvTableView({
  content,
  delimiter = ',',
  isZh = false,
}: CsvTableViewProps) {
  const [showAllRows, setShowAllRows] = useState(false);

  const parsed = useMemo(
    () => parseDelimitedText(content, delimiter),
    [content, delimiter],
  );

  if (parsed.columnCount === 0) {
    return (
      <div className={styles.acpFileViewerCsvEmpty}>
        {isZh ? '空表格文件' : 'Empty table file'}
      </div>
    );
  }

  const truncated = !showAllRows && parsed.rows.length > INITIAL_ROW_LIMIT;
  const visibleRows = truncated ? parsed.rows.slice(0, INITIAL_ROW_LIMIT) : parsed.rows;
  const formatLabel = delimiter === '\t' ? 'TSV' : 'CSV';

  return (
    <div className={styles.acpFileViewerCsv}>
      <div className={styles.acpFileViewerCsvMeta}>
        <span className={styles.acpFileViewerCsvBadge}>{formatLabel}</span>
        <span>
          {isZh
            ? `${parsed.rows.length.toLocaleString()} 行 × ${parsed.columnCount.toLocaleString()} 列`
            : `${parsed.rows.length.toLocaleString()} rows × ${parsed.columnCount.toLocaleString()} cols`}
        </span>
        {truncated && (
          <button
            type="button"
            className={styles.acpFileViewerModeBtn}
            onClick={() => setShowAllRows(true)}
          >
            {isZh
              ? `仅显示前 ${INITIAL_ROW_LIMIT.toLocaleString()} 行 · 显示全部`
              : `Showing first ${INITIAL_ROW_LIMIT.toLocaleString()} rows · Show all`}
          </button>
        )}
      </div>
      <StickyScrollTable
        className={styles.acpFileViewerCsvTableWrap}
        tableClassName={styles.acpFileViewerCsvTable}
      >
        <thead>
          <tr>
            <th className={styles.acpFileViewerCsvRowNum}>#</th>
            {parsed.headers.map((col, colIdx) => (
              <th key={colIdx}>{col || `Col ${colIdx + 1}`}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visibleRows.map((cells, rowIdx) => (
            <tr key={rowIdx}>
              <td className={styles.acpFileViewerCsvRowNum}>{rowIdx + 1}</td>
              {cells.map((cell, colIdx) => (
                <td key={colIdx}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </StickyScrollTable>
    </div>
  );
});
