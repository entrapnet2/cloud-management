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
