import * as oidc from "oidc-provider";

const issuer = process.env.NOSRV_DEV_OIDC_ISSUER ?? "http://oidc.localhost:9009";
const port = Number(new URL(issuer).port || 9009);
const redirectUri =
  process.env.NOSRV_DEV_OIDC_REDIRECT_URI ?? "http://localhost:3100/_platform/auth/oidc/callback";

const developmentAccounts = [
  {
    id: "admin",
    email: "admin@example.test",
    name: "Development Admin",
    groups: ["platform-admins", "employees"],
    roles: ["admin"],
  },
  {
    id: "admin2",
    email: "admin2@example.test",
    name: "Development Admin 2",
    groups: ["platform-admins", "employees"],
    roles: ["admin"],
  },
  {
    id: "manager",
    email: "manager@example.test",
    name: "Development App Manager",
    groups: ["app-managers", "employees"],
    roles: ["developer"],
  },
  {
    id: "manager2",
    email: "manager2@example.test",
    name: "Development App Manager 2",
    groups: ["app-managers", "employees"],
    roles: ["developer"],
  },
  {
    id: "developer",
    email: "developer@example.test",
    name: "Development Engineer",
    groups: ["engineering", "employees"],
    roles: ["developer"],
  },
  {
    id: "operator",
    email: "operator@example.test",
    name: "Development Operator",
    groups: ["engineering", "platform-operators", "employees"],
    roles: ["developer", "operator"],
  },
  {
    id: "user",
    email: "user@example.test",
    name: "Development User",
    groups: ["employees"],
    roles: ["viewer"],
  },
  {
    id: "viewer",
    email: "viewer@example.test",
    name: "Development Viewer",
    groups: ["employees"],
    roles: ["viewer"],
  },
  {
    id: "contractor",
    email: "contractor@partner.test",
    name: "Development Contractor",
    groups: ["contractors"],
    roles: ["viewer"],
  },
  {
    id: "blocked",
    email: "blocked@example.test",
    name: "Development Blocked User",
    groups: ["employees", "blocked-users"],
    roles: ["viewer", "suspended"],
  },
  {
    id: "outsider",
    email: "outsider@external.test",
    name: "Development Outsider",
    groups: [],
    roles: [],
  },
];

const accounts = new Map(developmentAccounts.map((account) => [account.id, account]));

function findAccount(idOrEmail) {
  const normalized = idOrEmail.toLowerCase();
  return [...accounts.values()].find(
    (account) =>
      account.id.toLowerCase() === normalized || account.email.toLowerCase() === normalized,
  );
}

const provider = new oidc.Provider(issuer, {
  clients: [
    {
      client_id: "nosrv-platform",
      client_secret: "nosrv-development-only",
      redirect_uris: [redirectUri],
      response_types: ["code"],
      grant_types: ["authorization_code"],
      token_endpoint_auth_method: "client_secret_post",
    },
  ],
  claims: {
    openid: ["sub"],
    email: ["email", "email_verified"],
    profile: ["name", "groups", "roles"],
  },
  async findAccount(_context, id) {
    const account = findAccount(id);
    if (!account) return undefined;
    return {
      accountId: account.id,
      async claims() {
        return {
          sub: account.id,
          email: account.email,
          email_verified: true,
          name: account.name,
          groups: account.groups,
          roles: account.roles,
        };
      },
    };
  },
  features: {
    devInteractions: { enabled: true },
  },
});

provider.listen(port, "0.0.0.0", () => {
  console.log(`nosrv development OIDC provider listening at ${issuer}`);
  console.log("Development accounts (enter an ID or email at the login prompt):");
  for (const account of developmentAccounts) {
    console.log(
      `- ${account.id}: ${account.email}; groups=${account.groups.join(",") || "-"}; roles=${account.roles.join(",") || "-"}`,
    );
  }
});
