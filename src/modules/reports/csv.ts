/**
 * CSV rendering for report exports: RFC 4180 quoting, CRLF line endings, a UTF-8 byte-order
 * mark (so spreadsheet applications detect the encoding) and formula-injection protection.
 */

export type CsvCell = string | number | boolean | null | undefined;

const UTF8_BOM = '﻿';
/** A cell starting with one of these is interpreted as a formula by spreadsheet applications. */
const FORMULA_TRIGGER = /^[=+\-@\t\r]/;

/** Neutralizes spreadsheet formulas, then quotes per RFC 4180 when the cell needs it. */
export function escapeCsvCell(value: CsvCell): string {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'string' ? value : String(value);
  // Numbers are written as-is; only text can smuggle a formula.
  if (typeof value === 'string' && FORMULA_TRIGGER.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(headers: readonly string[], rows: ReadonlyArray<readonly CsvCell[]>): string {
  const lines = [headers, ...rows].map((row) => row.map(escapeCsvCell).join(','));
  return `${UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

/** Seconds → `H:MM` (e.g. 30600 → "8:30"). */
export function formatDuration(seconds: number): string {
  const totalMinutes = Math.floor(Math.max(0, seconds) / 60);
  return `${Math.floor(totalMinutes / 60)}:${String(totalMinutes % 60).padStart(2, '0')}`;
}
