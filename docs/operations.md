# Operating nosrv Platform

This guide covers persistent state, backup, upgrades, logs, and routine recovery. Exact commands depend on whether the installation uses Docker volumes, host paths, PostgreSQL, Redis, S3, or GCS.

## Know what owns the data

The Platform configuration selected by `NOSRV_CONFIG` determines the stateful backends. Record the active configuration and secret-file locations as part of the installation.

In the default single-node layout, persistent state includes:

| Data              | Default location or volume       | Purpose                                                  |
| ----------------- | -------------------------------- | -------------------------------------------------------- |
| Platform database | `/var/lib/nosrv/platform.sqlite` | Apps, versions, auth, policies, sessions, instance state |
| App data          | `/var/lib/nosrv/apps/<APP_ID>/`  | SQLite DB, SQLite KV, filesystem objects, runtime logs   |
| Artifacts         | `/var/lib/nosrv/artifacts`       | Immutable deployed bundles                               |
| Access analytics  | `/var/lib/nosrv/analytics`       | Compressed request records when analytics is enabled     |
| Master key        | configured secret file           | Encrypts stored App secrets                              |

Container paths may live in named volumes instead of visible host directories. Use `docker volume inspect` to identify their actual ownership; do not treat a rebuilt image as a backup.

In a replicated installation, PostgreSQL owns Platform state and App databases, Redis owns App KV, and S3 or GCS owns Artifacts and App objects. Runtime Artifact caches are disposable.

Access analytics use a separate filesystem root or object bucket. The Platform deletes segments
older than `analytics.retentionDays` (180 days by default). For S3, GCS, or compatible storage,
also configure a bucket lifecycle rule with the same retention period so expiration does not depend
only on a running Platform process. Analytics are operational telemetry and can be excluded from
disaster-recovery backups when historical reporting is not required.

## Backup

A usable backup must contain all authoritative backends from a compatible point in time and the secret material needed to decrypt stored values.

For a single-node installation:

1. Stop Platform, or use storage-specific snapshot methods that guarantee a consistent SQLite and filesystem view.
2. Back up the Platform data volume or `/var/lib/nosrv` tree.
3. Back up the Platform configuration and referenced secret files through a secure secret-management process.
4. Keep the master key with recovery material. Losing it makes encrypted App secrets unrecoverable; exposing it compromises them.

For a replicated installation:

- use PostgreSQL-native consistent backups and test point-in-time recovery when enabled;
- include every Artifact and App object bucket, its versioning or retention policy, and lifecycle configuration;
- decide whether Redis KV is authoritative and configure persistence and backup accordingly;
- preserve Platform configuration, credentials, internal trust secret, and master key separately from ordinary data backups.

Changing a capability backend does not migrate data. Treat backend replacement as a planned migration, not a configuration-only update.

## Restore

Restore into an isolated environment first:

1. Install the same Platform version that produced the backup.
2. Restore configuration and secret references without publishing the service.
3. Restore the Platform database, App backends, and Artifact storage.
4. Verify ownership and file permissions for the service account.
5. Start backends, then Platform.
6. Check `/_platform/health`, sign in, inspect App versions and secret names, and start a non-critical App.
7. Verify an App using each configured capability before restoring external traffic.

Do not restore the Platform database without its referenced Artifacts and App data. Version records alone cannot recreate deployed bundles.

## Upgrade

Platform pins the public `nosrv` packages it consumes. Upgrade those dependencies explicitly when adopting a new App contract or Artifact format.

Before upgrading:

1. Read the changes between the installed and target revisions.
2. Run `npm run check` for a source installation or build the target container images.
3. Take and verify a backup.
4. Record the current image or source revision for rollback.
5. Test the upgrade against a restored copy of production state when the release changes storage or configuration.

For a single-node installation, stop Platform, replace the application version, install locked dependencies with `npm ci`, and restart it. For replicated installations, follow any release-specific compatibility instructions before attempting a rolling replacement; do not assume mixed versions share compatible management state.

After upgrading, verify health, login, App listing, one restart, one version activation, logs, and the capabilities used by critical Apps. If you connect an external Studio, also verify Preview and promotion.

## Logs and health

The Platform health endpoint is:

```text
GET /_platform/health
```

With Compose:

```bash
docker compose ps
docker compose logs -f platform studio
```

With systemd:

```bash
sudo systemctl status nosrv-platform nosrv-studio
sudo journalctl -u nosrv-platform -u nosrv-studio -f
```

Each running App has a recent in-memory log view and a persistent `runtime.log` in its App data area. Logs rotate at 5 MiB and retain three rotated files. Use the dashboard or CLI for recent output:

```bash
nosrv info APP_NAME
nosrv logs APP_NAME
nosrv logs APP_NAME --json
```

An unexpected App exit is restarted with bounded exponential backoff. Repeated restarts usually indicate an App startup error, unavailable capability backend, missing configuration, or incompatible Artifact. Inspect recent logs before manually restarting it again.

## Routine administration

Authenticate once for interactive CLI use:

```bash
nosrv login --url https://nosrv.example.com
nosrv whoami
```

Common operations include:

```bash
nosrv list
nosrv info todo
nosrv start todo
nosrv stop todo
nosrv restart todo
nosrv versions todo
nosrv activate todo VERSION_ID
nosrv secrets list todo
nosrv delete todo --yes
```

Secret values are never returned. Supply new values through the interactive prompt or `--stdin`, never a command argument. CI can use `NOSRV_PLATFORM_URL` and an expiring personal token in `NOSRV_TOKEN`; network reachability remains a separate deployment concern.

## Security checks

- Publish Platform through HTTPS outside local development.
- Do not expose a connected Studio listener directly.
- Restrict access until the initial local administrator is created.
- Use OIDC for multiple human identities and review access policies regularly.
- Keep master, internal, Studio integration, and OIDC secrets outside committed configuration.
- Leave `allowUnrestrictedApps` disabled unless an App has been reviewed as Platform-equivalent code.
- Review host filesystem permissions independently from App-level access policy.
- Rotate personal CLI tokens and revoke browser sessions when access changes.
- Monitor backend capacity, Artifact growth, App storage, and persistent logs.

Platform Node permissions are guardrails for trusted applications, not isolation for hostile code. Use containers, VMs, or another stronger boundary for untrusted workloads.

## Troubleshooting order

When the service is unavailable, check in this order:

1. Platform process or container health and its startup log.
2. Configuration validation errors and readability of referenced secret files.
3. Management database and shared backend connectivity.
4. Reverse-proxy routing and `server.publicUrl`.
5. Login mode, OIDC issuer metadata, callback URI, and system clock.
6. App status and recent runtime logs.
7. Presence and readability of the active Artifact.
8. Capability-specific PostgreSQL, Redis, S3, GCS, or filesystem access.

For external Studio proxy failures, check the private upstream URL and that both services read the same shared token.

See the [Platform architecture](platform.md) for backend details and the [deployment profiles](../README.md#deployment-profiles) for installation options.
