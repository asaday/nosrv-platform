# nosrv Platform

Run and operate small [nosrv Apps](https://github.com/asaday/nosrv) on your own infrastructure. Platform handles deployment, routing, identity, secrets, schedules, logs, and version rollback. Apps use the portable `Request`, `Response`, and `ctx` contract from the published `nosrv` packages.

## Start locally

Use Docker Compose, or Node.js 24 and npm for host development. Generate a local encryption key once and keep it with the Platform data backups:

```bash
mkdir -p deploy/secrets
(umask 077; set -C; openssl rand -base64 32 | tr '+/' '-_' | tr -d '=' > deploy/secrets/local-master-key)
docker compose up --build
```

Open <http://127.0.0.1:3100/_platform/ui/> and create the local administrator. From a nosrv App checkout:

```bash
npx nosrv login --url http://127.0.0.1:3100
npx nosrv deploy
```

The local evaluation profile binds to loopback, persists SQLite and App data in `platform-data`, and permits unrestricted Apps. Only deploy trusted Apps. For production, review the [security model](docs/platform.md) and [operations guide](docs/operations.md).

## Deployment profiles

- `compose.yaml`: single-node Platform with local login.
- `compose.oidc.yaml`: local evaluation with a development OIDC issuer. Open the Platform at `http://localhost:3100` for this profile.
- `compose.scaled.yaml`: replicated evaluation with PostgreSQL, Redis, S3-compatible storage, and Caddy. Generate the additional local secret with `(umask 077; set -C; openssl rand -hex 32 > deploy/secrets/local-internal-secret)`, then run `docker compose -f compose.scaled.yaml up --build --scale platform=2`.
- `deploy/systemd/`: [direct Linux service](docs/platform.md#linux-service-with-systemd).

Studio is a separate, optional service and is not shipped or started here. See [external Studio integration](docs/platform.md#studio) for the Platform-side proxy and Preview contract.

## Development

After generating the local encryption key above, run `npm ci` and `npm run dev`. The host profile listens at <http://127.0.0.1:3101/_platform/ui/> and stores state in `.nosrv/host`. Run `npm run check` for formatting, type checking, and tests.

## License

Copyright (c) 2026 nagisaworks. Licensed under the [Apache License, Version 2.0](LICENSE).
