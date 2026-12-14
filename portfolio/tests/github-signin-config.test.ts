// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadGithubSignInConfig, mapTeams } from "../src/github-signin-config.ts";
import { temp } from "./helpers.ts";

const base = { clientId: "Iv1.test", organization: "acme" };
function write(config: Record<string, unknown>, secret: string | null = "test-only-client-secret") {
  const dir = temp(), path = join(dir, "github.json"), secretFile = join(dir, "secret");
  if (secret !== null) { writeFileSync(secretFile, secret); chmodSync(secretFile, 0o600); }
  writeFileSync(path, JSON.stringify({ ...config, clientSecretFile: secretFile }), { mode: 0o600 });
  return { dir, path, secretFile };
}

describe("GitHub sign-in configuration", () => {
  test("applies defaults and reads the secret", () => {
    const config = loadGithubSignInConfig(write(base).path);
    expect(config).toEqual({ clientId: "Iv1.test", clientSecret: "test-only-client-secret", organization: "acme", sessionHours: 8,
      repositoryAccess: false, teams: [], defaultRole: "viewer" });
  });

  test("reads every documented field", () => {
    const config = loadGithubSignInConfig(write({ ...base, sessionHours: 4, repositoryAccess: true, defaultRole: "reviewer",
      teams: [{ team: "Platform-Leads", role: "admin", projects: ["*"] }, { team: "reviewers", role: "reviewer", projects: [] }] }).path);
    expect(config.sessionHours).toBe(4);
    expect(config.repositoryAccess).toBe(true);
    expect(config.defaultRole).toBe("reviewer");
    expect(config.teams[0]).toEqual({ team: "platform-leads", role: "admin", projects: ["*"] });
    expect(config.teams[1]!.projects).toEqual([]);
  });

  test.each([
    ["no client id", { organization: "acme" }],
    ["no organization", { clientId: "x" }],
    ["an organization with a path", { ...base, organization: "acme/../x" }],
    ["sessionHours too long", { ...base, sessionHours: 48 }],
    ["fractional sessionHours", { ...base, sessionHours: 1.5 }],
    ["a string repositoryAccess", { ...base, repositoryAccess: "yes" }],
    ["an unknown default role", { ...base, defaultRole: "owner" }],
    ["teams that are not a list", { ...base, teams: "all" }],
    ["a team with an unknown role", { ...base, teams: [{ team: "a", role: "root", projects: [] }] }],
    ["a team without projects", { ...base, teams: [{ team: "a", role: "viewer" }] }],
    ["a team slug with a slash", { ...base, teams: [{ team: "a/b", role: "viewer", projects: [] }] }]
  ])("rejects %s", (_name, config) => {
    expect(() => loadGithubSignInConfig(write(config).path)).toThrow("GitHub sign-in configuration is invalid");
  });

  test("rejects unreadable JSON and a missing or empty secret file", () => {
    const { dir, path } = write(base);
    writeFileSync(join(dir, "bad.json"), "{");
    expect(() => loadGithubSignInConfig(join(dir, "bad.json"))).toThrow("not readable JSON");
    expect(() => loadGithubSignInConfig(write(base, null).path)).toThrow("client secret file");
    expect(() => loadGithubSignInConfig(write(base, "  \n").path)).toThrow("client secret file");
    expect(loadGithubSignInConfig(path).clientSecret).toBe("test-only-client-secret");
  });

  test.skipIf(process.platform === "win32")("refuses a client secret file readable by others", () => {
    const { path, secretFile } = write(base);
    chmodSync(secretFile, 0o644);
    expect(() => loadGithubSignInConfig(path)).toThrow("private regular file");
  });

  test("the highest matching team role wins, else the default role", () => {
    const config = loadGithubSignInConfig(write({ ...base, defaultRole: "viewer", teams: [
      { team: "reviewers", role: "reviewer", projects: ["p1"] }, { team: "leads", role: "admin", projects: ["p2"] }] }).path);
    expect(mapTeams(["reviewers"], config)).toEqual({ role: "reviewer", projects: ["p1"] });
    expect(mapTeams(["reviewers", "leads"], config)).toEqual({ role: "admin", projects: ["p1", "p2"] });
    expect(mapTeams(["other"], config)).toEqual({ role: "viewer", projects: [] });
  });
});
