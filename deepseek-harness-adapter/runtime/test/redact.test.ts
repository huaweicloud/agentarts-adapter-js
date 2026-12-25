import { describe, expect, it } from 'vitest';

import { redactSensitive } from '../src/redact.js';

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