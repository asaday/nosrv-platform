import { createHash, randomBytes } from "node:crypto";
import type { PlatformStore } from "./store.ts";
import type { SecretCipher } from "./secrets.ts";
import type { PlatformToolConfiguration } from "./types.ts";

interface StoredToken {
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  expiresAt?: number;
  scope?: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
}

interface PendingAuthorization {
  tool: string;
  verifier: string;
  redirectUri: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  expiresAt: number;
}

type OAuthRow = { encrypted_token: string };

function base64url(value: Buffer): string {
  return value.toString("base64url");
}

async function jsonResponse(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`OAuth request failed (${response.status})`);
  const value = (await response.json()) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("OAuth server returned invalid JSON");
  }
  return value as Record<string, unknown>;
}

function endpoint(metadata: Record<string, unknown>, name: string): string {
  const value = metadata[name];
  if (typeof value !== "string" || !/^https?:\/\//.test(value)) {
    throw new Error(`OAuth metadata does not provide ${name}`);
  }
  return value;
}

export class ToolOAuth {
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly tools: Record<string, PlatformToolConfiguration>;
  private readonly store: PlatformStore;
  private readonly cipher: SecretCipher | undefined;
  private readonly publicUrl: string | undefined;

  constructor(
    tools: Record<string, PlatformToolConfiguration>,
    store: PlatformStore,
    cipher: SecretCipher | undefined,
    publicUrl: string | undefined,
  ) {
    this.tools = tools;
    this.store = store;
    this.cipher = cipher;
    this.publicUrl = publicUrl;
  }

  configured(name: string): boolean {
    return this.tools[name]?.auth?.type === "oauth";
  }

  async connected(name: string): Promise<boolean> {
    return Boolean(await this.store.getToolOAuth<OAuthRow>(name));
  }

  private configuration(
    name: string,
  ): PlatformToolConfiguration & { auth: NonNullable<PlatformToolConfiguration["auth"]> } {
    const configured = this.tools[name];
    if (!configured) throw new Error(`Platform tool is not registered: ${name}`);
    if (!configured.auth) throw new Error(`OAuth is not configured for tool: ${name}`);
    if (!this.cipher) throw new Error("secrets.masterKeyFile is required for tool OAuth");
    if (!this.publicUrl) throw new Error("server.publicUrl is required for tool OAuth");
    return configured as PlatformToolConfiguration & {
      auth: NonNullable<PlatformToolConfiguration["auth"]>;
    };
  }

  private async metadata(
    configured: PlatformToolConfiguration,
  ): Promise<{ authorization: Record<string, unknown>; scopes: string[] }> {
    if (!configured.url) throw new Error("OAuth requires an HTTP MCP URL");
    const response = await fetch(configured.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(configured.headers ?? {}) },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "nosrv-platform", version: "1" },
        },
      }),
    });
    const challenge = response.headers.get("www-authenticate") ?? "";
    const advertisedMetadata = challenge.match(/resource_metadata="([^"]+)"/i)?.[1];
    let resource: Record<string, unknown>;
    if (advertisedMetadata) {
      resource = await jsonResponse(advertisedMetadata);
    } else {
      const serverUrl = new URL(configured.url);
      const standardMetadata = new URL(serverUrl.origin);
      standardMetadata.pathname = `/.well-known/oauth-protected-resource${serverUrl.pathname}`;
      try {
        resource = await jsonResponse(standardMetadata.href);
      } catch {
        throw new Error("MCP server did not advertise or publish OAuth resource metadata");
      }
    }
    const authorizationServer = Array.isArray(resource.authorization_servers)
      ? resource.authorization_servers.find((value): value is string => typeof value === "string")
      : undefined;
    if (!authorizationServer)
      throw new Error("OAuth resource metadata has no authorization server");
    const issuer = authorizationServer.replace(/\/$/, "");
    try {
      return {
        authorization: await jsonResponse(`${issuer}/.well-known/oauth-authorization-server`),
        scopes: Array.isArray(resource.scopes_supported)
          ? resource.scopes_supported.filter((value): value is string => typeof value === "string")
          : [],
      };
    } catch {
      return {
        authorization: await jsonResponse(`${issuer}/.well-known/openid-configuration`),
        scopes: Array.isArray(resource.scopes_supported)
          ? resource.scopes_supported.filter((value): value is string => typeof value === "string")
          : [],
      };
    }
  }

  private async registerClient(
    metadata: Record<string, unknown>,
    redirectUri: string,
  ): Promise<{ clientId: string; clientSecret?: string }> {
    const registrationEndpoint = endpoint(metadata, "registration_endpoint");
    const registered = await jsonResponse(registrationEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "nosrv Platform",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "client_secret_post",
      }),
    });
    if (typeof registered.client_id !== "string" || !registered.client_id) {
      throw new Error("OAuth client registration returned no client_id");
    }
    if (registered.client_secret !== undefined && typeof registered.client_secret !== "string") {
      throw new Error("OAuth client registration returned an invalid client_secret");
    }
    return {
      clientId: registered.client_id,
      ...(registered.client_secret ? { clientSecret: registered.client_secret } : {}),
    };
  }

  async begin(name: string): Promise<string> {
    const configured = this.configuration(name);
    const discovered = await this.metadata(configured);
    const metadata = discovered.authorization;
    const state = base64url(randomBytes(24));
    const verifier = base64url(randomBytes(48));
    const challenge = base64url(createHash("sha256").update(verifier).digest());
    const redirectUri = new URL(
      `/_platform/tools/${encodeURIComponent(name)}/oauth/callback`,
      this.publicUrl,
    ).href;
    const client = configured.auth.clientId
      ? {
          clientId: configured.auth.clientId,
          ...(configured.auth.clientSecret ? { clientSecret: configured.auth.clientSecret } : {}),
        }
      : await this.registerClient(metadata, redirectUri);
    const authorizationEndpoint = endpoint(metadata, "authorization_endpoint");
    const tokenEndpoint = endpoint(metadata, "token_endpoint");
    this.pending.set(state, {
      tool: name,
      verifier,
      redirectUri,
      tokenEndpoint,
      ...client,
      expiresAt: Date.now() + 10 * 60_000,
    });
    const url = new URL(authorizationEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", client.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    const scopes = configured.auth.scopes?.length ? configured.auth.scopes : discovered.scopes;
    if (scopes.length) url.searchParams.set("scope", scopes.join(" "));
    return url.href;
  }

  async finish(name: string, code: string, state: string): Promise<void> {
    const configured = this.configuration(name);
    const pending = this.pending.get(state);
    this.pending.delete(state);
    if (!pending || pending.tool !== name || pending.expiresAt < Date.now())
      throw new Error("OAuth state is missing or expired");
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: pending.clientId,
      redirect_uri: pending.redirectUri,
      code_verifier: pending.verifier,
    });
    if (pending.clientSecret) body.set("client_secret", pending.clientSecret);
    const token = await jsonResponse(pending.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    await this.save(name, token, pending.tokenEndpoint, undefined, pending);
  }

  private async save(
    name: string,
    token: Record<string, unknown>,
    tokenEndpoint: string,
    previous?: StoredToken,
    client?: { clientId: string; clientSecret?: string },
  ): Promise<StoredToken> {
    if (typeof token.access_token !== "string")
      throw new Error("OAuth token response has no access_token");
    const stored: StoredToken = {
      accessToken: token.access_token,
      tokenType: typeof token.token_type === "string" ? token.token_type : "Bearer",
      tokenEndpoint,
      clientId: client?.clientId ?? previous!.clientId,
      ...((client?.clientSecret ?? previous?.clientSecret)
        ? { clientSecret: client?.clientSecret ?? previous?.clientSecret }
        : {}),
      ...(typeof token.refresh_token === "string"
        ? { refreshToken: token.refresh_token }
        : previous?.refreshToken
          ? { refreshToken: previous.refreshToken }
          : {}),
      ...(typeof token.expires_in === "number"
        ? { expiresAt: Date.now() + token.expires_in * 1000 }
        : {}),
      ...(typeof token.scope === "string" ? { scope: token.scope } : {}),
    };
    await this.store.setToolOAuth(name, this.cipher!.encrypt(JSON.stringify(stored)));
    return stored;
  }

  private async token(name: string): Promise<StoredToken> {
    const configured = this.configuration(name);
    const row = await this.store.getToolOAuth<OAuthRow>(name);
    if (!row) throw new Error(`OAuth connection is required for tool: ${name}`);
    let token = JSON.parse(this.cipher!.decrypt(row.encrypted_token)) as StoredToken;
    if (!token.expiresAt || token.expiresAt > Date.now() + 60_000) return token;
    if (!token.refreshToken) throw new Error(`OAuth connection has expired for tool: ${name}`);
    const clientId = configured.auth.clientId ?? token.clientId;
    const clientSecret = configured.auth.clientSecret ?? token.clientSecret;
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: token.refreshToken,
      client_id: clientId,
    });
    if (clientSecret) body.set("client_secret", clientSecret);
    const refreshed = await jsonResponse(token.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    token = await this.save(name, refreshed, token.tokenEndpoint, token);
    return token;
  }

  async headers(name: string): Promise<Record<string, string>> {
    const configured = this.tools[name];
    if (!configured?.auth) return configured?.headers ?? {};
    const token = await this.token(name);
    return {
      ...(configured.headers ?? {}),
      authorization: `${token.tokenType} ${token.accessToken}`,
    };
  }

  disconnect(name: string): Promise<boolean> {
    this.configuration(name);
    return this.store.deleteToolOAuth(name);
  }
}
