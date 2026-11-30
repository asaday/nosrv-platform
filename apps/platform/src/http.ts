import type { IncomingMessage, ServerResponse } from "node:http";

export function json(response: ServerResponse, status: number, body: unknown): void {
  const encoded = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(encoded),
  });
  response.end(encoded);
}

export function requestHasBody(method: string | undefined): boolean {
  return method !== "GET" && method !== "HEAD";
}

export function toWebRequest(request: IncomingMessage, url: URL): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) value.forEach((entry) => headers.append(name, entry));
    else if (value !== undefined) headers.set(name, value);
  }
  return new Request(url, {
    method: request.method,
    headers,
    body: requestHasBody(request.method) ? request : undefined,
    duplex: requestHasBody(request.method) ? "half" : undefined,
  } as RequestInit);
}

export async function sendWebResponse(
  response: ServerResponse,
  webResponse: Response,
): Promise<void> {
  response.statusCode = webResponse.status;
  webResponse.headers.forEach((value, name) => response.setHeader(name, value));
  if (!webResponse.body) {
    response.end();
    return;
  }
  response.end(Buffer.from(await webResponse.arrayBuffer()));
}

export function normalizeRoutePrefix(value: string, allowStudio = false): string {
  let prefix = value.trim();
  if (!prefix.startsWith("/")) prefix = `/${prefix}`;
  prefix = prefix.replace(/\/+$/, "");
  if (!prefix || prefix === "/") throw new Error("routePrefix must not claim the platform root");
  if (/[?#\\]/.test(prefix)) throw new Error("routePrefix must be a URL path");
  if (prefix === "/_platform" || prefix.startsWith("/_platform/")) {
    throw new Error("routePrefix is reserved by the control plane");
  }
  if (!allowStudio && (prefix === "/_studio" || prefix.startsWith("/_studio/"))) {
    throw new Error("routePrefix is reserved for Studio previews");
  }
  return prefix;
}

export function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function appRouteRedirect(url: URL, prefix: string, method = "GET"): string | undefined {
  if ((method === "GET" || method === "HEAD") && url.pathname === prefix) {
    return `${prefix}/${url.search}`;
  }
  return undefined;
}

export function staticMountRedirect(url: URL, prefix: string, method = "GET"): string | undefined {
  if ((method === "GET" || method === "HEAD") && url.pathname === prefix) {
    return `${prefix}/${url.search}`;
  }
  return undefined;
}
