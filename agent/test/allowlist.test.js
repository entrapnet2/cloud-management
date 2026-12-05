"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { validatePower } = require("../src/allowlist");

test("rejects shell injection in vm_name", () => {
  assert.throws(() => validatePower({ vmName: "a; Remove-VM x", action: "restart" }), /invalid vm/);
});

test("rejects unknown action", () => {
  assert.throws(() => validatePower({ vmName: "web-01", action: "delete" }));
});

test("accepts valid vm names for every allowed action", () => {
  for (const action of ["restart", "shutdown", "poweron", "turnoff"]) {
    assert.deepStrictEqual(validatePower({ vmName: "web-01", action }), { vmName: "web-01", action });
  }
});

test("accepts boundary-length vm names (2 and 64 chars)", () => {
  assert.deepStrictEqual(validatePower({ vmName: "ab", action: "restart" }), { vmName: "ab", action: "restart" });
  const max = "a" + "b".repeat(63);
  assert.equal(max.length, 64);
  assert.deepStrictEqual(validatePower({ vmName: max, action: "poweron" }), { vmName: max, action: "poweron" });
});
test("rejects vm names outside the allowlist pattern", () => {
  for (const vmName of ["", "a", "-lead", ".lead", "a b", "a'b", 'a"b', "a$HOME", "a`id`", "a|b", "a&b", "../etc", "x".repeat(65)]) {
    assert.throws(() => validatePower({ vmName, action: "restart" }), /invalid vm/, JSON.stringify(vmName));
  }
});
