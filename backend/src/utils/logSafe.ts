/**
 * Makes a user-influenced value safe to interpolate into a log line: strips
 * CR/LF and other control characters so a crafted value cannot forge extra
 * log entries (CWE-117), and caps the length.
 */
export function logSafe(value: unknown, maxLength = 200): string {
  const text = value instanceof Error ? value.message : String(value);
  // eslint-disable-next-line no-control-regex
  const cleaned = text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ");
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength)}…` : cleaned;
}
