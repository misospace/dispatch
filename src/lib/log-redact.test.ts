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

  it("leaves workflow/job/signature-relevant log content unmasked", () => {
    const benign = [
      "##[error] Process completed with exit code 1.",
      "FAILED src/app.test.ts::test_login - assert 429 == 401",
      "Run actions/checkout@v4",
      "https://github.com/misospace/dispatch/actions/runs/1801234567/job/51234567890",
      "ref: refs/heads/main, commit: 4e149a031b2c",
      "${{ secrets.GITHUB_TOKEN }} is not expanded here",
      "password: required to continue",
      "npm ERR! code ELIFECYCLE",
    ].join("\n");
    expect(redactLogSecrets(benign)).toBe(benign);
  });

  it("is idempotent", () => {
    const leak = "Authorization: Bearer abcdefghij0123456789XYZ ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    const once = redactLogSecrets(leak);
    expect(redactLogSecrets(once)).toBe(once);
  });
});
