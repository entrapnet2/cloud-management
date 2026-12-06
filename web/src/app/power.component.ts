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

// Terminal job states: polling stops here. queued/running keep polling.
function isTerminalState(state: string | null | undefined): boolean {
  return !isJobActive(state);
}

const POLL_INTERVAL_MS = 2000;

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
  // Degraded mode (Task 4): the API answers power with 503 { degraded: true }
  // while setup is incomplete or unhealthy. Viewing (pollJob) stays
  // available; only new power requests are blocked. Set from the 503 and
  // cleared by the next accepted request.
  degraded = false;

  // Auto re-poll generation: each startPolling() bumps the generation so a
  // stale loop (e.g. from a previous job) exits instead of overwriting.
  private pollGeneration = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;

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
    this.stopPolling();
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
    this.stopPolling();
    this.pendingAction = null;
    this.pendingKey = null;
    this.confirmVisible = false;
  }

  // Confirm the modal (or the direct poweron path) and POST exactly once
  // per click session with the stored idempotency key, so a double-click
  // or retry replays the same job instead of creating a second one.
  // Guarded by busy: while a job is queued/running a second confirm is a
  // no-op instead of a duplicate POST.
  async confirm(): Promise<void> {
    if (this.busy) return;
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
      // Degraded (503) blocks new power but leaves viewing alone: surface
      // the flag so the view can disable buttons with an explanation.
      let degraded = res.status === 503;
      try {
        const errBody = (await res.clone().json()) as { degraded?: unknown; error?: unknown };
        if (errBody.degraded === true) degraded = true;
        if (typeof errBody.error === "string" && errBody.error) {
          this.error = errBody.error;
        }
      } catch {
        // Non-JSON error body: fall back to the status line.
      }
      if (!this.error) this.error = `POST /servers/${this.serverId}/power failed: ${res.status}`;
      this.degraded = degraded;
      return;
    }
    this.degraded = false;
    const body = (await res.json()) as { jobId: number };
    this.jobId = body.jobId;
    this.pendingAction = null;
    this.pendingKey = null;
    await this.pollJob();
    this.startPolling();
  }

  // Manual single refresh of the job row + step logs for the display.
  // Auto re-polling (startPolling) calls this on an interval; direct
  // callers keep one-shot behavior.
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

  // Re-poll every POLL_INTERVAL_MS while the job is queued/running; stop
  // on the first terminal state (or on stopPolling). Manual pollJob()
  // refreshes are unaffected and stay one-shot.
  startPolling(): void {
    const generation = ++this.pollGeneration;
    void this.pollLoop(generation);
  }

  stopPolling(): void {
    this.pollGeneration += 1;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async pollLoop(generation: number): Promise<void> {
    while (generation === this.pollGeneration) {
      if (this.jobId == null) return;
      if (isTerminalState(this.job?.state)) return;
      await new Promise<void>((resolve) => {
        this.pollTimer = setTimeout(resolve, POLL_INTERVAL_MS);
      });
      this.pollTimer = null;
      if (generation !== this.pollGeneration) return;
      await this.pollJob();
    }
  }
}
