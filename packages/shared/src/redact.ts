/**
 * Secret redaction applied to anything that is persisted as logs, events, messages or
 * agent-visible context. Conservative: false positives are acceptable, leaks are not.
 */
const PATTERNS: [RegExp, string][] = [
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/g, "[REDACTED:anthropic_key]"],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, "[REDACTED:openai_key]"],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/g, "[REDACTED:github_token]"],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}/g, "[REDACTED:github_token]"],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, "[REDACTED:google_key]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED:slack_token]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED:aws_key]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED:private_key]"],
  [/\b(Bearer)\s+[A-Za-z0-9._\-~+/]{20,}=*/gi, "$1 [REDACTED]"],
  [/((?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\s*["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, "$1[REDACTED]"],
  [/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+@/gi, "$1[REDACTED]@"],
  [/(redis:\/\/[^:\s]*:)[^@\s]+@/gi, "$1[REDACTED]@"],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, repl] of PATTERNS) out = out.replace(re, repl);
  return out;
}

const SENSITIVE_KEY = /(password|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|credential)/i;

export function redactDeep<T>(value: T, depth = 0): T {
  if (depth > 12) return value;
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) && typeof v === "string" ? "[REDACTED]" : redactDeep(v, depth + 1);
    }
    return out as T;
  }
  return value;
}
