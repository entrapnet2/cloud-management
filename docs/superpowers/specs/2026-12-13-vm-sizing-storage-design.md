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
4. The guest is online (browses the web from inside), activated
   (Windows), and on the host's time zone before the run counts as done.

## Non-goals

- Changing the image cache layout (`images/` + `images/private/` stay as
  the build workspace; the library path is the finished location).
- AD/RDS pair flow changes (empty-VM flow first; extend later).
- Domain join.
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
- Accepted extension: derived `-ProcessorCount` also applies on the legacy single-name path (uniform E-series sizing; only affects newly created VMs, check skips existing).

## Decided (operator's calls)

1. **vCPU rule — smallest Azure E-series size that fits the RAM.**
   E-series is 8 GiB RAM per vCPU (E2s 2/16GB, E4s 4/32GB, E8s 8/64GB…).
   RAM entry is both a fixed preset list and free-form; presets are
   pre-configurable. Default presets (GB): 4, 8, 16, 32, 64, 128 →
   vCPU 2, 2, 2, 4, 8, 16. Free-form values map to the smallest E vCPU
   whose E memory size fits the request (e.g. 20 GB → 4 vCPU).
2. **Dynamic memory on by default.** Max = chosen RAM, startup = max / 4
   (16 GB max → 4 GB startup), floor fixed at 4 GB — a 4 GB choice is
   effectively static since startup clamps into [min, max].
3. **Final path `[drive]:\[client]\[server]`**, e.g. `F:\evco\rds`.
   The drive letter comes from `.env` config with a default, and stays
   configurable in config (setup/config page).
4. **Move, not copy, after everything is done** (final step once all
   checks pass), with boot/network re-verified after the move
   (status + ping again from the new location).
5. **Target-folder safety:** if the folder exists and is non-empty, fail
   loudly instead of overwriting; empty or absent proceeds.
6. **File naming:** everything keeps original names, except the OS disk,
   which follows the VM name. This is arranged at build time: the
   private per-VM copy is created already named `<vm-name>.vhdx`
   (sanitized), so the moved file carries the VM name with no live
   rename of an attached disk.
7. **Guest internet:** guest-net also sets the default gateway (host
   `.1` of the guest's /24, ensured idempotently server-side first) and
   DNS, then proves browsing with a web request from inside the guest.
   No browse proof = run parks.
8. **Windows activation:** inside the guest via PowerShell Direct —
   `slmgr /ipk <key>` then
   `dism /online /set-edition:ServerDataCenter /productkey:<key> /accepteula /norestart`,
   followed by a reboot, readiness wait, then `slmgr /ato` and a license
   check. Done means `slmgr` reports **Licensed** — anything else parks
   with the reason. KMS is found by auto-discovery (no `/skms`). Key is
   a form/API field defaulting to the Datacenter GVLK
   (`YQB4H-NKHHJ-Q6K4R-4VMY6-VCH67`).
9. **Time zone:** guest follows the host — the agent reads the host zone
   at run time and applies it in the guest, in the same guest step.

## Builder's calls (sensible defaults, confirm while reading)
- `.env` var name: `VM_DISK_DRIVE`, default `F`. Surfaced read-only (or
  editable) on the setup/config page next to the other three values.
- Provision form gains a dynamic-memory checkbox, checked by default,
  and a product-key input prefilled with the GVLK; no vCPU field (always
  derived). Memory field unchanged (presets + free-form).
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
- RAM presets: default list in code, overridable via `.env`
  `VM_MEMORY_PRESETS` (comma-separated GB); free-form entries validated
  as today (`<n>MB|GB`) and mapped by the smallest-fitting-E-size rule.
- Guest DNS: `8.8.8.8` (operator: DHCP-equivalent for browsing). Browse proof: a web
  request from inside the guest to `https://www.microsoft.com` (short
  timeout); any success counts, body ignored.
- Reboot after edition set is part of the guest step (restart, wait for
  readiness again, continue); no `/ato` — operator activates against
  their KMS as today.
- Guest-step order: readiness → gateway/DNS → browse proof → time zone
  → `/ipk` → set-edition → reboot → readiness → `/ato` → Licensed
  check. One reboot covers TZ + edition. Time-zone failure parks with
  reason (done means done).
- Host `.1`: ensured present on the switch's host vNIC via the existing
  idempotent host-address logic before guest-net runs; unusable volume
  or conflict fails loudly.
- `productKey` is a secret like `adminPassword` (request body and form
  field only, sanitized from state, never logged); optional, defaults to the GVLK.
- Edition handling: query the guest edition first; skip set-edition when
  already on ServerDatacenter (still apply `/ipk`).
