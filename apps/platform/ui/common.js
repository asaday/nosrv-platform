export const $ = (selector, root = document) => root.querySelector(selector);

export function createApi({ onUnauthorized } = {}) {
  return async function api(path, options = {}) {
    const response = await fetch(`/_platform${path}`, options);
    if (response.status === 401 && onUnauthorized) onUnauthorized();
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      const error = new Error(body.error || `Request failed (${response.status})`);
      error.status = response.status;
      throw error;
    }
    return response.status === 204 ? null : response.json();
  };
}

export function jsonRequest(method, body) {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export function formatDate(value) {
  return value ? new Date(value).toLocaleString() : "—";
}

export function definitionRow(label, value) {
  const row = document.createElement("div");
  const term = document.createElement("dt");
  const description = document.createElement("dd");
  term.textContent = label;
  description.textContent = value;
  row.append(term, description);
  return row;
}

export function emptyMessage(message, className = "empty-compact") {
  const element = document.createElement("p");
  element.className = className;
  element.textContent = message;
  return element;
}

export function formatPlatformRole(role) {
  return (
    {
      admin: "Platform administrator",
      app_manager: "App manager",
      user: "Platform user",
    }[role] ?? "Platform user"
  );
}

export function renderAppIcon(container, { name, icon, routePrefix }) {
  const fallback = icon || name.slice(0, 1).toUpperCase();
  container.replaceChildren();
  if (icon && !icon.startsWith("/")) {
    container.textContent = icon;
    return;
  }

  const candidates = icon
    ? [`${routePrefix}${icon}`]
    : ["favicon.ico", "favicon.svg", "favicon.png"].map((file) => `${routePrefix}/${file}`);
  const image = document.createElement("img");
  image.alt = "";
  let index = 0;
  image.addEventListener("error", () => {
    index += 1;
    if (index < candidates.length) image.src = candidates[index];
    else {
      container.replaceChildren();
      container.textContent = fallback;
    }
  });
  image.src = candidates[index];
  container.append(image);
}

function renderUserAvatarFallback(container) {
  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute(
    "d",
    "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm0 2c-4.42 0-8 2.24-8 5v1h16v-1c0-2.76-3.58-5-8-5Z",
  );
  icon.append(path);
  container.replaceChildren(icon);
}

export function renderUserAvatar(container, user) {
  container.replaceChildren();
  if (!user?.thumbnail) {
    renderUserAvatarFallback(container);
    return;
  }
  const image = document.createElement("img");
  image.alt = "";
  image.referrerPolicy = "no-referrer";
  image.addEventListener("error", () => {
    renderUserAvatarFallback(container);
  });
  image.src = user.thumbnail;
  container.append(image);
}

export function bindDismissibleDetails(element) {
  document.addEventListener("click", (event) => {
    if (element.open && !element.contains(event.target)) element.open = false;
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && element.open) {
      element.open = false;
      element.querySelector("summary")?.focus();
    }
  });
}

export async function runControl(control, task, { onSuccess, onError } = {}) {
  control.disabled = true;
  try {
    const result = await task();
    onSuccess?.(result);
    return result;
  } catch (error) {
    onError?.(error);
    return undefined;
  } finally {
    control.disabled = false;
  }
}
