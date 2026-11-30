import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import * as oidc from "openid-client";
import { PlatformStore, type PlatformUserRow } from "./store.ts";

export interface OidcOptions {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  adminEmails: string[];
  allowedEmails?: string[];
  allowedDomains?: string[];
  providerName?: string;
  allowHttpIssuer?: boolean;
}

export type PlatformAuthOptions =
  { mode: "none" } | { mode: "local" } | ({ mode: "oidc" } & OidcOptions);

const SESSION_SECONDS = 12 * 60 * 60;
const scrypt = promisify(scryptCallback);

function hash(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

export class OidcAccessDeniedError extends Error {
  constructor() {
    super("This account is not permitted to access the Platform");
    this.name = "OidcAccessDeniedError";
  }
}

export function oidcEmailAllowed(
  email: string,
  allowedEmails: string[] = [],
  allowedDomains: string[] = [],
): boolean {
  if (!allowedEmails.length && !allowedDomains.length) return true;
  const normalized = normalizeEmail(email);
  const domain = normalized.slice(normalized.lastIndexOf("@") + 1);
  return allowedEmails.includes(normalized) || allowedDomains.includes(domain);
}

function claimValues(...values: unknown[]): string[] {
  return [
    ...new Set(
      values
        .flatMap((value) =>
          Array.isArray(value) ? value : typeof value === "string" ? [value] : [],
        )
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
}

function cookieValue(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    return decodeURIComponent(part.slice(separator + 1).trim());
  }
  return undefined;
}

function secureRequest(request: Request): boolean {
  const forwarded = request.headers.get("x-forwarded-proto")?.split(",", 1)[0].trim();
  return new URL(request.url).protocol === "https:" || forwarded === "https";
}

function sessionCookie(request: Request, value: string, maxAge: number): string {
  return [
    `nosrv_user_session=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    ...(secureRequest(request) ? ["Secure"] : []),
    `Max-Age=${maxAge}`,
  ].join("; ");
}

async function verifyScryptPassword(password: string, encoded: string): Promise<boolean> {
  const [algorithm, saltValue, digestValue] = encoded.split("$");
  if (algorithm !== "scrypt" || !saltValue || !digestValue) return false;
  try {
    const salt = Buffer.from(saltValue, "base64url");
    const expected = Buffer.from(digestValue, "base64url");
    if (salt.length < 16 || expected.length < 32) return false;
    const actual = (await scrypt(password, salt, expected.length)) as Buffer;
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

async function hashScryptPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const digest = (await scrypt(password, salt, 64)) as Buffer;
  return `scrypt$${salt.toString("base64url")}$${digest.toString("base64url")}`;
}

export class PlatformAuth {
  private readonly store: PlatformStore;
  private readonly options: PlatformAuthOptions;
  private readonly oidcOptions?: OidcOptions;
  private configuration?: Promise<oidc.Configuration>;

  constructor(store: PlatformStore, options: PlatformAuthOptions = { mode: "local" }) {
    this.store = store;
    this.options = options;
    this.oidcOptions = options.mode === "oidc" ? options : undefined;
  }

  get mode(): PlatformAuthOptions["mode"] {
    return this.options.mode;
  }

  async localSetupRequired(): Promise<boolean> {
    return this.options.mode === "local" && (await this.store.localSetupRequired());
  }

  async setupLocal(
    request: Request,
    username: string,
    password: string,
  ): Promise<
    { status: "created"; user: PlatformUserRow; cookie: string } | { status: "configured" }
  > {
    if (this.options.mode !== "local") return { status: "configured" };
    const passwordHash = await hashScryptPassword(password);
    const status = await this.store.completeLocalSetup(username, passwordHash);
    if (status !== "created") return { status };
    const session = await this.loginLocal(request, username, password);
    if (!session) throw new Error("Local administrator setup did not persist");
    return { status, ...session };
  }

  async loginLocal(
    request: Request,
    username: string,
    password: string,
  ): Promise<{ user: PlatformUserRow; cookie: string } | undefined> {
    if (this.options.mode !== "local") return undefined;
    const credential = await this.store.localAuth();
    if (!credential || username !== credential.username) return undefined;
    if (!(await verifyScryptPassword(password, credential.password_hash))) return undefined;
    const user: PlatformUserRow = {
      id: hash(`local\u0000${credential.username}`),
      issuer: "local",
      subject: credential.username,
      email: credential.username,
      name: credential.username,
      thumbnail: null,
    };
    const rawSession = randomBytes(32).toString("base64url");
    await this.store.createSession(
      hash(rawSession),
      user,
      new Date(Date.now() + SESSION_SECONDS * 1_000),
    );
    return { user, cookie: sessionCookie(request, rawSession, SESSION_SECONDS) };
  }

  private config(): Promise<oidc.Configuration> {
    if (!this.oidcOptions) throw new Error("OIDC authentication is not configured");
    return (this.configuration ??= oidc.discovery(
      new URL(this.oidcOptions.issuer),
      this.oidcOptions.clientId,
      this.oidcOptions.clientSecret,
      this.oidcOptions.clientSecret ? undefined : oidc.None(),
      this.oidcOptions.allowHttpIssuer ? { execute: [oidc.allowInsecureRequests] } : undefined,
    ));
  }

  async userFromRequest(request: Request): Promise<PlatformUserRow | undefined> {
    const authorization = request.headers.get("authorization");
    if (authorization?.startsWith("Bearer ")) {
      const user = await this.store.resolveAccessToken(hash(authorization.slice(7)));
      if (user) return user;
    }
    const session = cookieValue(request, "nosrv_user_session");
    return session ? this.store.resolveSession(hash(session)) : undefined;
  }

  async beginLogin(returnTo: string): Promise<URL> {
    const options = this.oidcOptions;
    if (!options) throw new Error("OIDC authentication is not configured");
    const configuration = await this.config();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);
    await this.store.saveOidcTransaction({
      state_hash: hash(state),
      code_verifier: codeVerifier,
      nonce,
      return_to: returnTo,
      expires_at: new Date(Date.now() + 10 * 60 * 1_000).toISOString(),
    });
    return oidc.buildAuthorizationUrl(configuration, {
      redirect_uri: options.redirectUri,
      scope: "openid profile email",
      response_type: "code",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      prompt: "login",
      state,
      nonce,
    });
  }

  async finishLogin(
    request: Request,
  ): Promise<{ user: PlatformUserRow; cookie: string; returnTo: string }> {
    const options = this.oidcOptions;
    if (!options) throw new Error("OIDC authentication is not configured");
    const callback = new URL(request.url);
    const state = callback.searchParams.get("state");
    if (!state) throw new Error("OIDC response is missing state");
    const transaction = await this.store.takeOidcTransaction(hash(state));
    if (!transaction) throw new Error("OIDC transaction is missing, expired, or already used");
    const authorizationError = callback.searchParams.get("error");
    if (authorizationError) {
      const description = callback.searchParams.get("error_description");
      throw new Error(`OIDC authorization failed: ${description || authorizationError}`);
    }
    const configuredCallback = new URL(options.redirectUri);
    configuredCallback.search = callback.search;
    const tokens = await oidc.authorizationCodeGrant(await this.config(), configuredCallback, {
      expectedState: state,
      expectedNonce: transaction.nonce,
      pkceCodeVerifier: transaction.code_verifier,
      idTokenExpected: true,
    });
    const claims = tokens.claims();
    if (!claims || typeof claims.sub !== "string" || !claims.sub) {
      throw new Error("OIDC provider did not return a subject");
    }
    const userInfo = tokens.access_token
      ? await oidc.fetchUserInfo(await this.config(), tokens.access_token, claims.sub)
      : undefined;
    const email = userInfo?.email ?? claims.email;
    const emailVerified = userInfo?.email_verified ?? claims.email_verified;
    if (emailVerified !== true || typeof email !== "string") {
      throw new Error("OIDC provider must return a verified email address");
    }
    const normalizedEmail = normalizeEmail(email);
    if (!oidcEmailAllowed(normalizedEmail, options.allowedEmails, options.allowedDomains)) {
      throw new OidcAccessDeniedError();
    }
    const groups = claimValues(userInfo?.groups, claims.groups);
    const roles = claimValues(userInfo?.roles, userInfo?.role, claims.roles, claims.role);
    const user: PlatformUserRow = {
      id: hash(`${options.issuer}\u0000${claims.sub}`),
      issuer: options.issuer,
      subject: claims.sub,
      email: normalizedEmail,
      ...(groups.length ? { groups } : {}),
      ...(roles.length ? { roles } : {}),
      name:
        typeof (userInfo?.name ?? claims.name) === "string"
          ? String(userInfo?.name ?? claims.name)
          : null,
      thumbnail:
        typeof (userInfo?.picture ?? claims.picture) === "string"
          ? String(userInfo?.picture ?? claims.picture)
          : null,
    };
    const rawSession = randomBytes(32).toString("base64url");
    await this.store.createSession(
      hash(rawSession),
      user,
      new Date(Date.now() + SESSION_SECONDS * 1_000),
    );
    return {
      user,
      cookie: sessionCookie(request, rawSession, SESSION_SECONDS),
      returnTo: transaction.return_to,
    };
  }

  async logout(request: Request): Promise<string> {
    const session = cookieValue(request, "nosrv_user_session");
    if (session) await this.store.deleteSession(hash(session));
    return sessionCookie(request, "", 0);
  }

  async issueAccessToken(
    user: PlatformUserRow,
    name = "nosrv CLI",
  ): Promise<{ token: string; expiresAt: string }> {
    const token = `nosrv_${randomBytes(32).toString("base64url")}`;
    const expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1_000);
    await this.store.createAccessToken(hash(token), user, name, expiresAt);
    return { token, expiresAt: expiresAt.toISOString() };
  }

  async revokeRequestToken(request: Request): Promise<boolean> {
    const authorization = request.headers.get("authorization");
    if (!authorization?.startsWith("Bearer nosrv_")) return false;
    await this.store.deleteAccessToken(hash(authorization.slice(7)));
    return true;
  }

  async beginCliAuthorization(request: Request): Promise<{
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    expiresIn: number;
    interval: number;
  }> {
    const deviceCode = randomBytes(32).toString("base64url");
    const userCode = randomBytes(5).toString("hex").toUpperCase();
    const expiresIn = 10 * 60;
    await this.store.createCliAuthorization(
      hash(deviceCode),
      userCode,
      new Date(Date.now() + expiresIn * 1_000),
    );
    const verification = new URL("/_platform/auth/cli", request.url);
    verification.searchParams.set("code", userCode);
    return {
      deviceCode,
      userCode,
      verificationUri: verification.href,
      expiresIn,
      interval: 2,
    };
  }

  async approveCliAuthorization(request: Request, userCode: string): Promise<boolean> {
    const user = await this.userFromRequest(request);
    return user ? this.store.approveCliAuthorization(userCode, user) : false;
  }

  async finishCliAuthorization(
    deviceCode: string,
  ): Promise<
    { status: "pending" } | { status: "complete"; token: string; expiresAt: string } | undefined
  > {
    const result = await this.store.takeCliAuthorization(hash(deviceCode));
    if (!result) return undefined;
    if (result === "pending") return { status: "pending" };
    return {
      status: "complete",
      ...(await this.issueAccessToken(JSON.parse(result) as PlatformUserRow)),
    };
  }
}
