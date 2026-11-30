import assert from "node:assert/strict";
import test from "node:test";
import { PostgresDatabase, postgresParameters, postgresSchemaName } from "@nosrv/postgres";
import { RedisKV } from "@nosrv/redis";
import { SQLiteDatabase } from "nosrv/runtime/sqlite";
import { PlatformStore } from "@nosrv/platform";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

test("PostgreSQL schema names isolate and sanitize App IDs", () => {
  assert.equal(
    postgresSchemaName("123e4567-e89b-12d3-a456-426614174000"),
    "nosrv_123e4567_e89b_12d3_a456_426614174000",
  );
});

test("PostgreSQL provider translates portable ordered parameters", () => {
  assert.equal(
    postgresParameters("SELECT '?' AS literal, value FROM items WHERE id = ? AND name = ? -- ?\n"),
    "SELECT '?' AS literal, value FROM items WHERE id = $1 AND name = $2 -- ?\n",
  );
});

test("PostgreSQL transactions use one client and commit or roll back", async () => {
  const statements: string[] = [];
  let releases = 0;
  const client = {
    async query(sql: string) {
      statements.push(sql);
      return { rows: [], rowCount: 1 };
    },
    release() {
      releases += 1;
    },
  };
  const pool = {
    async query(sql: string) {
      statements.push(sql);
      return { rows: [], rowCount: 0 };
    },
    async connect() {
      return client;
    },
    async end() {},
  };
  const db = new PostgresDatabase("", "app-a", pool as never);
  await db.transaction((tx) =>
    tx.update(
      "leases",
      { owner: "host-b" },
      { where: { id: "app-one", expires_at: { lt: "2026-07-24T00:00:00.000Z" } } },
    ),
  );
  assert.deepEqual(statements.slice(1), [
    'SET search_path TO "nosrv_app_a"',
    "BEGIN",
    'UPDATE "leases" SET "owner" = $1 WHERE "id" = $2 AND "expires_at" < $3',
    "COMMIT",
  ]);
  await assert.rejects(
    db.transaction(async (tx) => {
      await tx.delete("leases", { where: { id: "app-one" } });
      throw new Error("rollback");
    }),
    /rollback/,
  );
  assert.deepEqual(statements.slice(-4), [
    'SET search_path TO "nosrv_app_a"',
    "BEGIN",
    'DELETE FROM "leases" WHERE "id" = $1',
    "ROLLBACK",
  ]);
  assert.equal(releases, 2);
  await db.close();
});

test("RedisKV prefixes every App key", async () => {
  const values = new Map<string, string>();
  const client = {
    isReady: true,
    isOpen: true,
    async connect() {},
    async get(key: string) {
      return values.get(key) ?? null;
    },
    async set(key: string, value: string) {
      values.set(key, value);
      return "OK";
    },
    async del(key: string) {
      return values.delete(key) ? 1 : 0;
    },
    async scan() {
      return { cursor: "0", keys: [...values.keys()] };
    },
    async pTTL() {
      return -1;
    },
    async quit() {
      return "OK";
    },
  };
  const kv = new RedisKV("", "nosrv:app-a:", client as never);
  await kv.set("shared-name", "value");
  assert.equal(values.has("nosrv:app-a:shared-name"), true);
  assert.equal(await kv.get("shared-name"), "value");
  assert.deepEqual(await kv.list({ prefix: "shared", limit: 10 }), {
    keys: [{ key: "shared-name" }],
    complete: true,
  });
  await kv.delete("shared-name");
  assert.equal(values.size, 0);
});

test("Runtime slots allow replicas while keeping one owner per slot", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "nosrv-platform-lease-"));
  const database = new SQLiteDatabase(resolve(root, "platform.sqlite"));
  const store = new PlatformStore(database, () => database.close());
  try {
    await store.initialize();
    await store.createApp({
      id: "app-one",
      name: "one",
      source_key: "artifacts/one.tar.gz",
      route_prefix: "/apps/one",
      env: "{}",
      desired_state: "running",
    });
    const first = await store.acquireRuntimeSlot(
      "app-one",
      0,
      "version-one",
      "host-a",
      "http://host-a:8080",
      100,
    );
    assert.equal(first.acquired, true);
    const occupied = await store.acquireRuntimeSlot(
      "app-one",
      0,
      "version-one",
      "host-b",
      "http://host-b:8080",
      100,
    );
    assert.equal(occupied.acquired, false);
    const replica = await store.acquireRuntimeSlot(
      "app-one",
      1,
      "version-one",
      "host-b",
      "http://host-b:8080",
      100,
    );
    assert.equal(replica.acquired, true);
    const instances = await store.runtimeInstances<{ host_id: string }>("app-one");
    assert.deepEqual(instances.map((instance) => instance.host_id).sort(), ["host-a", "host-b"]);

    const firstClaim = await store.claimSchedule("app-one", "daily", "instance-a");
    const duplicateClaim = await store.claimSchedule("app-one", "daily", "instance-b");
    assert.equal(firstClaim.claimed, true);
    assert.equal(duplicateClaim.claimed, false);
  } finally {
    await store.end();
    await rm(root, { recursive: true, force: true });
  }
});
