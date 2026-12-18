import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectRepositoryGitDiff,
  validateSafeGitReference,
} from "../src/security/gitDiffCollector.js";
import {
  translateWindowsPathToWslPath,
  validateWorkingDirectoryPath,
} from "../src/security/pathGuard.js";
import { runIsolatedProcess } from "../src/security/processRunner.js";
import { validateAndBuildChildRecursionEnvironment } from "../src/security/recursionGuard.js";
import { redactSensitiveSecrets } from "../src/security/redactor.js";

describe("recursionGuard", () => {
  it("allows multi-hop chain across distinct providers up to maximumDepth", () => {
    const firstHop = validateAndBuildChildRecursionEnvironment({
      targetProvider: "codex",
      currentEnvironment: {},
      maximumDepth: 2,
    });
    expect(firstHop.CONSILIUM_REVIEW_CHAIN).toBe("codex");
    expect(firstHop.CONSILIUM_REVIEW_DEPTH).toBe("1");

    const secondHop = validateAndBuildChildRecursionEnvironment({
      targetProvider: "claude",
      currentEnvironment: firstHop,
      maximumDepth: 2,
    });
    expect(secondHop.CONSILIUM_REVIEW_CHAIN).toBe("codex,claude");
    expect(secondHop.CONSILIUM_REVIEW_DEPTH).toBe("2");

    expect(() =>
      validateAndBuildChildRecursionEnvironment({
        targetProvider: "antigravity",
        currentEnvironment: secondHop,
        maximumDepth: 2,
      }),
    ).toThrow(/depth limit/i);
  });

  it("blocks cyclic ping-pong calls", () => {
    expect(() =>
      validateAndBuildChildRecursionEnvironment({
        targetProvider: "codex",
        currentEnvironment: {
          CONSILIUM_REVIEW_CHAIN: "codex,claude",
          CONSILIUM_REVIEW_DEPTH: "1",
        },
        maximumDepth: 3,
      }),
    ).toThrow(/cycle blocked/i);
  });
});

describe("gitDiffCollector", () => {
  it("rejects option-injection git references and collects real git diffs", async () => {
    expect(() => validateSafeGitReference("--upload-pack=evil")).toThrow(/Invalid gitBaseBranch/i);
    expect(() => validateSafeGitReference("main..HEAD")).toThrow(/Invalid gitBaseBranch/i);
    expect(validateSafeGitReference("origin/main")).toBe("origin/main");

    const temporaryRepository = fs.mkdtempSync(path.join(os.tmpdir(), "consilium_git_test_"));
    try {
      await runIsolatedProcess({
        executablePath: "git",
        argumentsList: ["init", "-q"],
        workingDirectoryPath: temporaryRepository,
        timeoutSeconds: 10,
      });
      await runIsolatedProcess({
        executablePath: "git",
        argumentsList: ["config", "user.email", "test@example.com"],
        workingDirectoryPath: temporaryRepository,
        timeoutSeconds: 10,
      });
      await runIsolatedProcess({
        executablePath: "git",
        argumentsList: ["config", "user.name", "Test"],
        workingDirectoryPath: temporaryRepository,
        timeoutSeconds: 10,
      });
      const sampleFile = path.join(temporaryRepository, "example.ts");
      fs.writeFileSync(sampleFile, "export const value = 1;\n", "utf8");
      await runIsolatedProcess({
        executablePath: "git",
        argumentsList: ["add", "example.ts"],
        workingDirectoryPath: temporaryRepository,
        timeoutSeconds: 10,
      });
      await runIsolatedProcess({
        executablePath: "git",
        argumentsList: ["commit", "-q", "-m", "initial"],
        workingDirectoryPath: temporaryRepository,
        timeoutSeconds: 10,
      });
      fs.writeFileSync(sampleFile, "export const value = 2;\n", "utf8");

      const collected = await collectRepositoryGitDiff({
        workingDirectoryPath: temporaryRepository,
      });
      expect(collected).toContain("GIT STATUS");
      expect(collected).toContain("example.ts");
      expect(collected).toContain("+export const value = 2;");
    } finally {
      fs.rmSync(temporaryRepository, { recursive: true, force: true });
    }
  });
});

describe("pathGuard", () => {
  it("accepts a real project directory and rejects bare user home or root", () => {
    const projectDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "consilium_path_test_"));
    try {
      const validated = validateWorkingDirectoryPath(projectDirectory);
      expect(validated).toBe(fs.realpathSync.native(projectDirectory));
    } finally {
      fs.rmSync(projectDirectory, { recursive: true, force: true });
    }

    expect(() => validateWorkingDirectoryPath(os.homedir())).toThrow(/home directory/i);
    if (process.platform !== "win32") {
      expect(() => validateWorkingDirectoryPath("/")).toThrow(/root/i);
    }
  });

  it("translates Windows drive paths and WSL UNC paths accurately", () => {
    expect(translateWindowsPathToWslPath("D:\\Projects\\ExampleService")).toBe(
      "/mnt/d/Projects/ExampleService",
    );
    expect(
      translateWindowsPathToWslPath(
        "\\\\wsl.localhost\\Ubuntu-24.04\\home\\developer\\anylore.app\\consilium-mcp",
        "Ubuntu-24.04",
      ),
    ).toBe("/home/developer/anylore.app/consilium-mcp");

    expect(() =>
      translateWindowsPathToWslPath(
        "\\\\wsl.localhost\\Debian\\home\\user\\repo",
        "Ubuntu-24.04",
      ),
    ).toThrow(/Debian/);
  });
});

describe("redactor", () => {
  it("masks API keys, GitHub tokens, JWTs, PEM blocks, and .env secrets", () => {
    const fakeOpenAiKey = ["sk-proj-", "A".repeat(16), "1234567890"].join("");
    const fakeGoogleKey = ["AIza", "SyA", "1234567890".repeat(3), "12"].join("");
    const fakeGitHubToken = ["ghp_", "1234567890abcdefghijklmnopqrstuv"].join("");
    const fakeJwt = [
      "eyJhbGciOiJIUzI1NiJ9",
      "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      "c2lnbmF0dXJlMTIzNA",
    ].join(".");
    const fakePem = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8=",
      "-----END PRIVATE KEY-----",
    ].join("\n");

    const rawBrief = [
      `OPENAI_KEY = ${fakeOpenAiKey}`,
      `GOOGLE = ${fakeGoogleKey}`,
      `GH = ${fakeGitHubToken}`,
      "DATABASE_PASSWORD=super_secret_password_99",
      `Authorization: Bearer ${fakeJwt}`,
      fakePem,
      "Normal code: const identifier = 42;",
    ].join("\n");

    const { redactedText, redactionCount } = redactSensitiveSecrets(rawBrief);
    expect(redactionCount).toBeGreaterThanOrEqual(6);
    expect(redactedText).not.toContain(fakeOpenAiKey);
    expect(redactedText).not.toContain(fakeGoogleKey);
    expect(redactedText).not.toContain("super_secret_password_99");
    expect(redactedText).not.toContain("MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8=");
    expect(redactedText).toContain("const identifier = 42;");
  });
});

describe("processRunner", () => {
  it("streams UTF-8 Cyrillic stdin and stdout without deadlock", async () => {
    const result = await runIsolatedProcess({
      executablePath: process.execPath,
      argumentsList: [
        "-e",
        "let d=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', c => d+=c); process.stdin.on('end', () => process.stdout.write('ECHO:' + d));",
      ],
      workingDirectoryPath: os.tmpdir(),
      standardInputText: "Проверка кириллицы ⚖",
      timeoutSeconds: 10,
    });

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.standardOutput).toBe("ECHO:Проверка кириллицы ⚖");
  });

  it("handles early child exit with large stdin without unhandled EPIPE", async () => {
    const largePayload = "x".repeat(512 * 1024);
    const result = await runIsolatedProcess({
      executablePath: process.execPath,
      argumentsList: ["-e", "process.stderr.write('EARLY_ERROR'); process.exit(2);"],
      workingDirectoryPath: os.tmpdir(),
      standardInputText: largePayload,
      timeoutSeconds: 10,
    });

    expect(result.exitCode).toBe(2);
    expect(result.standardError).toContain("EARLY_ERROR");
  });

  it("terminates hanging process tree on timeout", async () => {
    const result = await runIsolatedProcess({
      executablePath: process.execPath,
      argumentsList: ["-e", "setInterval(() => {}, 1000);"],
      workingDirectoryPath: os.tmpdir(),
      timeoutSeconds: 1,
    });

    expect(result.timedOut).toBe(true);
  });
});
