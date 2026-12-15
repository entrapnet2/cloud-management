"use strict";

// withCommandLog(runPs, log): every spawned PowerShell command is traced to
// the log for operator debugging. Only the script text is logged — the
// `extra` env carries guest passwords and must never be rendered.

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { withCommandLog } = require("../src/run-ps");

test("logged wrapper records the exact script and passes args and result through", async () => {
  const lines = [];
  const wrapped = withCommandLog(
    async (script, extra) => ({ code: 0, stdout: "ok", stderr: "", seenExtra: extra }),
    (m) => lines.push(m)
  );
  const r = await wrapped("Get-VM | Select-Object Name", { FOO: "bar" });
  assert.equal(r.code, 0);
  assert.deepEqual(r.seenExtra, { FOO: "bar" });
  assert.ok(
    lines.some((l) => l.includes("Get-VM | Select-Object Name")),
    "the exact script text is logged"
  );
});

test("wrapper never logs the extra env (secrets travel there)", async () => {
  const lines = [];
  const wrapped = withCommandLog(async () => ({ code: 0, stdout: "", stderr: "" }), (m) =>
    lines.push(m)
  );
  await wrapped("Start-VM -Name 'x'", { HYPERV_GUEST_PASSWORD: "S3cret!" });
  const all = lines.join("\n");
  assert.ok(!all.includes("S3cret!"), "secret value is never logged");
  assert.ok(!all.includes("HYPERV_GUEST_PASSWORD"), "secret key is never logged");
});

test("completion line reports exit code and duration", async () => {
  const lines = [];
  let t = 1000;
  const wrapped = withCommandLog(
    async () => ({ code: 2, stdout: "", stderr: "nope" }),
    (m) => lines.push(m),
    () => (t += 250)
  );
  const r = await wrapped("Get-VM");
  assert.equal(r.code, 2);
  assert.ok(
    lines.some((l) => /powershell ps1 done \(code 2, 250ms\)/.test(l)),
    "completion line carries id, code and wall-clock duration: " + JSON.stringify(lines)
  );
});

test("concurrent executions get unique ids pairing each start to its done", async () => {
  const lines = [];
  const resolvers = {};
  const wrapped = withCommandLog(
    async (script) =>
      new Promise((resolve) => {
        resolvers[script] = () => resolve({ code: 0, stdout: "", stderr: "" });
      }),
    (m) => lines.push(m)
  );
  const pa = wrapped("AAA");
  const pb = wrapped("BBB");
  await new Promise((r) => setTimeout(r, 10));
  resolvers.BBB();
  await pb;
  resolvers.AAA();
  await pa;
  const starts = lines.filter((l) => /> AAA|> BBB/.test(l));
  assert.deepEqual(
    starts.map((l) => l.replace(/^powershell (ps\d+)>.*$/, "$1")),
    ["ps1", "ps2"],
    "starts take ids in order: " + JSON.stringify(lines)
  );
  const dones = lines.filter((l) => /done/.test(l));
  assert.deepEqual(
    dones.map((l) => l.replace(/^powershell (ps\d+) done.*$/, "$1")),
    ["ps2", "ps1"],
    "each done carries its start's id even out of order: " + JSON.stringify(lines)
  );
  assert.ok(lines.some((l) => /powershell ps1> AAA/.test(l)), "start line pairs id with script");
});

test("wrapper propagates failures unchanged", async () => {
  const lines = [];
  const wrapped = withCommandLog(
    async () => ({ code: 1, stdout: "", stderr: "boom" }),
    (m) => lines.push(m)
  );
  const r = await wrapped("Get-VM");
  assert.equal(r.code, 1);
  assert.ok(lines.some((l) => l.includes("Get-VM")), "failed commands are traced too");
});
