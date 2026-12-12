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
test("rejects single-char vm names without the spaces opt (service contract unchanged)", () => {
  assert.throws(() => validatePower({ vmName: "a", action: "restart" }), /invalid vm/);
});
test("rejects vm names outside the allowlist pattern", () => {
  for (const vmName of ["", "a", "-lead", ".lead", "a b", "a'b", 'a"b', "a$HOME", "a`id`", "a|b", "a&b", "../etc", "x".repeat(65)]) {
    assert.throws(() => validatePower({ vmName, action: "restart" }), /invalid vm/, JSON.stringify(vmName));
  }
});

test("local-ops opt allows spaces but nothing else new", () => {
  assert.throws(() => validatePower({ vmName: "EVCO 2", action: "restart" }), /invalid vm/);
  assert.deepEqual(
    validatePower({ vmName: "EVCO 2", action: "restart" }, { allowSpaces: true }),
    { vmName: "EVCO 2", action: "restart" }
  );
  for (const vmName of ["", "-lead", "a'b", 'a"b', "a$HOME", "a`id`", "a;b", "a|b", "a&b", "a/b", "a\nb", "x".repeat(65)]) {
    assert.throws(() => validatePower({ vmName, action: "restart" }, { allowSpaces: true }), /invalid vm/, JSON.stringify(vmName));
  }
  const max = "a" + " 9._-".repeat(12) + "bcd";
  assert.equal(max.length <= 64, true);
  assert.deepEqual(validatePower({ vmName: "merit - RDS - 172.31.7.3", action: "shutdown" }, { allowSpaces: true }).vmName, "merit - RDS - 172.31.7.3");
});

test("local-ops opt accepts single-char vm names, hostile still rejected", () => {
  assert.deepEqual(
    validatePower({ vmName: "a", action: "restart" }, { allowSpaces: true }),
    { vmName: "a", action: "restart" }
  );
});
