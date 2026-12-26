import { StringDecoder } from 'node:string_decoder'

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

const MAX_PENDING_LINE = 16_384

/**
 * Incremental stderr sanitizer. Chunks are decoded across byte boundaries and
 * only complete lines are redacted, so a credential split across chunks cannot
 * leak. An overlong line is dropped as a whole rather than exposing a prefix that
 * might contain the credential's field name.
 */
export class StreamingRedactor {
  private readonly decoder = new StringDecoder('utf8')
  private pending = ''
  private discarding = false
  private ended = false

  push(chunk: Buffer | string): string {
    if (this.ended) return ''
    const decoded = typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    if (this.discarding) {
      // While discarding, never append or rescan a pending buffer: look only for
      // the first newline in this decoded chunk, then resume after it.
      const newline = /[\r\n]/.exec(decoded)
      if (!newline) return ''
      this.discarding = false
      this.pending = decoded.slice(newline.index + 1)
    } else {
      this.pending += decoded
    }
    let output = ''
    for (;;) {
      const match = /[\r\n]/.exec(this.pending)
      if (!match) break
      const line = this.pending.slice(0, match.index + 1)
      this.pending = this.pending.slice(match.index + 1)
      if (this.discarding) {
        this.discarding = false
        continue
      }
      if (line.length > MAX_PENDING_LINE) {
        output += '<redacted: overlong log line>\n'
        continue
      }
      output += redactSensitive(line)
    }
    if (!this.discarding && this.pending.length > MAX_PENDING_LINE) {
      this.pending = ''
      this.discarding = true
      output += '<redacted: overlong log line>\n'
    }
    return output
  }

  /** Flush the final unterminated line once, after the child closes stderr. */
  end(): string {
    if (this.ended) return ''
    this.ended = true
    this.pending += this.decoder.end()
    if (this.discarding) {
      this.pending = ''
      return ''
    }
    const rest = this.pending
    this.pending = ''
    return redactSensitive(rest)
  }
}
