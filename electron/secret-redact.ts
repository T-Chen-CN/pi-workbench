/**
 * 轻量文本密钥脱敏工具：用于 MCP 工具测试与错误输出，避免把常见令牌/私钥明文回传到渲染层或日志。
 */

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g

const INLINE_SECRET_RULES: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  { kind: 'openai-key', pattern: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'anthropic-key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'github-token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { kind: 'github-pat', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { kind: 'aws-key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'google-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'bearer-token', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/gi },
]

export function redactSecrets(text: string): string {
  if (!text) return text
  let out = text.replace(PRIVATE_KEY_BLOCK_RE, '[REDACTED: private-key]')
  for (const rule of INLINE_SECRET_RULES) {
    out = out.replace(rule.pattern, `[REDACTED: ${rule.kind}]`)
  }
  return out
}
