# VM Sizing (E-series), Dynamic Memory, and Final Storage Layout — Design

Date: 2026-12-13. Source: operator conversation (self-check host workflow).

## Intent and why

Today every provisioned VM gets a fixed RAM value and an unspecified vCPU
count, static memory, and its disk stays under the agent state dir
(`images/private/`). The operator runs Windows guests sized like Azure
E-series VMs, wants memory oversubscription via Hyper-V dynamic memory,
and wants finished VMs stored in a stable per-client library path
(`F:\<client>\<server>`) instead of the agent's working folders.

## Goals

1. vCPU auto-derived from the chosen RAM, following Azure E-series sizes.
2. Dynamic memory available as an option, on by default.
3. On a successful run, the VM's files end up under
   `[drive]:\[client]\[server]` (e.g. `F:\evco\rds`).

## Non-goals

- Changing the image cache layout (`images/` + `images/private/` stay as
  the build workspace; the library path is the finished location).
- AD/RDS pair flow changes (empty-VM flow first; extend later).
- Domain join, product keys, licensing.
- Quotas or capacity planning for the target drive.

## Anti-goals (failure even if it technically works)

- A VM that provisions "successfully" but is unreachable because OOBE or
  logon regressed (sizing changes must not touch the unattend flow).
- Silently leaving files in the state dir when the move fails — a failed
  move parks the run with the reason, never a quiet skip.
- Breaking existing runs that have no drive configured — missing drive
  config fails the move step loudly with a clear message.

## Constraints (carry over from the agent project)

- Node built-ins only in agent runtime (SEA bundle); no new npm deps.
- No unvalidated input reaches `powershell.exe` (existing validators +
  single-quoted interpolation only).
- Secrets only in request body / child-process env, never logs or state.
- TDD with watched RED/GREEN; full suite green before each commit.
- Offline-first: no portal dependency for any of this.

## Decided (operator's calls)

1. **vCPU rule — smallest Azure E-series size that fits the RAM.**
   E-series is 8 GiB RAM per vCPU (E2s 2/16GB, E4s 4/32GB, E8s 8/64GB…),
   so: 4–16 GB → 2 vCPU, 32 GB → 4, 64 GB → 8, 128 GB → 16. Rule of
   thumb: `max(2, RAM_GB / 8)` for the power-of-two RAM options.
2. **Dynamic memory on by default.** Max = chosen RAM, startup = max / 4
   (16 GB max → 4 GB startup), floor fixed at 4 GB — a 4 GB choice is
   effectively static since startup clamps into [min, max].
3. **Final path `[drive]:\[client]\[server]`**, e.g. `F:\evco\rds`.
   The drive letter comes from `.env` config with a default, and stays
   configurable in config (setup/config page).
4. **Move, not copy**, when the run is done.

## Builder's calls (sensible defaults, confirm while reading)

- `.env` var name: `VM_DISK_DRIVE`, default `F`. Surfaced read-only (or
  editable) on the setup/config page next to the other three values.
- Provision form gains a dynamic-memory checkbox, checked by default;
  no vCPU field (always derived). Memory field unchanged.
- Relocation method: Hyper-V storage migration (`Move-VMStorage`) to the
  target folder as a final provision step after guest-net passes, so the
  VM registration stays intact (a raw file move would orphan it). If the
  drive is missing or migration fails, park with the reason.
- Folder naming: preserve the typed client/server values, sanitizing only
  characters illegal in Windows paths (operator example was lowercase;
  not treating case as significant).
- New-VM carries `-ProcessorCount <derived>`; memory applied via
  `-DynamicMemory`/`Set-VMMemory` with the startup/min/max above.
- Scope: empty-VM (client/server/ip) runs, including the self-check path;
  ad-rds pair flow is a follow-up.
