import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { btn, confirmDialog, h, modalDialog, pickFiles } from "../src/dom.js";
import { installTestDom } from "./helpers/interactive-dom.js";

let env = null;
afterEach(() => {
  env?.restore();
  env = null;
});

test("confirmDialog focuses Cancel or first non-danger button instead of destructive danger button", async () => {
  env = installTestDom();
  const host = env.doc.createElement("div");
  env.doc.body.append(host);

  // Case 1: With cancelLabel + danger choice -> focuses Cancel!
  const p1 = confirmDialog(host, {
    title: "Delete item",
    message: "Delete permanently?",
    cancelLabel: "Cancel",
    choices: [{ label: "Delete", value: true, variant: "danger" }],
  });
  assert.equal(env.doc.activeElement.textContent, "Cancel");
  env.doc.dispatchKeydown("Escape");
  assert.equal(await p1, null);

  // Case 2: No cancelLabel, danger first + ghost second -> focuses ghost ("Keep editing")!
  const p2 = confirmDialog(host, {
    message: "Unsaved changes",
    choices: [
      { label: "Discard", value: "discard", variant: "danger" },
      { label: "Keep editing", value: "keep", variant: "ghost" },
      { label: "Close", value: "close", variant: "primary" },
    ],
  });
  assert.equal(env.doc.activeElement.textContent, "Keep editing");
  env.doc.activeElement.click();
  assert.equal(await p2, "keep");
});

test("modalDialog traps Tab focus inside the dialog and closes on Escape", () => {
  env = installTestDom();
  const host = env.doc.createElement("div");
  const opener = btn("Open", () => {});
  env.doc.body.append(opener, host);
  opener.focus();

  const inp = h("input", { type: "text" });
  const cancelBtn = btn("Cancel", () => {});
  const saveBtn = btn("Save", () => {}, { variant: "primary" });
  let closed = false;
  const modal = modalDialog(host, {
    title: "New Draft",
    body: h("div", {}, inp),
    actions: [cancelBtn, saveBtn],
    onClose: () => {
      closed = true;
    },
  });

  // First focusable element (input) is focused.
  assert.equal(env.doc.activeElement, inp);

  // Tab cycles forward through input -> Cancel -> Save -> input.
  env.doc.dispatchKeydown("Tab");
  assert.equal(env.doc.activeElement, cancelBtn);
  env.doc.dispatchKeydown("Tab");
  assert.equal(env.doc.activeElement, saveBtn);
  env.doc.dispatchKeydown("Tab");
  assert.equal(env.doc.activeElement, inp);

  // Shift+Tab cycles backwards to Save.
  env.doc.dispatchKeydown("Tab", { shiftKey: true });
  assert.equal(env.doc.activeElement, saveBtn);

  // Escape closes modal and restores focus to opener.
  env.doc.dispatchKeydown("Escape");
  assert.equal(closed, true);
  assert.equal(env.doc.activeElement, opener);
  assert.equal(host.children.length, 0);
  void modal;
});

test("pickFiles resolves and removes input via window focus fallback when cancel never fires", async () => {
  env = installTestDom();
  const pending = pickFiles({ accept: "image/*" });
  const fileInput = env.doc.body.querySelector("input");
  assert.ok(fileInput, "hidden file input mounted");
  assert.equal(fileInput.clicked, true);

  // Simulate older Safari/WebView returning focus without firing `cancel`.
  env.win.dispatchEvent({ type: "focus" });
  const files = await pending;
  assert.deepEqual(files, []);
  assert.equal(env.doc.body.querySelector("input"), null, "input cleaned up");
  assert.equal(env.win.listeners.get("focus")?.size ?? 0, 0, "focus listener removed");
});
