import assert from "node:assert/strict";
import test from "node:test";
import { SQLiteDatabase } from "nosrv/runtime/sqlite";
import { PlatformAuthorization, PlatformStore } from "@nosrv/platform";

const user = (id: string, email: string) => ({
  id,
  issuer: "https://issuer.example",
  subject: id,
  email,
  name: null,
  thumbnail: null,
});

test("PlatformAuthorization centralizes roles, management, deployment, visibility, and App access", async () => {
  const database = new SQLiteDatabase(":memory:");
  const store = new PlatformStore(database);
  const authorization = new PlatformAuthorization(store, ["bootstrap@example.com"]);
  try {
    await store.initialize();
    await store.createApp({
      id: "app-one",
      name: "one",
      source_key: "artifacts/one.tar.gz",
      route_prefix: "/apps/one",
    });

    const bootstrap = user("bootstrap", "bootstrap@example.com");
    const manager = user("manager", "manager@example.com");
    const viewer = { ...user("viewer", "viewer@example.com"), groups: ["readers"] };
    const editor = user("editor", "editor@example.com");
    const outsider = user("outsider", "outsider@example.net");
    await store.addPolicy("app_manager", "email", manager.email, "allow", bootstrap.id);
    await store.addPolicy("app_viewer", "group", "readers", "allow", bootstrap.id, "app-one");
    await store.setAppMembership("app-one", manager, "owner");
    await store.setAppMembership("app-one", editor, "editor");

    const adminPrincipal = await authorization.principal(bootstrap);
    const managerPrincipal = await authorization.principal(manager);
    const viewerPrincipal = await authorization.principal(viewer);
    const editorPrincipal = await authorization.principal(editor);
    const outsiderPrincipal = await authorization.principal(outsider);

    assert.equal(adminPrincipal.role, "admin");
    assert.equal(managerPrincipal.role, "app_manager");
    assert.equal(viewerPrincipal.role, "user");
    assert.equal(authorization.isAdmin(adminPrincipal), true);
    assert.equal(authorization.canCreateApp(managerPrincipal), true);
    assert.equal(authorization.canDeploy(managerPrincipal), true);
    assert.equal(authorization.canDeploy(viewerPrincipal), false);
    assert.equal(await authorization.canManageApp(managerPrincipal, "app-one", "manage"), true);
    assert.equal(await authorization.canManageApp(managerPrincipal, "app-one", "delete"), true);
    assert.equal(await authorization.canManageApp(editorPrincipal, "app-one", "manage"), true);
    assert.equal(await authorization.canManageApp(editorPrincipal, "app-one", "delete"), false);
    assert.equal(await authorization.canManageApp(editorPrincipal, "app-one", "members"), false);
    assert.equal(
      await authorization.canManageApp({ user: manager, role: "user" }, "app-one", "manage"),
      true,
    );
    assert.equal(await authorization.canManageApp(viewerPrincipal, "app-one", "manage"), false);
    assert.equal(await authorization.canViewApp(adminPrincipal, "app-one"), true);
    assert.equal(await authorization.canViewApp(managerPrincipal, "app-one"), true);
    assert.equal(await store.appVisibility("app-one"), "private");
    assert.equal(await authorization.canViewApp(viewerPrincipal, "app-one"), false);
    await store.setAppVisibility("app-one", "restricted");
    assert.equal(await authorization.canViewApp(viewerPrincipal, "app-one"), true);
    assert.equal(await authorization.canViewApp(editorPrincipal, "app-one"), true);
    assert.equal(await authorization.canViewApp(outsiderPrincipal, "app-one"), false);
    await store.setAppVisibility("app-one", "published");
    assert.equal(await authorization.canViewApp(outsiderPrincipal, "app-one"), true);
    assert.equal(await authorization.canViewApp(undefined, "app-one"), false);
    assert.equal(await authorization.managementAppIds(adminPrincipal), "all");
    assert.deepEqual(
      [...((await authorization.managementAppIds(managerPrincipal)) as Set<string>)],
      ["app-one"],
    );
    assert.deepEqual(
      [...((await authorization.managementAppIds(editorPrincipal)) as Set<string>)],
      ["app-one"],
    );
    assert.deepEqual(
      [...((await authorization.managementAppIds(viewerPrincipal)) as Set<string>)],
      [],
    );

    assert.equal(
      (await authorization.principal({ ...user("local", "local-admin"), issuer: "local" })).role,
      "admin",
    );
  } finally {
    database.close();
  }
});
