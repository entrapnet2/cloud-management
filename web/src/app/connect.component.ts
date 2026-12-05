// ConnectComponent: in-browser SSH/RDP via Guacamole token.
//
// Consumes POST /servers/:id/connect -> { token, protocol } (protocol ssh
// for linux, rdp for windows) followed by POST /guacamole/tunnel with
// { token } in the body -> { protocol }. The token is single-use, 60s TTL
// and tenant-bound server-side; it never appears in a query string or URL
// — the tunnel endpoint is POST-only (GET is 404). The Guacamole
// connection (hostname, VM creds) is built server-side and never enters
// this component — it only ever handles the opaque token/session, which it
// hands to the tunnel handshake in a POST body. No VM credentials are
// stored, logged, or rendered here.
//
// Guacamole client follow-up: the iframe/canvas client attaches the
// redeemed session to the tunnel via POST body/header (never URL). Until
// that client lands, embedSrc is the tokenless tunnel endpoint and the
// view renders nothing before a session exists.

export type ConnectProtocol = "ssh" | "rdp";

export interface ConnectToken {
  token: string;
  protocol: ConnectProtocol;
}

export interface TunnelSession {
  protocol: ConnectProtocol;
}

export interface AuthHeaders {
  authHeaders(): Record<string, string>;
}

// Tokenless tunnel endpoint. The redeemed session travels in a POST body,
// never in this URL.
export function tunnelUrl(baseUrl: string): string {
  return `${baseUrl}/guacamole/tunnel`;
}

export class ConnectComponent {
  serverId: string;
  session: ConnectToken | null = null;
  tunnel: TunnelSession | null = null;
  error: string | null = null;
  connected = false;

  private readonly auth: AuthHeaders;
  private readonly baseUrl: string;

  constructor(auth: AuthHeaders, serverId: string, baseUrl: string = "") {
    this.auth = auth;
    this.serverId = serverId;
    this.baseUrl = baseUrl;
  }

  get protocol(): ConnectProtocol | null {
    return this.tunnel?.protocol ?? this.session?.protocol ?? null;
  }

  // Guacamole client src for the <iframe>/object embed. Tokenless: the
  // session is attached via POST body/header by the client, never via URL.
  // Null until a tunnel session has been redeemed.
  get embedSrc(): string | null {
    if (!this.tunnel) return null;
    return tunnelUrl(this.baseUrl);
  }

  // Issue a fresh single-use token and redeem it for the tunnel handshake
  // via POST body, so the token never enters a URL or query string.
  async connect(): Promise<void> {
    this.error = null;
    const res = await fetch(
      `${this.baseUrl}/servers/${encodeURIComponent(this.serverId)}/connect`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.auth.authHeaders() },
        body: JSON.stringify({}),
      },
    );
    if (res.status === 401) {
      this.error = "session expired";
      return;
    }
    if (!res.ok) {
      this.error = `POST /servers/${this.serverId}/connect failed: ${res.status}`;
      return;
    }
    const body = (await res.json()) as ConnectToken;
    this.session = { token: body.token, protocol: body.protocol };
    await this.redeem();
  }

  // Redeem the issued token via POST body. Clears the raw token after a
  // successful redeem so only the opaque tunnel session is retained.
  async redeem(): Promise<void> {
    if (!this.session) {
      this.error = "no connect token to redeem";
      return;
    }
    const res = await fetch(`${this.baseUrl}/guacamole/tunnel`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...this.auth.authHeaders() },
      body: JSON.stringify({ token: this.session.token }),
    });
    if (res.status === 401) {
      this.error = "session expired";
      return;
    }
    if (!res.ok) {
      this.error = `POST /guacamole/tunnel failed: ${res.status}`;
      return;
    }
    const body = (await res.json()) as TunnelSession;
    this.tunnel = { protocol: body.protocol };
    this.session = null;
    this.connected = true;
  }

  // Drop the client-side session. The token is single-use server-side, so
  // a disconnect always requires a fresh POST /connect to re-attach.
  disconnect(): void {
    this.session = null;
    this.tunnel = null;
    this.connected = false;
  }
}
