/* The optional AI suggestion panel.
 *
 * Two interchangeable engines sit behind one button: a model the user
 * downloads once, or an Ollama server they already run. Both are local. The
 * panel is entirely optional — the editor is complete without it, and nothing
 * here may become a step the user has to pass through.
 *
 * **One state at a time, and the server decides which.** The panel used to
 * compose its own sentence out of four booleans, which is how it came to say
 * "Ollama is connected, but no model is installed" while the request it would
 * have sent ran the built-in model instead. `/api/ai/status` now returns the
 * decision — a state, a sentence, and the single next thing the user can do
 * (see engines.py) — and everything below renders that.
 *
 * **Nothing lands on the page unasked.** Suggestions arrive in a tray, as
 * candidates. Keeping one puts it on the page; discarding it is remembered
 * and sent back as "not this". That is the difference between a tool that
 * offers ideas and one that edits somebody's communication system on a
 * guess — and it is also where a bad suggestion stops, which matters more
 * here than in most places a model is wrong.
 *
 * Suggestions are steerable, and every steer is a thing the user did rather
 * than a setting they had to find:
 *
 *   - discarding a suggestion is remembered and sent back as "not this"
 *     (see rememberRejection in chips.js);
 *   - a kept suggestion can be regenerated on its own, or used as the example
 *     for more of the same kind;
 *   - a sample of the page set's own button labels goes with the request, so
 *     suggestions read the way this page set already reads.
 *
 * **None of that leaves the computer.** The whole app makes exactly one
 * outbound request — the optional Wikipedia lookup — and it carries the page
 * title and nothing else. Discarded suggestions, kept ones, style samples,
 * and existing button labels are all vocabulary belonging to a person who did
 * not agree to publish it; they go to the model running locally and stop
 * there. The server keeps the two apart by construction (see the grounding
 * call in ai_words), and a test pins it.
 */

import { AI_GENERATION_TIMEOUT_MS, state } from "./state.js";
import { $, setBusy } from "./dom.js";
import { api } from "./api.js";
import {
  editingWordIndex, existingLabels, firstAvailableSlot, functionForSlot, pageCapacity, pushUndoSnapshot,
  rememberRejection, renderWords,
} from "./chips.js";
import { setActivity } from "./dom.js";
import { titleOf } from "./parents.js";
import { inferPhraseFunction } from "./phrases.js";
import { savePreference } from "./settings.js";
import { styleSample } from "./vocabulary.js";
import { FUNCTIONS } from "./state.js";

/* ---------- readiness ---------- */

/* The last `ai` block from /api/ai/status: {ready, engine, state, summary,
   detail, action, note, can_download}. Null until the first check answers. */
let readiness = null;
let checking = false;

const STAGES = {
  ready: "ai-stage-ready",
  setup: "ai-stage-setup",
  downloading: "ai-stage-downloading",
  unavailable: "ai-stage-blocked",
};

const PILLS = {
  checking: "Checking…",
  ready: "Ready",
  setup: "Setup needed",
  downloading: "Setting up…",
  unavailable: "Not available",
};

function statusQuery() {
  const parameters = new URLSearchParams({
    host: $("ai-host").value,
    model: $("ai-model").value,
    engine: $("ai-engine").value || "auto",
  });
  const key = $("ai-model-choice").value || $("ai-model-choice").dataset.preferred;
  if (key) parameters.set("model_key", key);
  return parameters.toString();
}

/* Ask the server where things stand and render the answer.

   Runs once on load rather than when the panel is opened: "is this ready?" is
   the first thing somebody wants to know about a feature they have never used,
   and a panel that only finds out after you open it cannot tell you. */
let recheck = false;
let recheckTimer = null;
const RECHECK_MS = 2000;

/* Something is still being found out in the background: a model from an older
   version being verified, or the engine being tried for the first time. */
function askAgainWhileChecking() {
  clearTimeout(recheckTimer);
  if (readiness?.checking) recheckTimer = setTimeout(checkAi, RECHECK_MS);
}

async function checkAi() {
  // REL-022: a check asked for while one runs (the engine or host changed)
  // used to be dropped, so the older answer was shown. It now runs again
  // once the current one finishes.
  if (checking) {
    recheck = true;
    return;
  }
  checking = true;
  recheck = false;
  try {
    const data = await api(`/api/ai/status?${statusQuery()}`, { background: true });
    readiness = data.ai || null;
    renderLocalModel(data.local || {});
    renderOllamaModels(data.ollama || {});
    renderState();
    if ((data.local?.download || {}).status === "downloading") trackDownload();
    askAgainWhileChecking();
  } catch {
    readiness = null;
    renderState("Couldn’t check whether suggestions are ready. The app may have " +
      "stopped responding — reload it, then try again.");
  } finally {
    checking = false;
    if (recheck) void checkAi();
  }
}

/* Paint whichever single state the server reported. Everything not in that
   state is hidden rather than disabled: a control that cannot do anything yet
   is one more thing to wonder about. */
function renderState(failure = "") {
  const panel = $("ai-panel");
  const stateName = failure ? "unavailable" : readiness ? readiness.state : "checking";
  panel.dataset.aiState = stateName;
  $("ai-state-pill").textContent = PILLS[stateName] || PILLS.checking;
  $("ai-summary").textContent = failure
    || (readiness ? readiness.summary : "Checking whether suggestions are ready…");
  $("ai-detail").textContent = failure ? "" : readiness ? readiness.detail : "";
  Object.entries(STAGES).forEach(([name, id]) => {
    $(id).hidden = name !== stateName;
  });
  $("ai-go").disabled = !(readiness && readiness.ready);
  // Ollama steps are offered only to somebody who chose Ollama (REL-028).
  $("ai-ollama-btn-alt").hidden = !(readiness && readiness.action === "ollama");
  // D7: whenever local AI is not ready, the manual route is offered.
  $("ai-manual").hidden = Boolean(readiness && readiness.ready);
  if (!$("ai-manual").hidden) $("ai-manual-prompt").textContent = manualPrompt();
  renderTray();
}

/* ---------- ask an assistant yourself (roadmap D7) ---------- */

/* The request somebody can paste into any chat assistant when the local
   model is not ready. The owner already worked this way; this composes the
   request the same way the built-in prompt is worded (web/prompts.py:
   simple, common words, no numbering or commentary) and asks for commas,
   which the word box splits on (chips.js). Nothing here is sent anywhere. */
function manualPrompt() {
  const topic = pageCategory() || "everyday activities";
  const count = Math.min(Math.max(Number($("ai-count")?.value) || 10, 1), 40);
  const kind = describeKind();
  const what = kind === "words" ? "single words or very short phrases" : kind;
  return `List ${count} ${what} about "${topic}" for a communication board. `
    + "Use simple, common words that a child or adult who uses AAC would say. "
    + "Separate them with commas. No numbering, no explanations, nothing else.";
}

$("ai-manual-copy").addEventListener("click", async () => {
  const text = manualPrompt();
  $("ai-manual-prompt").textContent = text;
  const status = $("ai-manual-status");
  try {
    await navigator.clipboard.writeText(text);
    status.textContent = "Copied. Paste it into the assistant, then paste its answer into the word box.";
    status.className = "status-line success";
  } catch {
    const range = document.createRange();
    range.selectNodeContents($("ai-manual-prompt"));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    status.textContent = "Couldn’t copy automatically. The request is selected, so press Ctrl+C.";
    status.className = "status-line error";
  }
});

// The page can change after the status check that first showed this, so
// the request is written again whenever the panel is opened.
$("ai-panel").addEventListener("toggle", () => {
  if (!$("ai-manual").hidden) $("ai-manual-prompt").textContent = manualPrompt();
});

$("ai-manual-paste").addEventListener("click", () => {
  $("word-input").focus();
});

/* Which built-in model to download and run.
 *
 * Only shown when this build actually offers a choice, and an option the
 * machine cannot run is offered as a disabled row with the measured reason
 * beside it rather than silently missing — "why can't I pick that one?" is a
 * fair question, and the answer is a fact about the computer. */
function renderLocalModel(local) {
  const model = local.model || {};
  $("ai-model-name").textContent = model.name || "";
  $("ai-model-size").textContent = model.size || "";
  $("ai-model-license").textContent = model.license || "";
  const row = $("ai-model-choice-row");
  const select = $("ai-model-choice");
  const offered = local.choices || [];
  row.hidden = offered.length < 2;
  if (row.hidden) {
    select.innerHTML = "";
    $("ai-model-choice-note").textContent = "";
    $("ai-upgrade-row").hidden = true;
    return;
  }
  // A remembered choice only leads until the user picks in this session; a
  // choice this machine cannot run never wins (see the fallback below).
  const wanted = select.value || select.dataset.preferred || local.selected;
  select.innerHTML = "";
  offered.forEach((choice) => {
    const option = document.createElement("option");
    option.value = choice.key;
    option.textContent =
      `${choice.name} · ${choice.size}` + (choice.downloaded ? " · downloaded" : "");
    option.disabled = !choice.supported;
    select.append(option);
  });
  const usable = offered.find((choice) => choice.key === wanted && choice.supported);
  select.value = (usable || offered[0]).key;
  describeModelChoice(offered);
  const upgrade = $("ai-upgrade-model");
  upgrade.replaceChildren(...Array.from(select.options, (option) => option.cloneNode(true)));
  upgrade.value = select.value;
  $("ai-upgrade-row").hidden = !(readiness?.ready && offered.length > 1);
  $("ai-upgrade-note").textContent = $("ai-model-choice-note").textContent;
  $("ai-upgrade-download").hidden = Boolean(
    offered.find((choice) => choice.key === upgrade.value)?.downloaded
  );
}

function describeModelChoice(offered) {
  const note = $("ai-model-choice-note");
  const picked = offered.find((choice) => choice.key === $("ai-model-choice").value);
  const blocked = offered.filter((choice) => !choice.supported && choice.reason);
  note.textContent = [
    picked ? picked.summary : "",
    ...blocked.map((choice) => `${choice.name}: ${choice.reason}`),
  ].filter(Boolean).join(" ");
}

/* Offer the models Ollama actually has, instead of asking somebody to type a
   name from memory. Still a text box, so an unlisted model can be named. */
function renderOllamaModels(ollamaState) {
  const installed = ollamaState.models || [];
  const list = $("ai-model-options");
  list.innerHTML = "";
  installed.forEach((name) => {
    const option = document.createElement("option");
    option.value = name;
    list.append(option);
  });
  const input = $("ai-model");
  const known = installed.some(
    (name) => name === input.value || name.split(":")[0] === input.value
  );
  // Point the model box at a model that's actually installed, unless the user
  // typed one themselves — otherwise the default "llama3.2" fails on servers
  // that only have other models.
  if (installed.length && !known && !input.dataset.userEdited) {
    input.value = installed[0];
  }
  $("ai-model-hint").textContent = installed.length
    ? `Installed in Ollama: ${installed.slice(0, 6).join(", ")}.`
    : "Models you have installed appear in this list.";
}

/* ---------- setup ---------- */

async function downloadModel(button, status) {
  status.classList.remove("error", "success");
  status.textContent = "";
  setBusy(button, true, "Starting…");
  setActivity("Starting the one-time setup…");
  try {
    await api("/api/ai/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model_key: $("ai-model-choice").value || null }),
    });
    readiness = { ...(readiness || {}), state: "downloading", ready: false,
      summary: "Setting up suggestions…",
      detail: "You can keep adding words while this finishes." };
    renderState();
    trackDownload();
  } catch (error) {
    status.classList.add("error");
    status.textContent = `Setup couldn’t start. ${error.message}`;
  } finally {
    setBusy(button, false);
    setActivity();
  }
}

$("ai-download-btn").addEventListener("click", () =>
  downloadModel($("ai-download-btn"), $("ai-download-status"))
);
$("ai-upgrade-download").addEventListener("click", () =>
  downloadModel($("ai-upgrade-download"), $("ai-upgrade-status"))
);
$("ai-upgrade-model").addEventListener("change", () => {
  $("ai-model-choice").value = $("ai-upgrade-model").value;
  $("ai-model-choice").dispatchEvent(new Event("change"));
});

/* Both routes into the Ollama steps: the one offered beside the download for
   somebody who already runs it, and the one offered when it is the only
   route this installation has. */
function openOllamaSteps() {
  $("ai-options").open = true;
  $("ai-advanced").open = true;
  // Asking for the Ollama steps is choosing Ollama: it is never used unasked.
  if ($("ai-engine").value !== "ollama") {
    $("ai-engine").value = "ollama";
    void savePreference("ai_engine", "ollama");
    checkAi();
  }
  $("ai-host").focus();
}

$("ai-ollama-btn").addEventListener("click", openOllamaSteps);
$("ai-ollama-btn-alt").addEventListener("click", openOllamaSteps);

let downloadTimer = null;

/* Poll the download until it settles.

   Survives leaving the panel and reloading the app: checkAi restarts this
   whenever the server says a download is still running, so a setup started
   before a refresh keeps reporting itself instead of looking abandoned. */
function trackDownload() {
  if (downloadTimer) return; // a poll is already running
  const bar = $("ai-progress");
  const fill = $("ai-progress-fill");
  const text = $("ai-progress-text");
  text.textContent = "Starting…";

  // REL-022: this was a setInterval with an async body, so slow polls
  // overlapped, and it retried every second for ever on errors. Each poll is
  // now scheduled after the last one finished, and it stops after a run of
  // failures with a message instead of spinning silently.
  let failures = 0;
  const poll = async () => {
    try {
      const data = await api("/api/ai/download", { background: true });
      failures = 0;
      const download = data.download;
      if (download.status === "downloading") {
        if (download.total > 0) {
          const percent = Math.round((download.done / download.total) * 100);
          fill.style.width = `${percent}%`;
          bar.setAttribute("aria-valuenow", percent);
          text.textContent =
            `${percent}% — ${(download.done / 1e9).toFixed(2)} of ` +
            `${(download.total / 1e9).toFixed(2)} GB. Keep working; ` +
            "AAC Editor will say when suggestions are ready.";
        } else {
          text.textContent = `Downloaded ${(download.done / 1e9).toFixed(2)} GB so far…`;
        }
        downloadTimer = setTimeout(poll, 1000);
        return;
      }
      downloadTimer = null;
      if (download.status === "ready") {
        fill.style.width = "100%";
        const status = $("ai-status");
        status.classList.remove("error");
        status.classList.add("success");
        status.textContent = "Suggestions are ready. They run on this computer, offline.";
        checkAi();
      } else if (download.status === "error") {
        const status = $("ai-download-status");
        status.classList.remove("success");
        status.classList.add("error");
        status.textContent = `Setup didn’t finish: ${download.error} Select ` +
          "Set up suggestions to try again — nothing else is affected.";
        readiness = { ...(readiness || {}), state: "setup", ready: false };
        renderState();
      }
    } catch {
      failures += 1;
      if (failures >= MAX_POLL_FAILURES) {
        downloadTimer = null;
        text.textContent = "AAC Editor stopped hearing how the setup is going. It may "
          + "still be downloading; choose Check again in a minute.";
        return;
      }
      downloadTimer = setTimeout(poll, 1000 * Math.min(failures + 1, 5));
    }
  };
  downloadTimer = setTimeout(poll, 1000);
}

const MAX_POLL_FAILURES = 10;

/* ---------- settings ---------- */

async function checkAiWithFeedback(button) {
  $("ai-summary").textContent = "Checking…";
  setActivity("Checking your AI connection…");
  if (button) setBusy(button, true, "Checking…");
  try {
    await checkAi();
  } finally {
    if (button) setBusy(button, false);
    setActivity();
  }
}

$("ai-model-choice").addEventListener("change", () => {
  $("ai-model-choice").dataset.preferred = $("ai-model-choice").value;
  void savePreference("ai_model", $("ai-model-choice").value);
  checkAi();
});

$("ai-engine").addEventListener("change", () => {
  void savePreference("ai_engine", $("ai-engine").value);
  checkAi();
});

$("ai-style").addEventListener("change", () => {
  void savePreference("ai_style", $("ai-style").checked);
});

$("ai-host").addEventListener("change", () => {
  void savePreference("ollama_host", $("ai-host").value);
  checkAiWithFeedback($("ai-check-btn"));
});
$("ai-check-btn").addEventListener("click", () => checkAiWithFeedback($("ai-check-btn")));
$("ai-recheck-btn").addEventListener("click", () => checkAiWithFeedback($("ai-recheck-btn")));
$("ai-model").addEventListener("input", () => {
  $("ai-model").dataset.userEdited = "1";
});
$("ai-model").addEventListener("change", () => {
  void savePreference("ollama_model", $("ai-model").value);
});
/* The Wikipedia lookup is the one setting that sends anything off this computer,
   so it is never remembered: the box starts unticked every time the app opens, and
   ticking it is a choice about the request in front of the person, not a standing
   permission. */

/* ---------- steering ---------- */

/* Everything the model is told to stay off: what is on the page already, and
   what is already planned. Bounded at the server's limit, newest last, because
   a long import should not push the page's own vocabulary out of the prompt. */
function knownLabels() {
  const labels = [
    ...state.existingButtons.map((item) => String(item.label || "").trim()),
    ...state.words.map((item) => String(item.label || "").trim()),
  ].filter((label) => label && label.toLocaleLowerCase() !== "existing button");
  return [...new Set(labels)].slice(-100);
}

/* How this page set words a button, as evidence rather than as subject matter.
   The page being edited comes first — it is the closest thing to the register
   the user is working in right now — and the rest of the page set fills in
   behind it. Empty when the box is unticked or the page set could not be read,
   and an empty list simply means the prompt says nothing about style. */
function styleContext() {
  if (!$("ai-style").checked) return [];
  const here = state.existingButtons
    .map((item) => String(item.label || "").trim())
    .filter((label) => label && label.toLocaleLowerCase() !== "existing button");
  const seen = new Set();
  return [...here, ...styleSample()]
    .filter((label) => {
      const folded = label.toLocaleLowerCase();
      if (!label || seen.has(folded)) return false;
      seen.add(folded);
      return true;
    })
    .slice(0, 24);
}

function pageCategory() {
  return state.operation === "existing"
    ? titleOf(state.parentId)
    : $("title-input").value.trim();
}

function describeKind() {
  if (state.pageStyle !== "topic") return "words";
  return state.activeFn
    ? `${FUNCTIONS[state.activeFn].name.toLowerCase()} phrases`
    : "phrases";
}

/* The chosen reference article and the refused ones belong to one page and
   one style; carrying them to another page would ground "Snacks" on the
   article picked for "Zoo". */
let articleContext = "";
function suggestionContext() {
  return JSON.stringify([state.provider, state.sessionId, state.operation, pageCategory(), state.pageStyle,
    $("ai-request").value, $("ai-reference-page").value, $("ai-reference-text").value]);
}

/* One request shape for all the ways of asking: the whole panel, more for the
   tray, one item regenerated, and "more like this". Only `count`, `like`, and
   `already` differ. */
let latestRequest = 0;

async function askForSuggestions({ count, like = [], alsoAvoid = [] }) {
  const context = suggestionContext();
  latestRequest += 1;
  const thisRequest = latestRequest;
  if (articleContext !== context) {
    state.aiChosenArticle = "";
    state.aiExcluded = [];
    clearGroundingSource();
    articleContext = context;
  }
  const topic = state.pageStyle === "topic";
  const data = await api(
    "/api/ai/words",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        category: pageCategory(),
        request: $("ai-request").value.trim() || null,
        reference_page: $("ai-reference-page").value.trim() || null,
        reference_text: $("ai-reference-text").value.trim() || null,
        count,
        host: $("ai-host").value,
        model: $("ai-model").value,
        model_key: $("ai-model-choice").value || null,
        engine: $("ai-engine").value || "auto",
        kind: topic ? "phrases" : "words",
        function: topic && state.activeFn ? state.activeFn : null,
        grounding: $("ai-grounding").checked,
        grounding_title: state.aiChosenArticle || null,
        grounding_exclude: state.aiExcluded,
        existing: knownLabels(),
        avoid: [...new Set([...state.aiRejected, ...alsoAvoid])],
        // Candidates already waiting in the tray. Not rejected and not on the
        // page — only used up, which is a different thing to tell a model.
        already: state.aiSuggestions.map((item) => item.label).slice(-60),
        like,
        style: styleContext(),
      }),
    },
    AI_GENERATION_TIMEOUT_MS
  );
  // D4: an answer to an older request that arrives after a newer one was
  // asked for is dropped rather than shown over it.
  if (thisRequest !== latestRequest) {
    const superseded = new Error("A newer request for suggestions replaced this one.");
    superseded.superseded = true;
    throw superseded;
  }
  if (context !== suggestionContext() || !["items", "layout"].includes(state.wizardStep)) {
    throw new Error("The page changed while suggestions were being generated. Suggest again for this page.");
  }
  renderGroundingSource(data.grounding);
  return data;
}

/* A suggestion in whatever shape the engine returned it. Words come back as
   strings and phrases as {label, function}. */
function asSuggestion(raw) {
  const label = (typeof raw === "string" ? raw : String(raw?.label || "")).trim();
  const suggested = typeof raw === "object" && raw && FUNCTIONS[raw.function]
    ? raw.function : "";
  return { label, suggested };
}

function alreadyHave(label) {
  const folded = label.toLocaleLowerCase();
  return [...existingLabels(), ...state.words.map((item) => item.label)].some(
    (text) => String(text || "").toLocaleLowerCase() === folded
  );
}

function inTray(label) {
  const folded = label.toLocaleLowerCase();
  return state.aiSuggestions.some(
    (item) => item.label.toLocaleLowerCase() === folded
  );
}

function planned(label, suggested) {
  const topic = state.pageStyle === "topic";
  let fn = topic ? state.activeFn || inferPhraseFunction(label, suggested) : "";
  const slot = firstAvailableSlot(topic && state.autoTopicRows ? fn : "");
  if (topic && !fn && state.autoTopicRows) fn = functionForSlot(slot);
  // `source` is what makes a chip steerable: it is what the per-item controls
  // key off, and what a rejection is recorded from.
  return {
    label, message: null, fn, slot, symbol: true, symbolQuery: null, source: "ai",
  };
}

function pageRoom() {
  return pageCapacity();
}

function roomLeft() {
  return Math.max(0, pageRoom() - state.words.length);
}

/* ---------- the suggestion tray ---------- */

/* Take what came back and offer it, dropping anything the user would only
   have to reject again: already on the page, already planned, already here. */
function offer(words) {
  let offered = 0;
  let duplicates = 0;
  words.forEach((raw) => {
    const { label, suggested } = asSuggestion(raw);
    if (!label) return;
    if (alreadyHave(label) || inTray(label)) {
      duplicates += 1;
      return;
    }
    state.aiSuggestions.push({ label, suggested });
    offered += 1;
  });
  renderTray();
  return { offered, duplicates };
}

function trayFunction(item) {
  if (state.pageStyle !== "topic") return "";
  return state.activeFn || inferPhraseFunction(item.label, item.suggested);
}

function renderTray() {
  const tray = $("ai-tray");
  const list = $("ai-tray-list");
  // A candidate that has since been typed, imported, or kept from a template
  // is not a candidate any more.
  state.aiSuggestions = state.aiSuggestions.filter((item) => !alreadyHave(item.label));
  const items = state.aiSuggestions;
  list.innerHTML = "";
  tray.hidden = !items.length;
  if (!items.length) return;
  const room = roomLeft();
  items.forEach((item, index) => {
    const chip = document.createElement("span");
    chip.className = "chip suggestion";
    const fn = trayFunction(item);
    if (fn) {
      chip.dataset.fn = fn;
      chip.style.setProperty("--fn-color", FUNCTIONS[fn].color);
    }
    const keep = document.createElement("button");
    keep.type = "button";
    keep.className = "chip-body";
    keep.setAttribute(
      "aria-label",
      `Keep ${item.label}${fn ? `, ${FUNCTIONS[fn].name}` : ""}`
    );
    keep.title = room ? "Add this to the page" : "The page is full";
    keep.disabled = room <= 0;
    if (fn) {
      const dot = document.createElement("span");
      dot.className = "chip-dot";
      keep.append(dot);
    }
    // A plus, because a chip that looks exactly like the ones above it reads
    // as something already added rather than something on offer.
    const mark = document.createElement("span");
    mark.className = "suggestion-mark";
    mark.setAttribute("aria-hidden", "true");
    mark.textContent = "+";
    const label = document.createElement("span");
    label.textContent = item.label;
    keep.append(mark, label);
    keep.addEventListener("click", () => keepSuggestion(index));

    const drop = document.createElement("button");
    drop.type = "button";
    drop.setAttribute("aria-label", `Discard ${item.label}`);
    drop.textContent = "×";
    drop.addEventListener("click", () => discardSuggestion(index));
    chip.append(keep, drop);
    list.append(chip);
  });
  $("ai-tray-note").textContent = room
    ? "Select one to add it to the page. × discards it, and it won’t be offered again."
    : "The page is full. Remove a planned button to make room for these.";
  $("ai-tray-keep-all").disabled = room <= 0;
}

function keepSuggestion(index) {
  const item = state.aiSuggestions[index];
  if (!item || roomLeft() <= 0) return;
  // The tray is not redrawn by everything that can add a word, so a candidate
  // the user has since typed themselves is caught here rather than only when
  // the tray happens to render.
  const duplicate = alreadyHave(item.label);
  if (!duplicate) {
    pushUndoSnapshot();
    state.words.push(planned(item.label, item.suggested));
  }
  state.aiSuggestions.splice(index, 1);
  renderWords();
  renderTray();
  if (duplicate) {
    const status = $("ai-status");
    status.classList.remove("error", "success");
    status.textContent = `“${item.label}” is already here, so it wasn’t added again.`;
  }
}

/* Discarding is the clearest "not that" the user ever gives, so it rides on
   every later request rather than being offered again next round. */
function discardSuggestion(index) {
  const item = state.aiSuggestions[index];
  if (!item) return;
  rememberRejection({ label: item.label, source: "ai" });
  state.aiSuggestions.splice(index, 1);
  renderTray();
}

$("ai-tray-keep-all").addEventListener("click", () => {
  const status = $("ai-status");
  status.classList.remove("error", "success");
  pushUndoSnapshot();
  let kept = 0;
  const waiting = [];
  state.aiSuggestions.forEach((item) => {
    if (alreadyHave(item.label)) return;
    if (roomLeft() <= 0) {
      waiting.push(item);
      return;
    }
    state.words.push(planned(item.label, item.suggested));
    kept += 1;
  });
  state.aiSuggestions = waiting;
  renderWords();
  renderTray();
  status.classList.add("success");
  status.textContent = waiting.length
    ? `Kept ${kept}. The page filled up, so ${waiting.length} are still waiting.`
    : `Kept ${kept} suggestion${kept === 1 ? "" : "s"}. ` +
      "Open any of them to change the wording, or swap it for another.";
});

$("ai-tray-clear").addEventListener("click", () => {
  const discarded = state.aiSuggestions.length;
  state.aiSuggestions.forEach(
    (item) => rememberRejection({ label: item.label, source: "ai" })
  );
  state.aiSuggestions = [];
  renderTray();
  const status = $("ai-status");
  status.classList.remove("error", "success");
  status.textContent =
    `Discarded ${discarded}. The next round won’t offer them again.`;
});

/* Everything the tray forgets when the page being edited changes: candidates
   composed for one page are not candidates for another. */
function clearSuggestions() {
  state.aiSuggestions = [];
  renderTray();
}

/* The four controls that decide what `pageCategory()` answers. Listened to
   directly rather than called from the modules that own them, because those
   modules are upstream of this one and the import would close a cycle. */
["parent-select", "title-input", "operation-existing", "operation-new"].forEach((id) => {
  const control = $(id);
  if (!control) return;
  const event = control.tagName === "BUTTON" ? "click" : "change";
  control.addEventListener(event, () => {
    if (state.aiSuggestions.length) clearSuggestions();
    $("ai-reference-page").value = "";
    $("ai-reference-text").value = "";
  });
});

["ai-request", "ai-reference-page", "ai-reference-text"].forEach((id) => {
  $(id).addEventListener("input", () => {
    clearSuggestions();
    clearGroundingSource();
  });
});

/* ---------- the grounding source, named and refusable ---------- */

const WIKIPEDIA_ARTICLES = "https://en.wikipedia.org/wiki/";

function clearGroundingSource() {
  const box = $("ai-grounding-source");
  if (!box) return;
  box.hidden = true;
  $("ai-grounding-note").textContent = "";
  $("ai-grounding-pick").innerHTML = "";
}

/* Say which Wikipedia article the suggestions were actually built on, and let
   the user say it is the wrong one. Taking the first search result silently is
   the one part of grounding a user cannot argue with: "Mercury" the planet and
   "Mercury" the element look identical in a page title. */
function renderGroundingSource(source) {
  const box = $("ai-grounding-source");
  const link = $("ai-grounding-link");
  const pick = $("ai-grounding-pick");
  if (!box) return;
  state.aiSource = source && source.used ? source : null;
  if (!state.aiSource) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  link.textContent = source.title;
  // The server builds this link, but it is only ever followed by a click that leaves
  // the app, so it is held to the one place it can legitimately point.
  if (source.url && source.url.startsWith(WIKIPEDIA_ARTICLES)) link.href = source.url;
  else link.removeAttribute("href");
  pick.parentElement.hidden = !source.url;
  pick.innerHTML = "";
  const keep = document.createElement("option");
  keep.value = "";
  keep.textContent = "Keep using this article";
  pick.append(keep);
  (source.alternatives || []).forEach((title) => {
    const option = document.createElement("option");
    option.value = title;
    option.textContent = `Use “${title}” instead`;
    pick.append(option);
  });
  const none = document.createElement("option");
  none.value = "none";
  none.textContent = "Don’t use an article at all";
  pick.append(none);
  pick.value = "";
}

if ($("ai-grounding-pick")) {
  $("ai-grounding-pick").addEventListener("change", () => {
    const choice = $("ai-grounding-pick").value;
    const note = $("ai-grounding-note");
    const rejected = state.aiSource ? state.aiSource.title : "";
    if (!choice) {
      note.textContent = "";
      return;
    }
    // Rejecting an article only arms the next request: suggestions already in
    // the tray were composed against the old one, and silently throwing away
    // work the user may have kept is not what "wrong article" means.
    if (rejected && !state.aiExcluded.includes(rejected)) {
      state.aiExcluded.push(rejected);
    }
    if (choice === "none") {
      state.aiChosenArticle = "";
      $("ai-reference-page").value = "";
      $("ai-reference-text").value = "";
      $("ai-grounding").checked = false;
      note.textContent =
        "Reference lookup turned off. Suggest again for suggestions with no article behind them.";
    } else {
      state.aiChosenArticle = choice;
      $("ai-reference-page").value = choice;
      articleContext = suggestionContext();
      note.textContent = `Suggest again to use “${choice}” instead.`;
    }
  });
}

/* ---------- asking ---------- */

/* What to say about a round that came back thin, in the user's terms rather
   than the model's: how many are on offer, and what to do about the rest. */
function reportRound({ offered, duplicates }, data) {
  const status = $("ai-status");
  status.classList.remove("error", "success");
  const shortfall = data.requested - data.returned;
  const parts = [];
  if (offered) {
    status.classList.add("success");
    parts.push(
      `${offered} suggestion${offered === 1 ? "" : "s"} ready below. ` +
      "Nothing is on your page yet."
    );
    if (duplicates) {
      parts.push(
        `${duplicates} more repeated something already here and ${duplicates === 1 ? "was" : "were"} left out.`
      );
    } else if (shortfall > 0) {
      parts.push(`The model had ${data.returned} good ones this time; select Suggest more for another round.`);
    }
  } else {
    parts.push(
      duplicates
        ? "Everything that came back is already on this page. Select Suggest more for a different round."
        : "Nothing usable came back. Try a more specific page name, or select Suggest more to ask again."
    );
  }
  if (data.note) parts.push(data.note);
  status.textContent = parts.join(" ");
}

async function runSuggestion(button, busyLabel) {
  const status = $("ai-status");
  const category = pageCategory();
  status.classList.remove("error", "success");
  if (!category) {
    status.classList.add("error");
    status.textContent = state.operation === "existing"
      ? "Choose an existing page first."
      : "Give the page a title first — it’s used as the topic.";
    return;
  }
  if (state.words.length >= pageRoom()) {
    status.classList.add("error");
    status.textContent = "The page is full — remove a planned button or choose another page first.";
    return;
  }
  const what = describeKind();
  setBusy(button, true, busyLabel);
  setActivity(`Thinking of ${what} for “${category}”…`);
  status.textContent = `Thinking of ${what} for “${category}”. This can take a moment on a laptop.`;
  try {
    const data = await askForSuggestions({
      count: Math.max(1, Math.min(40, Number($("ai-count").value) || 10)),
    });
    reportRound(offer(data.words), data);
  } catch (error) {
    if (error.superseded) return; // a newer request owns the panel now
    status.classList.add("error");
    status.textContent = `Suggestions couldn’t be generated. ${error.message}`;
    // A failure is also the moment the panel's idea of "ready" may be stale —
    // Ollama stopped, the model file went missing — so find out rather than
    // leaving an enabled button that cannot work.
    void checkAi();
  } finally {
    setActivity();
    setBusy(button, false);
  }
}

$("ai-go").addEventListener("click", () => runSuggestion($("ai-go"), "Thinking…"));
$("ai-tray-more").addEventListener("click", () =>
  runSuggestion($("ai-tray-more"), "Thinking…")
);

/* ---------- per-item controls ---------- */

/* Both live in the chip editor, on a chip this app suggested. They ask for a
   few candidates rather than exactly one, because the first answer is often
   something already on the page — and a control that silently does nothing is
   worse than one that takes a moment. */
const CANDIDATES = 6;

async function withItemBusy(button, work) {
  const status = $("edit-ai-status");
  const index = editingWordIndex();
  if (index === null) return;
  setBusy(button, true, "Asking…");
  status.textContent = "Asking the model…";
  try {
    await work(index);
  } catch (error) {
    if (!error.superseded) status.textContent = `That didn’t work. ${error.message}`;
  } finally {
    setBusy(button, false);
  }
}

$("edit-ai-regenerate").addEventListener("click", () => {
  const button = $("edit-ai-regenerate");
  void withItemBusy(button, async (index) => {
    const current = state.words[index];
    // The word being replaced is itself a "not this" for this request, before
    // it becomes a remembered one below.
    const data = await askForSuggestions({
      count: CANDIDATES, alsoAvoid: [current.label],
    });
    if (state.words[index] !== current || editingWordIndex() !== index || !$("chip-editor").open) return;
    const replacement = data.words
      .map(asSuggestion)
      .find((candidate) => candidate.label && !alreadyHave(candidate.label));
    if (!replacement) {
      $("edit-ai-status").textContent =
        "Nothing new came back — try again, or change the page title.";
      return;
    }
    // The one it replaces counts as rejected: the user asked for something
    // else, which is the same "not this" as deleting it.
    pushUndoSnapshot();
    rememberRejection(current);
    state.words[index] = {
      ...planned(replacement.label, replacement.suggested),
      // Keep where it sits and which row it is on; only the word changes.
      slot: current.slot,
      fn: state.pageStyle === "topic" ? current.fn : "",
    };
    renderWords();
    $("chip-editor").close("cancel");
  });
});

$("edit-ai-more").addEventListener("click", () => {
  const button = $("edit-ai-more");
  void withItemBusy(button, async (index) => {
    const seed = state.words[index];
    const data = await askForSuggestions({
      count: CANDIDATES,
      like: [seed.message || seed.label],
    });
    const result = offer(data.words);
    if (!result.offered) {
      $("edit-ai-status").textContent =
        "Nothing new came back that isn’t already here.";
      return;
    }
    $("chip-editor").close("cancel");
    const status = $("ai-status");
    status.classList.remove("error");
    status.classList.add("success");
    status.textContent =
      `${result.offered} more like “${seed.label}” — keep the ones you want.`;
  });
});

/* One check on start-up rather than one when the panel is opened: somebody
   who has never used this should find out that it needs a one-time setup
   while they are still typing words, not at the moment they want ideas. */
void checkAi();

export { clearGroundingSource, clearSuggestions, renderTray };
