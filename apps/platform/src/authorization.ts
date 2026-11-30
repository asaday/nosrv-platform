import { PlatformStore, type PlatformUserRole, type PlatformUserRow } from "./store.ts";

export interface PlatformPrincipal {
  user: PlatformUserRow;
  role: PlatformUserRole;
}

export type AppManagementAction = "manage" | "delete" | "members";

export class PlatformAuthorization {
  private readonly store: PlatformStore;
  private readonly adminEmails: readonly string[];

  constructor(store: PlatformStore, adminEmails: readonly string[] = []) {
    this.store = store;
    this.adminEmails = adminEmails;
  }

  async role(user: PlatformUserRow): Promise<PlatformUserRole> {
    if (user.issuer === "local") return "admin";
    if (this.adminEmails.includes(user.email)) return "admin";
    if (await this.store.policyAllows("app_manager", user)) return "app_manager";
    return "user";
  }

  async principal(user: PlatformUserRow): Promise<PlatformPrincipal> {
    return { user, role: await this.role(user) };
  }

  isAdmin(principal: PlatformPrincipal | undefined): boolean {
    return principal?.role === "admin";
  }

  canCreateApp(principal: PlatformPrincipal | undefined): boolean {
    return principal?.role === "admin" || principal?.role === "app_manager";
  }

  canDeploy(principal: PlatformPrincipal | undefined): boolean {
    return this.canCreateApp(principal);
  }

  async canManageApp(
    principal: PlatformPrincipal | undefined,
    appId: string,
    action: AppManagementAction,
  ): Promise<boolean> {
    if (principal?.role === "admin") return true;
    if (!principal) return false;
    const membership = await this.store.appMembership(appId, principal.user.id);
    return action === "manage"
      ? membership === "owner" || membership === "editor"
      : membership === "owner";
  }

  async canViewApp(principal: PlatformPrincipal | undefined, appId: string): Promise<boolean> {
    if (!principal) return false;
    if (principal.role === "admin") return true;
    if (await this.store.appMembership(appId, principal.user.id)) return true;
    return this.store.userCanAccessApp(appId, principal.user);
  }

  async managementAppIds(principal: PlatformPrincipal | undefined): Promise<"all" | Set<string>> {
    if (principal?.role === "admin") return "all";
    return principal ? new Set(await this.store.appIdsForUser(principal.user.id)) : new Set();
  }

  async canAccessManagement(principal: PlatformPrincipal | undefined): Promise<boolean> {
    if (this.canCreateApp(principal)) return true;
    return principal ? (await this.store.appIdsForUser(principal.user.id)).length > 0 : false;
  }
}
