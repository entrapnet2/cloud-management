"use strict";

// Shared resumable step runner: reruns must skip steps already marked done
// (re-running provisioning must never redo completed work), and a failure
// must park at the failed step with state preserved for resume.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { defineSteps, runSteps } = require("../src/steps");

function makeSteps(executed, failAt = -1) {
  let failedOnce = false;
  return defineSteps(
    ["s1", "s2", "s3", "s4"].map((name, i) => ({
      name,
      check: async () => false,
      run: async () => {
        executed.push(name);
        // Fail once, then succeed: models the transient failure the
        // resume path is for. Parking itself is asserted separately.
        if (i === failAt && !failedOnce) {
          failedOnce = true;
          throw new Error(`boom at ${name}`);
        }
      },
    }))
  );
}

test("rerun resumes from last good step, skips done", async () => {
  // Break caught: a resume that re-runs completed steps would redo
  // completed provisioning work (recreate switches/VMs); a resume that
  // does not retry the failed step would never finish.
  const executed = [];
  const steps = makeSteps(executed, 2);
  const r1 = await runSteps(steps, {});
  assert.equal(r1.failedStep, 2);
  assert.deepEqual(r1.state.done, ["s1", "s2"]);
  const r2 = await runSteps(steps, r1.state);
  assert.equal(r2.done, true);
  assert.deepEqual(executed.filter((n) => n === "s1" || n === "s2"), ["s1", "s2"]);
  assert.deepEqual(executed.slice(-2), ["s3", "s4"]);
});

test("check returning true marks the step done without running it", async () => {
  // Break caught: a satisfied idempotency check must skip the step body,
  // otherwise every rerun would recreate existing resources.
  const executed = [];
  const steps = defineSteps([
    { name: "s1", check: async () => true, run: async () => { executed.push("s1"); } },
    { name: "s2", check: async () => false, run: async () => { executed.push("s2"); } },
  ]);
  const r = await runSteps(steps, {});
  assert.equal(r.done, true);
  assert.deepEqual(executed, ["s2"]);
});

test("state records done steps so a fresh runner can resume", async () => {
  // Break caught: losing which steps finished would force a full restart
  // instead of resuming.
  const steps = makeSteps([], 1);
  const r1 = await runSteps(steps, {});
  assert.deepEqual(r1.state.done, ["s1"]);
});

test("parked result preserves the failure message for diagnosis", async () => {
  // Break caught: the provision run log showed "[parked] failed at unattend"
  // with no reason because runSteps discarded the error — the PowerShell
  // stderr was lost and the host had to be interrogated by hand.
  const steps = makeSteps([], 2);
  const r1 = await runSteps(steps, {});
  assert.equal(r1.done, false);
  assert.match(String(r1.error || ""), /boom at s3/);
});
