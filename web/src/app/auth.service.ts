// AuthService: email-code login against POST /auth/*.
//
// Login flow (foundation plan): requestCode(email) -> user receives a code,
// then verifyCode(email, code, trustDevice) exchanges it for JWT + refresh
// tokens. The trust-device checkbox sets a long-lived trusted cookie so a
// later trustedLogin(email) can skip the code step. Every API call carries
// the JWT via authHeaders() (the fetch interceptor equivalent).

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

export interface Session extends AuthTokens {
  // Epoch ms when the access token should be treated as expired.
  expiresAt: number;
}

const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;

export class AuthService {
  private session: Session | null = null;
  private readonly baseUrl: string;

  constructor(baseUrl: string = "") {
    this.baseUrl = baseUrl;
  }

  getSession(): Session | null {
    if (!this.session) return null;
    if (this.session.expiresAt <= Date.now()) {
      this.session = null;
      return null;
    }
    return this.session;
  }

  isAuthenticated(): boolean {
    return this.getSession() !== null;
  }

  logout(): void {
    this.session = null;
  }

  private store(tokens: AuthTokens): Session {
    this.session = { ...tokens, expiresAt: Date.now() + ACCESS_TOKEN_TTL_MS };
    return this.session;
  }

  // Authorization header for outgoing API calls; empty when logged out.
  authHeaders(): Record<string, string> {
    const session = this.getSession();
    return session ? { Authorization: `Bearer ${session.accessToken}` } : {};
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...this.authHeaders() },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path} failed: ${res.status}`);
    return (await res.json()) as T;
  }

  async requestCode(email: string): Promise<void> {
    await this.post("/auth/request-code", { email });
  }

  async verifyCode(email: string, code: string, trustDevice: boolean): Promise<Session> {
    const tokens = await this.post<AuthTokens>("/auth/verify-code", {
      email,
      code,
      trustDevice,
    });
    return this.store(tokens);
  }

  async refresh(): Promise<Session> {
    const current = this.session;
    if (!current) throw new Error("no session to refresh");
    const tokens = await this.post<AuthTokens>("/auth/refresh", {
      refreshToken: current.refreshToken,
    });
    return this.store(tokens);
  }

  async trustedLogin(email: string): Promise<Session> {
    const tokens = await this.post<AuthTokens>("/auth/trusted-login", { email });
    return this.store(tokens);
  }
}
