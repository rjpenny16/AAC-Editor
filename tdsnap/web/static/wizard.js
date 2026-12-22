/* The wizard: which step is showing, how the user moves between them, and
 * where step-level errors appear.
 *
 * One question per screen, with review and confirmation kept separate and
 * explicit. Nothing here may skip a confirmation step — every path to a write
 * goes through review.
 */

import { state } from "./state.js";
import { $ } from "./dom.js";
import { autoFormatTopicRows, firstAvailableSlot, renderWords, updateTopicInputRow } from "./chips.js";
import { layoutSettled, loadTargetLayout, setAsideEdits } from "./connect.js";
import { clearDraft, takePendingResume } from "./draft.js";
import {
  loadParentCapacity, renderParents, suggestParentWithRoom, titleOf, updatePlacementRecommendation,
} from "./parents.js";

/* ---------- helpers ---------- */

/* Fetch the per-run token (and native flag) once. Every POST awaits this so
   a fast first click can't race the config request and get a 403. */

function headingFor(step) {
  return {
    welcome: "welcome-heading",
    connect: "load-heading",
    title: "title-heading",
    destination: "destination-heading",
    items: "items-heading",
    review: "result-heading",
    result: "result-heading",
  }[step];
}

/* Four stages, named for what the person is doing: connect to their app,
   build on the page, check what will change, done. Naming a new page and
   choosing where it goes are part of building it. */
function updateProgress(step) {
  const stage = step === "result" ? "done"
    : step === "review" ? "check"
      : ["title", "destination", "items"].includes(step) ? "build" : "connect";
  const labels = { connect: "Connect", build: "Build", check: "Check", done: "Done" };
  const stages = ["connect", "build", "check", "done"];
  const index = stages.indexOf(stage);
  document.querySelectorAll("#wizard-progress [data-stage]").forEach((item) => {
    const itemIndex = stages.indexOf(item.dataset.stage);
    item.classList.toggle("complete", index > itemIndex);
    if (item.dataset.stage === stage) item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
  });
  const label = labels[stage];
  $("wizard-progress-label").textContent = label;
  $("wizard-announcer").textContent = label;
}

/* Every provider reaches the items step by a different path (TD Snap and
   Grid 3: straight from connect; exported file: connect → destination; any of
   them via title and destination when creating a page) so this is the one
   place robust to all of them — applied once, the moment a resumed draft has
   somewhere to land. */
/* Returns true when it has shown a step of its own: a page that was going to be
   created goes back to its name rather than into the page that is open. */
function applyPendingDraftResume() {
  const draft = takePendingResume();
  if (!draft) return false;
  // The stored draft uses the request-shaped `symbol_query`; state.words uses
  // the camel-cased field the editor reads and writes.
  state.words = draft.items.map(({ symbol_query: query, ...item }) => ({
    ...item,
    symbolQuery: query || null,
  }));
  if (draft.page_style) setPageStyle(draft.page_style);
  if (draft.active_fn) setActiveFn(draft.active_fn, false);
  renderWords();
  void clearDraft();
  if (draft.operation === "new") {
    $("title-input").value = draft.title || "";
    startNewPage(state.wizardStep === "destination" ? "destination" : "items");
    return true;
  }
  returnToDraftPage(draft);
  return false;
}

/* The buttons were planned for one page. Open it, or say that they are now
   headed somewhere else: they used to land on whichever page was open. */
function returnToDraftPage(draft) {
  const wanted = (draft.target_page || "").trim();
  const folded = wanted.toLocaleLowerCase();
  const open = titleOf(state.parentId) || "";
  if (!wanted || folded === open.trim().toLocaleLowerCase()) return;
  const page = state.pages.find((item) => item.title.trim().toLocaleLowerCase() === folded);
  if (!page) {
    $("chip-note").textContent =
      `These buttons were planned for “${wanted}”, which isn’t here. They will go on “${open}” `
      + "unless you choose another page.";
    return;
  }
  state.parentId = page.id;
  state.parentTouched = true;
  renderParents("");
  loadTargetLayout(page.title).catch((error) => {
    showBuildError("Couldn’t load the selected page.", [error.message]);
  });
}

function show(step, focus = true) {
  if (step === "load") step = "connect";
  state.wizardStep = step;
  document.body.dataset.step = step;
  // An exported file starts on its page picker, so a draft lands there: that is
  // where the page it was for can be chosen for it.
  const landsDraft = step === "items" || (step === "destination" && state.mode === "file");
  if (landsDraft && applyPendingDraftResume()) return;

  const buildSteps = ["title", "destination", "items"];
  $("step-welcome").hidden = step !== "welcome";
  $("step-load").hidden = step !== "connect";
  $("step-build").hidden = !buildSteps.includes(step);
  $("step-result").hidden = !["review", "result"].includes(step);
  document.querySelectorAll("[data-wizard-step]").forEach((section) => {
    section.hidden = section.dataset.wizardStep !== step;
  });
  updateProgress(step);

  const active = {
    welcome: $("step-welcome"),
    connect: $("step-load"),
    review: $("step-result"),
    result: $("step-result"),
  }[step] || $(`wizard-${step}`);
  if (active && typeof active.scrollIntoView === "function") {
    active.scrollIntoView({ behavior: "auto", block: "start" });
  }
  if (focus) {
    const heading = $(headingFor(step));
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
  }
}

function setOperation(operation) {
  state.operation = operation;
  state.pendingEdit = null;
  const existing = operation === "existing";
  $("title-field").hidden = existing;
  $("destination-new-btn").hidden = !existing;
  $("destination-heading").textContent = existing
    ? "Which page would you like to change?"
    : "Where should people find this page?";
  // The suggestion box earns its space when a new page needs a home; for
  // adding to a page it only restated the question above it.
  $("placement-advice").hidden = existing;
  if (existing) $("use-placement").hidden = true;
  $("target-label").textContent = existing ? "Page to change" : "Find it from";
  $("destination-intro").textContent = existing
    ? state.mode === "file"
      ? "Choose the page in this exported copy that the new buttons belong on."
      : "The page open in TD Snap is selected. Choose another page if this vocabulary belongs elsewhere."
    : "Choose the existing page where the new page's link belongs.";
  $("preview-hint").textContent = "Drag buttons to move them, or use the arrow keys.";
  $("build-btn-label").textContent = "Check changes";
  $("current-page-label").textContent = existing
    ? `Adding to ${titleOf(state.parentId)}`
    : `Creating ${$("title-input").value.trim() || "a new page"}`;
  state.existingButtons = existing ? state.existingButtons : [];
  // A new page starts empty. The free-cell list and any pending edits describe
  // the page that was being changed — loadTargetLayout refuses to run outside
  // the "existing" operation, so nothing else would ever clear them, and a
  // stale one-free-cell list would cap the new page at one button. A new
  // Grid 3 grid is linked from the open grid, so that grid's fingerprint and
  // free-cell count stay the guard for the create as well.
  const keepParent = existing || state.provider === "grid3";
  state.layoutFingerprint = keepParent ? state.layoutFingerprint : null;
  if (!keepParent) state.parentFree = null;
  if (!existing) {
    state.availableSlots = null;
    setAsideEdits();
    state.canEditExisting = false;
  }
  updateProgress(state.wizardStep);
  renderWords();
}

/* Creating a page is a detour from wherever the user already was — the word
   list for a live app, the page picker for an exported file — so Back from
   naming it returns there, on the page they had open. */
function startNewPage(from) {
  state.newPageFrom = from;
  setOperation("new");
  if (state.provider !== "grid3") updatePlacementRecommendation();
  show("title");
}

async function abandonNewPage() {
  const destination = state.newPageFrom || (state.mode === "file" ? "destination" : "items");
  setOperation("existing");
  show(destination);
  try {
    await loadTargetLayout(state.provider === "grid3" ? state.currentPage : titleOf(state.parentId));
  } catch (error) {
    showBuildError("Couldn’t load the selected page.", [error.message]);
  }
}

$("destination-new-btn").addEventListener("click", () => startNewPage("destination"));

function clearStepError(step) {
  const error = document.querySelector(`[data-error-for="${step}"]`);
  if (!error) return;
  error.textContent = "";
  error.hidden = true;
}

function showStepError(step, message) {
  const error = document.querySelector(`[data-error-for="${step}"]`);
  if (!error) return;
  error.textContent = message;
  error.hidden = false;
  error.focus({ preventScroll: true });
}

/* Grid 3 has no page picker: the parent is the grid open in Grid 3, and a new
   grid is the parent's size with Grid 3's own Back cell in the top-left
   square. The items step is set up for that grid here, from the parent's
   layout that connecting already read. */
function prepareGrid3NewGrid() {
  state.existingButtons = [{
    slot: 0, label: "Back", existing: true, editable: false,
    locked_reason: "Grid 3 puts a Back cell in the top-left square of every new grid.",
  }];
  state.availableSlots = Array.from(
    { length: state.grid.cols * state.grid.rows }, (_, slot) => slot,
  ).slice(1);
  state.grid3Cells = [];
  state.canEditExisting = false;
  state.words.forEach((item) => {
    if (!state.availableSlots.includes(item.slot)) item.slot = firstAvailableSlot(item.fn);
  });
  $("parent-capacity").classList.remove("error");
  $("parent-capacity").textContent =
    `${state.availableSlots.length} empty spaces on the new grid, linked from “${state.currentPage}”.`;
  $("current-page-label").textContent = `Creating ${$("title-input").value.trim()}`;
}

async function continueWizard() {
  clearStepError(state.wizardStep);
  if (state.wizardStep === "title") {
    const title = $("title-input").value.trim();
    if (!title) {
      showStepError("title", "Enter a name for the new page.");
      return;
    }
    if (state.pages.some(
      (page) => page.title.trim().toLocaleLowerCase() === title.toLocaleLowerCase()
    )) {
      showStepError("title", `A page named “${title}” already exists. Choose a different name.`);
      return;
    }
    if (state.provider === "grid3") {
      if (state.parentFree === 0) {
        showStepError("title", `“${state.currentPage}” has no empty space to hold the link to the new grid.`);
        return;
      }
      prepareGrid3NewGrid();
      renderWords();
      show("items");
      return;
    }
    updatePlacementRecommendation();
    show("destination");
    try {
      await loadParentCapacity();
      await suggestParentWithRoom();
    } catch (error) {
      showStepError("destination", `We couldn't check that page. ${error.message}`);
    }
    return;
  }

  if (state.wizardStep === "destination") {
    if (!state.parentId) {
      showStepError("destination", "Choose a page before continuing.");
      return;
    }
    if (state.operation === "existing" && state.targetLoading) {
      await layoutSettled();
      if (state.wizardStep !== "destination") return;
    }
    if (state.operation === "existing" && !state.layoutFingerprint) {
      try {
        await loadTargetLayout(titleOf(state.parentId));
      } catch (error) {
        showStepError("destination", `We couldn't read that page. ${error.message}`);
        return;
      }
    }
    if (state.operation === "new" && state.parentFree === null) {
      try {
        await loadParentCapacity();
      } catch (error) {
        showStepError("destination", `We couldn't check that page. ${error.message}`);
        return;
      }
    }
    if (state.operation === "new" && state.parentFree === 0) {
      showStepError("destination", "That page is full. Choose a page with an open space.");
      return;
    }
    show("items");
  }
}

function backWizard() {
  clearStepError(state.wizardStep);
  if (state.operation === "new" && state.wizardStep === "title") {
    void abandonNewPage();
    return;
  }
  // Grid 3 has no page picker: the open grid is the only page.
  const previous = state.provider === "grid3"
    ? state.operation === "new" ? { items: "title" } : {}
    : state.operation === "new"
      ? { destination: "title", items: "destination" }
      : { items: "destination" };
  show(previous[state.wizardStep] || "connect");
}

document.querySelectorAll(".wizard-next").forEach((button) => {
  button.addEventListener("click", continueWizard);
});
document.querySelectorAll(".wizard-back").forEach((button) => {
  button.addEventListener("click", backWizard);
});

/* ---------- step 2: page style + function palette ---------- */

function setPageStyle(style) {
  state.pageStyle = style;
  state.autoTopicRows = style === "topic";
  $("chipbox").classList.toggle("topic-mode", style === "topic");
  delete $("word-input").dataset.forced;
  $("style-words").classList.toggle("selected", style === "words");
  $("style-words").setAttribute("aria-checked", style === "words");
  $("style-topic").classList.toggle("selected", style === "topic");
  $("style-topic").setAttribute("aria-checked", style === "topic");
  $("style-words").tabIndex = style === "words" ? 0 : -1;
  $("style-topic").tabIndex = style === "topic" ? 0 : -1;
  $("fn-palette").hidden = style !== "topic";
  $("style-hint").textContent =
    style === "topic"
      ? "Quick-fire phrases and color-coded buttons for talking about one topic."
      : "Single words — each button speaks its label.";
  document.querySelector(".buttons-hint").textContent = style === "topic"
    ? "Add phrases across the communication functions below."
    : "Add one word per button.";
  $("preview-legend").hidden = style !== "topic";
  $("ai-go-label").textContent = style === "topic" ? "Suggest phrases" : "Suggest words";
  if (style !== "topic") {
    setActiveFn("", false);
    renderWords();
  } else autoFormatTopicRows();
}

function setActiveFn(fn, manual = true) {
  state.activeFn = fn;
  if (manual) state.autoTopicRows = false;
  document.querySelectorAll("#fn-palette .fn-pill").forEach((pill) => {
    const selected = pill.dataset.fn === fn;
    pill.classList.toggle("selected", selected);
    pill.setAttribute("aria-checked", selected);
    pill.tabIndex = selected ? 0 : -1;
  });
  updateTopicInputRow();
}

$("style-words").addEventListener("click", () => setPageStyle("words"));
$("style-topic").addEventListener("click", () => {
  // The link location was settled on the destination step, capacity checked
  // included. Re-suggesting here silently moved it back onto a page that had
  // already been found to be full.
  setPageStyle("topic");
  if (state.wizardStep === "items") $("word-input").focus();
});
$("auto-topic-layout").addEventListener("click", () => {
  state.autoTopicRows = true;
  autoFormatTopicRows();
});
document.querySelectorAll("#fn-palette .fn-pill").forEach((pill) =>
  pill.addEventListener("click", () => setActiveFn(pill.dataset.fn))
);

function clearBuildError() {
  const errorBox = $("build-error");
  errorBox.hidden = true;
  errorBox.innerHTML = "";
}

function showBuildError(message, details) {
  const errorBox = $("build-error");
  errorBox.innerHTML = "";
  const lead = document.createElement("strong");
  lead.textContent = message;
  errorBox.append(lead);
  if (details.length) {
    const list = document.createElement("ul");
    details.forEach((detail) => {
      const item = document.createElement("li");
      item.textContent = detail;
      list.append(item);
    });
    errorBox.append(list);
  }
  errorBox.hidden = false;
}

export {
  applyPendingDraftResume, clearBuildError, clearStepError, continueWizard, setActiveFn,
  setOperation, setPageStyle, show, showBuildError, showStepError, startNewPage,
};
