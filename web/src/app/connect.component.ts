// ConnectComponent: in-browser SSH/RDP via Guacamole token.
//
// Consumes POST /servers/:id/connect -> { token, protocol } (protocol ssh
// for linux, rdp for windows). The token is single-use, 60s TTL and
// tenant-bound server-side; the Guacamole connection (hostname, VM creds)
// is built server-side and never enters this component — it only ever
// handles the opaque token, which it embeds as the Guacamole tunnel's
// auth parameter. No VM credentials are stored, logged, or rendered here.

export type ConnectProtocol = "ssh" | "rdp";

export interface ConnectToken {
  token: string;
  protocol: ConnectProtocol;
}

export interface AuthHeaders {
  authHeaders(): Record<string, string>;
}

// Tunnel URL carrying only the opaque single-use token. The Guacamole
// endpoint redeems it server-side; creds never appear in the URL.
export function tunnelUrl(baseUrl: string, token: string): string {
  return `${baseUrl}/guacamole/tunnel?token=${encodeURIComponent(token)}`;
}

export class ConnectComponent {
  serverId: string;
  session: ConnectToken | null = null;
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
    return this.session?.protocol ?? null;
  }

  // Guacamole client src for the <iframe>/object embed. Null until a
  // token has been issued — the view renders nothing before that.
  get embedSrc(): string | null {
    if (!this.session) return null;
    return tunnelUrl(this.baseUrl, this.session.token);
  }

  // Issue a fresh single-use token and attach the Guacamole client.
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
    this.connected = true;
  }

  // Drop the client-side session. The token is single-use server-side, so
  // a disconnect always requires a fresh POST /connect to re-attach.
  disconnect(): void {
    this.session = null;
    this.connected = false;
  }
}
