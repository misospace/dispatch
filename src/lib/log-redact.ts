/**
 * Secret redaction for CI job-log excerpts (#1781).
 *
 * CI logs routinely echo credentials (env dumps, auth URLs, token headers), and
 * the error-context window kept by `extractLogExcerpt` is exactly where those
 * echoes land before the excerpt is embedded into a filed GitHub issue or
 * handed to agents as feedback. This module masks the credential shapes it
 * enumerates below (known token formats, auth/userinfo URLs, credential-named
 * assignments, PEM blocks) as likely secrets. It is shape-based, not a general
 * secret detector, so a redacted excerpt is not guaranteed secret-free;
 * structural log content (error markers, job/workflow text, credential-free
 * URLs) must pass through untouched.
 */

const MASK = "[redacted]";

// Credential-name core used by the assignment rules: a token/secret/credential/
// password/key word with optional env-style affixes (`NPM_`, `aws-secret-`).
const CRED_NAME = "[A-Za-z0-9_]*(?:password|passwd|passphrase|secret(?:[_-]?(?:access[_-]?)?key)?|credential|token|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_]*";

interface RedactRule {
  re: RegExp;
  sub: (match: string, ...groups: string[]) => string;
}

// Keeps every capture group except the last (the secret value itself). The
// replace callback appends the match offset and the full subject after the
// capture groups, so both trailing args are dropped together with the value.
const maskValue = (_match: string, ...groups: string[]) => `${groups.slice(0, -3).join("")}${MASK}`;

const RULES: RedactRule[] = [
  // PEM private key blocks: mask the whole block before interior base64 can
  // partially match other rules. An unterminated block still masks to the end.
  // The replacement keeps one mask per source line so `redactLogSecrets` never
  // changes the line count — `extractLogExcerpt` redacts the full log and then
  // anchors/slices by line index, so a block whose `BEGIN` falls outside the
  // retained window still has its in-window payload masked (#1781 review).
  {
    re: /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----[\s\S]*?(?:-----END(?: [A-Z0-9]+)* PRIVATE KEY-----|$)/g,
    sub: (match: string) => match.split("\n").map(() => MASK).join("\n"),
  },
  // GitHub tokens: classic (`gh[pousr]_` + 36 base62) and fine-grained.
  { re: /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/g, sub: () => MASK },
  { re: /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g, sub: () => MASK },
  // AWS access key ids: long-term (AKIA) and temporary (ASIA) plus the
  // less common service/CLI prefixes, always 20 chars total.
  { re: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g, sub: () => MASK },
  // Slack tokens (`xox[baprs]-…`) and service webhook URLs.
  { re: /\bxox[baprse]-[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\b/g, sub: () => MASK },
  { re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/g, sub: () => MASK },
  // Discord webhook URLs: the trailing segment is the secret.
  {
    re: /https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{16,}/g,
    sub: () => MASK,
  },
  // Stripe live/test secret keys.
  { re: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g, sub: () => MASK },
  // Google API keys.
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/g, sub: () => MASK },
  // JWTs (OIDC id tokens, service-account tokens): `eyJ` is base64 of `{"`.
  { re: /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, sub: () => MASK },
  // `Authorization:` header echoes, including a `Bearer`/`Basic` scheme word,
  // quoted or bare, JSON (`"authorization": "…"`) or log-line shaped. The
  // quoted form is handled first so a value containing spaces (e.g.
  // `Authorization: "Basic dXNlcjpwYXNz d29yZA=="`) masks in full, not just a
  // token-shaped prefix. The value span is delimiter-specific and honors
  // backslash escapes, so `Authorization: "tok'en"` and a `\"` inside a
  // double-quoted value mask as complete spans with balanced quotes.
  {
    re: /\b(authorization["']?\s*[:=]\s*)(["'])((?:\\.|(?!\2)[^\\\n])*?)\2/gi,
    sub: (_m: string, prefix: string, quote: string, value: string) =>
      value ? `${prefix}${quote}${MASK}${quote}` : `${prefix}${quote}${value}${quote}`,
  },
  // Malformed quotes: an opening quote with no matching close on the line masks
  // to end of line (conservative), mirroring the generic credential fallback.
  {
    re: /\b(authorization["']?\s*[:=]\s*)(["'])(?![^\n]*\2)([^\n]*)/gi,
    sub: (_m: string, prefix: string, quote: string) => `${prefix}${quote}${MASK}`,
  },
  {
    re: /\b(authorization["']?\s*[:=]\s*["']?(?:bearer\s+|basic\s+)?)(["']?)([^\s"',;]{8,})/gi,
    sub: (_m, prefix, quote) => `${prefix}${quote}${MASK}`,
  },
  // Standalone `Bearer`/`Basic` values without the header name; the 16-char
  // floor keeps prose like "bearer token required" intact. The backreference
  // consumes the closing quote, so the substitution must re-emit it.
  {
    re: /\b(bearer|basic)\s+(["']?)([A-Za-z0-9._~+/=-]{16,})\2/gi,
    sub: (_m, scheme, quote) => `${scheme} ${quote}${MASK}${quote}`,
  },
  // npm `_authToken` / `_auth` assignments (`.npmrc` lines echoed by setup-node
  // debug or failed publish steps).
  { re: /(_auth(?:Token)?\s*=\s*)(["']?)([^\s"',]+)/gi, sub: maskValue },
  // URLs with inline userinfo — the classic registry/git-remote leak, and the
  // shape `DATABASE_URL`-style env dumps print for Postgres/Mongo/Redis too.
  // Both `scheme://user:pass@host` and the token-as-user form
  // `scheme://<opaque>@host` (a GitHub token need not have a `gh` prefix) are
  // credential-bearing once a `@` follows the authority. For `user:pass` the
  // user is kept and only the password masks; for the token-as-user form the
  // whole userinfo is the secret and masks. Scheme and host stay for diagnosis.
  // Every quantifier stays bounded: an unbounded run of scheme/token characters
  // backtracks quadratically on large base64/hex log blobs.
  {
    re: /\b([A-Za-z][A-Za-z0-9+.-]{0,39}:\/\/)([^\s/@:]{1,256}(?::[^\s/@]{1,512})?)@/g,
    sub: (_m: string, scheme: string, userinfo: string) => {
      const colon = userinfo.indexOf(":");
      return colon >= 0
        ? `${scheme}${userinfo.slice(0, colon)}:${MASK}@`
        : `${scheme}${MASK}@`;
    },
  },
  // Generic credential-named assignments with a QUOTED value, including spaces
  // and punctuation (`password = "my secret phrase, with bits!"`) and JSON keys
  // (`{"password": "…"}`). The name may carry a closing quote; the value span is
  // delimiter-specific and honors backslash escapes, so a `\"` inside a
  // double-quoted value does not end the mask early. Runs before the unquoted
  // rule so the whole value masks, not just a token-shaped prefix; the quotes
  // are re-emitted balanced. An empty quoted value is left as-is.
  {
    re: new RegExp(
      `\\b(${CRED_NAME})(["']?\\s*[:=]\\s*)(["'])((?:\\\\.|(?!\\3)[^\\\\\\n])*?)\\3`,
      "gi",
    ),
    sub: (_m: string, name: string, sep: string, quote: string, value: string) =>
      value ? `${name}${sep}${quote}${MASK}${quote}` : `${name}${sep}${quote}${value}${quote}`,
  },
  // Malformed quotes: an opening quote with no matching close on the line masks
  // from the quote to end of line (conservative — mask rather than leak). The
  // lookahead keeps it off values the terminated rule above already masked,
  // since those always re-emit their closing quote.
  {
    re: new RegExp(`\\b(${CRED_NAME})(["']?\\s*[:=]\\s*)(["'])(?![^\\n]*\\3)([^\\n]*)`, "gi"),
    sub: (_m: string, name: string, sep: string, quote: string) =>
      `${name}${sep}${quote}${MASK}`,
  },
  // Generic credential-named assignments, including the env-dump names and
  // prefixes (`NPM_TOKEN`, `GH_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `*_API_KEY`).
  // The name is matched as a token/secret/credential/password/key word with
  // optional affixes. The 16-char value floor and the token-like character
  // class keep ordinary sentences (`password: required`) and template
  // references (`secrets.GITHUB_TOKEN`) intact.
  {
    re: new RegExp(`\\b(${CRED_NAME})(["']?\\s*[:=]\\s*["']?)([A-Za-z0-9/+._~-]{16,})`, "gi"),
    sub: maskValue,
  },
];

export function redactLogSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  for (const rule of RULES) {
    out = out.replace(rule.re, rule.sub);
  }
  return out;
}
