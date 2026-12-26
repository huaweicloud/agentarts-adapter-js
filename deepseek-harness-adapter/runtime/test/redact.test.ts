import { describe, expect, it } from 'vitest';

import { redactSensitive, StreamingRedactor } from '../src/redact.js';

describe('redactSensitive', () => {
  it('redacts Authorization headers to end of line', () => {
    expect(redactSensitive('Authorization: Bearer sk-abc123')).toBe('authorization: <redacted>');
    expect(
      redactSensitive('Authorization: SDK-HMAC-SHA256 Access=AK, SignedHeaders=host, Signature=xyz'),
    ).toBe('authorization: <redacted>');
  });

  it('redacts credential key=value pairs', () => {
    expect(redactSensitive('api_key=sk-secret')).toBe('api_key=<redacted>');
    expect(redactSensitive('token: abc.def.ghi')).toBe('token=<redacted>');
    expect(redactSensitive('password=123456')).toBe('password=<redacted>');
    expect(redactSensitive('x-security-token=gQo...')).toBe('x-security-token=<redacted>');
  });

  it('captures quoted values written by util.format', () => {
    expect(redactSensitive("api_key: 'sk-xyz'")).toBe('api_key=<redacted>');
  });

  it('leaves non-sensitive content unchanged', () => {
    const text = 'user logged in [session-1] took 42ms';
    expect(redactSensitive(text)).toBe(text);
  });
});

describe('StreamingRedactor', () => {
  it('redacts credentials whose name and value arrive in different chunks', () => {
    const redactor = new StreamingRedactor();
    const output = [
      redactor.push(Buffer.from('Authoriz')),
      redactor.push(Buffer.from('ation: Bearer split-secret\nnext safe line\n')),
      redactor.end(),
    ].join('');
    expect(output).toContain('authorization: <redacted>');
    expect(output).toContain('next safe line');
    expect(output).not.toContain('split-secret');
  });

  it('preserves multibyte characters split across byte chunks', () => {
    const redactor = new StreamingRedactor();
    const bytes = Buffer.from('hello 界😀\n');
    const output = [...bytes].map(byte => redactor.push(Buffer.from([byte]))).join('') + redactor.end();
    expect(output).toBe('hello 界😀\n');
  });

  it('drops an overlong line rather than leaking a partial credential', () => {
    const redactor = new StreamingRedactor();
    const output = redactor.push('x'.repeat(20_000) + '\nsafe\n') + redactor.end();
    expect(output).toContain('<redacted: overlong log line>');
    expect(output).toContain('safe');
    expect(output).not.toContain('xxx');
  });

  it('redacts a final unterminated line once', () => {
    const redactor = new StreamingRedactor();
    redactor.push('Authorization: Bearer final-secret');
    expect(redactor.end()).toBe('authorization: <redacted>');
    expect(redactor.end()).toBe('');
  });

  it('never accumulates pending text while discarding an overlong line', () => {
    const redactor = new StreamingRedactor();
    const block = 'x'.repeat(16_385);
    const output = Array.from({ length: 17 }, () => redactor.push(block)).join('');
    expect(output.match(/overlong log line/g)).toHaveLength(1);
    expect((redactor as unknown as { pending: string }).pending).toBe('');
    expect(redactor.push('\nsafe\n')).toBe('safe\n');
  });
});