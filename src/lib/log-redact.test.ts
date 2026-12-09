// @vitest-environment node
import { describe, expect, it } from "vitest";
import { redactLogSecrets } from "./log-redact";

// #1781: CI job-log excerpts are published into filed GitHub issues and into
// agent-facing check_run feedback. Every credential shape the acceptance list
// names must be masked, and workflow/job/signature-relevant content must not.

describe("redactLogSecrets", () => {
  it("returns empty input unchanged", () => {
    expect(redactLogSecrets("")).toBe("");
  });

  it("masks GitHub classic and fine-grained tokens", () => {
    const out = redactLogSecrets(
      "env GITHUB_TOKEN=ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8\n" +
        "using github_pat_11AABBCC0xYz0123456789abcdefGHIJKLMNOPqrstUVWXyz0123456789",
    );
    expect(out).not.toContain("ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8");
    expect(out).not.toContain("github_pat_11AABBCC0");
    expect(out).toContain("[redacted]");
  });

  it("masks AWS access key ids (long-term and temporary)", () => {
    const out = redactLogSecrets("AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE STS=ASIAIOSFODNN7EXAMPLF");
    expect(out).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(out).not.toContain("ASIAIOSFODNN7EXAMPLF");
  });

  it("masks Slack tokens and service webhook URLs", () => {
    // Assembled at runtime so the fixture itself is never a literal
    // credential shape in the file (push protection scans the test data too).
    const webhook = `https://hooks.slack.com/services/${"T0123456789/B0123456789"}/a1b2C3d4E5f6G7h8I9j0KlMn`;
    const token = "xoxb" + "-123456789012-987654321098-AbCdEfGhIjKlMnOpQrStUvWx";
    const out = redactLogSecrets(`notifying ${webhook}\nbot token ${token}`);
    expect(out).not.toContain("hooks.slack.com");
    expect(out).not.toContain("xoxb-123456789012");
    expect(out).toContain("[redacted]");
  });

  it("masks Discord webhook URLs", () => {
    const out = redactLogSecrets(
      "posting https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz123456_-abcd",
    );
    expect(out).not.toContain("AbCdEfGhIjKlMnOpQrStUvWxYz123456");
  });

  it("masks Authorization headers and standalone Bearer/Basic values", () => {
    const out = redactLogSecrets(
      "request Authorization: Bearer abcdefghij0123456789XYZ\n" +
        '{"authorization": "Bearer qW3rTy6uIo9pAs2Df4Gh7Jk0Lz8Xc5Vb1Nm3Qa6Sw="}\n' +
        "challenged with Basic dXNlcjpwYXNzd29yZDEyMzQ1Ng==",
    );
    expect(out).not.toContain("abcdefghij0123456789XYZ");
    expect(out).not.toContain("qW3rTy6uIo9pAs2Df4Gh7Jk0Lz8Xc5Vb1Nm3Qa6Sw=");
    expect(out).not.toContain("dXNlcjpwYXNzd29yZDEyMzQ1Ng==");
    expect(out).toContain("Authorization: Bearer [redacted]");
  });

  it("keeps quotes balanced around a masked standalone Bearer/Basic value", () => {
    const out = redactLogSecrets(
      'sent Bearer "abcdefghij0123456789XYZ" and Basic \'dXNlcjpwYXNzd29yZDEyMzQ1Ng==\' end',
    );
    expect(out).not.toContain("abcdefghij0123456789XYZ");
    expect(out).toContain('Bearer "[redacted]"');
    expect(out).toContain("Basic '[redacted]'");
  });

  it("masks quoted Authorization values holding the other quote type and escapes", () => {
    // #1781 review: the quoted Authorization value class excluded both quote
    // types, so `Authorization: "tok'en"` and an escaped `\"` were not masked.
    const out = redactLogSecrets(
      'Authorization: "tok\'en"\n' +
        'Authorization: \'Bearer has "double" quotes\'\n' +
        '{"authorization": "escaped \\" quote value"}',
    );
    expect(out).not.toContain("tok'en");
    expect(out).not.toContain('has "double" quotes');
    expect(out).not.toContain("escaped");
    expect(out).toContain('Authorization: "[redacted]"');
    expect(out).toContain("Authorization: '[redacted]'");
  });

  it("masks an unterminated quoted Authorization value to end of line", () => {
    // #1781 review: no closing quote must mask conservatively, not leak.
    const out = redactLogSecrets('Authorization: "secret value with spaces');
    expect(out).not.toContain("secret value with spaces");
    expect(out).toBe('Authorization: "[redacted]');
  });

  it("masks npm _authToken assignments", () => {
    const out = redactLogSecrets(
      "//registry.npmjs.org/:_authToken=npm_9aB8cD7eF6g5H4i3J2k1L0mN9oP8qR7sT6u",
    );
    expect(out).not.toContain("npm_9aB8cD7eF6g5H4i3J2k1L0mN9oP8qR7sT6u");
    expect(out).toContain("//registry.npmjs.org/:_authToken=[redacted]");
  });

  it("masks inline userinfo passwords in URLs but keeps scheme and host", () => {
    const out = redactLogSecrets(
      "pushing https://gitlab-ci-token:s3cr3tV4luePassw0rd@gitlab.example.com/group/proj.git",
    );
    expect(out).not.toContain("s3cr3tV4luePassw0rd");
    expect(out).toContain("https://gitlab-ci-token:[redacted]@gitlab.example.com/group/proj.git");
  });

  it("masks inline userinfo passwords for non-http database schemes", () => {
    const out = redactLogSecrets(
      "DATABASE_URL=postgres://svc:s3cr3tV4luePassw0rd@db.internal:5432/app\n" +
        "MONGO_URI=mongodb://admin:t0talLySecretPassw0rd@mongo:27017\n" +
        "REDIS_URL=redis://default:r3d1sSecretPassw0rd@redis:6379",
    );
    expect(out).not.toContain("s3cr3tV4luePassw0rd");
    expect(out).not.toContain("t0talLySecretPassw0rd");
    expect(out).not.toContain("r3d1sSecretPassw0rd");
    expect(out).toContain("postgres://svc:[redacted]@db.internal:5432/app");
    expect(out).toContain("mongodb://admin:[redacted]@mongo:27017");
    expect(out).toContain("redis://default:[redacted]@redis:6379");
  });

  it("masks JWTs and PEM private key blocks", () => {
    const out = redactLogSecrets(
      "id_token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U\n" +
        "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtz\nsh\na2QtdXNlckBvcGVuc3No\n-----END OPENSSH PRIVATE KEY-----",
    );
    expect(out).not.toContain("dozjgNryP4J3jVmNHl0w5N");
    expect(out).not.toContain("b3BlbnNzaC1rZXktdjE");
  });

  it("masks generic credential-named assignments", () => {
    const out = redactLogSecrets(
      "API_KEY=aB3dEf6hIj9kLm2nOp4qRs\n" +
        "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\n" +
        'password = "Sup3rLongPassw0rdValue"',
    );
    expect(out).not.toContain("aB3dEf6hIj9kLm2nOp4qRs");
    expect(out).not.toContain("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY");
    expect(out).not.toContain("Sup3rLongPassw0rdValue");
  });

  it("masks env-dump credential names and affixed prefixes", () => {
    const out = redactLogSecrets(
      "NPM_TOKEN=npm_9aB8cD7eF6g5H4i3J2k1L0mN9oP8qR7sT6u\n" +
        "GH_TOKEN=gho_1234567890abcdefghijklmnopqrstuvwxyzABCD\n" +
        "SONAR_TOKEN=sqp_a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8\n" +
        "aws-secret-access-key: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\n" +
        "dockerPassword: Sup3rLongPassw0rdValue",
    );
    expect(out).not.toContain("npm_9aB8cD7eF6g5H4i3J2k1L0mN9oP8qR7sT6u");
    expect(out).not.toContain("abcdefghijklmnopqrstuvwxyzABCD");
    expect(out).not.toContain("sqp_a1b2c3d4e5f6");
    expect(out).not.toContain("wJalrXUtnFEMI/K7MDENG");
    expect(out).not.toContain("Sup3rLongPassw0rdValue");
    expect(out).toContain("NPM_TOKEN=[redacted]");
    expect(out).toContain("aws-secret-access-key: [redacted]");
  });

  it("masks a token-as-user URL with no password segment, keeping scheme and host", () => {
    // #1781 review: an opaque registry token sits in the userinfo with no colon
    // before `@`, so the `user:pass` rule never matches it.
    const out = redactLogSecrets("pull https://npm_9aB8cD7eF6g5H4i3J2k1L0mN9oP8qR7sT6u@registry.example/path/ok");
    expect(out).not.toContain("npm_9aB8cD7eF6g5H4i3J2k1L0mN9oP8qR7sT6u");
    expect(out).toContain("https://[redacted]@registry.example/path/ok");
  });

  it("masks quoted credential values containing spaces and punctuation", () => {
    // #1781 review: the unquoted value class only masked a token-shaped prefix,
    // leaving the rest of a spaced/punctuated quoted credential exposed.
    const out = redactLogSecrets(
      'password = "my secret phrase, with bits!"\n' +
        'API_TOKEN="a token value here ok"\n' +
        'Authorization: "Basic dXNlcjpwYXNz d29yZDEyMzQ1Ng=="',
    );
    expect(out).not.toContain("my secret phrase");
    expect(out).not.toContain("token value here");
    expect(out).not.toContain("dXNlcjpwYXNz d29yZDEyMzQ1Ng");
    expect(out).toContain('password = "[redacted]"');
    expect(out).toContain('Authorization: "[redacted]"');
  });

  it("masks quoted credentials with JSON keys, the other quote type, and escapes", () => {
    // #1781 re-review: the quoted-assignment rule rejected quoted (JSON) keys,
    // excluded the other quote type from the value, and ended masking at an
    // escaped `\"`, leaving ordinary JSON/config/log representations unmasked.
    const out = redactLogSecrets(
      '{"password": "my secret phrase, with bits!"}\n' +
        '{"password": "abcdefghijklmnop rest of synthetic secret"}\n' +
        'password = "synthetic apostrophe\'s phrase"\n' +
        'password = "synthetic escaped\\" quote phrase"\n' +
        "password = 'single quoted secret value'\n" +
        'password = \'single "double" quoted secret value\'',
    );
    expect(out).not.toContain("my secret phrase");
    expect(out).not.toContain("rest of synthetic secret");
    expect(out).not.toContain("synthetic apostrophe");
    expect(out).not.toContain("quote phrase");
    expect(out).not.toContain("single quoted secret");
    expect(out).not.toContain('single "double" quoted');
    expect(out).toContain('"password": "[redacted]"');
    expect(out).toContain('password = "[redacted]"');
    expect(out).toContain("password = '[redacted]'");
  });

  it("masks an unterminated quoted credential value to end of line", () => {
    // Malformed quotes mask conservatively rather than leak; a terminated value
    // earlier on the line keeps its own mask and is not re-processed.
    const out = redactLogSecrets('password = "unterminated secret value here');
    expect(out).not.toContain("unterminated secret value");
    expect(out).toBe('password = "[redacted]');
    const mixed = redactLogSecrets('token = "abc" secret = "unterminated tail value');
    expect(mixed).not.toContain("unterminated tail value");
    expect(mixed).toBe('token = "[redacted]" secret = "[redacted]');
  });

  it("leaves workflow/job/signature-relevant log content unmasked", () => {
    const benign = [
      "##[error] Process completed with exit code 1.",
      "FAILED src/app.test.ts::test_login - assert 429 == 401",
      "Run actions/checkout@v4",
      "https://github.com/misospace/dispatch/actions/runs/1801234567/job/51234567890",
      "ref: refs/heads/main, commit: 4e149a031b2c",
      "${{ secrets.GITHUB_TOKEN }} is not expanded here",
      "password: required to continue",
      "REDIS_URL=redis://redis:6379/0",
      "TOKEN_REFRESH_URL=https://oauth2.googleapis.com/token",
      "token_type=Bearer",
      "npm ERR! code ELIFECYCLE",
    ].join("\n");
    expect(redactLogSecrets(benign)).toBe(benign);
  });

  it("passes a large opaque blob through in linear time", () => {
    // Quadratic backtracking on long scheme/credential-character runs would
    // stall the sync job that redacts the excerpt; quantifiers must stay bounded.
    const blob = ["x".repeat(500000), `a:${"y".repeat(500000)}`, `${"z".repeat(400000)}://`].join("\n");
    const started = Date.now();
    expect(redactLogSecrets(blob)).toBe(blob);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("is idempotent", () => {
    const leak = "Authorization: Bearer abcdefghij0123456789XYZ ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    const once = redactLogSecrets(leak);
    expect(redactLogSecrets(once)).toBe(once);
  });
});
