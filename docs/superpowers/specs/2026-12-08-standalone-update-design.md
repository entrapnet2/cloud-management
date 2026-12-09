# Standalone Agent Self-Update Design (local web UI trigger)

Date: 2026-12-08. Status: draft — needs owner approval before planning.

## Intent and why

The agent already knows when it's outdated (boot + hourly GitHub
check) but the only remedy is manual: download a zip, replace the exe,
restart the task. For a standalone host that process should finish in
the local web UI: see the update, click once, watch it happen, come
back to a running agent on the new version.

## What exists today

- `update-check.js`: compares the baked version against the
  `releases/latest` GitHub endpoint. Note the gap this design must
  close: CI publishes the exe only to the `continuous` pre-release
  (plus versioned pre-releases), so `releases/latest` — which ignores
  pre-releases — never sees them. The boot log's "could not reach
  GitHub releases" on an online host is this gap, not the network.
- No checksums are published with the zips today.
- Install layout: `agent.exe` next to `.env`, started at boot by the
  `HyperVAgent` scheduled task (name overridable at install time).

## Goals

- An "Updates" section on `/ops`: running version, latest known
  version, last-check time, a Check-now button, and — only when a newer
  version is known — an Update button behind the same confirm modal as
  the destructive power actions.
- Clicking Update downloads that version's zip from the release it was
  advertised on, verifies it, test-boots it, swaps it in, and restarts
  the agent — reporting progress through a poll endpoint in the same
  async shape as power jobs (`202 { id }`, `GET /ops/update-status`).
- The running agent is never left broken: every gate that can fail does
  so before the swap; the previous exe is kept as one `.bak`
  generation; a failed swap leaves the old binary running and reports
  why.
- Works fully offline except for the GitHub download itself; an
  unreachable GitHub disables the Update button with the same degraded
  wording the page already uses.

## Non-goals

- Portal/admin-triggered upgrades (the 2026-12-07 auto-update plan
  covers that path; this design is standalone-only and shares only its
  safety rules).
- Auto-update without a click. Every upgrade is operator-initiated.
- Downgrades (refused unless a future design adds an explicit flag).
- Updating a from-source (`node src/agent.js`) run: the swap only
  engages when the running binary is the SEA exe; source runs get a
  "manual update required" answer naming the release page.

## Anti-goals (failure even if it works)

- Downloading an executable from anywhere but this repo's releases,
  or swapping in bytes whose hash was not verified first.
- Replacing the exe while a provision or power job is still running.
- Touching the service loop's availability: a failed update must never
  stop the running agent.

## Constraints

- Node built-ins only; reuse `checkForUpdate`/`isNewer`/`reportUpdate`
  patterns; newest-version discovery queries the `continuous` release
  (`/repos/.../releases/tags/continuous`) and takes the max
  `hyperv-agent-(\d+\.\d+)` asset version — never `releases/latest`.
- CI publishes `SHA256SUMS.txt` alongside each zip (small workflow
  addition, part of this design); the agent verifies the downloaded
  zip against it before anything else. Abort on mismatch with the old
  binary untouched and the reason in the job log.
- Verify-boot: the extracted candidate must run `new.exe --version`,
  exit 0, and print exactly `hyperv-agent <expected>` before the swap.
- Swap mechanics (Windows): the agent does not replace itself. It
  spawns a detached updater (PowerShell) that waits for the agent PID
  to exit, swaps current→`.bak` and candidate→`agent.exe`, then
  restarts the `HyperVAgent` task (`AGENT_TASK_NAME` env override) or
  — for an interactive console run — relaunches the exe. The agent
  exits only after the updater is safely detached.
- Refuse with 409 while any provision run or power job is non-terminal;
  refuse with 400 for a current-or-newer target; audit
  `upgrade.start` / `upgrade.done` / `upgrade.failed` with from→to
  versions (target = `hyperv-agent`).
- Update jobs live in memory like power jobs (no resume across the
  restart — by definition the process is replaced; the new boot
  banner confirms the version instead).
- Tests stay hermetic: fake `fetchImpl` serving canned release JSON +
  zip bytes, fake spawn for the verify-boot, temp dirs, loopback HTTP.
  Nothing touches the network or real GitHub in the suite; the only
  Windows-only part (the swap script text) is asserted as generated
  script content.

## The shape (decided)

- `agent/src/update.js` (new module): `getLatestContinuous({ fetchImpl })`,
  `downloadAndVerify({ version, fetchImpl, tmpDir })` (zip + SHA256SUMS,
  hash compare), `verifyBoot(candidateExe, expectedVersion, spawnFn)`,
  `buildUpdaterScript({ pid, currentExe, candidateExe, taskName })`
  returning the PowerShell text, `runUpdate(...)` orchestrating the
  pre-swap gates. Pure, injectable, SEA-safe (no new deps).
- `createOpsApi` gains `POST /ops/update` (body `{ idempotencyKey }`,
  server mints the target from the latest known version — the client
  never names a version or URL) and `GET /ops/update-status?id=`,
  plus the Updates section on the page reusing the modal + poll
  pattern. The Check-now button is `POST /ops/check-updates`, reusing
  the hourly `checkForUpdate` on demand and returning the same
  `{ current, latest, update }` shape the boot banner prints.
- `agent.js` wiring: pass the exe path (`process.execPath`), a
  `runningJobs()` predicate (any non-terminal provision/power job),
  and the task name into `createOpsApi`; nothing else in the service
  loop changes.
- CI workflow: compute `SHA256SUMS.txt` for the versioned zip
  (`Get-FileHash`), upload it with the release, keep the `--version`
  smoke gate as the last word.

## Settled review findings (binding — decided with the reviewer)

1. **Single discovery path.** The boot + hourly check migrates to the
   `continuous` endpoint too — `update-check.js` stops using
   `releases/latest` (function names and signatures stay, tests
   updated). Banner and page can never disagree. Cost if wrong: two
   sources of "latest" drifting apart.
2. **Latest-known version lives in the service loop.** `agent.js`
   keeps the existing hourly recheck + announced state and passes
   `createOpsApi` a `getUpdateInfo()` getter returning `{ current,
   latest, update, checkedAt, offline }`. `POST /ops/update` uses the
   cached value (must be newer than current or 400; never checked or
   offline → 503 degraded). The Check-now button is what refreshes
   the cache.
3. **Exclusion is bidirectional.** While an update job is
   non-terminal, `POST /ops/power` and `POST /provision/start`
   answer `409 update in progress` (plain text). Implemented as an
   optional `isBlocked()` callback into both APIs — omitted by
   default, so existing tests and behavior are untouched.
4. **Restart handoff is a durable marker.** The updater writes
   `upgrade-result.json` (`{ from, to, at, restart: "ok" |
   "restartFailed" }`) beside the state dir before relaunching; the
   new boot logs it and the Updates section shows the last result.
   Client: poll → network-error/404 → wait, then read the Updates
   section; version changed + marker `ok` = success, else manual
   verify instructions. Cost if wrong: success indistinguishable
   from a dead agent.
5. **Restart branch: task first, console fallback.** Updater always
   tries `schtasks /run /tn <AGENT_TASK_NAME || HyperVAgent>` first;
   only if that fails AND the boot console was interactive does it
   relaunch the exe directly; otherwise binaries stay swapped with
   marker `restartFailed` and the page shows the manual restart
   command. Custom task names require `AGENT_TASK_NAME` in the
   environment — `Install-Agent.ps1` writes it into the wrapper from
   its `-TaskName` parameter (2-line installer change, in scope).
6. **Partial-swap order.** Verify everything before moving anything;
   then: current → `agent.exe.bak` (single generation, overwrite),
   candidate → `agent.exe`, verify-boot the in-place binary, on
   failure move `.bak` back and report. Restart failure after a good
   in-place binary leaves binaries correct with marker
   `restartFailed` — restorable by hand, reported on the page.
7. **Idempotency mirrors power.** `keys: Map<key, id>`; same key
   replays the same id with no new audit; different key while an
   update runs → 409 busy; UI disables while running.
8. **Exact asset contract.** Discovery lists the `continuous`
   release's assets (single page), matches
   `^hyperv-agent-(\d+)\.(\d+)\.zip$`, compares numerically, and
   downloads via that asset's `browser_download_url`. The checksum
   line for that exact filename is looked up in `SHA256SUMS.txt`.
   Verify-boot expects exactly `hyperv-agent <version>`. Reuse
   `parseVersion`/`isNewer` (numeric compare — never string max).

## Left to the builder

- Exact HTML for the Updates section and progress states.
- Poll interval for update jobs (power jobs use 500ms; updates run
  minutes — pick slower, e.g. 2–5s).
- Updater script retry/backoff shape inside the detached PowerShell.
- Temp-dir layout for download/extract next to the exe.

## Amendment 2026-12-09: up-to-date reinstall (test hook)

The Updates section also offers **Reinstall** when up to date. It runs
the exact same pipeline with the target pinned to the current version
(`getReleaseAsset` exact-match lookup instead of the max-version
lookup; the staleness check passes trivially since discovered version
equals target). Same gates, same idempotency, same audit shape
(`from` equals `to`), same UI contract — the only differences are the
`reinstall` flag on the job and a confirm dialog that names it as a
test of the updater.
