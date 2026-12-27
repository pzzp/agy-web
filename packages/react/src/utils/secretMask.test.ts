import { describe, expect, it } from 'vitest';
import { maskSecrets } from './secretMask';

describe('maskSecrets', () => {
  it('leaves normal text and code untouched', () => {
    const input = 'Please refactor src/components/ChatView.tsx and run pnpm test.';
    const res = maskSecrets(input);
    expect(res.count).toBe(0);
    expect(res.masked).toBe(input);
  });

  it('masks API keys, GitHub tokens, Bearer headers, and password assignments', () => {
    const openaiKey = 'sk-proj-1234567890abcdefghijklmnop';
    const ghToken = 'ghp_1234567890abcdefghij123456';
    const input = `Use ${openaiKey} and ${ghToken} with Authorization: Bearer mySecretJwtTokenValue1234567890`;
    const res = maskSecrets(input);
    expect(res.count).toBe(3);
    expect(res.masked).not.toContain(openaiKey);
    expect(res.masked).not.toContain(ghToken);
    expect(res.masked).not.toContain('mySecretJwtTokenValue1234567890');
    expect(res.masked).toContain('••••••••');
  });

  it('masks PEM private key blocks', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAnFakeKeyMaterial1234567890\n-----END RSA PRIVATE KEY-----';
    const res = maskSecrets(pem);
    expect(res.count).toBe(1);
    expect(res.masked).toContain('redacted');
    expect(res.masked).not.toContain('MIIEowIBAAKCAQEA');
  });
});
