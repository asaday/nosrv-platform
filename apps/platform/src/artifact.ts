import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { parse } from "yaml";
import {
  isAppName,
  normalizeAppSchedules,
  normalizeAppTimezone,
  type AppSchedule,
  type ArtifactManifest,
} from "@nosrv/core";
import type { AppMeta, AppPermissions, FilesystemPermissions } from "./types.ts";

const SOURCE_CONFIG_KEYS = [
  "name",
  "app",
  "route",
  "meta",
  "spa",
  "env",
  "dev",
  "permissions",
  "schedules",
  "timezone",
  "providers",
  "deploy",
];
const ARTIFACT_CONFIG_KEYS = [
  "name",
  "app",
  "route",
  "meta",
  "spa",
  "env",
  "permissions",
  "schedules",
  "timezone",
  "providers",
];

export function validateObjectKeys(
  value: unknown,
  allowed: string[],
  path: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
  const unknown = Object.keys(value).find((name) => !allowed.includes(name));
  if (unknown) throw new Error(`Unsupported ${path} key: ${unknown}`);
  return value as Record<string, unknown>;
}

async function digestFiles(
  directory: string,
  base = directory,
): Promise<Array<{ path: string; relative: string }>> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: Array<{ path: string; relative: string }> = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === "manifest.json" && directory === base) continue;
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await digestFiles(path, base)));
    else if (entry.isFile())
      files.push({ path, relative: relative(base, path).split(sep).join("/") });
  }
  return files;
}

export async function validateArtifact(directory: string): Promise<{
  name: string;
  digest: string;
  route?: string;
  permissions?: AppPermissions;
  configuredEnvironment?: Record<string, string>;
  schedules?: AppSchedule[];
  timezone?: string;
  meta?: AppMeta;
}> {
  const manifest = JSON.parse(
    await readFile(resolve(directory, "manifest.json"), "utf8"),
  ) as Partial<ArtifactManifest> & Record<string, unknown>;
  if (
    manifest.schemaVersion !== 1 ||
    typeof manifest.digest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(manifest.digest) ||
    Object.keys(manifest).some((name) => name !== "schemaVersion" && name !== "digest")
  ) {
    throw new Error("Unsupported or invalid Artifact manifest");
  }
  if (!existsSync(resolve(directory, "app.mjs")) || !existsSync(resolve(directory, "nosrv.yaml"))) {
    throw new Error("Artifact must contain app.mjs and nosrv.yaml");
  }
  const artifactConfig = validateObjectKeys(
    parse(await readFile(resolve(directory, "nosrv.yaml"), "utf8")),
    ARTIFACT_CONFIG_KEYS,
    "Artifact configuration",
  );
  if (!isAppName(artifactConfig.name)) {
    throw new Error("Artifact configuration must contain a name");
  }
  if (artifactConfig.app !== "./app.mjs") {
    throw new Error("Artifact configuration must use app.mjs");
  }
  if (
    artifactConfig.route !== undefined &&
    (typeof artifactConfig.route !== "string" || !artifactConfig.route.trim())
  ) {
    throw new Error("Artifact route must be a non-empty string");
  }
  const permissions = validateAppPermissions(artifactConfig.permissions);
  const configuredEnvironment = validateAppEnvironment(artifactConfig.env);
  const meta = validateAppMeta(artifactConfig.meta);
  if (artifactConfig.spa !== undefined && artifactConfig.spa !== true) {
    throw new Error("Artifact spa setting is invalid");
  }
  const schedules = normalizeAppSchedules(artifactConfig.schedules);
  const timezone = normalizeAppTimezone(artifactConfig.timezone);
  const hash = createHash("sha256");
  for (const file of await digestFiles(directory)) {
    hash.update(file.relative);
    hash.update("\0");
    hash.update(await readFile(file.path));
    hash.update("\0");
  }
  const digest = `sha256:${hash.digest("hex")}`;
  if (manifest.digest !== digest) throw new Error("Artifact digest does not match its contents");
  return {
    name: artifactConfig.name,
    digest,
    ...(typeof artifactConfig.route === "string" ? { route: artifactConfig.route } : {}),
    ...(permissions ? { permissions } : {}),
    ...(configuredEnvironment ? { configuredEnvironment } : {}),
    ...(meta ? { meta } : {}),
    ...(schedules.length ? { schedules } : {}),
    ...(timezone ? { timezone } : {}),
  };
}

function validateAppPermissions(value: unknown): AppPermissions | undefined {
  if (value === undefined) return undefined;
  if (value === "*") return "*";
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error('App permissions must be "*" or an object');
  }
  if (Object.keys(value).some((name) => name !== "filesystem" && name !== "childProcess")) {
    throw new Error("App permissions contain an unsupported capability");
  }
  const childProcess = Reflect.get(value, "childProcess");
  if (childProcess !== undefined && childProcess !== true) {
    throw new Error("App child process permission must be true");
  }
  const filesystem = Reflect.get(value, "filesystem");
  if (
    filesystem !== undefined &&
    (!filesystem || typeof filesystem !== "object" || Array.isArray(filesystem))
  ) {
    throw new Error("App filesystem permissions are invalid");
  }
  if (Object.keys(filesystem ?? {}).some((name) => name !== "read" && name !== "write")) {
    throw new Error("App filesystem permissions contain an unsupported access type");
  }
  const result: FilesystemPermissions = { read: [], write: [] };
  for (const access of ["read", "write"] as const) {
    const paths = filesystem === undefined ? [] : (Reflect.get(filesystem, access) ?? []);
    if (!Array.isArray(paths)) throw new Error(`App filesystem ${access} permissions are invalid`);
    result[access] = paths.map((path) => {
      if (typeof path !== "string" || !path || !isAbsolute(path) || path.includes("\0")) {
        throw new Error(`App filesystem ${access} permission must be an absolute path`);
      }
      return resolve(path);
    });
    if (new Set(result[access]).size !== result[access].length) {
      throw new Error(`App filesystem ${access} permissions contain duplicates`);
    }
  }
  if (!result.read.length && !result.write.length && !childProcess) {
    throw new Error("App permissions must not be empty");
  }
  return {
    ...(result.read.length || result.write.length ? { filesystem: result } : {}),
    ...(childProcess ? { childProcess: true } : {}),
  };
}

function validateAppEnvironment(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("App env must be an object");
  }
  const environment: Record<string, string> = {};
  for (const [name, entry] of Object.entries(value)) {
    const validName =
      name.length > 0 &&
      !name
        .split("")
        .some((character, index) =>
          index === 0 ? !/[A-Za-z_]/.test(character) : !/[A-Za-z0-9_]/.test(character),
        );
    if (!validName || name.startsWith("NOSRV_")) {
      throw new Error("Invalid or reserved App environment name: " + name);
    }
    if (typeof entry !== "string") throw new Error("App env." + name + " must be a string");
    environment[name] = entry;
  }
  return Object.keys(environment).length ? environment : undefined;
}

function validateAppMeta(value: unknown): AppMeta | undefined {
  if (value === undefined) return undefined;
  const configuredMeta = validateObjectKeys(value, ["description", "icon"], "App meta");
  const meta: AppMeta = {};
  for (const name of ["description", "icon"] as const) {
    const entry = configuredMeta[name];
    if (entry === undefined) continue;
    if (typeof entry !== "string" || !entry.trim()) throw new Error("Artifact meta is invalid");
    meta[name] = entry.trim();
  }
  if (
    meta.icon &&
    (meta.icon.includes("://") ||
      (meta.icon.startsWith("/") &&
        !/^\/(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^?#\\]+\.png$/i.test(meta.icon)))
  ) {
    throw new Error("Artifact meta icon path is invalid");
  }
  return Object.keys(meta).length ? meta : undefined;
}

function validateSchedules(value: unknown): void {
  normalizeAppSchedules(value);
}

export async function readSourceConfiguration(directory: string): Promise<{
  name: string;
  route?: string;
  meta: AppMeta | undefined;
  permissions: AppPermissions | undefined;
  configuredEnvironment: Record<string, string> | undefined;
  schedules: AppSchedule[];
  timezone: string | undefined;
}> {
  try {
    const config = validateObjectKeys(
      parse(await readFile(resolve(directory, "nosrv.yaml"), "utf8")),
      SOURCE_CONFIG_KEYS,
      "nosrv.yaml",
    );
    if (!isAppName(config.name)) {
      throw new Error("Linked App nosrv.yaml must contain a valid name");
    }
    if (config.route !== undefined && (typeof config.route !== "string" || !config.route.trim())) {
      throw new Error("Linked App route must be a non-empty string");
    }
    const meta = validateAppMeta(config.meta);
    const permissions = validateAppPermissions(config.permissions);
    const configuredEnvironment = validateAppEnvironment(config.env);
    const schedules = normalizeAppSchedules(config.schedules);
    const timezone = normalizeAppTimezone(config.timezone);
    return {
      name: config.name,
      ...(typeof config.route === "string" ? { route: config.route } : {}),
      meta,
      permissions,
      configuredEnvironment,
      schedules,
      timezone,
    };
  } catch (error) {
    if (error && typeof error === "object" && Reflect.get(error, "code") === "ENOENT") {
      throw new Error("Linked App requires nosrv.yaml");
    }
    throw error;
  }
}
