// SetupComponent: first-setup form + health gate.
//
// Consumes GET /admin/health -> { configured, healthy, degraded, checks,
// fixed } and POST /admin/setup { subscriptionId, tenantId, clientSecret,
// apiPublicUrl } -> { healthy, fixed }. Only admins can submit (the API
// answers 403 otherwise); any authenticated user may read health so the
// power components can show the degraded flag.
//
// An unconfigured instance sends the admin to /setup: routeForSetup maps a
// health state to the landing path ("/setup" while not configured).
// hostSecret provisioning is NOT part of this form (Task 3 owns it:
// docs/webpubsub-host-install.md) — only the four Azure-side values above.

export interface SetupCredentials {
  subscriptionId: string;
  tenantId: string;
  clientSecret: string;
  apiPublicUrl: string;
}

export interface HealthState {
  configured: boolean;
  healthy: boolean;
  degraded: boolean;
  checks: Record<string, string>;
  hub?: string | null;
  fixed?: string[];
  lastError?: string | null;
  [key: string]: unknown;
}

export interface AuthHeaders {
  authHeaders(): Record<string, string>;
}

// Unconfigured instances route admins to the setup page; anything else
// stays on the server list. A null (unloaded) health state routes to setup
// so a first-run admin never lands on a broken list.
export function routeForSetup(health: HealthState | null | undefined): string {
  if (!health || health.configured !== true) return "/setup";
  return "/servers";
}

export class SetupComponent {
  credentials: SetupCredentials = {
    subscriptionId: "",
    tenantId: "",
    clientSecret: "",
    apiPublicUrl: "",
  };
  health: HealthState | null = null;
  loading = false;
  error: string | null = null;
  success: string | null = null;

  private readonly auth: AuthHeaders;
  private readonly baseUrl: string;
  private readonly navigate: (path: string) => void;

  constructor(auth: AuthHeaders, baseUrl: string = "", navigate: (path: string) => void = () => {}) {
    this.auth = auth;
    this.baseUrl = baseUrl;
    this.navigate = navigate;
  }

  get setupRoute(): string {
    return routeForSetup(this.health);
  }

  async loadHealth(): Promise<void> {
    this.error = null;
    const res = await fetch(`${this.baseUrl}/admin/health`, {
      headers: { ...this.auth.authHeaders() },
    });
    if (!res.ok) throw new Error(`GET /admin/health failed: ${res.status}`);
    this.health = (await res.json()) as HealthState;
    if (this.health.configured !== true) this.navigate("/setup");
  }

  // Submit the form. Returns true when the instance is healthy afterwards.
  // 400s carry the API's plain-language message verbatim; the secret is
  // never logged or rendered (only sent in the POST body). On success the
  // component adopts the server's checks/fixed/hub — it never synthesizes
  // health locally.
  async submit(): Promise<boolean> {
    this.loading = true;
    this.error = null;
    this.success = null;
    try {
      const res = await fetch(`${this.baseUrl}/admin/setup`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.auth.authHeaders() },
        body: JSON.stringify({ ...this.credentials }),
      });
      const body = (await res.json()) as {
        configured?: boolean;
        healthy?: boolean;
        degraded?: boolean;
        hub?: string | null;
        fixed?: string[];
        checks?: Record<string, string>;
        error?: string;
      };
      if (!res.ok) {
        this.error = typeof body.error === "string" ? body.error : `POST /admin/setup failed: ${res.status}`;
        return false;
      }
      this.health = {
        ...(this.health ?? { checks: {} }),
        configured: body.configured ?? true,
        healthy: body.healthy ?? true,
        degraded: body.degraded ?? false,
        hub: body.hub ?? this.health?.hub ?? null,
        fixed: Array.isArray(body.fixed) ? body.fixed : [],
        checks: body.checks ?? {},
      };
      const fixed = this.health.fixed.length > 0 ? `: ${this.health.fixed.join(", ")}` : "";
      this.success = `setup healthy${fixed}`;
      this.navigate("/servers");
      return true;
    } finally {
      this.loading = false;
    }
  }
}
