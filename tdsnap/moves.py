"""The order that lets buttons trade places without any of them being lost.

Shared by live TD Snap editing, which drags, and live Grid 3 editing, which
copies, pastes and deletes. In both, putting a button on top of another one
destroys the one underneath.
"""

from __future__ import annotations

from .errors import PagesetError


def move_order(moves, occupied, capacity):
    """Sequence the drags that realise *moves* without ever dropping onto a
    button.

    *moves* is ``[{slot, to, label}]``, *occupied* the slots holding a button
    when the moves are about to run (after removals), and *capacity* the number
    of cells on the page. Returns ``[(from_slot, to_slot, label)]`` in
    execution order — the label travels with the drag because it is what the
    drag verifies itself against, and a parked button is dragged twice under
    the same label.

    A straight move into an empty cell is one drag. Two buttons trading places
    have no empty cell between them, so one of them is parked in a spare cell
    first and collected afterwards: three moves, each of them the one kind the
    AAC app is known to perform. That needs a spare cell, and a page with none
    says so rather than attempting a drop nobody can predict.
    """
    pending = {move["slot"]: (move["to"], move["label"]) for move in moves}
    filled = set(occupied)
    steps = []
    while pending:
        ready = sorted(
            source for source, (target, _) in pending.items() if target not in filled
        )
        if ready:
            for source in ready:
                target, label = pending.pop(source)
                steps.append((source, target, label))
                filled.discard(source)
                filled.add(target)
            continue
        # Every remaining move wants a cell that is still occupied, so what is
        # left is one or more closed cycles (A→B→A, or longer). Park the first
        # button of one cycle in a spare cell, which frees the cell the rest of
        # that cycle is waiting on.
        waiting = {target for target, _ in pending.values()}
        spare = next(
            (
                slot for slot in range(capacity)
                if slot not in filled and slot not in waiting
            ),
            None,
        )
        if spare is None:
            raise PagesetError(
                "This page has no empty cell to move a button through, so its "
                "buttons can't trade places. Free one cell on the page, or move "
                "the buttons one at a time."
            )
        source = min(pending)
        target, label = pending.pop(source)
        steps.append((source, spare, label))
        filled.discard(source)
        filled.add(spare)
        pending[spare] = (target, label)
    return steps
