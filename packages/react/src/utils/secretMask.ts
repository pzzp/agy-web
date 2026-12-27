/**
 * Masks likely credentials/secrets in rendered user message text without
 * mutating the underlying stored message (so Copy/Edit still access raw text).
 */

export interface SecretMaskResult {
  masked: string;
  count: number;
}

const SECRET_PATTERNS: RegExp[] = [
  // PEM private keys
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{16,}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  // OpenAI / Anthropic / Stripe / xAI style keys
  /\b(?:sk|pk|rk)-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  // GitHub tokens
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  // Google API keys
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  // AWS access keys
  /\bAKIA[0-9A-Z]{16}\b/g,
  // Slack / HuggingFace / npm tokens
  /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g,
  /\bhf_[A-Za-z0-9]{24,}\b/g,
  /\bnpm_[A-Za-z0-9]{24,}\b/g,
  // JWTs (header.payload.sig)
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  // Authorization Bearer tokens
  /(\bBearer\s+)([A-Za-z0-9._~+/=-]{20,})/gi,
  // Key=value / JSON secrets (api_key, token, secret, password)
  /(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret[_-]?key)\s*[:=]\s*["']?)([A-Za-z0-9._~+/=-]{12,})(["']?)/gi,
];

function redactToken(raw: string): string {
  if (raw.startsWith('-----BEGIN')) {
    return '-----BEGIN PRIVATE KEY-----\n•••••••• (redacted)\n-----END PRIVATE KEY-----';
  }
  if (raw.length <= 10) return '••••••••';
  return `${raw.slice(0, 4)}••••••••${raw.slice(-4)}`;
}

export function maskSecrets(text: string): SecretMaskResult {
  if (!text || text.length < 16) return { masked: text, count: 0 };
  let masked = text;
  let count = 0;

  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    masked = masked.replace(pattern, (...args) => {
      const fullMatch = args[0] as string;
      // Patterns with prefix capture group (Bearer / key=value)
      if (typeof args[2] === 'string' && args.length >= 5) {
        const prefix = args[1] as string;
        const secret = args[2] as string;
        const suffix = typeof args[3] === 'string' && args.length >= 6 ? (args[3] as string) : '';
        if (secret.includes('••••')) return fullMatch;
        count += 1;
        return `${prefix}${redactToken(secret)}${suffix}`;
      }
      if (fullMatch.includes('••••')) return fullMatch;
      count += 1;
      return redactToken(fullMatch);
    });
  }

  return { masked, count };
}
