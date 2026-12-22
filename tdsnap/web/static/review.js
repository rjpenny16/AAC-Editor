/* Freezing the plan, reviewing it, and confirming the write.
 *
 * The payload is frozen when the user reaches review, and any later edit
 * invalidates it and sends them back through — so what gets written is always
 * what was on screen when they pressed the button. This step is never skipped
 * and never defaulted past.
 */

import { state } from "./state.js";
import { $, setBusy, setActivity } from "./dom.js";
import { api } from "./api.js";
import { existingLabels, pageCapacity, renderWords, takeWordInput } from "./chips.js";
import { followGrid3Page, loadTargetLayout, refreshDetectedPages } from "./connect.js";
import {
  changePayload, countEdits, describeChange, describeMove, describeRemoval, editSummary,
  emptyEdits, movePayload,
} from "./edits.js";
import { parentFilter, renderParents, titleOf } from "./parents.js";
import { placementSlots, renderPreview } from "./preview.js";
import { keepUnapplied, syncQueueControls } from "./queue.js";
import { renderBatchResult, renderResult } from "./result.js";
import { failureHeading, failureLines } from "./outcomes.js";
import { FUNCTIONS } from "./state.js";
import { clearBuildError, clearStepError, continueWizard, setOperation, show, showStepError } from "./wizard.js";

/* ---------- step 2 → 3: build ---------- */


const buildForm = $("build-form");
function handleAnswerChange() {
  clearBuildError();
  clearStepError(state.wizardStep);
  state.pendingEdit = null;
}
buildForm.addEventListener("input", handleAnswerChange);
buildForm.addEventListener("change", handleAnswerChange);

function freezePayload(payload) {
  [payload.items, payload.changes, payload.removals].forEach((list) => {
    if (!list) return;
    list.forEach(Object.freeze);
    Object.freeze(list);
  });
  return Object.freeze(payload);
}

function syncReviewPlacement() {
  renderPreview();
  const source = $("preview");
  const target = $("review-preview");
  target.className = `${source.className} review-preview`;
  target.setAttribute("style", source.getAttribute("style") || "");
  target.replaceChildren(...[...source.children].map((child) => child.cloneNode(true)));
  target.setAttribute("aria-hidden", "true");
  target.querySelectorAll("[tabindex], [role], [draggable]").forEach((element) => {
    element.removeAttribute("tabindex");
    element.removeAttribute("role");
    element.removeAttribute("draggable");
  });
  const slots = placementSlots();
  const list = $("review-placement-order");
  list.innerHTML = "";
  [...state.words]
    .sort((left, right) => slots.indexOf(left.slot) - slots.indexOf(right.slot))
    .forEach((item) => {
      const row = document.createElement("li");
      row.textContent = item.label;
      list.append(row);
    });
}

/* Changes, moves, and removals only ever apply to the page already open, so
   they travel with an existing-page edit and are dropped everywhere else. */
function pendingPageEdits() {
  const fileLocked = state.mode === "file" && state.fileFormat !== "gridset";
  if (fileLocked || state.operation !== "existing") {
    return { changes: [], removals: [], moves: [] };
  }
  return state.pageEdits;
}

function appendReviewRow(list, heading, detail = "") {
  const row = document.createElement("li");
  const label = document.createElement("strong");
  label.textContent = heading;
  row.append(label);
  if (detail) {
    const text = document.createElement("span");
    text.textContent = detail;
    row.append(text);
  }
  list.append(row);
}

function renderReviewEdits(edits, cols = state.grid.cols) {
  const changes = $("review-changes");
  const removals = $("review-removals");
  const moves = $("review-moves");
  [changes, removals, moves].forEach((list) => { list.innerHTML = ""; });
  $("review-changes-wrap").hidden = !edits.changes.length;
  $("review-removals-wrap").hidden = !edits.removals.length;
  $("review-moves-wrap").hidden = !edits.moves.length;
  edits.changes.forEach((change) => {
    appendReviewRow(changes, change.from.label, describeChange(change));
  });
  edits.moves.forEach((move) => {
    appendReviewRow(moves, move.from.label, describeMove(move, cols));
  });
  edits.removals.forEach((slot) => {
    const button = state.existingButtons.find((item) => item.slot === slot);
    if (button) appendReviewRow(removals, describeRemoval(button));
  });
}

/* Where the confirmed edit is sent. Exported-file sessions now have both an
   add-to-existing path and a create-a-page path, the same split the live
   providers have always had. */
function editPath(operation) {
  if (state.mode === "file") {
    const session = encodeURIComponent(state.sessionId);
    const page = `/api/pageset/${session}/page/${encodeURIComponent(state.parentId)}`;
    // A grid set can also change, move, and remove cells; a TD Snap file only adds.
    if (operation !== "existing") return `/api/pageset/${session}/page`;
    return state.fileFormat === "gridset" ? `${page}/edit` : `${page}/buttons`;
  }
  if (state.provider === "grid3") return "/api/grid3/edit-plan";
  return operation === "existing" ? "/api/tdsnap/edit-plan" : "/api/tdsnap/page";
}

function prepareReview() {
  const title = $("title-input").value.trim();
  // Grid 3 has one parent: the grid open in Grid 3 when AAC Editor connected.
  const parentTitle = state.provider === "grid3" ? state.currentPage : titleOf(state.parentId);
  const operation = state.operation;
  const edits = pendingPageEdits();
  const items = state.words.map((item) => ({
      label: item.label,
      message: item.message,
      border_color: item.fn ? FUNCTIONS[item.fn].color : null,
      slot: item.slot,
      symbol: item.symbol !== false,
      symbol_query: item.symbolQuery || null,
    }));
  const payload = freezePayload(state.mode === "file"
    ? operation === "existing"
      ? state.fileFormat === "gridset"
        ? {
            items,
            changes: changePayload(edits),
            removals: [...edits.removals],
            moves: movePayload(edits),
            fingerprint: state.layoutFingerprint,
          }
        : { items, fingerprint: state.layoutFingerprint }
      : { title, items, parent_page_id: Number(state.parentId) }
    : {
        operation: operation === "existing"
          ? countEdits(edits) ? "edit_page" : "add_to_existing_page"
          : "create_page",
        title,
        items,
        changes: changePayload(edits),
        removals: [...edits.removals],
        moves: movePayload(edits),
        parent: parentTitle,
        page: parentTitle,
        fingerprint: state.layoutFingerprint,
      });
  state.pendingEdit = Object.freeze({
    operation,
    path: editPath(operation),
    payload,
    title,
    parentTitle,
    displayTitle: operation === "existing" ? parentTitle : title,
    knownPageTitles: Object.freeze(
      state.pages.map((page) => page.title.trim().toLocaleLowerCase())
    ),
  });

  const count = payload.items.length;
  const changed = edits.changes.length;
  const removed = edits.removals.length;
  const moved = edits.moves.length;
  const destructive = Boolean(changed || removed || moved);
  $("result-eyebrow").textContent = "Check";
  $("result-heading").textContent = destructive
    ? "Check every change before it is made"
    : "Check positions before adding";
  $("result-sub").textContent = destructive
    ? "Every button this edit touches is named below. Nothing changes until you confirm."
    : "Check the details below. Nothing changes until you confirm.";
  $("review-state").hidden = false;
  $("success-state").hidden = true;
  const buttonWord = `button${count === 1 ? "" : "s"}`;
  const resultLabel = operation !== "existing"
    ? `Create ${title} with ${count} ${buttonWord}`
    : destructive
      ? editSummary({ added: count, changed, removed, moved, page: parentTitle })
      : `Add ${count} ${buttonWord} to ${parentTitle}`;
  $("review-action").textContent = resultLabel;
  $("review-target").textContent = operation === "existing"
    ? parentTitle
    : `${title}, found from ${parentTitle}`;
  $("review-count").textContent = [
    `${count} added`,
    changed ? `${changed} changed` : "",
    moved ? `${moved} moved` : "",
    removed ? `${removed} removed` : "",
  ].filter(Boolean).join(" · ");
  $("review-placement").textContent = state.placementAdjusted
    ? "The positions you chose"
    : "Automatic — the first open spaces";
  $("confirm-update-label").textContent = resultLabel;
  $("review-error").hidden = true;
  $("review-error").innerHTML = "";

  const list = $("review-items");
  list.innerHTML = "";
  $("review-items-wrap").hidden = !count;
  $("review-items-wrap").querySelector("h3").textContent = "Buttons to add";
  payload.items.forEach((item) => {
    const detail = [
      item.message ? `Speaks: ${item.message}` : "",
      item.symbol === false ? "No symbol" : "",
      item.symbol_query ? `Symbol search: ${item.symbol_query}` : "",
    ].filter(Boolean).join(" · ");
    appendReviewRow(list, item.label, detail);
  });
  renderReviewEdits(edits);
  // All four are the undo or batch review's doing, and every other review
  // restores them.
  $("review-undo-note").hidden = true;
  $("review-queue-wrap").hidden = true;
  $("review-placement-section").hidden = false;
  syncQueueControls();
  syncReviewPlacement();
  show("review");
}

/* ---------- undo the last applied edit ---------- */

/* An undo is reviewed exactly like the edit that caused it: same screen, same
   lists, same confirm step, and the server replays it through the same write
   path. What it cannot do is stated up front rather than discovered — it
   reaches back one edit, only within this session, and only while the page is
   still as AAC Editor left it. A TD Snap sync, or anybody editing the page in
   TD Snap, ends that. */
function undoLimits() {
  const product = state.provider === "grid3" ? "Grid 3" : "TD Snap";
  return [
    "This reaches back one change only, and only while this window has been open.",
    `It cannot reach back past a sync in ${product}, or past a change made in ${product} itself.`,
  ];
}

function prepareUndoReview() {
  const undo = state.lastEdit;
  if (!undo) return;
  const cols = (undo.grid && undo.grid.cols) || state.grid.cols;
  const restores = undo.restores;
  const counts = {
    added: restores.adds.length,
    changed: restores.changes.length,
    removed: restores.removals.length,
    moved: restores.moves.length,
  };
  state.pendingEdit = Object.freeze({
    kind: "undo",
    fromResult: state.wizardStep === "result",
    operation: "existing",
    path: state.provider === "grid3" ? "/api/grid3/undo" : "/api/tdsnap/undo",
    payload: Object.freeze({}),
    title: undo.page,
    parentTitle: undo.page,
    displayTitle: undo.page,
    knownPageTitles: Object.freeze([]),
  });

  const resultLabel = editSummary({ ...counts, page: undo.page })
    || `Undo the last change on ${undo.page}`;
  $("result-eyebrow").textContent = "Check";
  $("result-heading").textContent = "Check what undoing will put back";
  $("result-sub").textContent =
    "Every button this undo touches is named below. Nothing changes until you confirm.";
  $("review-state").hidden = false;
  $("success-state").hidden = true;
  $("review-action").textContent = resultLabel;
  $("review-target").textContent = undo.page;
  $("review-count").textContent = [
    counts.added ? `${counts.added} put back` : "",
    counts.changed ? `${counts.changed} restored` : "",
    counts.moved ? `${counts.moved} moved back` : "",
    counts.removed ? `${counts.removed} taken away` : "",
  ].filter(Boolean).join(" · ");
  $("review-placement").textContent = "Back to where each button was";
  $("confirm-update-label").textContent = resultLabel;
  $("review-error").hidden = true;
  $("review-error").innerHTML = "";

  const items = $("review-items");
  items.innerHTML = "";
  $("review-items-wrap").hidden = !counts.added;
  $("review-items-wrap").querySelector("h3").textContent = "Buttons to put back";
  restores.adds.forEach((item) => {
    appendReviewRow(items, item.label, item.message ? `Speaks: ${item.message}` : "");
  });
  renderReviewEdits({
    changes: restores.changes,
    removals: [],
    moves: restores.moves.map((move) => ({ ...move, from: { label: move.label } })),
  }, cols);
  const removals = $("review-removals");
  removals.innerHTML = "";
  $("review-removals-wrap").hidden = !counts.removed;
  restores.removals.forEach((button) => appendReviewRow(removals, describeRemoval(button)));

  const note = $("review-undo-note");
  note.innerHTML = "";
  const lead = document.createElement("strong");
  lead.textContent = "What undo can and cannot reach";
  const list = document.createElement("ul");
  [...undoLimits(), ...(undo.warnings || [])].forEach((line) => {
    const row = document.createElement("li");
    row.textContent = line;
    list.append(row);
  });
  note.append(lead, list);
  note.hidden = false;

  // The placement grid shows the page as an *edit* will leave it; an undo is
  // described by its lists instead of re-deriving a preview of the way back.
  $("review-placement-section").hidden = true;
  $("review-queue-wrap").hidden = true;
  $("queue-add-btn").hidden = true;
  $("queue-add-note").hidden = true;
  show("review");
}

["undo-edit-btn", "undo-last-btn"].forEach((id) => {
  const button = $(id);
  if (button) button.addEventListener("click", prepareUndoReview);
});

function showReviewError(message, details = []) {
  const box = $("review-error");
  box.innerHTML = "";
  const lead = document.createElement("strong");
  lead.textContent = message;
  box.append(lead);
  if (details.length) {
    const list = document.createElement("ul");
    details.forEach((detail) => {
      const item = document.createElement("li");
      item.textContent = detail;
      list.append(item);
    });
    box.append(list);
  }
  box.hidden = false;
  box.focus({ preventScroll: true });
}

buildForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (state.wizardStep !== "items") {
    continueWizard();
    return;
  }
  clearBuildError();
  clearStepError("items");

  takeWordInput();

  if (state.operation === "existing" && (state.targetLoading || !state.layoutFingerprint)) {
    showStepError("items", "The page layout is not ready. Choose the page again before reviewing.");
    return;
  }

  if (!state.words.length && !countEdits(pendingPageEdits())) {
    showStepError("items", "Add at least one word or phrase before continuing.");
    return;
  }
  if (state.operation === "new" && state.provider !== "grid3" && state.parentFree === 0) {
    showStepError("items", `“${titleOf(state.parentId)}” has no empty space for the link to the new ` +
      "page. Go back and choose another page to link it from.");
    return;
  }
  if (state.words.length > pageCapacity()) {
    showStepError("items", "This page is full. Remove a planned button or choose another page.");
    return;
  }
  const present = new Set(existingLabels().map((label) => label.toLocaleLowerCase()));
  const duplicates = state.words.filter((item) => present.has(item.label.toLocaleLowerCase()));
  if (duplicates.length) {
    showStepError("items", `Already on this page: ${duplicates.map((item) => item.label).join(", ")}. Remove these planned duplicates or choose another page.`);
    return;
  }

  prepareReview();
});

$("review-back-btn").addEventListener("click", () => {
  if (state.applyInFlight) return;
  const fromResult = state.pendingEdit?.fromResult;
  state.pendingEdit = null;
  // An undo opened from the result screen follows an edit that is finished
  // with. Its words are not the start of the next one, so this leaves the way
  // “Add more buttons” does.
  if (fromResult) $("another-btn").click();
  else show("items");
});

/* While an edit is being applied, the controls that leave this screen are
   disabled: leaving used to show a result screen for an edit still running,
   or start over with TD Snap mid-edit (H-14). */
function setApplyInFlight(running) {
  state.applyInFlight = running;
  ["review-back-btn", "file-badge", "reset-btn", "queue-add-btn"].forEach((id) => {
    const control = $(id);
    if (control) control.disabled = running;
  });
}

/* The response to a write was lost. Ask the server what became of it, by the
   request ID the write carried, rather than guessing or retrying (C9). */
async function reconcileLostWrite(requestId) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const result = await api(`/api/operation-result/${requestId}`, { background: true });
      if (!result.known) return null;
      if (result.done) return result;
    } catch {
      // The app may still be unreachable; keep asking for a little while.
    }
    await new Promise((resolve) => { window.setTimeout(resolve, 2000); });
  }
  return null;
}

$("confirm-update-btn").addEventListener("click", async () => {
  const pending = state.pendingEdit;
  if (!pending) {
    showReviewError("The review is out of date.", ["Go back, review your buttons again, then confirm."]);
    return;
  }

  const undoing = pending.kind === "undo";
  const batching = pending.kind === "batch";
  const importing = pending.kind === "boards";
  const product = state.provider === "grid3" ? "Grid 3" : "TD Snap";
  const busyLabel = importing
    ? "Creating the pages and checking…"
    : undoing
    ? `Undoing the change in ${product} and checking…`
    : batching
      ? `Applying ${pending.displayTitle} in ${product} and checking…`
      : pending.operation === "existing"
        ? `Updating ${product} and checking…`
        : "Creating and checking…";
  const button = $("confirm-update-btn");
  $("review-error").hidden = true;
  setBusy(button, true, busyLabel);
  $("step-result").setAttribute("aria-busy", "true");
  setActivity(importing
    ? `Creating the imported pages from “${pending.displayTitle}” on, and checking each…`
    : undoing
    ? `Putting “${pending.displayTitle}” back and checking the result…`
    : batching
      ? `Applying ${pending.displayTitle}, one at a time, and checking each…`
      : pending.operation === "existing"
        ? `Updating ${product} and checking the result…`
        : "Creating the page in TD Snap and checking the result…");
  const requestId = window.crypto?.randomUUID?.()
    || `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  setApplyInFlight(true);
  try {
    const data = await api(pending.path, {
      method: "POST",
      headers: {
        "X-AAC-Request": requestId,
        "Content-Type": "application/json",
        ...(state.mode === "file"
          ? {}
          : state.provider === "grid3"
          ? { "X-AAC-Editor": "grid3" }
          : { "X-TDSnap-Editor": "1" }),
      },
      body: JSON.stringify(pending.payload),
    }, 0);
    // Only this screen's own edit carries what is planned in the Build step. An
    // undo, a batch, or an import leaves that work exactly as unfinished as it
    // was, so it is not marked as applied and is still there afterwards.
    if (!pending.kind) {
      state.applied = true;
      state.pageEdits = emptyEdits();
    }
    // A batch is several edits; counting it as one would understate the
    // session, and a batch that applied nothing must not count as one either.
    state.edits = data.edits
      || state.edits + (batching ? data.applied || 0 : 1);
    // `undo` is absent from a Grid 3 or exported-file report; only TD Snap live
    // retains anything, and there it is always present (null when spent).
    if ("undo" in data) state.lastEdit = data.undo;
    if (state.provider === "tdsnap" || state.mode === "file") {
      try {
        await refreshDetectedPages();
      } catch {
        // The requested edit is already verified. A later reconnect can refresh the list.
      }
    }
    // Grid 3 is left showing whichever grid the edit ended on — the new grid
    // after creating one — and that grid is the only page the app can offer.
    if (state.provider === "grid3" && !(undoing && state.operation === "new")) {
      try {
        await followGrid3Page();
      } catch {
        // The edit is already verified; the next reconnect reads the grid again.
      }
    }
    // A batch reports per page rather than as one edit, so it renders its own
    // outcome list and then finishes through the ordinary result screen.
    if (batching) {
      // What was applied is done with. A page that was refused, failed, or never
      // tried is still reviewed work held nowhere else, so it stays queued.
      keepUnapplied(data.results || []);
      // The page still open may well have been one of the pages just written.
      try {
        await loadTargetLayout(titleOf(state.parentId));
      } catch {
        // Every applied page is already verified; the next poll re-reads this.
      }
      renderBatchResult(data);
      state.pendingEdit = null;
      show("result");
      return;
    }
    // An undo has just rewritten the page it was reviewed against, so the layout
    // is stale. Reading it again also drops any planned change it overtook.
    if (undoing) {
      try {
        await loadTargetLayout(state.applied ? pending.displayTitle : titleOf(state.parentId));
      } catch {
        // The undo is already verified; the next poll or reconnect re-reads it.
      }
    }
    renderResult(
      pending.displayTitle,
      data,
      pending.operation,
      pending.parentTitle
    );
    state.pendingEdit = null;
    show("result");
  } catch (error) {
    if (["unreachable", "timeout"].includes(error.kind)) {
      // H-14: the edit may have landed even though the answer never came.
      setActivity("Checking what happened to the edit…");
      const result = await reconcileLostWrite(requestId);
      if (result) {
        Object.assign(error, {
          outcome: result.outcome, code: result.code, op: result.op,
        });
        if (result.succeeded && batching && result.outcome !== "verified") {
          // One outcome stands for the whole run here, and the worst of its
          // pages says nothing about the ones that went in before it.
          error.outcome = "unknown";
          error.message = "The answer from AAC Editor was lost, and some of the queued "
            + "pages may have been changed. Check each of them.";
        } else if (result.succeeded) {
          error.message = "The answer from AAC Editor was lost, but the edit itself "
            + "finished. Check the page to see it.";
        }
      } else {
        error.outcome = "unknown";
      }
    }
    const appName = state.mode === "file"
      ? "the edited copy"
      : state.provider === "grid3" ? "Grid 3" : "TD Snap";
    if (undoing) {
      // The outcome, not a fixed sentence, says whether the page is as it was:
      // this used to promise "nothing was left half-done" whatever happened.
      showReviewError(failureHeading(error, appName, true), [
        ...failureLines(error, appName),
        ...(error.problems || []),
      ]);
      return;
    }
    if (state.provider === "tdsnap" && state.mode !== "file" && pending.operation === "new" && pending.title) {
      try {
        await refreshDetectedPages();
        const created = state.pages.find(
          (page) => page.title.toLocaleLowerCase() === pending.title.toLocaleLowerCase()
        );
        if (created && !pending.knownPageTitles.includes(pending.title.toLocaleLowerCase())) {
          setOperation("existing");
          state.parentId = created.id;
          state.parentTouched = true;
          parentFilter.value = "";
          renderParents("");
          const layout = await loadTargetLayout(created.title);
          const present = new Set(
            layout.buttons.map((item) => item.label.trim().toLocaleLowerCase())
          );
          const before = state.words.length;
          state.words = state.words.filter(
            (item) => !present.has(item.label.trim().toLocaleLowerCase())
          );
          const alreadyAdded = before - state.words.length;
          state.pendingEdit = null;
          state.placementAdjusted = false;
          renderWords();
          show("items");
          showStepError(
            "items",
            `TD Snap created the page but stopped before every button was added. ` +
            `${alreadyAdded} button${alreadyAdded === 1 ? " is" : "s are"} already there. ` +
            (state.words.length
              ? `${state.words.length} button${state.words.length === 1 ? " remains" : "s remain"}. Review and try the update again.`
              : "All requested buttons are already there.")
          );
          return;
        }
      } catch {
        // Keep the original error if TD Snap cannot be inspected for recovery.
      }
    }
    showReviewError(
      state.mode === "file" && error.outcome === "refused"
        ? "The edit couldn’t be made. Your exported copy is unchanged."
        : failureHeading(error, appName),
      [...failureLines(error, appName), ...(error.problems || [])],
    );
  } finally {
    setApplyInFlight(false);
    setActivity();
    $("step-result").setAttribute("aria-busy", "false");
    setBusy(button, false);
  }
});
