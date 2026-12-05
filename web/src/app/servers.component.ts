// ServersComponent: login page + tenant-guarded VM list.
//
// Consumes GET /servers (already tenant-scoped server-side by the API's
// requireAuth + tenant_id filter — the component renders exactly what the
// API returns and never re-scopes client-side). The view mapper drops
// provider/host_id so a non-admin payload can never leak host details into
// the DOM, matching the backend non-admin field rule in api/src/servers.js.

import { AuthService, type Session } from "./auth.service.ts";

export interface ServerApiPayload {
  id: string | number;
  vm_name?: string;
  vmName?: string;
  name?: string;
  plan?: string;
  status?: string;
  provider?: string;
  host_id?: string;
  hostId?: string;
  [key: string]: unknown;
}

export interface ServerView {
  id: string;
  name: string;
  plan: string;
  status: string;
}

export type ServerLookup = ServerView | { notFound: true };

// Project the API payload onto the only fields the list may display.
// Accepts snake_case (raw rows) and camelCase (toPublicServer) shapes.
// Missing fields default to "" so the view never renders `undefined`.
export function toServerView(payload: ServerApiPayload): ServerView {
  const raw = payload as Record<string, unknown>;
  const name = (raw["vm_name"] ?? raw["vmName"] ?? raw["name"] ?? "") as string;
  return {
    id: String(payload.id),
    name,
    plan: (payload.plan ?? "") as string,
    status: (payload.status ?? "") as string,
  };
}

// Unknown id (including other-tenant ids, which the API returns as 404 and
// therefore never appear in the list) shows not-found without data.
export function serverViewFor(id: string | number, servers: ServerApiPayload[]): ServerLookup {
  const found = servers.find((s) => String(s.id) === String(id));
  if (!found) return { notFound: true };
  return toServerView(found);
}

// Missing or expired session routes to the login page.
export function routeFor(session: Session | null | undefined): string {
  if (!session || session.expiresAt <= Date.now()) return "/login";
  return "/servers";
}

export class ServersComponent {
  servers: ServerView[] = [];
  lookup: ServerLookup | null = null;
  error: string | null = null;

  // Login form state: email + code with a trust-device checkbox.
  email = "";
  code = "";
  trustDevice = false;

  private readonly auth: AuthService;
  private readonly baseUrl: string;
  private readonly navigate: (path: string) => void;

  constructor(auth: AuthService, baseUrl: string = "", navigate: (path: string) => void = () => {}) {
    this.auth = auth;
    this.baseUrl = baseUrl;
    this.navigate = navigate;
  }

  get loginRoute(): string {
    return routeFor(this.auth.getSession());
  }

  async login(): Promise<void> {
    this.error = null;
    try {
      await this.auth.verifyCode(this.email, this.code, this.trustDevice);
      await this.loadServers();
    } catch (err) {
      this.error = err instanceof Error ? err.message : "login failed";
    }
  }

  async loadServers(): Promise<void> {
    this.error = null;
    const res = await fetch(`${this.baseUrl}/servers`, {
      headers: { ...this.auth.authHeaders() },
    });
    if (res.status === 401) {
      // Session is gone: clear rendered state so no stale tenant data
      // lingers, then route to /login.
      this.auth.logout();
      this.servers = [];
      this.lookup = null;
      this.error = "session expired";
      this.navigate("/login");
      return;
    }
    if (!res.ok) throw new Error(`GET /servers failed: ${res.status}`);
    const body = (await res.json()) as { servers: ServerApiPayload[] };
    this.servers = (body.servers ?? []).map(toServerView);
  }

  showServer(id: string | number): void {
    this.lookup = serverViewFor(id, this.servers);
  }
}
