/**
 * CLI stdout/stderr formatting helpers (`src/cli/output.ts`).
 */

import { redactText } from '../domain/projectKey.js';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export const defaultCliIo: CliIo = {
  stdout: (text) => process.stdout.write(text.endsWith('\n') ? text : `${text}\n`),
  stderr: (text) => process.stderr.write(text.endsWith('\n') ? text : `${text}\n`),
};

export function emitOutput(
  io: CliIo,
  jsonMode: boolean,
  data: unknown,
  renderHuman?: () => string,
): void {
  if (jsonMode || !renderHuman) {
    io.stdout(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  io.stdout(renderHuman());
}

export function formatTable(headers: string[], rows: string[][]): string {
  if (rows.length === 0) return '(none)';
  const widths = headers.map((h, col) =>
    Math.min(
      56,
      Math.max(h.length, ...rows.map((r) => (r[col] ?? '').length)),
    ),
  );
  const pad = (val: string, w: number) =>
    val.length > w ? `${val.slice(0, Math.max(1, w - 1))}…` : val.padEnd(w, ' ');

  const headerLine = headers.map((h, i) => pad(h, widths[i]!)).join('  ');
  const ruleLine = widths.map((w) => '─'.repeat(w)).join('  ');
  const bodyLines = rows.map((r) =>
    headers.map((_, i) => pad(redactText(r[i] ?? ''), widths[i]!)).join('  '),
  );
  return [headerLine, ruleLine, ...bodyLines].join('\n');
}
