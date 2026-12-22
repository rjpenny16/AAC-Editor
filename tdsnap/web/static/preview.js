/* The grid preview and placement editor.
 *
 * Shows the target page as it will look after the edit: existing buttons
 * locked, new ones movable. Drag works, and so does the keyboard — arrow keys
 * move a button between cells, which is not a nicety here, since many of the
 * people configuring an AAC device navigate this way themselves.
 */

import { state, FUNCTIONS } from "./state.js";
import { $ } from "./dom.js";
import { functionForSlot, openExistingEditor, renderWords } from "./chips.js";
import {
  cellName, changeFor, isRemoved, moveFrom, moveInto, placeableSlots, planMove,
} from "./edits.js";
import { titleOf } from "./parents.js";
import { setOperation, show, startNewPage } from "./wizard.js";

/* ---------- step 2: preview ---------- */

const PREVIEW_ICONS = {
  question: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.8"/><path d="M9.7 9.4a2.45 2.45 0 0 1 4.6 1.2c0 1.8-2.3 2-2.3 3.45" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="17.1" r="1" fill="currentColor"/></svg>',
  comment: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4.5 5.5h15v10.3h-9.2L5 19.2V5.5Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M8 9h8M8 12h5.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  positive: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M8.8 10.2 11.5 4c.45-1 1.9-.7 1.9.4v4.1h4.15c1.35 0 2.3 1.3 1.9 2.6l-1.7 5.7a2 2 0 0 1-1.9 1.45H8.8V10.2ZM5 10.2h3.8v8.05H5z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>',
  negative: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m8.8 13.8 2.7 6.2c.45 1 1.9.7 1.9-.4v-4.1h4.15c1.35 0 2.3-1.3 1.9-2.6l-1.7-5.7a2 2 0 0 0-1.9-1.45H8.8v8.05ZM5 5.75h3.8v8.05H5z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>',
  personal: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="8.25" r="3.25" stroke="currentColor" stroke-width="1.8"/><path d="M5.8 19c.55-3.25 2.65-5 6.2-5s5.65 1.75 6.2 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  default: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="5" y="5" width="5.5" height="5.5" rx="1" stroke="currentColor" stroke-width="1.7"/><rect x="13.5" y="5" width="5.5" height="5.5" rx="1" stroke="currentColor" stroke-width="1.7"/><rect x="5" y="13.5" width="5.5" height="5.5" rx="1" stroke="currentColor" stroke-width="1.7"/><rect x="13.5" y="13.5" width="5.5" height="5.5" rx="1" stroke="currentColor" stroke-width="1.7"/></svg>',
};

function addPreviewCellContent(cell, label, fn = "", showSymbol = true) {
  if (showSymbol && fn) {
    const symbol = document.createElement("span");
    symbol.className = "cell-symbol";
    symbol.innerHTML = PREVIEW_ICONS[fn] || PREVIEW_ICONS.default;
    cell.append(symbol);
  } else {
    cell.classList.add("no-symbol");
  }
  const text = document.createElement("span");
  text.className = "cell-label";
  text.textContent = label;
  cell.append(text);
}

/* A cell that is not a control but carries a description is a picture of a
   cell: role="img" lets it carry aria-label (a plain div may not) without
   becoming a widget whose name must match its visible text. */
function finishCell(cell) {
  if (cell.hasAttribute("aria-label") && !cell.hasAttribute("role")) {
    cell.setAttribute("role", "img");
  }
  return cell;
}

function addCellState(cell, label) {
  const badge = document.createElement("span");
  badge.className = "cell-state";
  badge.textContent = label;
  badge.setAttribute("aria-hidden", "true");
  // The space keeps the badge a separate word ("apple New", not "appleNew")
  // in the visible text that a cell's accessible name has to contain.
  cell.append(" ", badge);
}

function selectableWord(cell, item) {
  addCellState(cell, "New");
  const marker = document.createElement("span");
  marker.className = "cell-selection";
  marker.setAttribute("aria-hidden", "true");
  cell.append(marker);
  const select = () => {
    state.selectedWord = item;
    $("preview").querySelectorAll(".cell.used").forEach((other) => {
      const selected = other === cell;
      other.classList.toggle("selected", selected);
      other.setAttribute("aria-pressed", String(selected));
    });
  };
  const selected = state.selectedWord === item;
  cell.classList.toggle("selected", selected);
  cell.setAttribute("aria-pressed", String(selected));
  cell.addEventListener("click", select);
  cell.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      select();
    }
  });
}

function renderGrid3Preview(preview) {
  preview.classList.add("grid3-preview");
  preview.classList.remove("topic-preview");
  preview.style.aspectRatio = state.previewAspect ? String(state.previewAspect) : "1.4";
  preview.style.setProperty("--grid3-background", state.gridBackground || "#f4f6f8");
  state.grid3Cells.filter((item) => item.rect).forEach((model) => {
    const cell = document.createElement("div");
    const rect = model.rect;
    const style = model.style || {};
    cell.className = "cell";
    cell.dataset.slot = model.slot;
    cell.style.left = `${rect.left * 100}%`;
    cell.style.top = `${rect.top * 100}%`;
    cell.style.width = `${rect.width * 100}%`;
    cell.style.height = `${rect.height * 100}%`;
    if (style.background) cell.style.backgroundColor = style.background;
    if (style.border) cell.style.borderColor = style.border;
    if (style.foreground) cell.style.color = style.foreground;

    const wordIndex = state.words.findIndex((item) => item.slot === model.slot);
    // A cell a pending move vacates renders as the blank it will become; the
    // cell that move is headed for shows the arriving button.
    const existing = existingAt(model.slot);
    if (existing) {
      renderExistingCell(cell, existing, model.slot);
    } else if (!model.safe_blank && !moveFrom(state.pageEdits, model.slot)) {
      cell.classList.add("existing", "locked");
      addCellState(cell, "Locked");
      if (model.label) addPreviewCellContent(cell, model.label, "", false);
      cell.title = "Existing or special Grid 3 cell — locked";
      cell.setAttribute("aria-label", `${model.label || "Special cell"}, existing and locked`);
    } else if (wordIndex >= 0) {
      const item = state.words[wordIndex];
      cell.classList.add("used");
      addPreviewCellContent(cell, item.label, "", item.symbol !== false);
      cell.draggable = true;
      cell.tabIndex = 0;
      cell.setAttribute("role", "button");
      selectableWord(cell, item);
      cell.setAttribute(
        "aria-label",
        `${item.label}, new, row ${model.y + 1}, column ${model.x + 1}. ` +
        "Drag or use arrow keys to move. This button retains the existing Grid 3 cell style."
      );
      cell.title = item.message
        ? `Speaks: “${item.message}” · retains ${style.key || "existing"} style`
        : `Retains ${style.key || "existing"} style`;
      cell.addEventListener("dragstart", (event) =>
        beginDrag(event, { kind: "word", index: wordIndex }));
      cell.addEventListener("dragend", () => { dragging = null; });
      cell.addEventListener("keydown", (event) => {
        moveByKey(event, model.slot, (target) => movePreviewItem(wordIndex, target));
      });
    } else {
      cell.setAttribute(
        "aria-label",
        `Empty space AAC Editor can update safely, row ${model.y + 1}, column ${model.x + 1}, ` +
        `${style.key || "existing"} style`
      );
    }
    if (model.safe_blank || moveFrom(state.pageEdits, model.slot)) {
      cell.addEventListener("dragover", (event) => {
        if (!canDrop(dragging, model.slot)) return;
        event.preventDefault();
        cell.classList.add("drop-target");
      });
      cell.addEventListener("dragleave", () => cell.classList.remove("drop-target"));
      cell.addEventListener("drop", (event) => {
        const payload = droppedPayload(event);
        if (!canDrop(payload, model.slot)) return;
        event.preventDefault();
        cell.classList.remove("drop-target");
        if (payload.kind === "word") movePreviewItem(payload.index, model.slot);
        else moveExistingButton(payload.slot, model.slot);
      });
    }
    preview.append(finishCell(cell));
  });
}

/* Where an arrow key sends the button in *slot*, or null when that would leave
   the grid. Left and right stop at the row's edge instead of wrapping onto the
   neighbouring row, which is what "move it right" means to somebody who can
   see the grid. */
function stepTarget(slot, key) {
  const step = {
    ArrowLeft: -1,
    ArrowRight: 1,
    ArrowUp: -state.grid.cols,
    ArrowDown: state.grid.cols,
  }[key];
  if (step === undefined) return undefined; // not an arrow key
  const target = slot + step;
  if (target < 0 || target >= state.grid.cols * state.grid.rows) return null;
  if (
    Math.abs(step) === 1
    && Math.floor(target / state.grid.cols) !== Math.floor(slot / state.grid.cols)
  ) {
    return null;
  }
  return target;
}

/* Why an arrow key did nothing. Moving by keyboard gives no drop target to look
   at, so a refusal in silence reads as a broken key. */
let stopNote = "";

function noteStop(target) {
  const occupant = target === null ? null
    : existingAt(target) || state.words.find((word) => word.slot === target);
  stopNote = target === null
    ? "That is the edge of the page."
    : occupant
      ? `“${occupant.label || "Another button"}” is in that space, so this can’t move there.`
      : "AAC Editor can’t put a button in that space.";
  $("chip-note").textContent = stopNote;
}

function clearStop() {
  if (stopNote && $("chip-note").textContent === stopNote) $("chip-note").textContent = "";
  stopNote = "";
}

/* One arrow key press on the button in *slot*; *move* does it, or returns false. */
function moveByKey(event, slot, move) {
  const target = stepTarget(slot, event.key);
  if (target === undefined) return;
  event.preventDefault();
  if (target === null || !move(target)) {
    noteStop(target);
    return;
  }
  clearStop();
  $("preview").querySelector(`[data-slot="${target}"]`)?.focus();
}

/* Which existing button a cell shows once the pending edit lands. A button on
   its way somewhere else is drawn in its destination, not in the cell it is
   leaving — the preview's whole job is to show the page as it will be. */
function existingAt(slot) {
  const arriving = moveInto(state.pageEdits, slot);
  if (arriving) {
    return state.existingButtons.find((button) => button.slot === arriving.slot) || null;
  }
  if (moveFrom(state.pageEdits, slot)) return null;
  return state.existingButtons.find((button) => button.slot === slot) || null;
}

/* Cells a new button may use, pending edits included: a cell a removal or a
   move frees counts as space, a cell a move is headed for does not. */
function openSlots() {
  const total = state.grid.cols * state.grid.rows;
  const free = state.availableSlots
    || Array.from({ length: total }, (_, slot) => slot).filter(
      (slot) => !state.existingButtons.some((button) => button.slot === slot),
    );
  return placeableSlots(state.pageEdits, state.existingButtons, free);
}

/* What is being dragged across the preview right now. `dataTransfer` cannot be
   read during `dragover` in most browsers, but each cell has to decide there
   whether it is a legal target, so the payload is also kept here. */
let dragging = null;

function beginDrag(event, payload) {
  dragging = payload;
  event.dataTransfer.setData(
    "text/plain",
    payload.kind === "word" ? `word:${payload.index}` : `button:${payload.slot}`,
  );
  event.dataTransfer.effectAllowed = "move";
}

/* Read the drop back off the event rather than trusting `dragging`, so a drag
   that started outside the preview can never be mistaken for one of ours. */
function droppedPayload(event) {
  const raw = event.dataTransfer.getData("text/plain") || "";
  const [kind, value] = raw.split(":");
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) return null;
  if (kind === "word") return { kind: "word", index: number };
  if (kind === "button") return { kind: "button", slot: number };
  return null;
}

function canDrop(payload, slot) {
  if (!payload) return false;
  if (payload.kind === "word") return openSlots().includes(slot);
  const target = existingAt(slot);
  return (
    slot !== payload.slot
    && (!target || (state.canEditExisting && target.editable))
    && !state.words.some((item) => item.slot === slot)
  );
}

function moveExistingButton(slot, target) {
  const next = planMove(
    state.pageEdits, state.existingButtons, slot, target,
    state.words.map((item) => item.slot),
  );
  if (next === state.pageEdits) return false;
  state.pageEdits = next;
  state.placementAdjusted = true;
  state.pendingEdit = null;
  renderWords();
  return true;
}

/* An existing button, in whichever of its states applies: locked (the only
   state before change and remove existed), eligible, marked for a change,
   marked for a move, or marked for removal. A locked one always says *why* —
   on hover and on focus — because "you can't touch this" without a reason is
   the kind of dead end this app exists to remove. */
function renderExistingCell(cell, existing, slot) {
  const change = changeFor(state.pageEdits, existing.slot);
  const removed = isRemoved(state.pageEdits, existing.slot);
  const move = moveFrom(state.pageEdits, existing.slot);
  const label = change ? change.label : existing.label || "Existing button";
  cell.classList.add("existing");
  addPreviewCellContent(cell, label, "", state.pageStyle !== "topic");
  const position =
    `row ${Math.floor(slot / state.grid.cols) + 1}, ` +
    `column ${(slot % state.grid.cols) + 1}`;
  const moveNote = move
    ? ` Moved here from ${cellName(move.slot, state.grid.cols)}.`
    : "";
  if (removed) {
    cell.classList.add("marked-removed");
    cell.title = `“${existing.label}” will be removed`;
    cell.setAttribute("aria-label", `${existing.label}, ${position}, marked for removal. Select to keep it.`);
  } else if (change) {
    cell.classList.add("marked-changed");
    if (move) cell.classList.add("marked-moved");
    cell.title = `“${existing.label}” becomes “${change.label}”`;
    cell.setAttribute(
      "aria-label",
      `${existing.label}, ${position}, will be changed to ${change.label}.${moveNote} ` +
      "Select to edit again, or use the arrow keys to move it."
    );
  } else if (existing.editable) {
    cell.classList.add("editable");
    if (move) cell.classList.add("marked-moved");
    cell.title = existing.message
      ? `Speaks: “${existing.message}” · select to change or remove · drag to move`
      : "Select to change or remove this button, or drag it to another cell";
    cell.setAttribute(
      "aria-label",
      `${label}, ${position}, existing.${moveNote} Select to change or remove it, ` +
      "or drag or use the arrow keys to move it."
    );
  } else {
    // Say so on the face of the cell, not only on hover and focus. Which
    // buttons can be touched is the first thing somebody needs from this
    // grid, and a pointing device is not how everyone arrives at it.
    cell.classList.add("locked");
    addCellState(cell, "Locked");
    cell.title = existing.locked_reason || "Existing TD Snap button — position preserved";
    cell.setAttribute(
      "aria-label",
      `${label}, ${position}, existing and locked. ${existing.locked_reason || ""}`.trim()
    );
    return;
  }
  if (!state.canEditExisting) {
    cell.classList.remove("editable");
    return;
  }
  cell.tabIndex = 0;
  cell.setAttribute("role", "button");
  cell.addEventListener("click", () => openExistingEditor(existing.slot));
  if (!removed) {
    cell.draggable = true;
    cell.addEventListener("dragstart", (event) =>
      beginDrag(event, { kind: "button", slot: existing.slot }));
  }
  cell.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openExistingEditor(existing.slot);
      return;
    }
    if (removed) return;
    moveByKey(event, slot, (target) => moveExistingButton(existing.slot, target));
  });
}

function renderPreview() {
  const preview = $("preview");
  const previewTitle = state.operation === "existing"
    ? titleOf(state.parentId)
    : $("title-input").value.trim();
  $("preview-page-title").textContent = previewTitle || "AAC page preview";
  $("current-page-label").textContent = previewTitle || "New page";
  $("preview-grid-size").textContent = `${state.grid.cols} × ${state.grid.rows} grid`;
  const lockNote = $("preview-lock-note");
  lockNote.hidden = state.operation !== "existing" || state.mode !== "file" ||
    state.fileFormat === "gridset";
  lockNote.textContent = "Existing buttons are locked in this copy.";
  if (!state.words.includes(state.selectedWord)) state.selectedWord = null;
  preview.style.setProperty("--cols", state.grid.cols);
  preview.style.setProperty("--rows", state.grid.rows);
  preview.classList.toggle("topic-preview", state.pageStyle === "topic");
  // "Locked" only tells somebody something when some buttons are not.
  preview.classList.toggle(
    "has-editable",
    state.canEditExisting && state.existingButtons.some((button) => button.editable),
  );
  preview.classList.remove("grid3-preview");
  preview.style.removeProperty("aspect-ratio");
  preview.innerHTML = "";
  if (state.provider === "grid3" && state.grid3Cells.length) {
    renderGrid3Preview(preview);
    return;
  }
  if (state.pageStyle !== "topic" && !state.words.length && !state.existingButtons.length) {
    const note = document.createElement("div");
    note.className = "cell empty-note";
    note.textContent = "Your words appear here in an original AAC-style layout. TD Snap may render symbols and spacing differently.";
    preview.append(note);
    return;
  }
  const total = state.grid.cols * state.grid.rows;
  for (let slot = 0; slot < total; slot += 1) {
    if (state.pageStyle === "topic" && slot % state.grid.cols === 0) {
      const fn = functionForSlot(slot);
      const marker = document.createElement("div");
      marker.className = "preview-row-marker";
      marker.style.setProperty("--fn-color", FUNCTIONS[fn].color);
      marker.innerHTML = PREVIEW_ICONS[fn];
      marker.setAttribute("aria-label", `${FUNCTIONS[fn].name} row`);
      preview.append(marker);
    }
    const cell = document.createElement("div");
    cell.className = "cell";
    cell.dataset.slot = slot;
    if (state.pageStyle === "topic") {
      const rowFn = functionForSlot(slot);
      cell.classList.add("topic-row");
      cell.style.setProperty("--row-color", FUNCTIONS[rowFn].color);
    }
    const existing = existingAt(slot);
    if (existing) renderExistingCell(cell, existing, slot);
    const index = state.words.findIndex((item) => item.slot === slot);
    if (index >= 0) {
      const item = state.words[index];
      cell.classList.add("used");
      addPreviewCellContent(
        cell,
        item.label,
        item.fn,
        state.pageStyle !== "topic" && item.symbol !== false
      );
      cell.draggable = true;
      cell.tabIndex = 0;
      cell.setAttribute("role", "button");
      selectableWord(cell, item);
      cell.setAttribute(
        "aria-label",
        `${item.label}, new, row ${Math.floor(slot / state.grid.cols) + 1}, ` +
        `column ${(slot % state.grid.cols) + 1}. Drag or use arrow keys to move.`
      );
      if (item.fn) {
        cell.classList.add("coded");
        cell.style.setProperty("--fn-color", FUNCTIONS[item.fn].color);
      }
      if (item.message) cell.title = `Speaks: “${item.message}”`;
      cell.addEventListener("dragstart", (event) => {
        beginDrag(event, { kind: "word", index });
        cell.classList.add("dragging");
      });
      cell.addEventListener("keydown", (event) => {
        moveByKey(event, slot, (target) => movePreviewItem(index, target));
      });
    }
    if (state.pageStyle === "topic" && !existing && index < 0) {
      cell.classList.add("empty-topic");
      cell.setAttribute("aria-label", `Empty cell ${slot + 1}`);
    }
    cell.addEventListener("dragend", () => {
      dragging = null;
      cell.classList.remove("dragging");
    });
    cell.addEventListener("dragover", (event) => {
      if (!canDrop(dragging, slot)) return;
      event.preventDefault();
      cell.classList.add("drop-target");
    });
    cell.addEventListener("dragleave", () => cell.classList.remove("drop-target"));
    cell.addEventListener("drop", (event) => {
      const payload = droppedPayload(event);
      if (!canDrop(payload, slot)) return;
      event.preventDefault();
      cell.classList.remove("drop-target");
      if (payload.kind === "word") movePreviewItem(payload.index, slot);
      else moveExistingButton(payload.slot, slot);
    });
    preview.append(finishCell(cell));
  }
}

function placementSlots() {
  if (state.provider === "grid3" && state.grid3Cells.length) {
    return state.grid3Cells
      .filter((cell) => cell.safe_blank)
      .sort((left, right) => left.y - right.y || left.x - right.x)
      .map((cell) => cell.slot);
  }
  return openSlots();
}

function renderPlacementOrder() {
  const wrap = $("placement-order-wrap");
  const list = $("placement-order");
  list.innerHTML = "";
  wrap.hidden = state.provider !== "grid3" || !state.words.length;
  if (wrap.hidden) return;
  const slots = placementSlots();
  [...state.words]
    .sort((left, right) => slots.indexOf(left.slot) - slots.indexOf(right.slot))
    .forEach((item) => {
      const index = state.words.indexOf(item);
      const position = slots.indexOf(item.slot);
      const row = document.createElement("li");
      const label = document.createElement("strong");
      label.textContent = item.label;
      row.append(label);
      [-1, 1].forEach((direction) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn btn-ghost";
        button.textContent = direction < 0 ? "Move earlier" : "Move later";
        button.dataset.index = index;
        button.dataset.direction = direction;
        button.disabled = position + direction < 0 || position + direction >= slots.length;
        button.setAttribute("aria-label", `${button.textContent}: ${item.label}`);
        button.addEventListener("click", () => {
          movePreviewItem(index, slots[position + direction]);
          $("placement-order").querySelector(
            `[data-index="${index}"][data-direction="${direction}"]`
          )?.focus();
        });
        row.append(button);
      });
      list.append(row);
    });
}

function movePreviewItem(index, targetSlot) {
  const item = state.words[index];
  if (!item || item.slot === targetSlot) return false;
  const swappable = state.words.some(
    (candidate, candidateIndex) => candidateIndex !== index && candidate.slot === targetSlot,
  );
  // Grid 3 keeps its own notion of which cells are safe to write to; TD Snap's
  // comes from the page layout plus whatever this edit is about to free.
  const usable = state.provider === "grid3" && state.grid3Cells.length
    ? placementSlots()
    : openSlots();
  if (!swappable && !usable.includes(targetSlot)) return false;
  const previousSlot = item.slot;
  const occupant = state.words.find((candidate, candidateIndex) =>
    candidateIndex !== index && candidate.slot === targetSlot
  );
  item.slot = targetSlot;
  if (occupant) occupant.slot = previousSlot;
  if (state.pageStyle === "topic" && state.autoTopicRows) {
    item.fn = functionForSlot(item.slot);
    if (occupant) occupant.fn = functionForSlot(occupant.slot);
  }
  state.placementAdjusted = true;
  state.pendingEdit = null;
  renderWords();
  return true;
}

$("choose-page-btn").addEventListener("click", () => {
  setOperation("existing");
  show("destination");
});
$("create-page-btn").addEventListener("click", () => startNewPage("items"));

export { openSlots, placementSlots, renderPlacementOrder, renderPreview };
