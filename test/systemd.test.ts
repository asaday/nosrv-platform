import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";

test("systemd unit runs the Platform with persistent state and graceful shutdown", async () => {
  const unit = await readFile("deploy/systemd/nosrv-platform.service", "utf8");
  assert.match(unit, /^User=nosrv$/m);
  assert.match(unit, /^WorkingDirectory=\/opt\/nosrv$/m);
  assert.doesNotMatch(unit, /^EnvironmentFile=/m);
  assert.match(unit, /^Environment=NOSRV_CONFIG=\/etc\/nosrv\/platform\.yaml$/m);
  assert.match(unit, /^ExecStart=\/usr\/bin\/node apps\/platform\/src\/server\.ts$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^KillMode=mixed$/m);
  assert.match(unit, /^StateDirectory=nosrv$/m);
});

test("local Platform profiles boot independently of Studio and use a local secret", async () => {
  const compose = parse(await readFile("compose.yaml", "utf8"));
  assert.deepEqual(Object.keys(compose.services), ["platform"]);
  assert.equal(compose.services.platform.depends_on, undefined);
  assert.equal(compose.services.platform.build.additional_contexts, undefined);
  assert.match(compose.services.platform.ports[0], /^127\.0\.0\.1:/);
  const composeConfig = compose.services.platform.environment.NOSRV_CONFIG.replace(
    /^\/opt\/nosrv\//,
    "",
  );
  const config = parse(await readFile(composeConfig, "utf8"));
  assert.equal(config.studio, undefined);
  assert.equal(config.auth.mode, "local");
  assert.equal(config.secrets.masterKeyFile, "/run/secrets/secrets-master-key");
  assert.equal(compose.secrets["secrets-master-key"].file, "./deploy/secrets/local-master-key");

  const host = parse(await readFile("deploy/platform-host.yaml", "utf8"));
  assert.equal(host.studio, undefined);
  assert.equal(host.server.host, "127.0.0.1");
  assert.equal(host.auth.mode, "local");
  assert.equal(host.secrets.masterKeyFile, "deploy/secrets/local-master-key");
});
