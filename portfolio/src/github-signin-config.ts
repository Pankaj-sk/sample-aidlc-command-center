// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { readFileSync, statSync } from "node:fs";
import type { Principal } from "./store.ts";
import { fail } from "./util.ts";

export type Role = Principal["role"];
export interface GithubTeamRule { team: string; role: Role; projects: string[] }
export interface GithubSignInConfig {
  clientId: string; clientSecret: string; organization: string; sessionHours: number;
  repositoryAccess: boolean; teams: GithubTeamRule[]; defaultRole: Role;
}

export const ROLE_RANK: Record<Role, number> = { viewer: 0, reviewer: 1, admin: 2 };
const invalid = (detail: string): never => fail("invalid_github_signin", `GitHub sign-in configuration is invalid: ${detail}.`, 503);
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
const ORG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const TEAM = /^[A-Za-z0-9_.-]{1,100}$/;

// The mode check protects a secret from other local users. Windows has no POSIX
// modes (every file reports 0o666), so there it is skipped and the file's ACL applies.
function secret(path: unknown): string {
  if (!text(path, 4096)) return invalid("clientSecretFile must be a path");
  let value = "";
  try {
    const stat = statSync(path);
    if (stat.isFile() && (process.platform === "win32" || (stat.mode & 0o077) === 0)) value = readFileSync(path, "utf8").trim();
  } catch {}
  if (!value || value.length > 4096) invalid("the client secret file must be a private regular file (chmod 600)");
  return value;
}

// Re-read on every sign-in and request so edits apply immediately, like users.json.
export function loadGithubSignInConfig(path: string): GithubSignInConfig {
  let raw: any;
  try { raw = JSON.parse(readFileSync(path, "utf8")); } catch { return invalid("the file is not readable JSON"); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid("the file must contain a JSON object");
  if (!text(raw.clientId, 256)) invalid("clientId is required");
  if (typeof raw.organization !== "string" || !ORG.test(raw.organization)) invalid("organization must be a GitHub organization login");
  const sessionHours = raw.sessionHours ?? 8;
  if (!Number.isInteger(sessionHours) || sessionHours < 1 || sessionHours > 24) invalid("sessionHours must be 1 to 24");
  const repositoryAccess = raw.repositoryAccess ?? false;
  if (typeof repositoryAccess !== "boolean") invalid("repositoryAccess must be true or false");
  const defaultRole = raw.defaultRole ?? "viewer";
  if (typeof defaultRole !== "string" || !Object.hasOwn(ROLE_RANK, defaultRole)) invalid("defaultRole must be viewer, reviewer, or admin");
  const teams = raw.teams ?? [];
  if (!Array.isArray(teams) || teams.length > 100 || !teams.every((t: any) => t && typeof t === "object" && typeof t.team === "string" && TEAM.test(t.team) &&
    typeof t.role === "string" && Object.hasOwn(ROLE_RANK, t.role) && Array.isArray(t.projects) && t.projects.length <= 200 && t.projects.every((p: unknown) => text(p, 256)))) {
    invalid("teams need a team slug, a viewer, reviewer, or admin role, and a projects list");
  }
  return {
    clientId: raw.clientId, clientSecret: secret(raw.clientSecretFile), organization: raw.organization, sessionHours, repositoryAccess,
    defaultRole: defaultRole as Role,
    teams: teams.map((t: any) => ({ team: t.team.toLowerCase(), role: t.role, projects: [...t.projects] }))
  };
}

/** The role and projects the configured team rules grant to a user in these teams (lowercase slugs). */
export function mapTeams(teams: string[], config: GithubSignInConfig): { role: Role; projects: string[] } {
  const has = new Set(teams);
  const matched = config.teams.filter(t => has.has(t.team));
  const role = matched.reduce<Role>((best, t) => ROLE_RANK[t.role] > ROLE_RANK[best] ? t.role : best, config.defaultRole);
  return { role, projects: [...new Set(matched.flatMap(t => t.projects))] };
}
