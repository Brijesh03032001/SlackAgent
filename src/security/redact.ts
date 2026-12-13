/**
 * Secret redaction. Used for logs, traces and — importantly — before anything is
 * written to long-term memory, so credentials pasted into Slack never get "remembered".
 */
const SECRET_PATTERNS: RegExp[] = [
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\bxapp-[A-Za-z0-9-]{10,}/g, // Slack app tokens
  /\b(?:sk|ak|rk|pk)-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}/g, // OpenAI/Anthropic/Stripe-style keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bsecret_[A-Za-z0-9]{20,}/g, // Notion
  /\bntn_[A-Za-z0-9]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWTs
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(password|passwd|pwd|api[_-]?key|secret|token)\s*[:=]\s*\S{6,}/gi,
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string) => {
      if (typeof prefix === 'string' && /^Bearer\s+$/i.test(prefix)) return `${prefix}[REDACTED]`;
      const keyMatch = /^(password|passwd|pwd|api[_-]?key|secret|token)\s*[:=]/i.exec(match);
      if (keyMatch) return `${keyMatch[0]}[REDACTED]`;
      return '[REDACTED]';
    });
  }
  return out;
}

export function containsSecret(text: string): boolean {
  return redactSecrets(text) !== text;
}
