/**
 * Best-effort redaction for child stderr text.
 *
 * DSH and its plugins can write request details to stderr. Before that text is
 * kept in the bounded tail or forwarded to the adapter's stderr, strip obvious
 * credential-like values. Over-redaction is acceptable: a missed secret is worse
 * than a masked word.
 */
export function redactSensitive(text: string): string {
  return text
    // Authorization carries a token/signature (with spaces and commas): drop it to
    // end of line rather than redacting only the first token.
    .replace(/authorization\s*[:=]\s*[^\r\n]*/gi, 'authorization: <redacted>')
    // Credential-ish fields written as `key=value` or `key: value`. The value runs
    // to the next whitespace/comma/semicolon or JSON close, so quoted values (e.g.
    // `api_key: 'sk-xxx'`) are captured too. JSON double-quoted *keys* are not
    // matched — util.format output uses unquoted keys.
    .replace(
      /\b(api[_-]?key|access[_-]?key|secret[_-]?key|access[_-]?token|security[_-]?token|refresh[_-]?token|access[_-]?code|token|password|credential|secret|signature|x-security-token)\b\s*[:=]\s*[^\s,;\]\}\)]+/gi,
      '$1=<redacted>',
    )
}