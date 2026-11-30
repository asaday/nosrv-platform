import {
  $,
  bindDismissibleDetails,
  createApi,
  formatDate,
  formatPlatformRole,
  jsonRequest,
  renderUserAvatar,
  runControl,
} from "./common.js";

const notice = $("#settings-notice");
const api = createApi({
  onUnauthorized: () =>
    location.assign(`/_platform/auth?returnTo=${encodeURIComponent(location.pathname)}`),
});

function button(label, action, className = "") {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.className = className;
  element.addEventListener("click", () => {
    notice.textContent = "";
    runControl(element, action, { onError: (error) => (notice.textContent = error.message) });
  });
  return element;
}

function currentSection() {
  return (
    location.pathname.match(/\/settings\/(status|access|tools|environment|audit)\/?$/)?.[1] ??
    "status"
  );
}

let auditCursor;

function auditLabel(action) {
  return action
    .split(/[._]/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ");
}

function renderAuditEntries(entries, append = false) {
  const container = $("#audit-log");
  if (!append) container.replaceChildren();
  if (!entries.length && !append) {
    const empty = document.createElement("p");
    empty.className = "settings-empty";
    empty.textContent = "No administrative changes recorded yet.";
    container.append(empty);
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
  const page = await api(`/audit-logs${query}`);
  renderAuditEntries(page.entries, append);
  auditCursor = page.nextCursor;
  $("#load-more-audit").hidden = !auditCursor;
}

function formatBytes(value) {
  if (!Number.isFinite(value)) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${Number.isInteger(size) ? size : size.toFixed(1)} ${units[unit]}`;
}

async function refreshStatus(info, auth) {
  const platform = info.platform;
  $("#status-platform-url").textContent = location.origin;
  $("#status-auth").textContent =
    { local: "Local accounts", oidc: "OIDC", none: "Disabled" }[auth.mode] ?? auth.mode;
  $("#status-database").textContent = platform.backends.db;
  $("#status-kv").textContent = platform.backends.kv;
  $("#status-storage").textContent = platform.backends.storage;
  $("#status-upload-limit").textContent = formatBytes(platform.uploadLimitBytes);
  $("#status-studio").textContent = platform.studioEnabled ? "Enabled" : "Disabled";
  $("#status-linked-apps").textContent = platform.linkedApps ? "Enabled" : "Disabled";
  $("#status-unrestricted-apps").textContent = platform.unrestrictedApps
    ? "Allowed"
    : "Not allowed";

  const status = $("#platform-health");
  const detail = $("#platform-health-detail");
  try {
    await api("/health");
    status.textContent = "Operational";
    status.className = "status-pill status-running";
    detail.textContent = "Control plane and database are responding.";
  } catch (error) {
    status.textContent = "Unavailable";
    status.className = "status-pill status-failed";
    detail.textContent = error.message;
  }
}

function renderSharedRows(container, values, kind) {
  container.replaceChildren();
  if (!values.length) {
    const empty = document.createElement("p");
    empty.className = "settings-empty";
    empty.textContent = `No shared ${kind} configured.`;
    container.append(empty);
    return;
  }
  for (const item of values) {
    const row = document.createElement("div");
    row.className = "version";
    const info = document.createElement("div");
    const name = document.createElement("code");
    name.textContent = kind === "environment" ? `${item.name}=${item.value}` : item.name;
    const date = document.createElement("small");
    date.textContent = `Updated ${formatDate(item.updatedAt)}`;
    info.append(name, date);
    row.append(
      info,
      button(
        "Delete",
        async () => {
          if (!confirm(`Delete shared ${item.name}?`)) return;
          const resource = kind === "environment" ? "environment" : "secrets";
          await api(`/shared/${resource}/${encodeURIComponent(item.name)}`, { method: "DELETE" });
          await refreshEnvironment();
        },
        "danger",
      ),
    );
    container.append(row);
  }
}

async function refreshEnvironment() {
  const data = await api("/shared");
  renderSharedRows($("#shared-environment"), data.environment, "environment");
  renderSharedRows($("#shared-secrets"), data.secrets, "secrets");
}

async function refreshTools() {
  const { tools } = await api("/tools");
  const container = $("#platform-tools");
  container.replaceChildren();
  if (!tools.length) {
    const empty = document.createElement("p");
    empty.className = "settings-empty";
    empty.textContent = "No Platform tools configured.";
    container.append(empty);
  }
  for (const tool of tools) {
    const row = document.createElement("div");
    row.className = "version";
    const info = document.createElement("div");
    const name = document.createElement("code");
    name.textContent = tool.name;
    const status = document.createElement("small");
    status.textContent = tool.auth
      ? tool.auth.connected
        ? `Connected · ${tool.tools.length} tools`
        : "Not connected"
      : tool.available
        ? `${tool.tools.length} tools available`
        : "Unavailable";
    info.append(name, status);
    row.append(info);
    if (tool.auth) {
      row.append(
        button(
          tool.auth.connected ? "Reconnect" : "Connect",
          async () => {
            const result = await api(`/tools/${encodeURIComponent(tool.name)}/oauth/start`, {
              method: "POST",
            });
            location.assign(result.authorizationUrl);
          },
          "primary",
        ),
      );
      if (tool.auth.connected) {
        row.append(
          button(
            "Disconnect",
            async () => {
              if (!confirm(`Disconnect ${tool.name}?`)) return;
              await api(`/tools/${encodeURIComponent(tool.name)}/oauth`, { method: "DELETE" });
              await refreshTools();
            },
            "danger",
          ),
        );
      }
    }
    container.append(row);
  }
}

function renderAccessPolicies(rules) {
  for (const list of document.querySelectorAll("[data-policy-rules]")) {
    const scopedRules = rules.filter((rule) => rule.scope === list.dataset.policyRules);
    list.replaceChildren();
    if (!scopedRules.length) {
      const empty = document.createElement("p");
      empty.className = "settings-empty";
      empty.textContent = "No rules configured.";
      list.append(empty);
      continue;
    }
    for (const rule of scopedRules) {
      const row = document.createElement("div");
      row.className = "version";
      const value = document.createElement("code");
      value.textContent = `${rule.effect} ${rule.kind}: ${rule.value}`;
      row.append(
        value,
        button(
          "Delete",
          async () => {
            await api(`/access-policies/${rule.id}`, { method: "DELETE" });
            await refreshAccess();
          },
          "danger",
        ),
      );
      list.append(row);
    }
  }
}

async function refreshAccess() {
  const policy = await api("/access-policies");
  renderAccessPolicies(policy.rules);
}

function bindForms() {
  for (const form of document.querySelectorAll("[data-policy-form]")) {
    const syncPlaceholder = () => {
      form.elements.value.placeholder =
        {
          domain: "example.com\nanother.example",
          group: "engineering\nplatform-operators",
          role: "developer\noperator",
        }[form.elements.kind.value] ?? "user@example.com\nanother@example.com";
    };
    form.elements.kind.addEventListener("change", syncPlaceholder);
    syncPlaceholder();
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const data = new FormData(form);
      const submit = form.querySelector("button");
      submit.disabled = true;
      notice.textContent = "";
      try {
        await api(
          "/access-policies",
          jsonRequest("POST", {
            scope: form.dataset.policyForm,
            kind: data.get("kind"),
            value: data.get("value"),
            effect: data.get("effect"),
          }),
        );
        form.reset();
        syncPlaceholder();
        await refreshAccess();
      } catch (error) {
        notice.textContent = error.message;
      } finally {
        submit.disabled = false;
      }
    });
  }
  for (const [selector, resource] of [
    ["#shared-env-form", "environment"],
    ["#shared-secret-form", "secrets"],
  ]) {
    $(selector).addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const data = new FormData(form);
      const submit = form.querySelector("button");
      submit.disabled = true;
      notice.textContent = "";
      try {
        await api(
          `/shared/${resource}/${encodeURIComponent(data.get("name"))}`,
          jsonRequest("PUT", { value: data.get("value") }),
        );
        form.reset();
        await refreshEnvironment();
      } catch (error) {
        notice.textContent = error.message;
      } finally {
        submit.disabled = false;
      }
    });
  }
}

async function initialize() {
  const [session, info, auth] = await Promise.all([
    api("/auth/session"),
    api("/info"),
    api("/auth/config"),
  ]);
  if (!session.authenticated) {
    location.assign(`/_platform/auth?returnTo=${encodeURIComponent(location.pathname)}`);
    return;
  }
  if (session.role !== "admin") {
    location.assign("/_platform/ui/");
    return;
  }
  const section = currentSection();
  if (section === "access" && auth.mode !== "oidc") {
    location.replace("/_platform/ui/settings/status");
    return;
  }
  $("#studio-link").hidden = !info.platform.studioEnabled;
  const displayName = session.user?.name || session.user?.email || "Platform operator";
  $("#current-user").textContent = displayName;
  $("#current-role").textContent = formatPlatformRole(session.role);
  renderUserAvatar($("#user-avatar"), session.user);
  $("#user-menu").hidden = false;
  $("#logout-button").hidden = auth.mode === "none";
  $("#logout-separator").hidden = auth.mode === "none";
  if (auth.mode !== "oidc") $('[data-settings-nav="access"]').hidden = true;
  $(`[data-settings-nav="${section}"]`).classList.add("active");
  $(`[data-settings-page="${section}"]`).hidden = false;
  bindForms();
  if (section === "status") await refreshStatus(info, auth);
  if (section === "access") await refreshAccess();
  if (section === "tools") await refreshTools();
  if (section === "environment") await refreshEnvironment();
  if (section === "audit") await refreshAudit();
}

$("#load-more-audit").addEventListener("click", (event) =>
  runControl(event.currentTarget, () => refreshAudit({ append: true }), {
    onError: (error) => (notice.textContent = error.message),
  }),
);

$("#logout-button").addEventListener("click", async () => {
  await api("/auth/session", { method: "DELETE" });
  location.assign("/_platform/ui/");
});
bindDismissibleDetails($("#user-menu"));

initialize().catch((error) => (notice.textContent = error.message));
