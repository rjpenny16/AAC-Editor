/* Unsaved work, unexpected failures, and the support report.
 *
 * The composed word list is the one thing this app holds that nothing else has
 * a copy of, so leaving with it unsaved asks first. An uncaught exception used
 * to leave the wizard frozen and silent; now it says so and offers the report.
 */

import { state } from "./state.js";
import { $ } from "./dom.js";
import { api } from "./api.js";
import { countEdits } from "./edits.js";

/* The last few unexpected failures, appended to the support report. Bounded so
   a repeating error can't grow without limit. Each is a source and an error
   class or code, never a message: messages can name buttons, pages and files,
   and the report promises it holds none of those (REL-025). */
const recentErrors = [];
const MAX_RECENT_ERRORS = 5;

/* ---------- unsaved work, unexpected errors, support report ---------- */

/* Composing a page is the one thing the app holds that nothing else has a
   copy of: it lives in state.words until an edit is applied. A reload would
   drop it silently, so ask first.

   state.words survives a successful edit — it is only cleared when the user
   starts another one — so state.applied, not emptiness, is what says the work
   is safely in the page set. */
/* Buttons and edits being planned right now that have not been applied. */
function hasComposition() {
  return !state.applied && Boolean(state.words.length || countEdits(state.pageEdits));
}

/* Everything planned that lives only in this window: what is being composed,
   what waits on a page that is not open, and what is queued. */
function hasPlannedWork() {
  return Boolean(state.queue.length || Object.keys(state.heldEdits).length
    || hasComposition() || (!state.applied && state.pendingEdit));
}

function plannedWorkWarning() {
  if (state.queue.length) {
    return `${state.queue.length} page${state.queue.length === 1 ? "" : "s"} `
      + "queued but not yet applied will be lost.";
  }
  return hasPlannedWork()
    ? "The buttons and changes you have planned but not yet added will be lost."
    : "";
}

/* The native window asks this before it closes. An unsaved edited copy is kept
   and offered at the next start, so that is said rather than called a loss. */
window.aacMayClose = () => {
  const lines = [
    plannedWorkWarning(),
    state.mode === "file" && state.fileUnsaved
      ? `The edited copy of ${state.filename} has not been saved. It will be kept for a week `
        + "and offered the next time AAC Editor starts."
      : "",
  ].filter(Boolean);
  return !lines.length || window.confirm(`Close AAC Editor? ${lines.join(" ")}`);
};

/* Pending changes, moves, and removals count as unsaved work too. They are
   never autosaved — each is pinned to one page's reviewed fingerprint, and
   offering them back on a later launch would mean replaying them against a page
   that may have moved on — so the leave-warning is the only thing standing
   between the user and losing them. */
function hasUnsavedWork() {
  if (state.applyInFlight) return true;
  // An edited exported copy that was never saved is the whole result of the
  // session, and nothing else has a copy of it.
  if (state.mode === "file" && state.fileUnsaved) return true;
  return hasPlannedWork();
}

window.addEventListener("beforeunload", (event) => {
  if (state.leaving || !hasUnsavedWork()) return;
  // Browsers show their own wording; returnValue just opts into the prompt.
  event.preventDefault();
  event.returnValue = "";
  return "";
});

/* *what* is an Error or a string. Only its class, code and operation ID are
   kept: never its message. */
function recordError(source, what) {
  const kind = typeof what === "object" && what
    ? [what.name || "Error", what.code, what.op && `op ${what.op}`].filter(Boolean).join(" ")
    : "Error";
  const entry = `${new Date().toISOString()} · ${source}: ${kind}`;
  recentErrors.push(entry);
  if (recentErrors.length > MAX_RECENT_ERRORS) recentErrors.shift();
}

/* An uncaught exception used to leave the wizard frozen and completely
   silent. Say so instead: the work is still in memory, and the support
   report is one click away. */
function showAppError(source, detail, error) {
  recordError(source, error || null);
  const banner = $("app-error");
  $("app-error-text").textContent = detail;
  const wasHidden = banner.hidden;
  banner.hidden = false;
  if (wasHidden) banner.focus();
}

window.addEventListener("error", (event) => {
  const detail = event.error?.message || event.message || "Unknown error";
  showAppError("error", detail, event.error);
});

window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  const detail = reason?.message || String(reason || "Unknown error");
  showAppError("unhandledrejection", detail, reason instanceof Error ? reason : null);
});

$("app-error-dismiss").addEventListener("click", () => {
  $("app-error").hidden = true;
});

async function showSupportReport() {
  const dialog = $("support-dialog");
  const output = $("support-report-text");
  const status = $("support-copy-status");
  status.textContent = "";
  status.className = "status-line";
  output.textContent = "Collecting…";
  dialog.showModal();
  let text;
  try {
    ({ text } = await api("/api/diagnostics"));
  } catch (error) {
    // The report is most valuable when the app is unwell, so a failed
    // collection still has to produce something pasteable.
    text = "AAC Editor support report\n\n[app]\n  collection_failed: "
      + `${error.name || "Error"} ${error.code || ""}`.trim();
  }
  if (recentErrors.length) {
    text += `\n\n[recent app errors]\n${recentErrors.map((line) => `  ${line}`).join("\n")}`;
  }
  if (state.recentFailures.length) {
    const lines = state.recentFailures.map(({ at, route, status, code, op }) =>
      `  ${at} · ${route} ${status} code=${code} op=${op}`);
    text += `\n\n[recent failed requests]\n${lines.join("\n")}`;
  }
  output.textContent = text;
}

$("support-report-btn").addEventListener("click", showSupportReport);
$("app-error-report").addEventListener("click", showSupportReport);

$("support-copy").addEventListener("click", async () => {
  const status = $("support-copy-status");
  try {
    await navigator.clipboard.writeText($("support-report-text").textContent);
    status.textContent = "Copied. Paste it into your bug report.";
    status.className = "status-line success";
  } catch {
    // Clipboard access can be refused; the text is selectable either way.
    const range = document.createRange();
    range.selectNodeContents($("support-report-text"));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    status.textContent = "Couldn’t copy automatically — the report is selected, so press Ctrl+C.";
    status.className = "status-line error";
  }
});

/* Diagnostic mode adds a record per step to the local log. While it is on,
   a small indicator says so, so it is never left on unknowingly. */
async function refreshDiagnosticIndicator(known) {
  let status = known;
  if (!status) {
    try {
      status = await api("/api/diagnostic-mode", { background: true });
    } catch {
      return;
    }
  }
  const indicator = $("diagnostic-indicator");
  if (indicator) indicator.hidden = !status.enabled;
}

refreshDiagnosticIndicator();

export {
  hasComposition, hasUnsavedWork, plannedWorkWarning, recordError, refreshDiagnosticIndicator,
};
