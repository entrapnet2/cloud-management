"use strict";

// Client-networking core (pure): VM-name parsing, grouping, octet math,
// range suggestion, and create-time validation over an inventory snapshot.
//
// No I/O and no spawned processes here: callers feed live inventory in and
// enforce the returned decisions before any PowerShell runs.

// NOTE: provision is required as a module object (not destructured) so the
// property lookup happens at call time. Task 3 will make provision.js
// require this module back for plan-level enforcement; the late lookup keeps
// that require cycle harmless in either load order.
const provision = require("./provision");
const { validatePower } = require("./allowlist");

// parseVmName("merit - RDS - 172.31.7.3")
//   -> { client: "merit", server: "RDS", ip: "172.31.7.3" }
// parseVmName("akt-rds - 172.31.5.3")
//   -> { client: "akt", server: "rds", ip: "172.31.5.3" }
// The splitter is the bare hyphen: the trailing part must be an IPv4
// address (else null), the first part is the client, middle parts joined
// with "-" are the server role (or null when absent). A single chunk with
// a trailing known server role splits it off ("ntpm.com.my AD" ->
// client "ntpm.com.my", server "AD"); numeric tails stay put
// ("EVCO 2" stays whole) as does anything else ("Verity Partners").
// Empty/blank input, a blank head, or a non-IP tail all yield null —
// groupVms falls back to the full name for those rows instead.
const SERVER_KEYWORDS = new Set(["ad", "rds", "rdp", "app", "bi", "db", "dc", "dns", "web", "sql", "firmdev"]);

function parseVmName(name) {
  if (typeof name !== "string" || name.trim() === "") return null;
  let head = name.trim();
  let ip = null;
  const tail = head.match(/^(.*?)[\s-]+(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (tail) {
    try {
      provision.validateIpv4(tail[2], "ip");
    } catch {
      return null;
    }
    ip = tail[2];
    head = tail[1].trim();
  }
  // No trailing address means no structure to extract: the name stays
  // opaque (grouping falls back to the full name).
  if (ip === null) return null;
  if (head === "") return null;
  const parts = head
    .split("-")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  if (parts.length === 0) return null;
  if (parts.length >= 2) {
    const server = parts.slice(1).join("-");
    return { client: parts[0], server: server === "" ? null : server, ip };
  }
  const single = parts[0];
  const m = single.match(/^(.*\S)\s+(\S+)$/);
  if (m && !/^\d+$/.test(m[2]) && SERVER_KEYWORDS.has(m[2].toLowerCase())) {
    return { client: m[1], server: m[2], ip };
  }
  return { client: single, server: null, ip };
}

// thirdOctet("172.31.4.2") -> 4. Only dotted-decimal 172.31.N.* admits a
// group number; anything else (foreign ranges, malformed input) is null.
function thirdOctet(ip) {
  try {
    provision.validateIpv4(ip, "ip");
  } catch {
    return null;
  }
  const parts = ip.split(".");
  if (Number(parts[0]) !== 172 || Number(parts[1]) !== 31) return null;
  return Number(parts[2]);
}

// usedOctets(["172.31.4.2", "10.0.0.1"]) -> Set { 4 } (foreign/malformed
// addresses contribute nothing).
function usedOctets(ips) {
  const out = new Set();
  for (const ip of ips || []) {
    const n = thirdOctet(ip);
    if (n !== null) out.add(n);
  }
  return out;
}

// isGroupFull(ips, 9): every usable host address 172.31.9.2-254 is taken.
// .1 is the gateway and .0/.255 are unusable, so only .2-.254 count.
function isGroupFull(ips, octet) {
  const seen = new Set();
  for (const ip of ips || []) {
    if (typeof ip !== "string") continue;
    const p = ip.trim().split(".");
    if (p.length !== 4 || Number(p[0]) !== 172 || Number(p[1]) !== 31 || Number(p[2]) !== octet) continue;
    const last = Number(p[3]);
    if (Number.isSafeInteger(last)) seen.add(last);
  }
  for (let n = 2; n <= 254; n++) {
    if (!seen.has(n)) return false;
  }
  return true;
}

// suggestNextOctet(["172.31.1.11", "172.31.15.2"]) -> 16. Highest observed
// third octet plus one, within 1-254; null when there is no room (pool of
// 1-254 fully taken) or the increment falls outside the range. An empty
// pool suggests group 1.
function suggestNextOctet(ips) {
  const used = usedOctets(ips);
  if (used.size === 0) return 1;
  const next = Math.max(...used) + 1;
  return next >= 1 && next <= 254 ? next : null;
}

// groupVms([{ name, state, actionable, guestIp }]) groups rows by the
// parsed client name, so each client's servers land together no matter
// which address group they live in (the legacy 172.31.1.x range is shared
// by several clients — grouping by octet merged them under one wrong
// label). Rows whose names do not parse share the "Other" group (labelled
// "Other", sorted last) so no VM is ever hidden. Server cell: parsed
// server ?? full name. Third-octet math stays in suggestNextOctet, which
// is about address allocation, not display.
function groupVms(rows) {
  const byKey = new Map();
  const order = [];
  for (const row of rows || []) {
    const parsed = typeof row.name === "string" ? parseVmName(row.name) : null;
    const client = parsed && parsed.client ? parsed.client : null;
    const key = client === null ? "Other" : client;
    let g = byKey.get(key);
    if (!g) {
      g = { key, label: key, servers: [] };
      byKey.set(key, g);
      order.push(key);
    }
    g.servers.push({
      name: row.name,
      server: parsed && parsed.server !== null ? parsed.server : row.name,
      ip: row.guestIp ?? (parsed ? parsed.ip : null) ?? null,
      state: row.state,
      actionable: row.actionable,
    });
  }
  const groups = order.map((key) => byKey.get(key));
  // Stable: first-appearance order, "Other" goes last.
  groups.sort((a, b) => (a.key === "Other" ? 1 : 0) - (b.key === "Other" ? 1 : 0));
  return groups;
}

// listCustomers(inventory) -> [{ name, switches, vmCount }] sorted by
// name. The customer pool is derived from live inventory: VMs are grouped
// by their parsed client (spellings stay verbatim, so "EVCO2" and
// "EVCO 2" are distinct customers), each client's switches are deduped
// and sorted, and vmCount counts its VMs. Unparseable VM names are
// skipped; an empty/absent inventory yields [].
function listCustomers(inventory) {
  const vms = inventory && Array.isArray(inventory.vms) ? inventory.vms : [];
  const byName = new Map();
  for (const vm of vms) {
    if (!vm || typeof vm.name !== "string") continue;
    const parsed = parseVmName(vm.name);
    if (!parsed || !parsed.client) continue;
    let entry = byName.get(parsed.client);
    if (!entry) {
      entry = { name: parsed.client, switches: new Set(), vmCount: 0 };
      byName.set(parsed.client, entry);
    }
    if (typeof vm.switchName === "string" && vm.switchName !== "") entry.switches.add(vm.switchName);
    entry.vmCount += 1;
  }
  return [...byName.values()]
    .map((e) => ({ name: e.name, switches: [...e.switches].sort(), vmCount: e.vmCount }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// validateClientNetwork({ client, server, ip, switchName, isNewSwitch,
// inventory }) -> { vmName }. Throws Error naming the problem. Order: IP
// shape -> switch known (unless new) -> duplicate IP anywhere -> group
// match (the IP's third octet must be one of the octets observed on that
// switch; a switch with no addressed VMs skips the check) -> compose
// "client - server - ip" (server omitted when blank) -> spaced-allowlist
// check on the composed name. A new switch takes any unused 172.31.x.x.
function validateClientNetwork({ client, server, ip, switchName, isNewSwitch, inventory } = {}) {
  const cleanIp = typeof ip === "string" ? ip.trim() : ip;
  provision.validateIpv4(cleanIp, "ip");
  const cleanClient = typeof client === "string" ? client.trim() : "";
  if (cleanClient === "") {
    throw new Error(`invalid client: must be a non-empty name (got ${JSON.stringify(client)})`);
  }
  let cleanServer = null;
  if (server !== undefined && server !== null && String(server).trim() !== "") {
    if (typeof server !== "string") {
      throw new Error(`invalid server: must be a string (got ${JSON.stringify(server)})`);
    }
    cleanServer = server.trim();
  }
  for (const [which, value] of [["client", cleanClient], ["server", cleanServer]]) {
    if (typeof value === "string" && value.includes("-")) {
      throw new Error(`invalid ${which} ${JSON.stringify(value)}: must not contain "-" (it is the name splitter)`);
    }
  }
  const cleanSwitch = typeof switchName === "string" ? switchName.trim() : "";
  if (cleanSwitch === "") {
    throw new Error(`invalid switchName: must name a switch (got ${JSON.stringify(switchName)})`);
  }
  const switches = inventory && Array.isArray(inventory.switches) ? inventory.switches : [];
  const vms = inventory && Array.isArray(inventory.vms) ? inventory.vms : [];
  if (isNewSwitch) {
    if (/\s/.test(cleanSwitch)) {
      throw new Error(`invalid switchName ${JSON.stringify(cleanSwitch)}: new switch names must not contain spaces`);
    }
    if (thirdOctet(cleanIp) === null) {
      throw new Error(`invalid ip ${JSON.stringify(cleanIp)}: a new switch needs an address under 172.31.x.x`);
    }
  } else if (!switches.includes(cleanSwitch)) {
    throw new Error(`unknown switch ${JSON.stringify(cleanSwitch)}: not on this host`);
  }
  const vmName =
    cleanServer !== null ? `${cleanClient} - ${cleanServer} - ${cleanIp}` : `${cleanClient} - ${cleanIp}`;
  for (const vm of vms) {
    const ips = vm && Array.isArray(vm.ips) ? vm.ips : [];
    if (ips.includes(cleanIp)) {
      throw new Error(
        `duplicate ip ${cleanIp}: already assigned to VM ${JSON.stringify(vm.name)}; cannot reuse for ${JSON.stringify(vmName)}`
      );
    }
  }
  if (!isNewSwitch) {
    const switchIps = vms
      .filter((vm) => vm && vm.switchName === cleanSwitch)
      .flatMap((vm) => (Array.isArray(vm.ips) ? vm.ips : []));
    const observed = usedOctets(switchIps);
    const want = thirdOctet(cleanIp);
    if (observed.size > 0 && !observed.has(want)) {
      // Rollover: every group on this switch is full (.2-.254 all taken)
      // and the IP is the pool-wide next free group — a new group is the
      // only room left, so allow it instead of stranding the switch at
      // .254. Anything else keeps the typo guard. The pool covers guests
      // and host vNICs alike, so the new group can never collide with an
      // address already on another interface (host-net 5010).
      const allGuestIps = vms.flatMap((vm) => (vm && Array.isArray(vm.ips) ? vm.ips : []));
      const extra = Array.isArray(inventory.hostOctets)
        ? inventory.hostOctets.filter((n) => Number.isSafeInteger(n) && n >= 1 && n <= 254)
        : [];
      const poolNext = suggestNextOctet([...allGuestIps, ...extra.map((n) => `172.31.${n}.2`)]);
      const allFull = [...observed].every((o) => isGroupFull(switchIps, o));
      if (!(allFull && poolNext !== null && want === poolNext)) {
        const expected = [...observed]
          .sort((a, b) => a - b)
          .map((n) => `172.31.${n}.x`)
          .join(" or ");
        throw new Error(`ip ${cleanIp} is not in switch ${JSON.stringify(cleanSwitch)} address group (expected ${expected})`);
      }
    }
  }
  validatePower({ vmName, action: "poweron" }, { allowSpaces: true });
  return { vmName };
}

// suggestSwitchIp(["172.31.16.9", "172.31.16.2"]) ->
//   { used: ["172.31.16.2", "172.31.16.9"], group: 16,
//     suggested: "172.31.16.10" }.
// Switch-scoped counterpart to suggestNextOctet for the provisioning form:
// the used list is this switch's own addressed VMs (sorted, deduped,
// 172.31-only), the group is the highest observed third octet (null when
// the switch holds no addressed VMs), and the suggestion is the highest
// fourth octet in that group plus one. .1 is the gateway so the floor is
// .2; a full group (.2-.254 taken) yields a null suggestion.
function suggestSwitchIp(ips) {
  const seen = new Set();
  const nums = [];
  for (const ip of ips || []) {
    if (typeof ip !== "string") continue;
    const t = ip.trim();
    if (t === "" || seen.has(t)) continue;
    const oct = thirdOctet(t);
    if (oct === null) continue;
    const last = Number(t.split(".")[3]);
    if (!Number.isSafeInteger(last)) continue;
    seen.add(t);
    nums.push({ ip: t, oct, last });
  }
  nums.sort((a, b) => a.oct - b.oct || a.last - b.last);
  const used = nums.map((e) => e.ip);
  if (nums.length === 0) return { used, group: null, suggested: null };
  const group = Math.max(...nums.map((e) => e.oct));
  const top = Math.max(...nums.filter((e) => e.oct === group).map((e) => e.last));
  const next = top + 1 < 2 ? 2 : top + 1;
  if (next > 254) return { used, group, suggested: null };
  return { used, group, suggested: `172.31.${group}.${next}` };
}

module.exports = { parseVmName, groupVms, listCustomers, thirdOctet, usedOctets, suggestNextOctet, suggestSwitchIp, isGroupFull, validateClientNetwork };
