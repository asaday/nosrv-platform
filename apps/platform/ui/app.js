import {
  bindDismissibleDetails,
  createApi,
  formatPlatformRole,
  renderAppIcon,
  renderUserAvatar,
} from "./common.js";

const appsElement = document.querySelector("#apps");
const notice = document.querySelector("#notice");
const authDialog = document.querySelector("#auth-dialog");
const cliHelpDialog = document.querySelector("#cli-help-dialog");
let authenticated = false;
let currentRole = null;
let currentUser = null;
let authMode = null;

function loginReturnTo() {
  const value = new URLSearchParams(window.location.search).get("returnTo");
  return value?.startsWith("/") && !value.startsWith("//") ? value : "/_platform/ui/";
}

function finishLocalLogin() {
  const returnTo = loginReturnTo();
  if (returnTo !== "/_platform/ui/") {
    window.location.replace(returnTo);
    return true;
  }
  return false;
}

const api = createApi();

function permissionBadges(permissions) {
  if (!permissions) return [];
  const definitions = [];
  if (permissions === "*") {
    definitions.push({
      label: "All permissions",
      kind: "all",
      title: "Node permission sandbox disabled",
    });
  } else {
    const read = permissions.filesystem?.read ?? [];
    const write = permissions.filesystem?.write ?? [];
    if (read.length) definitions.push({ label: "FS read", kind: "read", title: read.join("\n") });
    if (write.length)
      definitions.push({ label: "FS write", kind: "write", title: write.join("\n") });
    if (permissions.childProcess) {
      definitions.push({
        label: "Child process",
        kind: "child",
        title: "Can launch host child processes",
      });
    }
  }
  return definitions.map(({ label, kind, title }) => {
    const badge = document.createElement("span");
    badge.className = "permissions-badge permission-" + kind;
    badge.textContent = label;
    badge.title = title;
    return badge;
  });
}

function renderApp(app) {
  const article = document.createElement("article");
  article.className = "app";

  const identity = document.createElement("div");
  identity.className = "identity";
  const appUrl = `${app.routePrefix}/`;
  const appIcon = document.createElement("a");
  appIcon.className = "app-icon";
  appIcon.href = appUrl;
  appIcon.target = "_blank";
  appIcon.rel = "noopener";
  appIcon.ariaLabel = `Open ${app.name}`;
  const configuredIcon = app.meta?.icon;
  renderAppIcon(appIcon, {
    name: app.name,
    icon: configuredIcon,
    routePrefix: app.routePrefix,
  });
  const appIconShell = document.createElement("div");
  appIconShell.className = "app-icon-shell";
  const statusDot = document.createElement("span");
  statusDot.className = `app-status-dot ${app.status}`;
  statusDot.setAttribute("role", "status");
  statusDot.ariaLabel = `Status: ${app.status}`;
  statusDot.title = app.status;
  appIconShell.append(appIcon, statusDot);
  const identityText = document.createElement("div");
  const name = document.createElement("h3");
  const nameLink = document.createElement("a");
  nameLink.className = "app-name-link";
  nameLink.href = appUrl;
  nameLink.target = "_blank";
  nameLink.rel = "noopener";
  nameLink.textContent = app.name;
  name.append(nameLink);
  const accessBadge = document.createElement("span");
  accessBadge.className = `access-role-badge access-role-${app.accessRole}`;
  accessBadge.textContent =
    app.accessRole === "owner"
      ? "Owner"
      : app.accessRole === "editor"
        ? "Editor"
        : app.accessRole === "admin"
          ? "Platform admin"
          : "Viewer";
  name.append(" ", accessBadge);
  for (const badge of permissionBadges(app.permissions)) name.append(" ", badge);
  if (app.linked || !app.activeVersionId) {
    const badge = document.createElement("span");
    badge.className = "linked-badge";
    badge.textContent = "Linked";
    name.append(" ", badge);
  }
  const link = document.createElement("a");
  link.className = "app-route";
  link.href = appUrl;
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = app.routePrefix;
  identityText.append(name);
  if (app.meta?.description) {
    const description = document.createElement("p");
    description.className = "app-description";
    description.textContent = app.meta.description;
    identityText.append(description);
  }
  identityText.append(link);
  identity.append(appIconShell, identityText);

  const actions = document.createElement("div");
  actions.className = "actions";
  if (app.status !== "running") {
    const state = document.createElement("div");
    state.className = `state ${app.status}`;
    state.textContent = app.status;
    actions.append(state);
  }
  if (app.manageable !== false) {
    const manage = document.createElement("a");
    manage.className = "button-link primary";
    manage.href = `/_platform/ui/apps/${encodeURIComponent(app.id)}`;
    manage.textContent = "Manage";
    actions.append(manage);
  }
  article.append(identity, actions);
  return article;
}

const accessGroups = [
  { role: "owner", title: "Owned by you" },
  { role: "editor", title: "Editable by you" },
  { role: "admin", title: null },
  { role: "viewer", title: "Available to you" },
];

function renderAppGroups(apps) {
  for (const group of accessGroups) {
    const matches = apps
      .filter((app) => app.accessRole === group.role)
      .sort((left, right) => left.name.localeCompare(right.name));
    if (!matches.length) continue;
    const section = document.createElement("section");
    section.className = "app-group";
    const list = document.createElement("div");
    list.className = "app-group-list";
    matches.forEach((app) => list.append(renderApp(app)));
    if (group.title) {
      const heading = document.createElement("h2");
      heading.className = "app-group-title";
      heading.textContent = group.title;
      section.append(heading);
    }
    section.append(list);
    appsElement.append(section);
  }
}

async function load() {
  const data = await api("/apps");
  appsElement.replaceChildren();
  if (!data.apps.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "No apps have been deployed yet.";
    appsElement.append(empty);
    return;
  }
  renderAppGroups(data.apps);
  const requestedAppId = new URLSearchParams(location.search).get("app");
  if (requestedAppId) {
    const requestedApp = data.apps.find((app) => app.id === requestedAppId);
    if (requestedApp) {
      location.replace(`/_platform/ui/apps/${encodeURIComponent(requestedApp.id)}`);
    }
  }
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

async function loadPlatformInfo() {
  const { platform } = await api("/info");
  const origin = window.location.origin;
  document.querySelector("#create-command").textContent = [
    "nosrv create my-app",
    "cd my-app",
    "npm install",
    "nosrv dev",
  ].join("\n");
  document.querySelector("#deploy-command").textContent = [
    `nosrv login --url "${origin}"`,
    "nosrv whoami",
    "nosrv deploy",
  ].join("\n");
  document.querySelector("#operate-command").textContent = [
    "nosrv list",
    "nosrv info <app-name>",
    "nosrv logs <app-name>",
    "nosrv restart <app-name>",
  ].join("\n");
  document.querySelector("#configure-command").textContent = [
    "nosrv versions <app-name>",
    "nosrv activate <app-name> <version-id>",
    "nosrv secrets list <app-name>",
    "nosrv secrets set <app-name> <secret-name>",
  ].join("\n");
  document.querySelector("#link-command").textContent = "nosrv link <platform-path>";
  document.querySelector("#linked-guide").hidden = !platform.linkedApps;
  document.querySelector("#studio-link").hidden =
    !platform.studioEnabled || !["admin", "app_manager"].includes(currentRole);
  document.querySelector("#info-url").textContent = origin;
  document.querySelector("#info-db").textContent = platform.backends.db;
  document.querySelector("#info-kv").textContent = platform.backends.kv;
  document.querySelector("#info-upload-limit").textContent = formatBytes(platform.uploadLimitBytes);
  document.querySelector("#info-unrestricted").textContent = platform.unrestrictedApps
    ? "Allowed"
    : "Disabled";
  if (new URLSearchParams(location.search).has("cli-help")) cliHelpDialog.showModal();
}

function updateAuthUi() {
  const currentUserElement = document.querySelector("#current-user");
  const displayName = currentUser?.name || currentUser?.email || "Platform operator";
  currentUserElement.textContent = displayName;
  document.querySelector("#current-role").textContent = formatPlatformRole(currentRole);
  renderUserAvatar(document.querySelector("#user-avatar"), currentUser);
  const userMenu = document.querySelector("#user-menu");
  userMenu.hidden = !authenticated;
  if (userMenu.hidden) userMenu.open = false;
  document.querySelector("#logout-button").hidden = authMode === "none";
  document.querySelector("#account-menu-separator").hidden = authMode === "none";
  const authButton = document.querySelector("#auth-button");
  authButton.hidden = authMode === "none" || authenticated;
  document.querySelector("[data-close-auth]").hidden = !authenticated;
  document.querySelector("#platform-settings-link").hidden = currentRole !== "admin";
}

function closeCliHelp() {
  cliHelpDialog.close();
  if (new URLSearchParams(location.search).has("cli-help")) {
    history.replaceState(null, "", location.pathname);
  }
}

document.querySelector("#cli-help-button").addEventListener("click", () => {
  document.querySelector("#user-menu").open = false;
  cliHelpDialog.showModal();
});
document.querySelector("[data-close-cli-help]").addEventListener("click", closeCliHelp);
cliHelpDialog.addEventListener("click", (event) => {
  if (event.target === cliHelpDialog) closeCliHelp();
});
cliHelpDialog.addEventListener("cancel", () => {
  if (new URLSearchParams(location.search).has("cli-help")) {
    history.replaceState(null, "", location.pathname);
  }
});

document.querySelector("#auth-button").addEventListener("click", async () => {
  if (authMode === "none") return;
  authDialog.showModal();
});
document.querySelector("#logout-button").addEventListener("click", async () => {
  await api("/auth/session", { method: "DELETE" });
  authenticated = false;
  currentRole = null;
  currentUser = null;
  updateAuthUi();
  appsElement.replaceChildren();
  authDialog.showModal();
});
bindDismissibleDetails(document.querySelector("#user-menu"));
document.querySelector("[data-close-auth]").addEventListener("click", () => authDialog.close());
document.querySelector("#oidc-login").addEventListener("click", () => {
  window.location.href = `/_platform/auth?returnTo=${encodeURIComponent(loginReturnTo())}`;
});
document.querySelector("#local-login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector("button");
  const errorElement = document.querySelector("#local-login-error");
  const data = new FormData(form);
  submit.disabled = true;
  errorElement.textContent = "";
  try {
    const session = await api("/auth/local", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: data.get("username"), password: data.get("password") }),
    });
    authenticated = true;
    currentRole = session.role;
    currentUser = session.user;
    form.reset();
    authDialog.close();
    updateAuthUi();
    if (finishLocalLogin()) return;
    await loadPlatformInfo();
    await load();
  } catch (error) {
    errorElement.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});
document.querySelector("#local-setup-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector("button");
  const errorElement = document.querySelector("#local-setup-error");
  const data = new FormData(form);
  submit.disabled = true;
  errorElement.textContent = "";
  try {
    const session = await api("/auth/local/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: data.get("username"),
        password: data.get("password"),
        passwordConfirmation: data.get("passwordConfirmation"),
      }),
    });
    authenticated = true;
    currentRole = session.role;
    currentUser = session.user;
    form.reset();
    authDialog.close();
    updateAuthUi();
    if (finishLocalLogin()) return;
    await loadPlatformInfo();
    await load();
  } catch (error) {
    errorElement.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});
async function initialize() {
  const authConfig = await api("/auth/config");
  authMode = authConfig.mode;
  const oidcLogin = document.querySelector("#oidc-login");
  const localLogin = document.querySelector("#local-login-form");
  const localSetup = document.querySelector("#local-setup-form");
  localSetup.hidden = authConfig.mode !== "local" || !authConfig.setupRequired;
  localLogin.hidden = authConfig.mode !== "local" || authConfig.setupRequired;
  document.querySelector("#oidc-login-actions").hidden = authConfig.mode !== "oidc";
  oidcLogin.disabled = authConfig.mode !== "oidc";
  if (authConfig.mode === "oidc") {
    const providerName = authConfig.providerName || "OIDC";
    oidcLogin.textContent = `Continue with ${providerName}`;
    document.querySelector("#auth-hint").textContent =
      `${providerName} will be used to verify your identity.`;
  }
  if (authConfig.mode === "local") {
    document.querySelector("#auth-hint").textContent = authConfig.setupRequired
      ? "Create the local Platform administrator account."
      : "Sign in with the local Platform administrator account.";
  } else if (authConfig.mode !== "oidc") {
    document.querySelector("#auth-hint").textContent =
      "Authentication is disabled by the Platform operator.";
  }
  const session = await api("/auth/session");
  authenticated = session.authenticated;
  currentRole = session.role ?? null;
  currentUser = session.user ?? null;
  updateAuthUi();
  if (!authenticated) {
    authDialog.showModal();
    return;
  }
  await loadPlatformInfo();
  await load();
}

initialize().catch((error) => {
  notice.textContent = error.message;
});
setInterval(() => load().catch(() => {}), 5000);
