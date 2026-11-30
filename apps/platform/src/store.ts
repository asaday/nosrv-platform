import type { Database, DatabaseValues, DatabaseWhere, SqlValue } from "@nosrv/core";
import { storedTimestamp } from "./records.ts";

export type PlatformUserRole = "admin" | "app_manager" | "user";
export type AppMembershipRole = "owner" | "editor";
export type AppVisibility = "private" | "published" | "restricted";
export type PolicyScope = "app_manager" | "app_viewer";
export type AccessPolicyKind = "email" | "domain" | "group" | "role";
export type AccessPolicyEffect = "allow" | "deny";

export interface PlatformUserRow {
  id: string;
  issuer: string;
  subject: string;
  email: string;
  groups?: string[];
  roles?: string[];
  name: string | null;
  thumbnail: string | null;
}

export interface AccessPolicyRow {
  id: string;
  scope: PolicyScope;
  app_id: string;
  kind: AccessPolicyKind;
  value: string;
  effect: AccessPolicyEffect;
  created_by: string;
  created_at: string | Date;
}

export interface AppMembership {
  user: PlatformUserRow;
  role: AppMembershipRole;
}

export interface OidcTransactionRow {
  state_hash: string;
  code_verifier: string;
  nonce: string;
  return_to: string;
  expires_at: string;
}

export interface LocalAuthRow {
  id: string;
  username: string;
  password_hash: string;
}

export interface AuditActor {
  id: string;
  type: "user" | "system";
  email?: string;
  name?: string;
  role?: PlatformUserRole;
}

export interface AuditLogInput {
  actor: AuditActor;
  action: string;
  resourceType: string;
  resourceId: string;
  appId?: string;
  metadata?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface AuditLogEntry extends AuditLogInput {
  id: string;
  createdAt: string;
}

export interface AuditLogPage {
  entries: AuditLogEntry[];
  nextCursor?: string;
}

interface AuditCursor {
  createdAt: string;
  id: string;
}

function encodeAuditCursor(cursor: AuditCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeAuditCursor(value: string): AuditCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !("createdAt" in parsed) ||
      typeof parsed.createdAt !== "string" ||
      !Number.isFinite(Date.parse(parsed.createdAt)) ||
      !("id" in parsed) ||
      typeof parsed.id !== "string" ||
      !parsed.id
    ) {
      throw new Error("invalid shape");
    }
    return { createdAt: parsed.createdAt, id: parsed.id };
  } catch {
    throw new Error("Invalid audit log cursor");
  }
}

function incompatibleSchema(error: unknown): Error {
  return new Error(
    "Incompatible Platform database schema. This release does not migrate legacy path-based Platform state; start it with a new database or Docker volume after backing up any data you need.",
    { cause: error },
  );
}

export class PlatformStore {
  private readonly database: Database;
  private readonly closeDatabase?: () => Promise<void> | void;

  constructor(database: Database, closeDatabase?: () => Promise<void> | void) {
    this.database = database;
    this.closeDatabase = closeDatabase;
  }

  async initialize(): Promise<void> {
    try {
      await this.initializeTables();
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Database table ")) {
        throw incompatibleSchema(error);
      }
      throw error;
    }
  }

  private async initializeTables(): Promise<void> {
    await this.database.ensureTable(
      "platform_apps",
      {
        id: { type: "text", primaryKey: true },
        name: { type: "text", required: true },
        source_key: { type: "text", required: true },
        route_prefix: { type: "text", required: true },
        env: { type: "text", required: true, default: "{}" },
        desired_state: { type: "text", required: true, default: "running" },
        desired_replicas: { type: "integer", required: true, default: 1 },
        active_version_id: { type: "text" },
        created_at: {
          type: "timestamp",
          required: true,
          default: { expression: "currentTimestamp" },
        },
        updated_at: {
          type: "timestamp",
          required: true,
          default: { expression: "currentTimestamp" },
        },
      },
      { unique: [["name"], ["route_prefix"]] },
    );
    await this.database.ensureTable(
      "platform_versions",
      {
        id: { type: "text", primaryKey: true },
        app_id: {
          type: "text",
          required: true,
          references: { table: "platform_apps", field: "id", onDelete: "cascade" },
        },
        digest: { type: "text", required: true },
        artifact_key: { type: "text", required: true },
        created_at: {
          type: "timestamp",
          required: true,
          default: { expression: "currentTimestamp" },
        },
      },
      { unique: [["app_id", "digest"]] },
    );
    await this.database.ensureTable(
      "platform_instances",
      {
        slot_key: { type: "text", primaryKey: true },
        app_id: {
          type: "text",
          required: true,
          references: { table: "platform_apps", field: "id", onDelete: "cascade" },
        },
        slot: { type: "integer", required: true },
        version_id: { type: "text", required: true },
        host_id: { type: "text", required: true },
        endpoint: { type: "text", required: true },
        status: { type: "text", required: true, default: "starting" },
        expires_at: { type: "timestamp", required: true },
        updated_at: {
          type: "timestamp",
          required: true,
          default: { expression: "currentTimestamp" },
        },
      },
      { unique: [["app_id", "slot"]] },
    );
    await this.database.ensureTable("platform_schedule_claims", {
      claim_key: { type: "text", primaryKey: true },
      app_id: {
        type: "text",
        required: true,
        references: { table: "platform_apps", field: "id", onDelete: "cascade" },
      },
      schedule_name: { type: "text", required: true },
      scheduled_at: { type: "timestamp", required: true },
      claimed_by: { type: "text", required: true },
      created_at: {
        type: "timestamp",
        required: true,
        default: { expression: "currentTimestamp" },
      },
    });
    await this.database.ensureTable(
      "platform_secrets",
      {
        app_id: {
          type: "text",
          required: true,
          references: { table: "platform_apps", field: "id", onDelete: "cascade" },
        },
        name: { type: "text", required: true },
        encrypted_value: { type: "text", required: true },
        created_at: {
          type: "timestamp",
          required: true,
          default: { expression: "currentTimestamp" },
        },
        updated_at: {
          type: "timestamp",
          required: true,
          default: { expression: "currentTimestamp" },
        },
      },
      { unique: [["app_id", "name"]] },
    );
    for (const [name, valueField] of [
      ["platform_shared_environment", "value"],
      ["platform_shared_secrets", "encrypted_value"],
    ] as const) {
      await this.database.ensureTable(name, {
        name: { type: "text", primaryKey: true },
        [valueField]: { type: "text", required: true },
        created_at: {
          type: "timestamp",
          required: true,
          default: { expression: "currentTimestamp" },
        },
        updated_at: {
          type: "timestamp",
          required: true,
          default: { expression: "currentTimestamp" },
        },
      });
    }
    await this.database.ensureTable("platform_tool_oauth", {
      name: { type: "text", primaryKey: true },
      encrypted_token: { type: "text", required: true },
      updated_at: {
        type: "timestamp",
        required: true,
        default: { expression: "currentTimestamp" },
      },
    });
    await this.database.ensureTable("platform_sessions", {
      id_hash: { type: "text", primaryKey: true },
      principal: { type: "text", required: true },
      expires_at: { type: "timestamp", required: true },
      created_at: {
        type: "timestamp",
        required: true,
        default: { expression: "currentTimestamp" },
      },
      last_seen_at: {
        type: "timestamp",
        required: true,
        default: { expression: "currentTimestamp" },
      },
    });
    await this.database.ensureTable("platform_access_tokens", {
      token_hash: { type: "text", primaryKey: true },
      principal: { type: "text", required: true },
      name: { type: "text", required: true },
      expires_at: { type: "timestamp", required: true },
      created_at: {
        type: "timestamp",
        required: true,
        default: { expression: "currentTimestamp" },
      },
      last_used_at: { type: "timestamp" },
    });
    await this.database.ensureTable("platform_principals", {
      id: { type: "text", primaryKey: true },
      issuer: { type: "text", required: true },
      subject: { type: "text", required: true },
      email: { type: "text", required: true },
      principal: { type: "text", required: true },
      last_seen_at: {
        type: "timestamp",
        required: true,
        default: { expression: "currentTimestamp" },
      },
    });
    await this.database.ensureTable(
      "platform_app_memberships",
      {
        membership_key: { type: "text", primaryKey: true },
        app_id: {
          type: "text",
          required: true,
          references: { table: "platform_apps", field: "id", onDelete: "cascade" },
        },
        principal_id: { type: "text", required: true },
        principal: { type: "text", required: true },
        role: { type: "text", required: true },
        created_at: {
          type: "timestamp",
          required: true,
          default: { expression: "currentTimestamp" },
        },
      },
      { unique: [["app_id", "principal_id"]] },
    );
    await this.database.ensureTable(
      "platform_access_policies",
      {
        policy_key: { type: "text", primaryKey: true },
        id: { type: "text", required: true },
        scope: { type: "text", required: true },
        app_id: { type: "text", required: true, default: "" },
        kind: { type: "text", required: true },
        value: { type: "text", required: true },
        effect: { type: "text", required: true },
        created_by: { type: "text", required: true },
        created_at: {
          type: "timestamp",
          required: true,
          default: { expression: "currentTimestamp" },
        },
      },
      { unique: [["id"]] },
    );
    await this.database.ensureTable("platform_app_access", {
      app_id: {
        type: "text",
        primaryKey: true,
        references: { table: "platform_apps", field: "id", onDelete: "cascade" },
      },
      visibility: { type: "text", required: true },
      updated_at: {
        type: "timestamp",
        required: true,
        default: { expression: "currentTimestamp" },
      },
    });
    await this.database.ensureTable("platform_oidc_transactions", {
      state_hash: { type: "text", primaryKey: true },
      code_verifier: { type: "text", required: true },
      nonce: { type: "text", required: true },
      return_to: { type: "text", required: true },
      expires_at: { type: "timestamp", required: true },
      created_at: {
        type: "timestamp",
        required: true,
        default: { expression: "currentTimestamp" },
      },
    });
    await this.database.ensureTable(
      "platform_local_auth",
      {
        id: { type: "text", primaryKey: true },
        username: { type: "text", required: true },
        password_hash: { type: "text", required: true },
        created_at: {
          type: "timestamp",
          required: true,
          default: { expression: "currentTimestamp" },
        },
        updated_at: {
          type: "timestamp",
          required: true,
          default: { expression: "currentTimestamp" },
        },
      },
      { unique: [["username"]] },
    );
    await this.database.ensureTable(
      "platform_cli_authorizations",
      {
        device_hash: { type: "text", primaryKey: true },
        user_code: { type: "text", required: true },
        principal: { type: "text" },
        expires_at: { type: "timestamp", required: true },
        approved_at: { type: "timestamp" },
        created_at: {
          type: "timestamp",
          required: true,
          default: { expression: "currentTimestamp" },
        },
      },
      { unique: [["user_code"]] },
    );
    await this.database.ensureTable("platform_audit_logs", {
      id: { type: "text", primaryKey: true },
      created_at: {
        type: "timestamp",
        required: true,
        default: { expression: "currentTimestamp" },
      },
      actor_id: { type: "text", required: true },
      actor_type: { type: "text", required: true },
      actor_email: { type: "text" },
      actor_name: { type: "text" },
      actor_role: { type: "text" },
      action: { type: "text", required: true },
      resource_type: { type: "text", required: true },
      resource_id: { type: "text", required: true },
      app_id: { type: "text" },
      metadata: { type: "text", required: true, default: "{}" },
    });
    await this.database.ensureIndex("platform_audit_logs_created", "platform_audit_logs", {
      fields: ["created_at", "id"],
    });
    await this.database.ensureIndex("platform_audit_logs_app_created", "platform_audit_logs", {
      fields: ["app_id", "created_at", "id"],
    });
    await this.validateSchema();
  }

  private async validateSchema(): Promise<void> {
    try {
      await this.database.select("platform_apps", {
        fields: [
          "id",
          "name",
          "source_key",
          "route_prefix",
          "env",
          "desired_state",
          "desired_replicas",
          "active_version_id",
          "created_at",
          "updated_at",
        ],
        limit: 0,
      });
      await this.database.select("platform_versions", {
        fields: ["id", "app_id", "digest", "artifact_key", "created_at"],
        limit: 0,
      });
      await this.database.select("platform_instances", {
        fields: [
          "slot_key",
          "app_id",
          "slot",
          "version_id",
          "host_id",
          "endpoint",
          "status",
          "expires_at",
          "updated_at",
        ],
        limit: 0,
      });
    } catch (error) {
      throw incompatibleSchema(error);
    }
  }

  async health(): Promise<void> {
    await this.database.select("platform_apps", { limit: 1 });
  }

  async localAuth(): Promise<LocalAuthRow | undefined> {
    return (
      await this.database.select("platform_local_auth", {
        where: { id: "primary" },
        limit: 1,
      })
    )[0] as unknown as LocalAuthRow | undefined;
  }

  async localSetupRequired(): Promise<boolean> {
    return !(await this.database.exists("platform_local_auth", { where: { id: "primary" } }));
  }

  async completeLocalSetup(
    username: string,
    passwordHash: string,
  ): Promise<"created" | "configured"> {
    try {
      return await this.database.transaction(async (database) => {
        if (await database.exists("platform_local_auth", { where: { id: "primary" } })) {
          return "configured";
        }
        await database.insert("platform_local_auth", {
          id: "primary",
          username,
          password_hash: passwordHash,
        });
        return "created";
      });
    } catch (error) {
      if (await this.database.exists("platform_local_auth", { where: { id: "primary" } })) {
        return "configured";
      }
      throw error;
    }
  }

  private matchesPolicy(user: PlatformUserRow, rule: AccessPolicyRow): boolean {
    const domain = user.email.slice(user.email.lastIndexOf("@") + 1);
    if (rule.kind === "email") return rule.value === user.email;
    if (rule.kind === "domain") return rule.value === domain;
    if (rule.kind === "group") return user.groups?.includes(rule.value) ?? false;
    return user.roles?.includes(rule.value) ?? false;
  }

  async listPolicies(scope?: PolicyScope, appId?: string): Promise<AccessPolicyRow[]> {
    return (await this.database.select("platform_access_policies", {
      where: {
        ...(scope ? { scope } : {}),
        ...(appId !== undefined ? { app_id: appId } : {}),
      },
      orderBy: [{ field: "created_at", direction: "asc" }],
    })) as unknown as AccessPolicyRow[];
  }

  async addPolicy(
    scope: PolicyScope,
    kind: AccessPolicyKind,
    value: string,
    effect: AccessPolicyEffect,
    createdBy: string,
    appId?: string,
  ): Promise<void> {
    await this.addPolicies(scope, kind, [value], effect, createdBy, appId);
  }

  async addPolicies(
    scope: PolicyScope,
    kind: AccessPolicyKind,
    values: string[],
    effect: AccessPolicyEffect,
    createdBy: string,
    appId?: string,
  ): Promise<void> {
    await this.database.transaction(async (database) => {
      for (const value of values) {
        await database.upsert(
          "platform_access_policies",
          {
            policy_key: `${scope}\u0000${appId ?? ""}\u0000${kind}\u0000${value}\u0000${effect}`,
            id: crypto.randomUUID(),
            scope,
            app_id: appId ?? "",
            kind,
            value,
            effect,
            created_by: createdBy,
          },
          { conflict: ["policy_key"], update: ["value"] },
        );
      }
    });
  }

  async deletePolicy(id: string, appId?: string): Promise<boolean> {
    return (
      (
        await this.database.delete("platform_access_policies", {
          where: { id, ...(appId ? { app_id: appId } : {}) },
        })
      ).rowsAffected > 0
    );
  }

  async policyAllows(scope: PolicyScope, user: PlatformUserRow, appId?: string): Promise<boolean> {
    const matches = (await this.listPolicies(scope, appId)).filter((rule) =>
      this.matchesPolicy(user, rule),
    );
    return (
      !matches.some((rule) => rule.effect === "deny") &&
      matches.some((rule) => rule.effect === "allow")
    );
  }

  async createSession(idHash: string, user: PlatformUserRow, expiresAt: Date): Promise<void> {
    await this.recordPrincipal(user);
    const now = await this.database.currentTimestamp();
    await this.database.delete("platform_sessions", { where: { expires_at: { lte: now } } });
    await this.database.insert("platform_sessions", {
      id_hash: idHash,
      principal: JSON.stringify(user),
      expires_at: expiresAt.toISOString(),
    });
  }

  async resolveSession(idHash: string): Promise<PlatformUserRow | undefined> {
    const now = await this.databaseNow();
    const session = (
      await this.database.select("platform_sessions", {
        where: { id_hash: idHash, expires_at: { gt: now.toISOString() } },
        limit: 1,
      })
    )[0];
    if (!session) return undefined;
    return JSON.parse(String(session.principal)) as PlatformUserRow;
  }

  async deleteSession(idHash: string): Promise<void> {
    await this.database.delete("platform_sessions", { where: { id_hash: idHash } });
  }

  async createAccessToken(
    tokenHash: string,
    user: PlatformUserRow,
    name: string,
    expiresAt: Date,
  ): Promise<void> {
    await this.recordPrincipal(user);
    const now = await this.database.currentTimestamp();
    await this.database.delete("platform_access_tokens", { where: { expires_at: { lte: now } } });
    await this.database.insert("platform_access_tokens", {
      token_hash: tokenHash,
      principal: JSON.stringify(user),
      name,
      expires_at: expiresAt.toISOString(),
    });
  }

  async resolveAccessToken(tokenHash: string): Promise<PlatformUserRow | undefined> {
    const now = await this.databaseNow();
    const token = (
      await this.database.select("platform_access_tokens", {
        where: { token_hash: tokenHash, expires_at: { gt: now.toISOString() } },
        limit: 1,
      })
    )[0];
    if (!token) return undefined;
    await this.database.update(
      "platform_access_tokens",
      { last_used_at: now.toISOString() },
      { where: { token_hash: tokenHash } },
    );
    return JSON.parse(String(token.principal)) as PlatformUserRow;
  }

  async deleteAccessToken(tokenHash: string): Promise<void> {
    await this.database.delete("platform_access_tokens", { where: { token_hash: tokenHash } });
  }

  async saveOidcTransaction(value: OidcTransactionRow): Promise<void> {
    await this.database.insert("platform_oidc_transactions", { ...value });
  }

  async takeOidcTransaction(stateHash: string): Promise<OidcTransactionRow | undefined> {
    return this.database.transaction(async (database) => {
      const now = await database.currentTimestamp();
      const row = (
        await database.select("platform_oidc_transactions", {
          where: { state_hash: stateHash, expires_at: { gt: now } },
          limit: 1,
        })
      )[0] as unknown as OidcTransactionRow | undefined;
      await database.delete("platform_oidc_transactions", { where: { state_hash: stateHash } });
      return row;
    });
  }

  async createCliAuthorization(
    deviceHash: string,
    userCode: string,
    expiresAt: Date,
  ): Promise<void> {
    const now = await this.database.currentTimestamp();
    await this.database.delete("platform_cli_authorizations", {
      where: { expires_at: { lte: now } },
    });
    await this.database.insert("platform_cli_authorizations", {
      device_hash: deviceHash,
      user_code: userCode,
      expires_at: expiresAt.toISOString(),
    });
  }

  async approveCliAuthorization(userCode: string, user: PlatformUserRow): Promise<boolean> {
    const now = await this.databaseNow();
    return (
      (
        await this.database.update(
          "platform_cli_authorizations",
          { principal: JSON.stringify(user), approved_at: now.toISOString() },
          { where: { user_code: userCode, expires_at: { gt: now.toISOString() } } },
        )
      ).rowsAffected > 0
    );
  }

  async takeCliAuthorization(deviceHash: string): Promise<string | "pending" | undefined> {
    return this.database.transaction(async (database) => {
      const now = await database.currentTimestamp();
      const row = (
        await database.select("platform_cli_authorizations", {
          where: { device_hash: deviceHash, expires_at: { gt: now } },
          limit: 1,
        })
      )[0];
      if (!row) return undefined;
      if (!row.principal) return "pending";
      await database.delete("platform_cli_authorizations", { where: { device_hash: deviceHash } });
      return String(row.principal);
    });
  }

  async setAppMembership(
    appId: string,
    user: PlatformUserRow,
    role: AppMembershipRole,
  ): Promise<void> {
    await this.database.upsert(
      "platform_app_memberships",
      {
        membership_key: `${appId}:${user.id}`,
        app_id: appId,
        principal_id: user.id,
        principal: JSON.stringify(user),
        role,
      },
      { conflict: ["app_id", "principal_id"], update: ["role", "principal"] },
    );
  }

  async recordPrincipal(user: PlatformUserRow): Promise<void> {
    await this.database.upsert(
      "platform_principals",
      {
        id: user.id,
        issuer: user.issuer,
        subject: user.subject,
        email: user.email,
        principal: JSON.stringify(user),
        last_seen_at: await this.database.currentTimestamp(),
      },
      {
        conflict: ["id"],
        update: ["issuer", "subject", "email", "principal", "last_seen_at"],
      },
    );
  }

  async principalByEmail(email: string, issuer: string): Promise<PlatformUserRow | undefined> {
    const rows = await this.database.select("platform_principals", {
      where: { email, issuer },
      orderBy: [{ field: "last_seen_at", direction: "desc" }],
      limit: 2,
    });
    if (rows.length > 1) throw new Error(`Multiple OIDC principals use ${email}`);
    return rows[0] ? (JSON.parse(String(rows[0].principal)) as PlatformUserRow) : undefined;
  }

  async appMemberships(appId: string): Promise<AppMembership[]> {
    const rows = await this.database.select("platform_app_memberships", {
      where: { app_id: appId },
      orderBy: [{ field: "created_at", direction: "asc" }],
    });
    return rows.flatMap((row) => {
      const role = row.role;
      if (role !== "owner" && role !== "editor") return [];
      return [{ user: JSON.parse(String(row.principal)) as PlatformUserRow, role }];
    });
  }

  async deleteAppMembership(appId: string, principalId: string): Promise<boolean> {
    return this.database.transaction(async (database) => {
      const membership = (
        await database.select("platform_app_memberships", {
          where: { app_id: appId, principal_id: principalId },
          limit: 1,
        })
      )[0];
      if (!membership) return false;
      if (membership.role === "owner") {
        const owners = await database.select("platform_app_memberships", {
          where: { app_id: appId, role: "owner" },
        });
        if (owners.length <= 1) throw new Error("An App must have at least one owner");
      }
      return (
        (
          await database.delete("platform_app_memberships", {
            where: { app_id: appId, principal_id: principalId },
          })
        ).rowsAffected > 0
      );
    });
  }

  async appMembership(appId: string, principalId: string): Promise<AppMembershipRole | undefined> {
    const row = (
      await this.database.select("platform_app_memberships", {
        where: { app_id: appId, principal_id: principalId },
        limit: 1,
      })
    )[0];
    const role = row?.role;
    return role === "owner" || role === "editor" ? role : undefined;
  }

  async appIdsForUser(principalId: string): Promise<string[]> {
    const rows = await this.database.select("platform_app_memberships", {
      where: { principal_id: principalId },
    });
    return rows.map((row) => String(row.app_id));
  }

  async appOwners(appId: string): Promise<PlatformUserRow[]> {
    const memberships = await this.database.select("platform_app_memberships", {
      where: { app_id: appId, role: "owner" },
    });
    return memberships.map((membership) =>
      JSON.parse(String(membership.principal)),
    ) as PlatformUserRow[];
  }

  async userCanAccessApp(appId: string, user: PlatformUserRow): Promise<boolean> {
    const visibility = await this.appVisibility(appId);
    if (visibility === "published") return true;
    return visibility === "restricted" && this.policyAllows("app_viewer", user, appId);
  }

  async appVisibility(appId: string): Promise<AppVisibility> {
    const row = (
      await this.database.select("platform_app_access", { where: { app_id: appId }, limit: 1 })
    )[0];
    return row?.visibility === "published" || row?.visibility === "restricted"
      ? row.visibility
      : "private";
  }

  async setAppVisibility(appId: string, visibility: AppVisibility): Promise<void> {
    await this.database.upsert(
      "platform_app_access",
      { app_id: appId, visibility, updated_at: await this.database.currentTimestamp() },
      { conflict: ["app_id"], update: ["visibility", "updated_at"] },
    );
  }

  async listApps<T>(): Promise<T[]> {
    const [apps, versions] = await Promise.all([
      this.database.select("platform_apps", { orderBy: [{ field: "name", direction: "asc" }] }),
      this.database.select("platform_versions"),
    ]);
    const digests = new Map(versions.map((row) => [row.id, row.digest]));
    return apps.map((row) => ({
      ...row,
      active_digest: row.active_version_id ? (digests.get(row.active_version_id) ?? null) : null,
    })) as T[];
  }

  async listVersions<T>(appId: string, newestFirst = false): Promise<T[]> {
    return (await this.database.select("platform_versions", {
      where: { app_id: appId },
      ...(newestFirst ? { orderBy: [{ field: "created_at", direction: "desc" as const }] } : {}),
    })) as T[];
  }

  async findVersion<T>(id: string, appId: string): Promise<T | undefined> {
    return (
      await this.database.select("platform_versions", { where: { id, app_id: appId }, limit: 1 })
    )[0] as T | undefined;
  }

  async createApp<T>(values: DatabaseValues): Promise<T> {
    return await this.database.transaction(async (database) => {
      await database.insert("platform_apps", values);
      const row = (
        await database.select("platform_apps", { where: { id: values.id }, limit: 1 })
      )[0];
      return row as T;
    });
  }

  async appendAuditLog(input: AuditLogInput): Promise<AuditLogEntry> {
    const id = crypto.randomUUID();
    await this.database.insert("platform_audit_logs", {
      id,
      actor_id: input.actor.id,
      actor_type: input.actor.type,
      actor_email: input.actor.email ?? null,
      actor_name: input.actor.name ?? null,
      actor_role: input.actor.role ?? null,
      action: input.action,
      resource_type: input.resourceType,
      resource_id: input.resourceId,
      app_id: input.appId ?? null,
      metadata: JSON.stringify(input.metadata ?? {}),
    });
    const row = (await this.database.select("platform_audit_logs", { where: { id }, limit: 1 }))[0];
    if (!row) throw new Error("Audit log insert did not return a row");
    return this.auditLogEntry(row);
  }

  async listAuditLogs(
    options: {
      appId?: string;
      cursor?: string;
      limit?: number;
    } = {},
  ): Promise<AuditLogPage> {
    const limit = Math.max(1, Math.min(options.limit ?? 50, 100));
    const cursor = options.cursor ? decodeAuditCursor(options.cursor) : undefined;
    const cursorWhere: DatabaseWhere | undefined = cursor
      ? {
          $or: [
            { created_at: { lt: cursor.createdAt } },
            { $and: [{ created_at: cursor.createdAt }, { id: { lt: cursor.id } }] },
          ],
        }
      : undefined;
    const where: DatabaseWhere | undefined = options.appId
      ? cursorWhere
        ? { $and: [{ app_id: options.appId }, cursorWhere] }
        : { app_id: options.appId }
      : cursorWhere;
    const rows = await this.database.select("platform_audit_logs", {
      ...(where ? { where } : {}),
      orderBy: [
        { field: "created_at", direction: "desc" },
        { field: "id", direction: "desc" },
      ],
      limit: limit + 1,
    });
    const page = rows.slice(0, limit);
    const entries = page.map((row) => this.auditLogEntry(row));
    const last = entries.at(-1);
    return {
      entries,
      ...(rows.length > limit && last
        ? { nextCursor: encodeAuditCursor({ createdAt: last.createdAt, id: last.id }) }
        : {}),
    };
  }

  private auditLogEntry(row: Readonly<Record<string, unknown>>): AuditLogEntry {
    const role = row.actor_role;
    const actor: AuditActor = {
      id: String(row.actor_id),
      type: row.actor_type === "system" ? "system" : "user",
      ...(row.actor_email ? { email: String(row.actor_email) } : {}),
      ...(row.actor_name ? { name: String(row.actor_name) } : {}),
      ...(role === "admin" || role === "app_manager" || role === "user" ? { role } : {}),
    };
    return {
      id: String(row.id),
      createdAt: storedTimestamp(row.created_at as string | Date),
      actor,
      action: String(row.action),
      resourceType: String(row.resource_type),
      resourceId: String(row.resource_id),
      ...(row.app_id ? { appId: String(row.app_id) } : {}),
      metadata: JSON.parse(String(row.metadata)) as Record<
        string,
        string | number | boolean | null
      >,
    };
  }

  async saveVersion<T>(values: DatabaseValues): Promise<T> {
    return await this.database.transaction(async (database) => {
      await database.upsert("platform_versions", values, {
        conflict: ["app_id", "digest"],
        update: ["artifact_key"],
      });
      const row = (
        await database.select("platform_versions", {
          where: { app_id: values.app_id, digest: values.digest },
          limit: 1,
        })
      )[0];
      return row as T;
    });
  }

  async updateVersionArtifact(id: string, artifactKey: string): Promise<void> {
    await this.database.update(
      "platform_versions",
      { artifact_key: artifactKey },
      { where: { id } },
    );
  }

  private async databaseNow(): Promise<Date> {
    return new Date(await this.database.currentTimestamp());
  }

  async acquireRuntimeSlot(
    appId: string,
    slot: number,
    versionId: string,
    hostId: string,
    endpoint: string,
    leaseDurationMs: number,
    status: "starting" | "ready" = "starting",
  ): Promise<{ acquired: boolean; expiresAt: Date }> {
    const now = await this.databaseNow();
    const expiresAt = new Date(now.getTime() + leaseDurationMs);
    const slotKey = `${appId}:${slot}`;
    const values = {
      version_id: versionId,
      host_id: hostId,
      endpoint,
      status,
      expires_at: expiresAt.toISOString(),
      updated_at: now.toISOString(),
    };
    const renewed = await this.database.update("platform_instances", values, {
      where: { slot_key: slotKey, host_id: hostId },
    });
    if (renewed.rowsAffected > 0) return { acquired: true, expiresAt };
    const acquired = await this.database.update("platform_instances", values, {
      where: { slot_key: slotKey, expires_at: { lte: now.toISOString() } },
    });
    if (acquired.rowsAffected > 0) return { acquired: true, expiresAt };
    try {
      await this.database.insert("platform_instances", {
        slot_key: slotKey,
        app_id: appId,
        slot,
        ...values,
      });
      return { acquired: true, expiresAt };
    } catch {
      return { acquired: false, expiresAt };
    }
  }

  async runtimeInstances<T>(appId: string): Promise<T[]> {
    return (await this.database.select("platform_instances", { where: { app_id: appId } })) as T[];
  }

  async activeRuntimeInstances<T>(appId: string, versionId?: string): Promise<T[]> {
    const now = await this.databaseNow();
    return (await this.database.select("platform_instances", {
      where: {
        app_id: appId,
        expires_at: { gt: now.toISOString() },
        ...(versionId ? { version_id: versionId } : {}),
        status: "ready",
      },
      orderBy: [{ field: "slot", direction: "asc" }],
    })) as T[];
  }

  async releaseRuntimeSlot(appId: string, slot: number, hostId: string): Promise<void> {
    await this.database.delete("platform_instances", {
      where: { slot_key: `${appId}:${slot}`, host_id: hostId },
    });
  }

  async markRuntimeSlotReady(appId: string, slot: number, hostId: string): Promise<void> {
    await this.database.update(
      "platform_instances",
      { status: "ready", updated_at: new Date().toISOString() },
      { where: { slot_key: `${appId}:${slot}`, host_id: hostId } },
    );
  }

  async claimSchedule(
    appId: string,
    scheduleName: string,
    instanceId: string,
  ): Promise<{ claimed: boolean; scheduledAt: Date }> {
    const now = await this.databaseNow();
    const scheduledAt = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
    await this.database.delete("platform_schedule_claims", {
      where: {
        app_id: appId,
        scheduled_at: { lt: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1_000).toISOString() },
      },
    });
    try {
      await this.database.insert("platform_schedule_claims", {
        claim_key: `${appId}:${scheduleName}:${scheduledAt.toISOString()}`,
        app_id: appId,
        schedule_name: scheduleName,
        scheduled_at: scheduledAt.toISOString(),
        claimed_by: instanceId,
      });
      return { claimed: true, scheduledAt };
    } catch {
      return { claimed: false, scheduledAt };
    }
  }

  async updateApp(id: string, values: DatabaseValues): Promise<void> {
    await this.database.update(
      "platform_apps",
      { ...values, updated_at: new Date().toISOString() },
      { where: { id } },
    );
  }

  async touchApp(id: string): Promise<void> {
    await this.updateApp(id, {});
  }

  async touchAllApps(): Promise<void> {
    const apps = await this.database.select("platform_apps");
    await Promise.all(apps.map((app) => this.touchApp(String(app.id))));
  }

  async deleteApp(id: string): Promise<boolean> {
    return this.database.transaction(async (database) => {
      await database.delete("platform_access_policies", { where: { app_id: id } });
      return (await database.delete("platform_apps", { where: { id } })).rowsAffected > 0;
    });
  }

  async listAppSecrets<T>(appId: string): Promise<T[]> {
    return (await this.database.select("platform_secrets", {
      where: { app_id: appId },
      orderBy: [{ field: "name", direction: "asc" }],
    })) as T[];
  }

  async listSharedEnvironment<T>(): Promise<T[]> {
    return (await this.database.select("platform_shared_environment", {
      orderBy: [{ field: "name", direction: "asc" }],
    })) as T[];
  }

  async listSharedSecrets<T>(): Promise<T[]> {
    return (await this.database.select("platform_shared_secrets", {
      orderBy: [{ field: "name", direction: "asc" }],
    })) as T[];
  }

  async setSharedEnvironment(name: string, value: string): Promise<void> {
    await this.database.upsert(
      "platform_shared_environment",
      { name, value, updated_at: new Date().toISOString() },
      { conflict: ["name"], update: ["value", "updated_at"] },
    );
  }

  async setSharedSecret(name: string, encryptedValue: string): Promise<void> {
    await this.database.upsert(
      "platform_shared_secrets",
      { name, encrypted_value: encryptedValue, updated_at: new Date().toISOString() },
      { conflict: ["name"], update: ["encrypted_value", "updated_at"] },
    );
  }

  async setAppSecret(appId: string, name: string, encryptedValue: string): Promise<void> {
    await this.database.upsert(
      "platform_secrets",
      {
        app_id: appId,
        name,
        encrypted_value: encryptedValue,
        updated_at: new Date().toISOString(),
      },
      { conflict: ["app_id", "name"], update: ["encrypted_value", "updated_at"] },
    );
  }

  async getToolOAuth<T>(name: string): Promise<T | undefined> {
    const rows = await this.database.select("platform_tool_oauth", { where: { name }, limit: 1 });
    return rows[0] as T | undefined;
  }

  async setToolOAuth(name: string, encryptedToken: string): Promise<void> {
    await this.database.upsert(
      "platform_tool_oauth",
      { name, encrypted_token: encryptedToken, updated_at: new Date().toISOString() },
      { conflict: ["name"], update: ["encrypted_token", "updated_at"] },
    );
  }

  async deleteToolOAuth(name: string): Promise<boolean> {
    return (
      (await this.database.delete("platform_tool_oauth", { where: { name } })).rowsAffected > 0
    );
  }

  async deleteSharedEnvironment(name: string): Promise<boolean> {
    return (
      (await this.database.delete("platform_shared_environment", { where: { name } }))
        .rowsAffected > 0
    );
  }

  async deleteSharedSecret(name: string): Promise<boolean> {
    return (
      (await this.database.delete("platform_shared_secrets", { where: { name } })).rowsAffected > 0
    );
  }

  async deleteAppSecret(appId: string, name: string): Promise<boolean> {
    return (
      (await this.database.delete("platform_secrets", { where: { app_id: appId, name } }))
        .rowsAffected > 0
    );
  }

  async end(): Promise<void> {
    await this.closeDatabase?.();
  }
}
