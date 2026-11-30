import { defineApp, type NosrvApp } from "@nosrv/core";
import { serveStaticFile } from "nosrv/runtime/static-files";

export function createPlatformAdminApp(uiDirectory: string): NosrvApp {
  return defineApp({
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/") url.pathname = "/index.html";
      if (/^\/apps\/[^/]+\/?$/.test(url.pathname)) url.pathname = "/app-detail.html";
      if (/^\/settings(?:\/(?:status|access|tools|environment|audit))?\/?$/.test(url.pathname))
        url.pathname = "/settings.html";
      const assetRequest = new Request(url, { method: request.method, headers: request.headers });
      return (
        (await serveStaticFile(assetRequest, uiDirectory, { cacheControl: "no-cache" })) ??
        Response.json({ error: "Not Found" }, { status: 404 })
      );
    },
  });
}
