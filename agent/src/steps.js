"use strict";

// Shared resumable step runner: steps are data ({name, check, run}), not
// code paths, so server jobs, the local UI, and any future CLI all resume
// the same way. A step whose check() is true counts as done without
// running; a run() that throws parks the job at that step with state
// preserved for resume.

function defineSteps(steps) {
  return steps.map((s, i) => ({ index: i, ...s }));
}

async function runSteps(steps, state = {}) {
  const done = Array.isArray(state.done) ? [...state.done] : [];
  let failedStep = -1;
  for (const step of steps) {
    if (done.includes(step.name)) continue;
    let satisfied = false;
    try {
      satisfied = await step.check();
    } catch {
      satisfied = false;
    }
    if (!satisfied) {
      try {
        await step.run();
      } catch (err) {
        failedStep = steps.indexOf(step);
        return { done: false, failedStep, state: { done }, error: (err && err.message) || String(err) };
      }
    }
    done.push(step.name);
  }
  return { done: true, failedStep: -1, state: { done } };
}

module.exports = { defineSteps, runSteps };
