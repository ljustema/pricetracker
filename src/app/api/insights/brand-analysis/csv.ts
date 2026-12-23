// Quotes alone don't stop a spreadsheet from evaluating a formula.
export function csvCell(value: string | number | null | undefined): string {
  if (value == null) return '';
  if (typeof value === 'number') return String(value);
  const text = value.replace(/[\r\n]+/g, ' ');
  const prefix = /^\s*[=+\-@]/.test(text) ? "'" : '';
  return '"' + prefix + text.replace(/"/g, '""') + '"';
}
