import {
  $,
  bindDismissibleDetails,
  createApi,
  definitionRow,
  emptyMessage,
  formatDate,
  formatPlatformRole,
  jsonRequest,
  renderAppIcon,
  renderUserAvatar,
  runControl,
} from "./common.js";

const appId = decodeURIComponent(
  location.pathname.match(/\/_platform\/ui\/apps\/([^/]+)/)?.[1] ?? "",
);
const state = {
  detail: null,
  capabilities: {},
  authMode: "none",
  currentVisibility: null,
  pollTimer: null,
};

const appSections = new Set([
  "overview",
  "access",
  "members",
  "configuration",
  "logs",
  "deployments",
  "activity",
  "danger-zone",
]);

let auditCursor;
let auditLoaded = false;

function auditLabel(action) {
  return action
    .split(/[._]/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ");
}

function renderAuditEntries(entries, append = false) {
  const container = $("#app-audit-log");
  if (!append) container.replaceChildren();
  if (!entries.length && !append) {
    container.append(emptyMessage("No administrative changes recorded yet."));
    return;
  }
  for (const entry of entries) {
    const row = document.createElement("div");
    row.className = "resource-row audit-row";
    const info = document.createElement("div");
    const action = document.createElement("strong");
    const detail = document.createElement("small");
    const metadata = Object.entries(entry.metadata ?? {})
      .map(([key, value]) => `${key}: ${value}`)
      .join(" · ");
    action.textContent = auditLabel(entry.action);
    detail.textContent = `${entry.resourceType} ${entry.resourceId}${metadata ? ` · ${metadata}` : ""}`;
    const actor = document.createElement("div");
    const identity = document.createElement("span");
    const time = document.createElement("small");
    identity.textContent = entry.actor.name || entry.actor.email || entry.actor.id;
    time.textContent = formatDate(entry.createdAt);
    info.append(action, detail);
    actor.append(identity, time);
    row.append(info, actor);
    container.append(row);
  }
}

async function refreshAudit({ append = false } = {}) {
  const query = append && auditCursor ? `?cursor=${encodeURIComponent(auditCursor)}` : "";
  const page = await api(`/apps/${appId}/audit-logs${query}`);
  renderAuditEntries(page.entries, append);
  auditCursor = page.nextCursor;
  auditLoaded = true;
  $("#load-more-app-audit").hidden = !auditCursor;
}

function currentSection() {
  const section = decodeURIComponent(location.hash.slice(1));
  return appSections.has(section) ? section : "overview";
}

function showCurrentSection() {
  let section = currentSection();
  const requestedNav = document.querySelector(`[data-app-nav="${section}"]`);
  if (!requestedNav || requestedNav.hidden) section = "overview";
  for (const nav of document.querySelectorAll("[data-app-nav]")) {
    const active = nav.dataset.appNav === section;
    nav.classList.toggle("active", active);
    if (active) nav.setAttribute("aria-current", "page");
    else nav.removeAttribute("aria-current");
  }
  for (const page of document.querySelectorAll("[data-app-page]")) {
    page.hidden = page.dataset.appPage !== section;
  }
}

const api = createApi({
  onUnauthorized() {
    location.assign(
      `/_platform/auth?returnTo=${encodeURIComponent(location.pathname + location.search)}`,
    );
  },
});

function notice(message, kind = "success") {
  const element = $("#page-notice");
  $("#page-notice-message").textContent = message;
  element.dataset.kind = kind;
  element.hidden = false;
  if (kind === "error") element.focus({ preventScroll: true });
  if (kind === "success")
    setTimeout(() => {
      if ($("#page-notice-message").textContent === message) element.hidden = true;
    }, 5000);
}

function run(control, task, success) {
  return runControl(control, task, {
    onSuccess: () => success && notice(success),
    onError: (error) => notice(error.message, "error"),
  });
}

function actionButton(label, action, className = "") {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.className = className;
  element.addEventListener("click", () => run(element, action));
  return element;
}

function permissionSummary(permissions) {
  if (permissions === "*") return "All host permissions";
  if (!permissions) return "None";
  const parts = [];
  if (permissions.filesystem?.read?.length)
    parts.push(`Filesystem read (${permissions.filesystem.read.length})`);
  if (permissions.filesystem?.write?.length)
    parts.push(`Filesystem write (${permissions.filesystem.write.length})`);
  if (permissions.childProcess) parts.push("Child processes");
  return parts.join(" · ") || "None";
}

function setIcon(app) {
  const container = $("#app-icon");
  renderAppIcon(container, {
    name: app.name,
    icon: app.meta?.icon,
    routePrefix: app.routePrefix,
  });
}

function renderHeader(app) {
  document.title = `${app.name} · nosrv Platform`;
  $("#breadcrumb-name").textContent = app.name;
  $("#app-title").textContent = app.name;
  $("#app-description").textContent = app.meta?.description || "No description provided.";
  const route = $("#app-route");
  route.href = `${app.routePrefix}/`;
  route.textContent = app.routePrefix;
  const state = $("#app-state");
  state.className = `status-pill status-${app.status}`;
  state.textContent = app.status;
  setIcon(app);

  const actions = $("#lifecycle-actions");
  actions.replaceChildren();
  if (app.actions?.restart)
    actions.append(
      actionButton("Restart", () =>
        confirmAction(
          "Restart App",
          `Restart ${app.name}? Active requests may be interrupted while instances restart.`,
          async () => {
            await api(`/apps/${app.id}/restart`, { method: "POST" });
            await refreshDetail();
            notice("Restart requested.");
          },
          { confirmLabel: "Restart App" },
        ),
      ),
    );
  if (app.actions?.stop)
    actions.append(
      actionButton(
        "Stop",
        () =>
          confirmAction(
            "Stop App",
            `Stop ${app.name}? It will remain unavailable until it is started again.`,
            async () => {
              await api(`/apps/${app.id}/stop`, { method: "POST" });
              await refreshDetail();
              notice("Stop requested.");
            },
            { confirmLabel: "Stop App", danger: true },
          ),
        "lifecycle-stop",
      ),
    );
  if (app.actions?.start)
    actions.append(
      actionButton(
        "Start",
        async () => {
          await api(`/apps/${app.id}/start`, { method: "POST" });
          await refreshDetail();
          notice("Start requested.");
        },
        "primary",
      ),
    );
}

function renderOverview(app) {
  const owners =
    app.owners?.map((owner) => owner.name || owner.email || owner.id).join(", ") ||
    "Platform administrators";
  $("#overview-list").replaceChildren(
    definitionRow("App ID", app.id),
    definitionRow("Route", app.routePrefix),
    definitionRow("Type", app.activeVersionId ? "Deployed" : "Linked"),
    definitionRow("Owners", owners),
    definitionRow("Active version", app.activeDigest?.slice(0, 24) || "Linked source"),
    definitionRow("Created", formatDate(app.createdAt)),
    definitionRow("Updated", formatDate(app.updatedAt)),
    definitionRow("Started", formatDate(app.runtime.startedAt)),
    definitionRow("Versions", String(app.versionCount)),
    definitionRow("Timezone", app.configuration.timezone || "Runtime local"),
    definitionRow("Public assets", app.configuration.public ? "Yes" : "No"),
    definitionRow("Private resources", app.configuration.resources ? "Yes" : "No"),
  );
  const permission = permissionSummary(app.configuration.permissions);
  const callout = $("#permission-callout");
  callout.hidden = permission === "None";
  callout.textContent = `Elevated runtime access: ${permission}`;
}

function renderConfiguration(app) {
  const environment = $("#environment");
  environment.replaceChildren();
  const entries = Object.entries(app.configuredEnvironment ?? {});
  if (!entries.length)
    environment.append(emptyMessage("No environment values declared in nosrv.yaml."));
  for (const [name, value] of entries) {
    const row = document.createElement("div");
    row.className = "key-row";
    const key = document.createElement("code");
    const val = document.createElement("span");
    key.textContent = name;
    val.textContent = value;
    row.append(key, val);
    environment.append(row);
  }
  renderSecrets(app.secrets);
}

function renderSecrets(secrets) {
  const list = $("#secrets");
  list.replaceChildren();
  if (!secrets.length) list.append(emptyMessage("No secrets configured."));
  for (const secret of secrets) {
    const row = document.createElement("div");
    row.className = "resource-row";
    const info = document.createElement("div");
    const name = document.createElement("code");
    const updated = document.createElement("small");
    name.textContent = secret.name;
    updated.textContent = `Updated ${formatDate(secret.updatedAt)}`;
    info.append(name, updated);
    row.append(
      info,
      actionButton(
        "Delete",
        () =>
          confirmAction(
            "Delete secret",
            `Delete ${secret.name}? The secret value cannot be recovered, and a running App will restart.`,
            async () => {
              await api(`/apps/${appId}/secrets/${encodeURIComponent(secret.name)}`, {
                method: "DELETE",
              });
              await refreshDetail();
            },
            { confirmLabel: "Delete secret", danger: true },
          ),
        "danger",
      ),
    );
    list.append(row);
  }
}

async function refreshLogs() {
  const data = await api(`/apps/${appId}/logs?limit=300`);
  $("#detail-logs").textContent = data.logs.length ? data.logs.join("\n") : "No logs yet.";
  $("#logs-meta").textContent = data.truncated
    ? "Showing the latest 300 entries. Earlier entries are not displayed."
    : `${data.logs.length} log entries`;
}

function analyticsCard(label, value) {
  const card = document.createElement("div");
  const heading = document.createElement("span");
  const output = document.createElement("strong");
  heading.textContent = label;
  output.textContent = value;
  card.append(heading, output);
  return card;
}

function renderAnalyticsChart(series) {
  const container = $("#analytics-chart");
  container.replaceChildren();
  if (!series.length) return container.append(emptyMessage("No requests in this range."));
  const width = 800;
  const height = 180;
  const maximum = Math.max(...series.map((point) => point.requests), 1);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "Request volume over time");
  const points = series.map((point, index) => {
    const x = series.length === 1 ? width / 2 : (index / (series.length - 1)) * width;
    const y = height - 12 - (point.requests / maximum) * (height - 24);
    return `${x},${y}`;
  });
  const area = document.createElementNS(svg.namespaceURI, "polygon");
  area.setAttribute("points", `0,${height} ${points.join(" ")} ${width},${height}`);
  area.setAttribute("class", "analytics-area");
  const line = document.createElementNS(svg.namespaceURI, "polyline");
  line.setAttribute("points", points.join(" "));
  line.setAttribute("class", "analytics-line");
  svg.append(area, line);
  container.append(svg);
}

async function refreshAnalytics() {
  const days = Number($("#analytics-range").value);
  const to = new Date();
  const from = new Date(to.getTime() - days * 24 * 60 * 60 * 1000);
  const interval = days > 7 ? "day" : "hour";
  try {
    const data = await api(
      `/apps/${appId}/analytics?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}&interval=${interval}`,
    );
    const analytics = data.analytics;
    const summary = analytics.summary;
    $("#analytics-block").hidden = false;
    $("#analytics-meta").textContent =
      `${formatDate(analytics.from)} – ${formatDate(analytics.to)}`;
    $("#analytics-summary").replaceChildren(
      analyticsCard("Requests", summary.requests.toLocaleString()),
      analyticsCard("Unique users", summary.uniqueUsers.toLocaleString()),
      analyticsCard("Error rate", `${(summary.errorRate * 100).toFixed(1)}%`),
      analyticsCard("Average latency", `${summary.averageLatencyMs} ms`),
      analyticsCard("p95 latency", `${summary.p95LatencyMs} ms`),
    );
    renderAnalyticsChart(analytics.series);
    const users = $("#analytics-users");
    users.replaceChildren();
    if (!analytics.users.length) users.append(emptyMessage("No authenticated user activity."));
    for (const user of analytics.users) {
      const row = document.createElement("div");
      row.className = "resource-row";
      const info = document.createElement("div");
      const principal = document.createElement("code");
      const activity = document.createElement("small");
      principal.textContent = user.principalId || "Anonymous";
      activity.textContent = `${user.requests.toLocaleString()} requests · ${user.errors.toLocaleString()} errors · last ${formatDate(user.lastActive)}`;
      info.append(principal, activity);
      row.append(info);
      users.append(row);
    }
  } catch (error) {
    if (error.status === 404) {
      $("#analytics-block").hidden = true;
      $("#refresh-analytics").hidden = true;
      $("#analytics-range").closest("label").hidden = true;
      return;
    }
    throw error;
  }
}

async function refreshVersions() {
  if (!state.detail.activeVersionId) {
    $("#deployments-nav").hidden = true;
    showCurrentSection();
    return;
  }
  $("#deployments-nav").hidden = false;
  showCurrentSection();
  const data = await api(`/apps/${appId}/versions`);
  const list = $("#versions");
  list.replaceChildren();
  if (!data.versions.length) list.append(emptyMessage("No deployment history."));
  for (const version of data.versions) {
    const active = version.id === state.detail.activeVersionId;
    const row = document.createElement("div");
    row.className = `resource-row${active ? " resource-row-active" : ""}`;
    const info = document.createElement("div");
    const digest = document.createElement("code");
    const metadata = document.createElement("small");
    digest.textContent = version.digest;
    metadata.textContent = `${formatDate(version.createdAt)} · ${permissionSummary(version.permissions)}`;
    info.append(digest, metadata);
    if (active) {
      const badge = document.createElement("span");
      badge.className = "inline-badge";
      badge.textContent = "Active";
      row.append(info, badge);
    } else {
      row.append(
        info,
        actionButton("Activate", () =>
          confirmAction(
            "Activate deployment",
            `Activate ${version.digest.slice(0, 20)}… and restart the App?`,
            async () => {
              await api(`/apps/${appId}/versions/${version.id}/activate`, { method: "POST" });
              await refreshAll();
            },
          ),
        ),
      );
    }
    list.append(row);
  }
}

async function refreshAccess() {
  if (state.authMode !== "oidc") {
    $("#access-content").hidden = true;
    $("#access-unavailable").hidden = false;
    return;
  }
  const [access, members] = await Promise.all([
    api(`/apps/${appId}/access`),
    api(`/apps/${appId}/members`),
  ]);
  const editable = Boolean(state.capabilities.members && members.editable);
  state.currentVisibility = access.visibility;
  $("#app-visibility").value = access.visibility;
  $("#app-visibility").disabled = !editable;
  for (const form of document.querySelectorAll(".member-add-form")) form.hidden = !editable;
  $("#viewer-form").hidden = !editable;
  $("#viewer-section").hidden = access.visibility !== "restricted";

  const groupedMembers = {
    owner: members.members.filter((member) => member.role === "owner"),
    editor: members.members.filter((member) => member.role === "editor"),
  };
  for (const [roleName, listId] of [
    ["owner", "#owners"],
    ["editor", "#editors"],
  ]) {
    const memberList = $(listId);
    memberList.replaceChildren();
    if (!groupedMembers[roleName].length)
      memberList.append(emptyMessage(`No ${roleName}s assigned.`));
    for (const member of groupedMembers[roleName]) {
      const row = document.createElement("div");
      row.className = "resource-row";
      const value = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = member.user.name || member.user.email || member.user.id;
      const email = document.createElement("small");
      email.textContent = member.user.email || member.user.id;
      value.append(name, email);
      row.append(value);
      if (editable)
        row.append(
          actionButton(
            "Remove",
            () =>
              confirmAction(
                "Remove member",
                `Remove ${name.textContent} from this App?`,
                async () => {
                  await api(`/apps/${appId}/members/${member.user.id}`, { method: "DELETE" });
                  await refreshAccess();
                },
                { confirmLabel: "Remove member", danger: true },
              ),
            "danger",
          ),
        );
      memberList.append(row);
    }
  }

  const rules = $("#viewer-rules");
  rules.replaceChildren();
  if (!access.rules.length) rules.append(emptyMessage("No restricted audience rules."));
  for (const rule of access.rules) {
    const row = document.createElement("div");
    row.className = "resource-row";
    const value = document.createElement("code");
    value.textContent = `${rule.kind}: ${rule.value}`;
    row.append(value);
    if (editable)
      row.append(
        actionButton(
          "Delete",
          async () => {
            await api(`/apps/${appId}/access/${rule.id}`, { method: "DELETE" });
            await refreshAccess();
          },
          "danger",
        ),
      );
    rules.append(row);
  }
}

function confirmAction(title, message, action, { confirmLabel = "Confirm", danger = false } = {}) {
  const dialog = $("#confirm-dialog");
  const confirm = $("#confirm-action");
  $("#confirm-title").textContent = title;
  $("#confirm-message").textContent = message;
  confirm.textContent = confirmLabel;
  confirm.classList.toggle("danger", danger);
  dialog.showModal();
  return new Promise((resolve, reject) => {
    dialog.addEventListener("close", async function closed() {
      dialog.removeEventListener("close", closed);
      if (dialog.returnValue !== "confirm") return resolve(false);
      try {
        await action();
        resolve(true);
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function refreshDetail() {
  const data = await api(`/apps/${appId}`);
  state.detail = data.app;
  state.capabilities = data.capabilities;
  state.authMode = data.authMode;
  renderHeader(state.detail);
  renderOverview(state.detail);
  renderConfiguration(state.detail);
  $("#access-nav").hidden = state.authMode !== "oidc";
  $("#members-nav").hidden = state.authMode !== "oidc";
  $("#delete-app").hidden = !state.capabilities.delete;
  $("#danger-zone-nav").hidden = !state.capabilities.delete;
  showCurrentSection();
}

async function refreshAll() {
  await refreshDetail();
  await Promise.all([refreshLogs(), refreshAnalytics(), refreshVersions(), refreshAccess()]);
}

function bindForms() {
  $("#secret-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const button = form.querySelector("button");
    run(
      button,
      async () => {
        await api(
          `/apps/${appId}/secrets/${encodeURIComponent(values.get("name"))}`,
          jsonRequest("PUT", { value: values.get("value") }),
        );
        form.reset();
        await refreshDetail();
      },
      "Secret saved. The App was restarted if it was running.",
    );
  });
  for (const form of document.querySelectorAll(".member-add-form")) {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const values = new FormData(form);
      const role = form.dataset.memberRole;
      run(
        form.querySelector("button"),
        async () => {
          await api(
            `/apps/${appId}/members`,
            jsonRequest("POST", { email: values.get("email"), role }),
          );
          form.reset();
          await refreshAccess();
        },
        `${role === "owner" ? "Owner" : "Editor"} added.`,
      );
    });
  }
  $("#viewer-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    run(
      form.querySelector("button"),
      async () => {
        await api(
          `/apps/${appId}/access`,
          jsonRequest("POST", { kind: values.get("kind"), value: values.get("value") }),
        );
        form.reset();
        await refreshAccess();
      },
      "Viewer rule added.",
    );
  });
  $("#app-visibility").addEventListener("change", (event) => {
    const previous = state.currentVisibility;
    run(
      event.currentTarget,
      async () => {
        try {
          await api(
            `/apps/${appId}/access/visibility`,
            jsonRequest("PUT", { visibility: event.currentTarget.value }),
          );
          await refreshAccess();
        } catch (error) {
          event.currentTarget.value = previous;
          throw error;
        }
      },
      "Visibility updated.",
    );
  });
  $("#refresh-logs").addEventListener("click", (event) =>
    run(event.currentTarget, refreshLogs, "Logs refreshed."),
  );
  $("#refresh-analytics").addEventListener("click", (event) =>
    run(event.currentTarget, refreshAnalytics, "Analytics refreshed."),
  );
  $("#analytics-range").addEventListener("change", () =>
    refreshAnalytics().catch((error) => notice(error.message, "error")),
  );
  $("#delete-app").addEventListener("click", (event) =>
    run(event.currentTarget, () =>
      confirmAction(
        "Delete App",
        `Permanently remove ${state.detail.name} from this Platform?`,
        async () => {
          await api(`/apps/${appId}`, { method: "DELETE" });
          location.assign("/_platform/ui/");
        },
        { confirmLabel: "Delete App", danger: true },
      ),
    ),
  );
}

$("#dismiss-notice").addEventListener("click", () => {
  $("#page-notice").hidden = true;
});

window.addEventListener("hashchange", () => {
  showCurrentSection();
  if (currentSection() === "activity" && !auditLoaded) {
    refreshAudit().catch((error) => notice(error.message, "error"));
  }
});

async function initialize() {
  if (!appId) throw new Error("Invalid App URL");
  const [session, platform] = await Promise.all([api("/auth/session"), api("/info")]);
  if (!session.authenticated)
    return location.assign(`/_platform/auth?returnTo=${encodeURIComponent(location.pathname)}`);
  const displayName = session.user?.name || session.user?.email || "";
  $("#current-user").textContent = displayName;
  $("#current-role").textContent = formatPlatformRole(session.role);
  renderUserAvatar($("#user-avatar"), session.user);
  $("#user-menu").hidden = false;
  $("#platform-settings-link").hidden = session.role !== "admin";
  $("#studio-link").hidden =
    !platform.platform.studioEnabled || !["admin", "app_manager"].includes(session.role);
  bindForms();
  $("#load-more-app-audit").addEventListener("click", (event) =>
    run(event.currentTarget, () => refreshAudit({ append: true })),
  );
  await refreshAll();
  $("#detail-loading").hidden = true;
  $("#detail-content").hidden = false;
  showCurrentSection();
  if (currentSection() === "activity") await refreshAudit();
  const poll = async () => {
    try {
      await refreshDetail();
    } finally {
      state.pollTimer = setTimeout(poll, 10000);
    }
  };
  state.pollTimer = setTimeout(poll, 10000);
}

$("#logout-button").addEventListener("click", async () => {
  clearTimeout(state.pollTimer);
  await api("/auth/session", { method: "DELETE" });
  location.assign("/_platform/ui/");
});
bindDismissibleDetails($("#user-menu"));
initialize().catch((error) => {
  $("#detail-loading").hidden = true;
  notice(error.message, "error");
});
