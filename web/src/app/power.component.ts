// PowerComponent: client power buttons (restart/shutdown/poweron) with a
// confirm step and idempotent job tracking.
//
// Consumes POST /servers/:id/power (body { action, idempotencyKey }) plus
// GET /jobs/:id and GET /jobs/:id/logs from the control-plane plan. Clients
// may only request restart/shutdown/poweron — there are intentionally no
// delete/reinstall actions here (turnoff + destructive ops are admin-only).

export type PowerAction = "restart" | "shutdown" | "poweron";

export interface PowerRequest {
  action: PowerAction;
  idempotencyKey: string;
}

export interface PowerJob {
  id: number;
  state: string;
  [key: string]: unknown;
}

export interface PowerJobLog {
  step: number;
  state: string;
  log: string;
}

export interface AuthHeaders {
  authHeaders(): Record<string, string>;
}

// One UUID per click session: the caller keeps the returned key for the
// whole confirm -> POST -> retry flow, and calls again for a new intent.
export function newPowerRequest(action: PowerAction): PowerRequest {
  const randomUUID = (crypto as unknown as { randomUUID?: () => string }).randomUUID;
  const idempotencyKey =
    typeof randomUUID === "function"
      ? randomUUID.call(crypto)
      : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
          const r = Math.floor(Math.random() * 16);
          const v = c === "x" ? r : (r & 0x3) | 0x8;
          return v.toString(16);
        });
  return { action, idempotencyKey };
}

// Destructive intents need an explicit confirm modal; poweron runs directly.
export function needsConfirm(action: PowerAction): boolean {
  return action === "restart" || action === "shutdown";
}

// Buttons stay disabled while the job is queued/running.
export function isJobActive(state: string | null | undefined): boolean {
  return state === "queued" || state === "running";
}

export class PowerComponent {
  serverId: string;
  pendingAction: PowerAction | null = null;
  pendingKey: string | null = null;
  confirmVisible = false;
  jobId: number | null = null;
  job: PowerJob | null = null;
  logs: PowerJobLog[] = [];
  error: string | null = null;

  private readonly auth: AuthHeaders;
  private readonly baseUrl: string;

  constructor(auth: AuthHeaders, serverId: string, baseUrl: string = "") {
    this.auth = auth;
    this.serverId = serverId;
    this.baseUrl = baseUrl;
  }

  get busy(): boolean {
    return isJobActive(this.job?.state);
  }

  // Start a click session: mint one idempotency key. Confirm-gated actions
  // stop at the modal; poweron posts immediately with the same key.
  async begin(action: PowerAction): Promise<void> {
    if (this.busy) return;
    const req = newPowerRequest(action);
    this.pendingAction = req.action;
    this.pendingKey = req.idempotencyKey;
    this.error = null;
    if (needsConfirm(action)) {
      this.confirmVisible = true;
      return;
    }
    await this.confirm();
  }

  cancel(): void {
    this.pendingAction = null;
    this.pendingKey = null;
    this.confirmVisible = false;
  }

  // Confirm the modal (or the direct poweron path) and POST exactly once
  // per click session with the stored idempotency key, so a double-click
  // or retry replays the same job instead of creating a second one.
  async confirm(): Promise<void> {
    if (!this.pendingAction || !this.pendingKey) return;
    this.confirmVisible = false;
    this.error = null;
    const res = await fetch(
      `${this.baseUrl}/servers/${encodeURIComponent(this.serverId)}/power`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.auth.authHeaders() },
        body: JSON.stringify({ action: this.pendingAction, idempotencyKey: this.pendingKey }),
      },
    );
    if (!res.ok) {
      this.error = `POST /servers/${this.serverId}/power failed: ${res.status}`;
      return;
    }
    const body = (await res.json()) as { jobId: number };
    this.jobId = body.jobId;
    this.pendingAction = null;
    this.pendingKey = null;
    await this.pollJob();
  }

  // Poll the job row + step logs for the progress display.
  async pollJob(): Promise<void> {
    if (this.jobId == null) return;
    const jobRes = await fetch(`${this.baseUrl}/jobs/${this.jobId}`, {
      headers: { ...this.auth.authHeaders() },
    });
    if (!jobRes.ok) {
      this.error = `GET /jobs/${this.jobId} failed: ${jobRes.status}`;
      return;
    }
    const jobBody = (await jobRes.json()) as { job: PowerJob };
    this.job = jobBody.job;
    const logsRes = await fetch(`${this.baseUrl}/jobs/${this.jobId}/logs`, {
      headers: { ...this.auth.authHeaders() },
    });
    if (!logsRes.ok) {
      this.error = `GET /jobs/${this.jobId}/logs failed: ${logsRes.status}`;
      return;
    }
    const logsBody = (await logsRes.json()) as { logs: PowerJobLog[] };
    this.logs = logsBody.logs ?? [];
  }
}
