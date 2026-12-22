/* What happened, after the write.
 *
 * Reports the named checks the backend ran, surfaces any warnings verbatim,
 * and offers the next action. resetConnection lives here because tearing a
 * session down is the other half of finishing one.
 */

import { state } from "./state.js";
import { $, setBusy, setActivity } from "./dom.js";
import { api } from "./api.js";
import { clearGroundingSource, clearSuggestions } from "./ai.js";
import { clearUndoHistory, renderWords } from "./chips.js";
import {
  confirmFileSaved, forgetPageEdits, loadTargetLayout, refreshDetectedPages, rememberFileSession,
  selectProvider, stopLiveMonitor, syncFileSave,
} from "./connect.js";
import { clearDraft } from "./draft.js";
import { emptyEdits, undoAvailable } from "./edits.js";
import { clearQueue, renderBatchOutcome } from "./queue.js";
import { forget as forgetVocabulary } from "./vocabulary.js";
import { parentFilter, renderParents, titleOf } from "./parents.js";
import { hasComposition, hasUnsavedWork, recordError } from "./support.js";
import { successHeading, unverifiedText } from "./outcomes.js";
import { setOperation, setPageStyle, show, showBuildError } from "./wizard.js";

/* ---------- step 3: result ---------- */

const CHECK_LABELS = {
  sqlite_integrity: "The TD Snap page set is healthy",
  linkage_chains: "Every new button and page link is complete",
  roundtrip_diff: "Everything else stayed unchanged",
  td_snap_edit: "TD Snap saved the change",
  navigation: "The new page opens from the chosen page",
  target_page: "The chosen page was updated",
  content: "Every requested speaking button is present",
  positions: "Every new button is in the reviewed space",
  board_links: "Every imported link opens the page its board opened",
  changed_content: "Every changed button says what you asked for",
  moved_buttons: "Every moved button is in its new cell",
  removed_buttons: "Every removed button is gone",
  untouched_buttons: "Nothing else on the page changed",
  undone: "The previous change was put back",
  symbols: "Matching symbols were added when available",
  topic_format: "Topic-page row colors were applied in TD Snap",
  grid3_edit: "Grid 3 saved the change",
  target_grid: "The reviewed grid was updated",
  created_grid: "Grid 3 created the new grid at the parent's size, with its Back cell",
  linked_grid: "The new grid is linked from the reviewed empty cell",
  style_preserved: "Every changed or moved cell kept its Grid 3 style",
  save_completed: "Your page set was saved",
};

const CHECK_SVG =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
  'stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M20 6 9 17l-5-5"/></svg>';

/* One line when every check passed; the list opens itself when one did not. */
function summarizeChecks() {
  const items = [...$("checks").children];
  const flagged = items.filter((item) => item.classList.contains("warning")).length;
  const details = $("checks-details");
  details.hidden = !items.length;
  details.open = flagged > 0;
  details.classList.toggle("has-warning", flagged > 0);
  $("checks-summary").textContent = flagged
    ? `${flagged} of ${items.length} checks need${flagged === 1 ? "s" : ""} review`
    : `All ${items.length} safety check${items.length === 1 ? "" : "s"} passed`;
}

function editedCounts(data) {
  return [
    data.buttons ? `${data.buttons} added` : "",
    data.changed ? `${data.changed} changed` : "",
    data.moved ? `${data.moved} moved` : "",
    data.removed ? `${data.removed} removed` : "",
  ].filter(Boolean).join(", ");
}

/* The undo control, and what it can still reach. Rendered from state so the
   button disappears the moment the snapshot behind it is spent — a single-level
   undo that still looks available is worse than no undo at all. */
function renderUndoControl() {
  const button = $("undo-edit-btn");
  const note = $("undo-availability");
  const available = undoAvailable(state);
  if (button) button.hidden = !available;
  if (!note) return;
  note.hidden = !available;
  note.textContent = available
    ? `Undo puts “${state.lastEdit.page}” back the way it was. It reaches back one ` +
      "change, and not past a sync in TD Snap."
    : "";
}

/* The saved draft and the chip undo history describe the buttons being planned,
   so they go once those are applied and not before: after an undo or an import
   there can still be a half-built page waiting. */
function settleComposition() {
  if (hasComposition()) return;
  clearUndoHistory();
  void clearDraft();
}

function renderResult(title, data, operation = state.operation, parentTitle = titleOf(state.parentId)) {
  $("review-state").hidden = true;
  $("success-state").hidden = false;
  if (state.mode === "file") state.fileUnsaved = true;
  syncFileSave();
  settleComposition();
  const product = state.provider === "grid3" ? "Grid 3" : "TD Snap";
  const cellWord = state.provider === "grid3" || state.fileFormat === "gridset" ? "cells" : "vocabulary";
  // REL-014: the heading follows the server's outcome. A success heading is
  // only ever shown for verified or verified_with_gaps.
  const { eyebrow, heading } = successHeading(data.outcome, data.undone
    ? `Done — the last change was undone in ${product}`
    : state.mode === "file"
      ? "Done — save the edited copy to keep it"
      : `Done — ${product} was updated`);
  $("result-eyebrow").textContent = eyebrow;
  $("result-heading").textContent = heading;
  renderUndoControl();
  $("edit-count").textContent =
    state.edits > 1 ? `· ${state.edits} edits this session` : "";
  $("another-btn").textContent = "Add more buttons";
  const saveButton = $("file-save-btn");
  saveButton.hidden = state.mode !== "file";
  if (state.mode === "file") {
    const editedName = state.filename.replace(/(\.[^.]+)?$/, ".edited$1");
    saveButton.href = `/api/pageset/${encodeURIComponent(state.sessionId)}/download`;
    saveButton.download = editedName;
  } else {
    saveButton.removeAttribute("href");
    saveButton.removeAttribute("download");
  }
  const touched = (data.changed || 0) + (data.removed || 0) + (data.moved || 0);
  $("result-sub").textContent = data.pages
    ? `${data.pages} page${data.pages === 1 ? "" : "s"} with ${data.buttons} button`
      + `${data.buttons === 1 ? "" : "s"} ${data.pages === 1 ? "was" : "were"} added, linked `
      + `the way the boards were, and “${parentTitle}” now opens “${title}”.`
    : data.undone
    ? `“${title}” is back the way it was: ${editedCounts(data)}. There is nothing ` +
      "left to undo from this session."
    : operation !== "existing"
      ? `“${title}” has ${data.buttons} speaking button${data.buttons === 1 ? "" : "s"}, and “${parentTitle}” now links to it.`
      : touched
        ? `“${title}” was updated: ${editedCounts(data)}. Nothing else on the page changed.`
        : `${data.buttons} speaking button${data.buttons === 1 ? " was" : "s were"} added to ` +
          `“${title}” without changing its existing ${cellWord}.`;

  const checks = $("checks");
  checks.innerHTML = "";
  Object.entries(CHECK_LABELS).forEach(([key, label]) => {
    const status = data.checks && data.checks[key];
    if (!status) return;
    const item = document.createElement("li");
    item.classList.toggle("warning", status !== "pass");
    const icon = document.createElement("span");
    icon.className = "check-icon";
    if (status === "pass") icon.innerHTML = CHECK_SVG;
    else icon.textContent = "!";
    const text = document.createElement("span");
    text.textContent = status === "pass" ? label : `${label} — needs review`;
    item.append(icon, text);
    checks.append(item);
  });
  summarizeChecks();

  const warningBox = $("result-warnings");
  warningBox.innerHTML = "";
  const gapNote = unverifiedText(data.unverified);
  const warnings = [...(data.warnings || []), ...(gapNote ? [gapNote] : [])];
  warningBox.hidden = warnings.length === 0;
  if (warnings.length) {
    const lead = document.createElement("strong");
    lead.textContent = `${product} finished with a note:`;
    warningBox.append(lead);
    const list = document.createElement("ul");
    warnings.forEach((warning) => {
      const item = document.createElement("li");
      item.textContent = warning;
      list.append(item);
    });
    warningBox.append(list);
  }
  $("batch-outcome-wrap").hidden = true;
}

/* ---------- the result of a multi-page batch ---------- */

/* A check passed only if every page that ran passed it. Rolling them up any
   other way would let one page's "needs review" disappear behind four
   successes, which is the opposite of what this screen is for. */
function batchChecks(applied) {
  const rolled = {};
  applied.forEach((result) => {
    Object.entries(result.report.checks || {}).forEach(([key, status]) => {
      if (rolled[key] === undefined || status !== "pass") rolled[key] = status;
    });
  });
  return rolled;
}

/* The batch's counterpart to renderResult. It reports per page, because a run
   that stopped after page two must not read as though pages three and four
   were fine — so the outcome list is the headline and the rolled-up checks sit
   under it, not the other way round. */
function renderBatchResult(data) {
  const results = data.results || [];
  const applied = results.filter((result) => result.status === "applied" && result.report);
  const unapplied = results.filter((result) => result.status !== "applied");
  const pages = results.length;

  $("review-state").hidden = true;
  $("success-state").hidden = false;
  settleComposition();
  const needsCheck = ["partial", "unknown"].includes(data.outcome);
  $("result-eyebrow").textContent = needsCheck
    ? "Check TD Snap"
    : unapplied.length ? "Partly complete" : "Complete";
  $("result-heading").textContent = !applied.length
    ? "No pages were applied"
    : unapplied.length
      ? `${applied.length} of ${pages} pages were applied`
      : `Done — ${pages} page${pages === 1 ? " was" : "s were"} updated in TD Snap`;
  const stoppedOn = results.find((result) =>
    ["partial", "unknown"].includes(result.outcome));
  const queued = state.queue.length
    ? ` ${state.queue.length === 1 ? "The page that was not applied is" : "The pages that were not applied are"} `
      + "still in the queue, to change or try again."
    : "";
  $("result-sub").textContent = (stoppedOn
    ? `The run stopped at “${stoppedOn.page}”, which may be changed. Look at that page in `
      + "TD Snap before doing anything else. Every queued page is listed below."
    : !applied.length
    ? "Nothing was changed in TD Snap. Each page below says why."
    : unapplied.length
      ? "Every queued page is listed below with what happened to it. The pages that "
        + "were not applied are unchanged in TD Snap."
      : `${applied.map((result) => `“${result.page}”`).join(", ")} `
        + `${applied.length === 1 ? "was" : "were"} updated. Nothing else changed.`) + queued;

  renderUndoControl();
  $("edit-count").textContent =
    state.edits > 1 ? `· ${state.edits} edits this session` : "";
  $("another-btn").textContent = "Add more buttons";
  $("file-save-btn").hidden = true;
  renderBatchOutcome(data);

  const checks = $("checks");
  checks.innerHTML = "";
  const rolled = batchChecks(applied);
  Object.entries(CHECK_LABELS).forEach(([key, label]) => {
    const status = rolled[key];
    if (!status) return;
    const item = document.createElement("li");
    item.classList.toggle("warning", status !== "pass");
    const icon = document.createElement("span");
    icon.className = "check-icon";
    if (status === "pass") icon.innerHTML = CHECK_SVG;
    else icon.textContent = "!";
    const text = document.createElement("span");
    text.textContent = status === "pass"
      ? `${label} — on every page applied`
      : `${label} — needs review`;
    item.append(icon, text);
    checks.append(item);
  });
  summarizeChecks();

  // A warning belongs to the page that raised it, so it is named with it
  // rather than pooled into an anonymous list.
  const warningBox = $("result-warnings");
  warningBox.innerHTML = "";
  const warnings = applied.flatMap((result) =>
    (result.report.warnings || []).map((warning) => `${result.page}: ${warning}`));
  warningBox.hidden = warnings.length === 0;
  if (warnings.length) {
    const lead = document.createElement("strong");
    lead.textContent = "TD Snap finished with a note:";
    warningBox.append(lead);
    const list = document.createElement("ul");
    warnings.forEach((warning) => {
      const item = document.createElement("li");
      item.textContent = warning;
      list.append(item);
    });
    warningBox.append(list);
  }
}

/* On the result screen this also takes the place of the note under the buttons. */
function showSaveResult(message) {
  $("save-result").textContent = message;
  $("save-result").hidden = false;
  $("live-result-note").textContent = message;
}

$("file-save-btn").addEventListener("click", async (event) => {
  // The browser download starts from the link itself; the server notes it once
  // the whole file has gone.
  if (state.mode === "file" && !state.native) {
    void confirmFileSaved();
  }
  if (state.mode !== "file" || !state.native || !window.pywebview?.api?.save_pageset) return;
  event.preventDefault();
  const button = $("file-save-btn");
  setBusy(button, true, "Saving…");
  $("save-result").hidden = true;
  setActivity("Saving the edited copy…");
  try {
    const result = await window.pywebview.api.save_pageset(state.sessionId);
    if (!result || result.ok === false) throw new Error(result?.error || "The file could not be saved.");
    if (!result.cancelled) {
      state.fileUnsaved = false;
      syncFileSave();
      showSaveResult(`The edited copy was saved to ${result.path}. Review it before importing it `
        + `into ${state.fileFormat === "gridset" ? "Grid 3" : "TD Snap"}.`);
    }
  } catch (error) {
    showSaveResult(`The edited copy could not be saved. ${error.message}`);
  } finally {
    setActivity();
    setBusy(button, false);
  }
});

/* Back to buttons that were planned before an undo, a batch, or an import, and
   were not part of it. */
async function returnToComposition() {
  state.pendingEdit = null;
  if (state.operation === "existing") {
    try {
      await loadTargetLayout(
        state.provider === "grid3" ? state.currentPage : titleOf(state.parentId));
    } catch (error) {
      showBuildError("Couldn’t load the selected page.", [error.message]);
    }
  }
  renderParents("");
  renderWords();
  show("items");
}

$("another-btn").addEventListener("click", async () => {
  if (hasComposition()) {
    await returnToComposition();
    return;
  }
  clearUndoHistory();
  $("word-input").value = "";
  state.words = [];
  state.pageEdits = emptyEdits();
  state.applied = false;
  state.parentId = state.currentPage;
  state.parentFree = 1;
  state.parentTouched = false;
  state.pendingEdit = null;
  state.placementAdjusted = false;
  // Rejected suggestions and the article they were grounded on describe one
  // page set's vocabulary. Carrying them into the next one would steer
  // somebody else's suggestions away from words nobody here rejected.
  state.aiRejected = [];
  state.aiSource = null;
  state.aiExcluded = [];
  state.aiChosenArticle = "";
  clearGroundingSource();
  clearSuggestions();
  $("title-input").value = "";
  $("parent-capacity").textContent = "";
  $("chip-note").textContent = "";
  parentFilter.value = "";
  if (state.mode === "file") {
    const wasExisting = state.operation === "existing";
    state.existingButtons = [];
    state.availableSlots = null;
    state.layoutFingerprint = null;
    state.parentFree = null;
    setPageStyle("words");
    try {
      await refreshDetectedPages();
      if (!state.pages.some((page) => page.id === state.parentId)) {
        state.parentId = state.pages[0]?.id || null;
      }
      renderParents("");
      // Somebody who just added to a page usually has more to add to it, so
      // stay on that page rather than sending them back to naming a new one.
      if (wasExisting && state.parentId) {
        setOperation("existing");
        await loadTargetLayout(titleOf(state.parentId));
        show("items");
      } else {
        setOperation("new");
        show("title");
      }
    } catch (error) {
      resetConnection();
      $("live-status").classList.add("error");
      $("live-status").textContent = `Open the exported file again. ${error.message}`;
    }
    return;
  }
  if (state.provider === "grid3") {
    setPageStyle("words");
    setActivity("Refreshing the Grid 3 grid…");
    try {
      await loadTargetLayout(state.currentPage);
      renderWords();
      show("items");
    } catch (error) {
      resetConnection();
      $("live-status").classList.add("error");
      $("live-status").textContent = `Reconnect to Grid 3. ${error.message}`;
    } finally {
      setActivity();
    }
    return;
  }
  state.existingButtons = [];
  state.availableSlots = null;
  state.layoutFingerprint = null;
  setOperation("existing");
  setPageStyle("words");
  renderParents("");
  $("build-error").hidden = true;
  $("result-warnings").hidden = true;
  setActivity("Refreshing the page open in TD Snap…");
  try {
    await loadTargetLayout(state.currentPage);
    show("items");
  } catch (error) {
    showBuildError("Choose a page to continue.", [error.message]);
    show("destination");
  } finally {
    setActivity();
  }
});

/* Starting over throws away the word list, pending edits, queued pages, and —
   for an exported file — an edited copy that was never saved. Ask first. */
function confirmStartOver() {
  if (!hasUnsavedWork()) return true;
  const unsavedCopy = state.mode === "file" && state.fileUnsaved;
  return window.confirm(unsavedCopy
    ? "Start over? The edited copy of this page set hasn't been saved, and your changes " +
      "will be lost. Choose Cancel, then Save edited copy, to keep them."
    : "Start over? The buttons you have planned but not yet added will be lost.");
}

function startOver() {
  if (state.applyInFlight) return;
  if (confirmStartOver()) resetConnection();
}

function resetConnection() {
  stopLiveMonitor();
  clearUndoHistory();
  const sessionId = state.sessionId;
  if (sessionId) {
    // A failure here leaks the session's temp directory until the 24-hour
    // sweep. Not worth interrupting the user for, but worth recording so a
    // support report shows it.
    void api(`/api/pageset/${encodeURIComponent(sessionId)}/close`, { method: "POST" })
      .catch((error) => recordError("session-close", error));
  }
  // Starting over may mean a different person's page set, so the retained edit
  // has to go from the server as well as from here. It would be refused by the
  // fingerprint guard anyway; still offering it would be the wrong promise.
  if (undoAvailable(state)) {
    void api(state.provider === "grid3" ? "/api/grid3/last-edit" : "/api/tdsnap/last-edit", { method: "DELETE" })
      .catch((error) => recordError("undo-forget", error));
  }
  state.lastEdit = null;
  forgetVocabulary();
  state.mode = "live";
  state.connected = false;
  state.sessionId = null;
  state.fileUnsaved = false;
  rememberFileSession("");
  syncFileSave();
  state.filename = "";
  state.words = [];
  forgetPageEdits();
  state.canEditExisting = false;
  state.applied = false;
  state.parentId = null;
  state.parentFree = null;
  state.availableSlots = null;
  state.grid3Cells = [];
  state.previewAspect = null;
  state.gridBackground = null;
  state.pendingEdit = null;
  state.placementAdjusted = false;
  // Rejected suggestions and the article they were grounded on describe one
  // page set's vocabulary. Carrying them into the next one would steer
  // somebody else's suggestions away from words nobody here rejected.
  state.aiRejected = [];
  state.aiSource = null;
  state.aiExcluded = [];
  state.aiChosenArticle = "";
  clearGroundingSource();
  clearSuggestions();
  // Every queued page names a page in the page set being left, and holds the
  // fingerprint it was reviewed against. Carrying that into a different page
  // set would be meaningless at best.
  clearQueue();
  $("file-badge").hidden = true;
  $("file-save-btn").hidden = true;
  $("file-save-btn").removeAttribute("href");
  $("file-save-btn").removeAttribute("download");
  $("title-input").value = "";
  $("live-status").textContent = "";
  $("parent-capacity").textContent = "";
  $("chip-note").textContent = "";
  $("build-error").hidden = true;
  selectProvider(state.provider);
  renderWords();
  show("load");
}

$("reset-btn").addEventListener("click", startOver);
$("file-badge").addEventListener("click", startOver);

export { renderBatchResult, renderResult };
