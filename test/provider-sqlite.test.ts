import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { SQLiteDatabase, SQLiteKV } from "nosrv/runtime/sqlite";

import { PlatformAuthorization, PlatformStore } from "@nosrv/platform";
test("SQLiteDatabase executes parameterized statements and returns rows", async () => {
  const db = new SQLiteDatabase(":memory:");
  try {
    await db.sql.execute(
      "CREATE TABLE messages (id INTEGER PRIMARY KEY, text TEXT, enabled INTEGER)",
    );
    const inserted = await db.sql.execute("INSERT INTO messages (text, enabled) VALUES (?, ?)", [
      "hello",
      true,
    ]);
    assert.equal(inserted.rowsAffected, 1);
    assert.equal(inserted.lastInsertId, 1);

    const result = await db.sql.query<{ id: number; text: string; enabled: number }>(
      "SELECT id, text, enabled FROM messages WHERE id = ?",
      [1],
    );
    assert.deepEqual(result.rows, [{ id: 1, text: "hello", enabled: 1 }]);
  } finally {
    db.close();
  }
});

test("SQLiteDatabase exposes a portable database timestamp", async () => {
  const db = new SQLiteDatabase(":memory:");
  try {
    assert.match(await db.currentTimestamp(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  } finally {
    db.close();
  }
});

test("SQLiteDatabase runs portable CRUD and normalizes booleans", async () => {
  const db = new SQLiteDatabase(":memory:");
  try {
    await db.ensureTable("todos", {
      id: { type: "text", primaryKey: true },
      title: { type: "text", required: true },
      completed: { type: "boolean", required: true, default: false },
      created_at: { type: "timestamp", required: true },
    });
    await db.insert("todos", {
      id: "one",
      title: "hello",
      completed: false,
      created_at: "2026-07-22T00:00:00.000Z",
    });
    assert.deepEqual(await db.select("todos", { where: { id: "one" } }), [
      {
        id: "one",
        title: "hello",
        completed: false,
        created_at: "2026-07-22T00:00:00.000Z",
      },
    ]);
    assert.deepEqual(
      await db.select("todos", { fields: ["id", "completed"], where: { id: "one" } }),
      [{ id: "one", completed: false }],
    );
    await assert.rejects(
      db.select("todos", { fields: ["missing_column"], limit: 0 }),
      /no such column/,
    );
    assert.equal(
      (await db.update("todos", { completed: true }, { where: { id: "one" } })).rowsAffected,
      1,
    );
    assert.equal((await db.select("todos", { where: { id: "one" } }))[0].completed, true);
    assert.equal((await db.delete("todos", { where: { id: "one" } })).rowsAffected, 1);
  } finally {
    db.close();
  }
});

test("SQLiteDatabase supports portable indexes, bulk writes, grouped filters, pagination, count, and exists", async () => {
  const db = new SQLiteDatabase(":memory:");
  try {
    const schema = {
      id: { type: "text", primaryKey: true },
      owner_id: { type: "text", required: true },
      status: { type: "text", required: true },
    } as const;
    await db.ensureTable("items", schema);
    await db.ensureTable("items", schema);
    await db.ensureIndex("items_owner_status", "items", {
      fields: ["owner_id", "status"],
    });
    await db.ensureIndex("items_owner_status", "items", {
      fields: ["owner_id", "status"],
    });
    assert.equal(
      (
        await db.insertMany("items", [
          { id: "one", owner_id: "a", status: "open" },
          { id: "two", owner_id: "a", status: "held" },
          { id: "three", owner_id: "b", status: "open" },
        ])
      ).rowsAffected,
      3,
    );
    const where = {
      $and: [{ owner_id: "a" }, { $or: [{ status: "open" }, { status: "held" }] }],
    } as const;
    assert.deepEqual(
      await db.select("items", {
        fields: ["id"],
        where,
        orderBy: [{ field: "id" }],
        limit: 1,
        offset: 1,
      }),
      [{ id: "two" }],
    );
    assert.equal(await db.count("items", { where }), 2);
    assert.equal(await db.exists("items", { where: { status: "missing" } }), false);
    await assert.rejects(
      db.ensureIndex("items_owner_status", "items", { fields: ["status"] }),
      /definition differs/,
    );
    await assert.rejects(
      db.ensureTable("items", { ...schema, missing: { type: "text" } }),
      /missing required column missing/,
    );
  } finally {
    db.close();
  }
});

test("SQLiteDatabase auto-generates portable integer identity values", async () => {
  const db = new SQLiteDatabase(":memory:");
  try {
    await db.ensureTable("messages", {
      id: { type: "integer", primaryKey: true, generated: "identity" },
      text: { type: "text", required: true },
    });
    const first = await db.insert("messages", { text: "hello" });
    const second = await db.insert("messages", { text: "world" });

    assert.equal(first.lastInsertId, 1);
    assert.equal(second.lastInsertId, 2);
    assert.deepEqual(await db.select("messages", { orderBy: [{ field: "id" }] }), [
      { id: 1, text: "hello" },
      { id: 2, text: "world" },
    ]);
  } finally {
    db.close();
  }
});

test("SQLiteDatabase supports composite upserts, conditional leases, and atomic rollback", async () => {
  const db = new SQLiteDatabase(":memory:");
  try {
    await db.ensureTable(
      "identities",
      {
        id: { type: "text", primaryKey: true },
        issuer: { type: "text", required: true },
        subject: { type: "text", required: true },
        email: { type: "text", required: true },
      },
      { unique: [["issuer", "subject"]] },
    );
    await db.upsert(
      "identities",
      { id: "one", issuer: "google", subject: "123", email: "old.com" },
      { conflict: ["issuer", "subject"], update: ["email"] },
    );
    await db.upsert(
      "identities",
      { id: "ignored", issuer: "google", subject: "123", email: "new.com" },
      { conflict: ["issuer", "subject"], update: ["email"] },
    );
    assert.deepEqual(await db.select("identities"), [
      { id: "one", issuer: "google", subject: "123", email: "new.com" },
    ]);

    await db.ensureTable("leases", {
      id: { type: "text", primaryKey: true },
      owner: { type: "text", required: true },
      expires_at: { type: "timestamp", required: true },
    });
    await db.insert("leases", {
      id: "app-one",
      owner: "host-a",
      expires_at: "2026-07-24T00:00:00.000Z",
    });
    const acquired = await db.transaction((tx) =>
      tx.update(
        "leases",
        { owner: "host-b", expires_at: "2026-07-24T00:02:00.000Z" },
        { where: { id: "app-one", expires_at: { lt: "2026-07-24T00:01:00.000Z" } } },
      ),
    );
    assert.equal(acquired.rowsAffected, 1);
    assert.equal(
      (
        await db.update(
          "leases",
          { owner: "host-c" },
          { where: { id: { in: ["app-one"] }, expires_at: { lte: "2026-07-24T00:01:00.000Z" } } },
        )
      ).rowsAffected,
      0,
    );
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.update("leases", { owner: "rolled-back" }, { where: { id: "app-one" } });
        throw new Error("rollback");
      }),
      /rollback/,
    );
    assert.equal((await db.select("leases", { where: { id: "app-one" } }))[0].owner, "host-b");
  } finally {
    db.close();
  }
});

test("PlatformStore uses portable domain operations and cascading rows", async () => {
  const db = new SQLiteDatabase(":memory:");
  const store = new PlatformStore(db);
  try {
    await store.initialize();
    const inserted = await store.createApp<{
      id: string;
      desired_state: string;
      created_at: string;
    }>({
      id: "app-one",
      name: "one",
      source_key: "artifacts/one.tar.gz",
      route_prefix: "/apps/one",
    });
    assert.equal(inserted.desired_state, "running");
    assert.ok(inserted.created_at);
    await store.updateApp("app-one", { source_key: "artifacts/relocated.tar.gz" });
    assert.equal(
      (await store.listApps<{ source_key: string }>())[0].source_key,
      "artifacts/relocated.tar.gz",
    );
    await store.saveVersion({
      id: "version-one",
      app_id: "app-one",
      digest: "sha256:one",
      artifact_key: "artifacts/one.tar.gz",
    });
    assert.equal((await store.listVersions("app-one")).length, 1);
    assert.equal(await store.deleteApp("app-one"), true);
    assert.equal((await store.listVersions("app-one")).length, 0);
  } finally {
    db.close();
  }
});

test("PlatformStore paginates and retains audit logs after App deletion", async () => {
  const db = new SQLiteDatabase(":memory:");
  const store = new PlatformStore(db);
  try {
    await store.initialize();
    await store.createApp({
      id: "audited-app",
      name: "audited",
      source_key: "artifacts/audited.tar.gz",
      route_prefix: "/apps/audited",
    });
    const actor = {
      id: "operator-one",
      type: "user" as const,
      email: "operator@example.com",
      role: "admin" as const,
    };
    const first = await store.appendAuditLog({
      actor,
      action: "app.create",
      resourceType: "app",
      resourceId: "audited-app",
      appId: "audited-app",
    });
    const second = await store.appendAuditLog({
      actor,
      action: "app.scale",
      resourceType: "app",
      resourceId: "audited-app",
      appId: "audited-app",
      metadata: { replicas: 2 },
    });
    const third = await store.appendAuditLog({
      actor,
      action: "access_policy.add",
      resourceType: "access_policy",
      resourceId: "app_manager",
    });
    await db.sql.execute("UPDATE platform_audit_logs SET created_at = ? WHERE id = ?", [
      "2026-01-01 00:00:00.000",
      first.id,
    ]);
    await db.sql.execute("UPDATE platform_audit_logs SET created_at = ? WHERE id = ?", [
      "2026-01-02T00:00:00.000Z",
      second.id,
    ]);
    await db.sql.execute("UPDATE platform_audit_logs SET created_at = ? WHERE id = ?", [
      "2026-01-03T00:00:00.000Z",
      third.id,
    ]);

    const pageOne = await store.listAuditLogs({ limit: 2 });
    assert.deepEqual(
      pageOne.entries.map((entry) => entry.id),
      [third.id, second.id],
    );
    assert.ok(pageOne.nextCursor);
    const pageTwo = await store.listAuditLogs({ limit: 2, cursor: pageOne.nextCursor });
    assert.deepEqual(
      pageTwo.entries.map((entry) => entry.id),
      [first.id],
    );
    assert.equal(pageTwo.entries[0]?.createdAt, "2026-01-01T00:00:00.000Z");
    assert.equal(pageTwo.nextCursor, undefined);
    assert.deepEqual(
      (await store.listAuditLogs({ appId: "audited-app" })).entries.map((entry) => entry.id),
      [second.id, first.id],
    );
    await assert.rejects(
      store.listAuditLogs({ cursor: "not-a-cursor" }),
      /Invalid audit log cursor/,
    );

    assert.equal(await store.deleteApp("audited-app"), true);
    assert.deepEqual(
      (await store.listAuditLogs({ appId: "audited-app" })).entries.map((entry) => entry.id),
      [second.id, first.id],
    );
  } finally {
    db.close();
  }
});

test("PlatformStore persists known principals, ownership, policies, sessions, and CLI authorization", async () => {
  const db = new SQLiteDatabase(":memory:");
  const store = new PlatformStore(db);
  const authorization = new PlatformAuthorization(store);
  try {
    await store.initialize();
    const user = {
      id: "manager-principal",
      issuer: "https://issuer.example",
      subject: "manager-subject",
      email: "manager@example.com",
      name: "Manager",
      thumbnail: null,
    };
    await store.createSession("session-hash", user, new Date(Date.now() + 60_000));
    assert.equal((await store.resolveSession("session-hash"))?.id, user.id);
    assert.equal((await store.principalByEmail(user.email, user.issuer))?.id, user.id);
    await store.createAccessToken("token-hash", user, "test", new Date(Date.now() + 60_000));
    assert.equal((await store.resolveAccessToken("token-hash"))?.id, user.id);

    await store.createApp({
      id: "owned-app",
      name: "owned",
      source_key: "artifacts/owned.tar.gz",
      route_prefix: "/apps/owned",
    });
    await store.setAppMembership("owned-app", user, "owner");
    assert.equal(await store.appMembership("owned-app", user.id), "owner");
    assert.deepEqual(await store.appIdsForUser(user.id), ["owned-app"]);
    const editor = {
      id: "editor-principal",
      issuer: user.issuer,
      subject: "editor-subject",
      email: "editor@example.com",
      name: "Editor",
      thumbnail: null,
    };
    await store.setAppMembership("owned-app", editor, "editor");
    assert.deepEqual(
      (await store.appMemberships("owned-app"))
        .map(({ user: member, role }) => [member.id, role])
        .sort(),
      [
        [editor.id, "editor"],
        [user.id, "owner"],
      ],
    );
    await assert.rejects(store.deleteAppMembership("owned-app", user.id), /at least one owner/);
    assert.equal(await store.deleteAppMembership("owned-app", editor.id), true);
    await store.addPolicy(
      "app_viewer",
      "email",
      "reader@example.com",
      "allow",
      user.id,
      "owned-app",
    );
    assert.equal((await store.listPolicies("app_viewer", "owned-app")).length, 1);
    assert.equal(await store.userCanAccessApp("owned-app", user), false);

    const policyUser = {
      id: "policy-principal",
      issuer: "https://issuer.example",
      subject: "policy-subject",
      email: "developer@example.com",
      groups: ["engineering", "Platform-Operators"],
      roles: ["developer"],
      name: null,
      thumbnail: null,
    };
    assert.equal(await authorization.role(policyUser), "user");
    await store.addPolicy("app_manager", "domain", "example.com", "allow", user.id);
    assert.equal(await authorization.role(policyUser), "app_manager");
    await store.addPolicy("app_manager", "email", policyUser.email, "deny", user.id);
    assert.equal(await authorization.role(policyUser), "user");
    await store.addPolicy("app_manager", "group", "engineering", "allow", user.id);
    assert.equal(await authorization.role(policyUser), "user");
    const managerRules = await store.listPolicies("app_manager");
    assert.equal(managerRules.length, 3);
    assert.equal(await store.deletePolicy(managerRules[0].id), true);

    await store.createCliAuthorization("device-hash", "ABCDEF1234", new Date(Date.now() + 60_000));
    assert.equal(await store.takeCliAuthorization("device-hash"), "pending");
    assert.equal(await store.approveCliAuthorization("ABCDEF1234", user), true);
    assert.deepEqual(JSON.parse(String(await store.takeCliAuthorization("device-hash"))), user);
    assert.equal(await store.takeCliAuthorization("device-hash"), undefined);
  } finally {
    db.close();
  }
});

test("PlatformStore rejects the legacy path-based schema with an actionable error", async () => {
  const db = new SQLiteDatabase(":memory:");
  try {
    await db.sql.execute(`
      CREATE TABLE platform_apps (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source_path TEXT NOT NULL,
        route_prefix TEXT NOT NULL,
        env TEXT NOT NULL DEFAULT '{}',
        desired_state TEXT NOT NULL DEFAULT 'running',
        active_version_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    const store = new PlatformStore(db);
    await assert.rejects(
      store.initialize(),
      /Incompatible Platform database schema.*new database or Docker volume/,
    );
  } finally {
    db.close();
  }
});

test("SQLiteKV persists text, bytes, deletes, expiration, and paginated lists", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "nosrv-sqlite-kv-"));
  const path = resolve(directory, "kv.sqlite");
  try {
    const first = new SQLiteKV(path);
    await first.set("text", "hello");
    await first.set("bytes", new Uint8Array([0, 1, 255]));
    first.close();

    const second = new SQLiteKV(path);
    assert.equal(await second.get("text"), "hello");
    assert.deepEqual(await second.get("bytes", { type: "bytes" }), new Uint8Array([0, 1, 255]));
    await second.delete("text");
    assert.equal(await second.get("text"), null);
    await second.set("item:a", "one");
    await second.set("item:b", "two", { expirationTtl: 60 });
    await second.set("other", "three");
    const firstPage = await second.list({ prefix: "item:", limit: 1 });
    assert.deepEqual(firstPage.keys, [{ key: "item:a" }]);
    assert.equal(firstPage.complete, false);
    assert.equal(typeof firstPage.cursor, "string");
    const secondPage = await second.list({ prefix: "item:", limit: 1, cursor: firstPage.cursor });
    assert.equal(secondPage.keys[0].key, "item:b");
    assert.equal(typeof secondPage.keys[0].expiresAt, "number");
    assert.equal(secondPage.complete, true);
    second.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
