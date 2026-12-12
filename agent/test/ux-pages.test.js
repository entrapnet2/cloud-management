"use strict";

// Cross-page UX contract for the loopback operator pages (setup,
// provision, ops list + detail, docs try-it): mobile viewport, document
// language, visible keyboard focus, scrollable tables, dialog semantics.

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { renderSetupPage } = require("../src/setup-ui");
const { renderProvisionPage } = require("../src/provision-ui");
const { renderOpsShell, renderOpsBody, renderOpsVmShell } = require("../src/ops");
const { renderDocsPage } = require("../src/swagger-ui");

function heads() {
  return {
    setup: renderSetupPage({ hostId: "h", negotiateUrl: "" }),
    provision: renderProvisionPage([], { switches: [] }),
    ops: renderOpsShell(),
    opsVm: renderOpsVmShell("vm-01"),
    docs: renderDocsPage(),
  };
}

test("every page declares viewport and document language", () => {
  for (const [name, html] of Object.entries(heads())) {
    assert.ok(
      html.includes('name="viewport" content="width=device-width, initial-scale=1"'),
      `${name}: mobile viewport meta present`
    );
    assert.ok(html.includes('<html lang="en">'), `${name}: lang="en" present`);
  }
});

test("every page shows a visible keyboard focus indicator", () => {
  for (const [name, html] of Object.entries(heads())) {
    assert.ok(html.includes(":focus-visible"), `${name}: focus-visible style present`);
  }
});

test("ops tables scroll horizontally instead of overflowing small screens", () => {
  const html = renderOpsShell() + renderOpsBody([], {});
  assert.ok(html.includes("tablewrap"), "tables wrapped in a scroll container");
  const wrapStart = html.indexOf("tablewrap");
  const tableAt = html.indexOf("<table>", wrapStart);
  assert.ok(tableAt !== -1, "table sits inside the scroll container");
});

test("confirm modal is announced as a dialog and Escape cancels it", () => {
  const html = renderOpsShell() + renderOpsBody([], {});
  assert.ok(html.includes('role="dialog"'), "modal has dialog role");
  assert.ok(html.includes("aria-modal"), "modal marked modal");
  assert.ok(html.includes("Escape"), "Escape key cancels the modal");
});

test("updates section loads first, above the VM inventory", () => {
  const { renderOpsBody } = require("../src/ops");
  const html = renderOpsBody([], {
    update: { current: "1.0", latest: "1.1", update: true, checkedAt: null },
  });
  const updatesAt = html.indexOf("<h2>Updates</h2>");
  const vmsAt = html.indexOf("<h2>Virtual machines</h2>");
  assert.ok(updatesAt !== -1, "updates section rendered");
  assert.ok(vmsAt !== -1, "vm section rendered");
  assert.ok(updatesAt < vmsAt, "version/update info comes before the slow inventory sections");
  assert.ok(html.includes("1.0") && html.includes("1.1"), "version numbers rendered");
});
