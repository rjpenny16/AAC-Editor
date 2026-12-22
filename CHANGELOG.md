# Changelog

All notable changes to AAC Editor are recorded here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Entries for 2.1.0 and earlier are summarized from the
[published releases](https://github.com/rjpenny16/AAC-Editor/releases); this
file starts tracking changes in detail from 2.2.0 onward.

## [Unreleased]

### Dependable edits, suggestions and saving (test build 2.4.0rc1)

Tested against simulated TD Snap and Grid 3, and as an installed app on
Windows. Live editing still needs the real-device check in
`docs/reliability/TEST-BUILD-CHECK-2.4.0.md` before 2.4.0.

**Suggestions**

- The suggestion engine runs in its own process. If it fails, the editor stays
  open and says so. Before, it could close the app and lose work.
- `launch.bat` and `launch.sh` install the same engine version as the installer.
  Some newer versions only run on processors with AVX-512, which most laptops
  do not have.
- A request that takes too long, or is replaced by a newer one, is stopped.
  It used to keep running and hold up the next one.

**Live edits**

- TD Snap: Undo is only pressed after a difference has been read. An unreadable
  page is reported, not undone.
- TD Snap: a correct label change is no longer undone because the button still
  reads out its old name for a moment.
- TD Snap: hidden buttons with repeated labels no longer block every edit on a
  page. Their spaces stay reserved.
- Grid 3 and `.gridset`: cells can trade places.
- Exported pages with no `SyncData` row, which are normal, can be edited.
- Grid 3: a cell that was only half written when an edit failed is taken back.
  It used to stay, with the message that nothing was changed.
- TD Snap: changing only what a button says counts as one step, so putting it
  back can no longer reach into earlier work.
- If the answer to a queued run is lost, the app says pages may have changed.

**Nothing planned is lost**

- Pages a stopped run did not apply stay queued with the reason, and can be
  changed.
- Changes planned on one page wait for it while another is open, and survive a
  failed read, an undo, or a board import.
- Changing a queued page no longer replaces newer changes planned for it, and
  going back from an undo no longer leaves new work unprotected.
- A resumed draft goes back to its own page, or to the new page it was for.
- An open edited copy is kept for a week. A download counts as saved only once
  the whole file has been sent.
- Closing the window during an edit no longer freezes the app, and closing with
  unsaved work asks first. So do Clear all and deleting a template.

**Clearer**

- The app says it is starting, and offers Try again if it cannot. It used to
  stay blank, for good if one file did not load.
- Save results show on every screen, a file that is not a page set is called
  that, and a move that cannot happen says why.
- The desktop file picker offers `.gridset` files.

### Reliability recovery (docs/reliability, roadmap phases A to E)

Not a release yet: the gate in `docs/reliability/07-RELEASE-READINESS-CHECKLIST.md`
also needs the real-hardware sessions, which have not been run.

- **Live edits say exactly what happened.** Every edit ends in one outcome
  (done, done with notes, not started, put back, partly changed, stopped
  part-way), carried by the server and shown with what to do next and a
  reference. A batch stops at any page that is not cleanly done or cleanly
  refused. See `docs/WHAT_RESULTS_MEAN.md`.
- **Rollback can no longer reach into earlier work.** TD Snap and Grid 3
  rollbacks press Undo at most as many times as the edit wrote, wait for the
  app to repaint before trusting what they read, and stop at the first
  unreadable state. Grid 3 no longer saves inside the rollback, and a copy of
  the grid set is taken before every live Grid 3 edit.
- **Edits refuse to start on top of other work**: TD Snap already in edit
  mode, a dialog open, the app not in front, an elevated TD Snap, or its page
  set unreadable.
- **Saving never overwrites the original file**, and the saved copy is checked
  before "saved" is shown. Unsaved edited copies survive quitting and are
  offered at the next start. Quit is refused while a live edit runs.
- **One copy of the app at a time**; a second launch (including `launch.bat`
  while the installed app is open) brings the first forward instead of closing
  it.
- **Suggestions use the built-in model by default**; Ollama only when chosen.
  `launch.bat` installs the AI extra when it can and says plainly when it
  cannot. When suggestions are not ready, a request to paste into a chat
  assistant is offered.
- **A local activity log** (codes and timings only, never words) and an
  optional diagnostic mode make an intermittent fault traceable from one
  support report. An edit interrupted by a crash is reported at the next start.
- Fixed: the red CI (badge accessible name), `#`/`%` in folder names, a
  crafted grid set exhausting memory, AI status hashing gigabytes on every
  check, a restarted app being reported as TD Snap missing, automation calls
  with no deadline.

### Fixed - leftover downloads and startup probes

- **A killed model download no longer leaves gigabytes behind.** Starting a
  download now removes `.part` files from an earlier one that was force-quit.
- **Startup probes of a busy port are bounded.** The "is AAC Editor already
  running?" and "bring its window forward" checks share one capped, loopback-only
  JSON reader, so another program on the port cannot stall or crash startup.

### Fixed - failed rollbacks and repeated corrupt settings files

- **Grid 3 is handed back to the viewer even when a rollback fails.** If the
  rollback after a bad save itself failed, the editor stayed in edit mode.
  Leaving edit mode now always runs.
- **Two corrupt settings files in the same second no longer overwrite each
  other.** The earlier quarantined copy is kept.

### Fixed - model download failures are plain and durable

- **A failed model download now says what to do next.** A dropped connection,
  a server error, or a full disk shows one plain sentence instead of a raw
  system message that could include a local file path. The raw text is kept
  in the download state's `detail` for the support report.
- **The downloaded model is flushed to disk before it replaces the old one,**
  like every other file this app writes, so a power loss cannot leave a
  zero-length model under its final name.

### Added - AAC Editor says so when TD Snap goes away

- **A closed or unresponsive TD Snap is no longer silent.** While you build on
  a page open in TD Snap, AAC Editor checks which page is showing. If TD Snap
  is closed, or stops answering for a few seconds in a row, a banner over the
  page now says AAC Editor can't see TD Snap, that your planned buttons are
  still there, and that nothing was changed. **Check again** looks straight
  away; the banner closes by itself once TD Snap answers.
- **Fewer checks while it is gone.** Instead of asking every 1.5 seconds
  forever, the checks slow down to once every 15 seconds until TD Snap is back.

### Changed - Roadmap

- ROADMAP.md gains Track E (Phases 16 to 20): reliability, ease of use, a
  design system and visual refresh, startup robustness, and a polish release.

### Fixed - Deeply nested JSON no longer crashes the app

- **A hostile or damaged JSON file now reads as "invalid", not as a crash.** A
  file of a few hundred thousand `[` characters fits under every size cap but
  overflows the JSON parser's recursion limit, which raises `RecursionError`
  rather than `ValueError`. That slipped past the handlers for the saved
  settings file (so the app failed on every start instead of quarantining it),
  Open Board files, session metadata, the import stash, the format inspector,
  and local-AI replies. Each now treats it like any other malformed JSON.

### Changed - CI jobs can no longer hang for hours

- Every workflow job has a `timeout-minutes` limit, and a newer push to a pull
  request cancels that PR's superseded test run.

### Fixed - Session lookups no longer crash when a session closes mid-request

- **No more 500 when a session is closed while a request is using it.** Handlers
  now take the session record from a single lookup instead of checking the
  session and then indexing it a second time, so a request racing with session
  eviction or expiry gets the usual "expired session" answer instead of a
  `KeyError`.
- **A damaged `meta.json` reads as "no session".** A session folder whose
  metadata has the wrong shape (non-text filename, non-list warnings, negative
  edit count) is no longer rehydrated into a record that fails later.

### Fixed - Saves survive a crash, and a blocked Grid 3 edit fails cleanly

- **Durable saves.** Settings, the draft, session state, saved page sets and
  exports now share one write helper that flushes the file to disk before
  renaming it into place, so a power loss can no longer leave an empty file
  under the real name.
- **A blocked or failed `.gridset` edit changes nothing and says why.** If
  another program (antivirus, Grid 3) holds the file, or the disk is full, the
  editor now answers with a plain message and removes its scratch copy instead
  of failing with a server error and leaving the edit count out of step.

### Added - Grid 3 grid-set files, and the groundwork for PRC-Saltillo

- **Edit a Grid 3 `.gridset` file without Grid 3.** Choose the exported-file
  option and pick a `.gridset`. Add words to empty cells on any grid; change,
  move, or remove speaking cells; create a linked grid with its Back cell. Each
  edit writes a new package, reads it back, and keeps it only if the reviewed
  cells match and nothing else changed. The edited copy saves as
  `*.edited.gridset`; the chosen file is never written.
- **Open Board for Grid 3.** A grid set exports to `.obz`, and a whole `.obz`
  imports as new linked grids, in the browser and with `tdsnap export-obz` /
  `tdsnap import-obz`.
- **`tdsnap inspect-format`** describes how any AAC file is built (container,
  generalised entry names, database tables and columns, XML element names,
  encryption evidence) without printing any vocabulary. It is the first step to
  supporting Chat Editor and Empower; see `docs/formats/`.
- Opening a Chat Editor `.ce`, an Empower file, a `.gridsetx`, or an `.obz` as a
  page set now says exactly why it cannot be opened instead of "not a page set".

A security and privacy review of the whole app, with fixes and tests. The full
record is in [docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md), and the plain-language
statement for users is [PRIVACY.md](PRIVACY.md).

### Changed - what the app keeps on disk

- **Keeping an unfinished page is now a choice, and it is off until you turn it on.**
  Before, the buttons you were planning were saved to `settings.json` every two
  seconds without asking. The option is **Keep an unfinished page** under **What
  AAC Editor saves**. The server refuses to store a draft unless it is on, and turning
  it off deletes the stored one. A draft an older version already saved is offered
  once to resume or discard, then deleted unless the option is on.
- **The Wikipedia lookup starts off every time the app opens.** The tick is no longer
  remembered, because it is the one setting that sends anything off the computer.
- **Clear all saved data now also removes leftover working copies** of page sets that a
  crash or forced close left in the temporary folder, and says what it removed and what
  it kept. A page set open at that moment is kept until it is closed.
- **What AAC Editor saves** now lists everything on disk with the real folder names
  (settings, working copies, the suggestion model) and everything that can leave the
  computer, naming `huggingface.co` and `en.wikipedia.org`. Wording that overclaimed
  ("nothing is saved on this computer anymore") is corrected.
- Checking whether the suggestion model is installed no longer creates the app's data
  folder. Before, opening the suggestions panel on a fresh install made an empty
  `tdsnap-editor/models` folder appear while the app said nothing was saved. The folder
  now appears only when a download starts.
- Working copies of an exported file are removed whenever the app exits in an orderly
  way: an unhandled error, being told to stop, or its terminal being closed, not only
  Ctrl+C or closing the window. Before, stopping the process with `kill` or closing the
  terminal left the copy behind. Only a forced kill still can.

### Security

- Requests to a local Ollama, the "already running" check, and the window-raise request
  now never use a proxy and never follow a redirect. Before, a configured `HTTP_PROXY`
  could carry the page title and button labels sent to Ollama off the computer.
- A crafted session id can no longer make the app delete the folder above its
  temporary session folder.
- The working-copy folder is private to the user (`0700`, one per account, checked for
  ownership and symlinks) on macOS and Linux.
- TD Snap's own page set is now opened read-only in every code path. One path used to
  open it for writing, although it only read.
- Everything under `/api/tdsnap/` and `/api/grid3/`, and every request that changes
  anything, now needs the per-run token, which is compared in constant time. This stops
  a web page from moving TD Snap to another page with a forged request, and closes the
  last two header-only endpoints.
- API responses are `no-store`, so a browser does not cache vocabulary, drafts, or
  templates. Added `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`,
  `X-Permitted-Cross-Domain-Policies`, and a `Permissions-Policy`.
- Table names from a file's own schema are now quoted wherever they are used in SQL.
- Every working copy of a page set sets SQLite's `trusted_schema=OFF` and
  `cell_size_check=ON`, as defense in depth for files from other people.
- The desktop window states `private_mode` and keeping outside links out of the window
  explicitly, rather than relying on pywebview's defaults.
- The Wikipedia reference link is only followed if it points at an English Wikipedia
  article.
- The launch scripts' request to a running copy no longer uses a proxy.

### Added

- `PRIVACY.md`, a plain-language account of what the app keeps, what it can send, how to
  check it yourself, and how to remove everything.
- `docs/SECURITY_AUDIT.md`, the technical review: threat model, findings, evidence, what
  was left alone and why, and the limits of the review.
- `tests/test_privacy_contract.py`, which turns the privacy and security promises into
  checks: real-socket proxy and redirect tests, the list of modules that may reach the
  network, a scan of every web address in the source, a check that every state-changing
  route needs the token, permission and traversal tests, and checks that the documents
  match the code. Browser tests prove the page contacts nothing but the app that served it.

### Fixed

- Removed the maintainer's local Windows paths from `design-qa.md`.
- Updated three development-tooling dependencies of `stylelint` that `npm audit` flagged.
  None of them ship in the app.

## [2.3.0] - 2026-10-02

The first release since 2.1.0. All changes below, including the unpublished
2.2.0 work, ship in this release.

### Changed — local suggestions and the Build workspace

- **Qwen3 4B Instruct 2507** is the recommended built-in suggestion model on
  computers with at least 12 GB-class measured memory. The small Qwen2.5 1.5B
  model remains available, alongside Qwen2.5 7B on 16 GB-class computers.
  Model downloads remain pinned by exact URL, size, and SHA-256.
- Local AI uses at most six CPU threads for prompt processing and generation.
- Suggestions receive separate standing instructions for words and phrases,
  with structured request data and phrase-function constraints.
- An exact English Wikipedia article or pasted reference text can ground
  suggestions. Article lookup reads relevant sections, lists, and tables;
  source-based word suggestions must appear in the selected reference text.
  Online lookup remains optional and off by default; pasted text stays local.
- The refreshed Build workspace puts the page beside vocabulary entry, with
  clearer selection, locked-button states, capacity feedback, and review actions.
- Added AI quality notes and recorded model comparisons documenting the
  tested models, prompts, thread settings, and limits of source-based suggestions.

### Fixed — final release checks

- Topic-page preview borders retain their communicative-function colors,
  including when a new button is selected.
- Following a page change in TD Snap refreshes the Build workspace's page
  title after the new target is selected.
- Browser checks now match the refreshed page titles and capacity wording,
  while retaining the preview instructions for screen readers.

### Added — Open Board Format (ROADMAP Phase 9)

- **Open Board files** on the Build screen reads `.obf` and `.obz`, the AAC
  interchange format CoughDrop and several other tools write. One board's speaking
  buttons join the word list for the open page on any connection (TD Snap, Grid 3,
  or an exported file), in the board's own cells when the page is big enough, and
  go through the ordinary review.
- **A whole board set becomes linked pages** in an exported file: one new page per
  board, buttons in their board's row and column (reading order when a board is
  bigger than the page set's grid), links between boards kept as page links, and
  the first board linked from the chosen page. The review names every page, every
  rename, and everything left out; the confirm re-plans from the file it reviewed
  and refuses if the page set changed since. Written in one transaction by
  `builder.add_linked_pages` and checked by `validate.validate_imported_pages`:
  every page's chain, every button's cell, every link's target, and the parent's
  link to the first page.
- **Export to `.obz`** from an exported file (including edits made in AAC Editor)
  or from the page set TD Snap has open, read only. Labels, spoken messages,
  layout, and links to the page set's own pages; **no symbols**, because TD Snap's
  symbols are licensed content, and the dialog, the file's manifest, and the README
  all say so. The dialog shows what an export includes, and what it leaves out, by
  name, before saving.
- `tdsnap export-obz` and `tdsnap import-obz` on the command line.
- Everything that cannot come across in either direction is named with its board,
  label, and reason: pictures, actions (`:clear`, spelling, TD Snap commands), web
  links, links outside the file, non-function border colours, hidden and
  picture-only buttons, over-long labels and messages, and repeated labels.
- Reading is bounded (entries, bytes per board, total bytes, grid size, board
  count) and never extracts to disk.
- `tdsnap/obf.py` carries a 94% coverage floor. Round-trip property tests
  generate board sets from a seeded source and check `.obz` bytes → board set,
  import → export, and export → import into a fresh page set → export, each
  losing no label, message, position, or link.

### Changed — one question, then three steps

- **A first-run welcome (ROADMAP Phase 7).** The app opens on what it does, in three
  steps, and one question: how familiar are you with editing AAC pages? *New to this*
  turns on a short tips card on the Build screen and opens connection help; *I build page
  sets often* drops the explanatory hints, opens AI suggestions, and shows keyboard
  shortcuts; *Skip* is the middle setting. All of it lives in one `applyProfile()` in
  `onboarding.js`. The answer is a preference in the existing local settings file
  (`experience`, plus `tips_seen`), listed in *What AAC Editor saves* and cleared with it.
  **Help** in the header reopens the question or brings the tips back. No level hides a
  control, skips review, or changes what is written; a link naming an app skips the
  question.
- **The page is on the Build screen.** The grid used to appear only on a separate
  placement screen, reached two ways with two different Back buttons. It now sits next to
  the word box: words appear in their spaces as they are added, and existing buttons are
  changed, moved, or removed by selecting or dragging them right there. The "Change, move,
  or remove existing buttons" link, the placement screen, and "Change positions" on review
  are gone; **Back to the page** on review returns to the grid.
- **Layout and tools are on the same screen.** *Page layout* (standard buttons or
  topic-page rows) is a switch above the word box instead of its own screen, *Import a word
  list* and *Templates* are buttons instead of a "More options" drawer, and AI suggestions
  fold to one line showing whether they are ready.
- The progress bar names the four stages people move through: **Connect, Build, Check,
  Done** ("Setup" was never in it). The Build screen's button is **Check changes**.


### Fixed — reliability

- **TD Snap and Grid 3 are driven from one thread that owns its UI Automation setup.**
  `uiautomation` is COM underneath and must be initialized on each thread that uses it; the
  web server answered every request on a fresh, short-lived thread and never did, so an
  automation call could fail intermittently depending on which thread created the shared
  COM object. Every TD Snap and Grid 3 call now runs on one long-lived, initialized thread.
- **The background page-follow poll no longer holds up what the user asked for.** It ran
  every 750 ms and held the automation lock each time, so a page read or an edit could wait
  behind it until the browser's ten-second deadline fired. The server now answers the poll
  with "busy" instead of queueing it, the browser skips a poll while any user request is in
  flight, and it polls every 1.5 s. Reading a whole page gets a minute rather than ten
  seconds; the quick "is it running?" checks keep the short deadline.
- A page read that fails while TD Snap is between pages is tried twice more before it is
  reported, and Continue on the page picker waits for the page being loaded.
- Unexpected server errors come back as a readable message rather than an HTML error page
  the browser could only call "Unexpected response from the app (500)".
- A quick quit and relaunch no longer moves the app to a random port.
- **Exported files:** a reload picks the same edited copy back up; an edited copy that has
  not been saved counts as unsaved work, so leaving, Change file, and start over all ask
  first; and the fifth file opened in one run is no longer refused with "Too many page sets
  are open" — sessions with nothing left to save are closed to make room.
- Switching to topic-page rows no longer moves a new page's link back onto a page already
  found to be full, which made the edit fail at Confirm.

### Changed — fewer steps

- The "What would you like to do?" screen is gone. TD Snap and Grid 3 connect straight to
  the word list, an exported file opens on its page picker (starting on the page set's own
  home page), and "Create a new page" is a link on whichever of those you are on. Back from
  naming a new page returns there.
- The first screen's buttons say what they do — Connect to TD Snap, Connect to Grid 3,
  Choose a file — and the app cards describe what each can do today.
- An exported file's edited copy can be saved from the header at any time, and the result
  screen says to save it rather than that TD Snap was updated.
- A full suggested page for a new page's link hands the suggestion to the next page with
  room in an exported file, instead of stopping at "That page is full".
- Passing checks collapse into one line; the review grid only marks buttons "locked" when
  some on the page are not; topic-page rows have one Add per row and no second row picker;
  the draft and error banners no longer float over Review and Confirm; and moving a live
  page while words are planned says where they will now go.

### Added

- **Grid 3 parity (Phase 10).** The grid open in Grid 3 can now be edited the way a TD Snap
  page can: change, move, and remove existing speaking cells, undo the last change, and
  create a new grid linked from the open one — the Grid 3 analogue of a topic page. Every
  operation goes through Grid 3's own Edit Mode, then the saved grid-set file is read back
  and compared with what was reviewed; a mismatch is undone and re-saved, and the message
  names the cell that differed. Cells that jump, run a command, or span more than one
  square stay locked and say why.

- **A definite answer on `.gridsetx` / WordPower: unsupported, by design.** Every entry
  inside a `.gridsetx` is encrypted by Grid 3, so the grid cannot be read before an edit
  or verified afterwards, and the project will not circumvent a licence protection. The
  README and the error message both say so.

### Fixed

- **Grid 3 editing did not work at all on Grid 3 3.0.93.** The cell locator walked nine
  levels of the accessibility tree and clustered screen rectangles; Grid 3's viewer keeps its
  cells eighteen levels down, and its Edit Mode is a second window that replaces the
  viewer. Connecting failed at "did not expose a verifiable accessible cell grid" before
  any edit. Cells are now found by the ids Grid 3 gives them — `Cell (x,y)` in the viewer,
  `Cell_x_y` in Edit Mode — and looked up afresh before every selection, since Paste,
  Delete, and a new Write command each rebuild the cell's control.
- Home-tab ribbon buttons are looked for only after selecting the Home tab; Grid 3 keeps
  whichever tab was last open, and Change Label is absent while Layout or Style shows.
- `Ctrl+W` already opens the label editor; pressing Change Label again closed it, so the
  label was typed into nothing. The switch is now only pressed when it is off, and typing
  waits for the editor to hold focus.
- The picture browser Grid 3 opens for Find Picture is its own window; it was searched for
  inside the editor window, never found, and left open, so the save that followed went into
  the dialog. It is now driven and closed as a window.
- Nothing is typed into Grid 3 unless Grid 3 owns the keyboard. A window taking the
  foreground mid-edit used to receive the label, the Enter, and every Ctrl+Z of the rollback.
- Renaming a cell whose spoken text differs from its label keeps that text; "Same as cell
  label" is never switched on programmatically, because doing so copies the spoken text
  onto the label.
- Measured against Super Core 50 as well as Fireworks: Grid 3 draws a workspace such as the
  chat bar as something other than a cell control, so only cells AAC Editor could act on —
  blanks and plain speaking cells — must be exposed; a locked cell may be absent. Write cells
  are created through the Create Cell dialog rather than a keyboard shortcut, undo goes
  through the ribbon's own Undo button, Finish Editing is the fallback when F11 is ignored,
  and a minimised Grid 3 is restored before anything is typed.

### Changed

- **Grid 3 says what it can and cannot do before you commit to it, and every
  gate names itself.** Grid 3 sits on the first screen beside TD Snap, which
  does considerably more, and the narrower one only said so by failing part way
  through. Choosing it now lists what it does and what it does not (the lists
  themselves are Phase 10's, above: speaking cells and linked grids yes; cells
  that jump, run commands or hold content, protected `.gridsetx` grid sets
  including WordPower, and merged cells no). One decision decides that and the state text, in
  `grid3.explain`, checked in the order the connect flow actually checks things
  so a machine with no Grid 3 installed is never told about elevation instead.

- **The administrator prompt explains itself.** Live Grid 3 editing asks for
  approval on every connection, and a clinician who is not a local
  administrator previously got "Administrator restart was cancelled." and
  nothing else. It now says what the requirement is a property of (this build
  being unsigned, not them or their computer), that it recurs on every connect
  rather than once, that somebody with administrator rights has to approve it,
  and that TD Snap editing and exported files need none of it.

### Added

- **A certificate is now a build flag rather than a hand edit.** `uiAccess` was
  pinned off in four places, so the day a signature became available meant
  editing the manifest, the verifier, a test, and CONTRIBUTING, each of which
  throws by design. `packaging/build.ps1` picks the manifest from the signing
  mode instead: an ordinary build embeds `aac-editor.manifest` as before, and
  `-Sign` embeds the new `aac-editor-uiaccess.manifest`. Live Grid 3 editing
  then reaches Grid 3 without elevating, which is what removes the
  administrator prompt.

  The guard is stronger than the one it replaces, not weaker.
  `verify_manifest.ps1` refuses any binary that requests `uiAccess` without a
  valid Authenticode signature, whatever it was told to expect, so an unsigned
  build cannot ship a manifest Windows would refuse to start; signing therefore
  runs before verification. The spec chooses from an allow-list rather than a
  path, because the manifest decides what the process may do and an
  environment variable naming any file would be a way to hand the app
  privileges from outside the build.

### Changed

- **Suggestions are set up in one step, and nothing they produce reaches a page unasked.** The
  feature existed and almost nobody could start it. It sat inside **More options** → *Help me think
  of words*, checked whether it was ready only once somebody opened it, and then showed a download
  card and a set of Ollama terminal instructions side by side with no indication which of the two
  was for them. Clicking **Suggest words** then dropped every answer straight onto the page as
  planned buttons, to be deleted one at a time if they were wrong.

  It is now a panel in the page with its state on its face — **Ready**, **Setup needed**,
  **Setting up…** — and the state is checked when the app opens rather than when somebody finds the
  panel. Each state shows exactly one next step:

  - **Setup needed** is one button, **Set up suggestions**, with the size of the one-time download
    and the fact that it works offline afterwards said in plain language. The Ollama route is a
    single link beside it, *I already use Ollama*, for the people it is actually for.
  - **Setting up…** shows the download with a percentage and says you can keep adding words while it
    runs. It picks the progress back up after a reload instead of looking abandoned, and a failed
    download says what went wrong and leaves the button that retries it.
  - **Ready** names the model the suggestions will actually come from.
  - A build with no suggestion engine of its own says so, and offers the Ollama steps — the only
    route it has — from a control rather than from a disclosure labelled as an advanced option.

  Suggestions themselves now arrive in a tray, as candidates. Each one is kept with a click or
  discarded with an ×; **Keep all** is the one-click equivalent of what the panel used to do on its
  own, and keeping a round is undoable in one step. A discarded suggestion still rides on the next
  request as "not this". Nothing is added to the page until somebody says so, which is where a bad
  suggestion now stops.

- **Which engine runs, and what the panel says about it, are now the same decision.** The endpoint
  picked an engine and the browser described the situation separately, so the panel could read
  "Ollama is connected, but no model is installed" while the request it would send ran the built-in
  model instead. Both now ask `tdsnap/web/engines.py`, which returns one state, one sentence, and
  one next step.

- **The Ollama model is picked from the ones that are installed** instead of typed from memory into
  a box that defaulted to `llama3.2` whether or not that model was there.

### Added

- **Where suggestions come from is a setting.** *Whichever is ready*, the built-in model, or your own
  Ollama server. A choice that cannot run is stood in for rather than refused — somebody who chose
  Ollama and forgot to start it gets working suggestions plus a sentence saying which model wrote
  them — and the choice is remembered between launches.

### Fixed

- **Suggestions that were never usable no longer arrive as buttons.** A small model told to return
  bare labels still answers with `1. Harry Potter`, `**Hermione**`, `Ron Weasley - his best friend`,
  the page title echoed straight back, and the same name twice. Every one of those used to become a
  planned button for somebody to notice and delete. Numbering, bullets, quotation marks, markdown and
  trailing explanations are now stripped; the page title restated, an item that is really a sentence,
  a repeat of another suggestion, anything already on the page, and anything the user rejected are
  dropped. Both engines and the endpoint enforce it, so the guarantee holds whichever one ran and for
  a merged answer as well as a single round.

- **Asking for ten suggestions produces about ten.** Because cleaning drops items, the request to the
  model now asks for half again as many, and an answer that comes back with fewer than half of what
  was asked for — the case that used to read as *Added 1* — is asked once more, told what it already
  produced. A round that still comes back short says so, rather than handing back four and leaving
  the number unexplained.

- **A long request no longer fails as "the model returned nothing".** The token budget was flat, so
  forty phrases were cut off mid-JSON and the truncated reply failed to parse. It now scales with
  what was asked for, and the built-in model's context window was doubled, which a grounded prompt
  plus a long answer had been overrunning. A reply wrapped in prose or a markdown fence — which small
  models produce often enough to matter — is now read rather than rejected.

- **A button that speaks a phrase no longer fails the edit that created it.** TD Snap publishes a
  button's spoken message as its accessibility name whenever one is set. Four places still looked a
  button up by the label a review named it with, and so looked straight past exactly the buttons this
  app is most often asked to edit — silently, as a "not found" indistinguishable from "that button is
  gone":

  - **Adding a word that speaks a phrase was rolled back.** After leaving edit mode the page is
    re-read by name, and the page set on disk has not caught up with an edit made seconds earlier, so
    the new name could not be resolved back to its label. Every such addition was reported missing
    and the reviewed edit was undone under the user. This was the single largest source of failed
    live edits. The re-read now accepts the spoken name the edit itself just wrote — and nothing
    else, so a cell holding something unrelated still fails.
  - **Removing such a button left TD Snap's confirmation dialog open.** "Is the button still there?"
    was asked by label, the answer was always "no", and the prompt went unanswered — so the delete
    never happened, the wait for it to disappear passed immediately, and the next step clicked into a
    dialog that was still on screen. Removal now matches the message it was told the button holds.
  - **A move left the moved button unverified**, because a move sets no message and the one the
    button kept carrying was not recorded anywhere the check could see it.
  - **Editing a page reached through a link that speaks** failed with "that button is not visible on
    the current grid", because route steps come from the page set by label while the grid shows the
    message.

- **A locked button now says so on its face.** In the change/move/remove grid, a button AAC Editor
  must not touch differed from one it may touch by border style alone — solid against dashed — with
  the reason available only on hover and focus. Which buttons can be acted on is the first thing
  anyone needs from that grid, and a pointing device is not how everyone arrives at it, so a locked
  cell now carries a muted **locked** badge alongside the reason it already gave.

- **"Change, move, or remove existing buttons" explains itself instead of disappearing.** When a page
  set could not be read, or every button on the page opens a page or runs an action, the way in was
  simply hidden — so a page AAC Editor cannot edit looked exactly like a build where the feature does
  not exist. It now says which of the two it is, and that adding new buttons still works.

- **A failed removal names the button the review named.** It quoted the live accessibility name,
  which for a button that speaks a phrase is that phrase — so the error named something the user
  never typed as a label. Resolving it cannot cost the error itself: a page repainting mid-failure
  still reports that the removal did not happen.

- **A failed edit reads as two sentences again.** The message a user sees most when an edit fails is
  built by appending "The original page was restored." to whatever failed, and the failures that name
  a button end on the button's own label — so it read "…in their reviewed cells: juice The original
  page was restored.", which looks like something was cut off.

- **Step headings are no longer ringed.** Each one is given focus as its step opens, so a screen
  reader announces where the wizard went. Nothing can Tab to one, so the outline was already
  suppressed — but the halo was not, which painted a stray blue box around the title of every screen,
  starting with the first thing a new user sees.

- **The app no longer requests a favicon it does not serve**, which put a 404 in the browser console
  on every launch and left the tab blank. It uses the logo it already ships.

- **A second TD Snap user on the same computer no longer locks editing on both.** One user per client
  is ordinary for an SLP with a caseload, and for a family with two AAC users. Page titles do not tell
  two page sets apart — every page set built from the same TD Snap template carries the same ones — so
  the app could not identify either, which locked every button out of changing, moving, and removing
  ("couldn't read this page set's saved button content"), left every spoken name unresolved in the
  preview, and made grid geometry fall back to guesswork. The names TD Snap is publishing on the page
  right now settle it, and they are now passed to every lookup that needs them instead of being
  dropped. A page set written by an older TD Snap build, without a `Button.Message` column, is still
  matched rather than silently ruled out.

### Added

- **Suggestions you can steer, one at a time.** The AI panel was one shot, N items, take it or
  leave it. Opening a suggested button now offers **Suggest a different one** and **More like this**:
  the first swaps that word for another in the same cell and the same topic-page row, the second asks
  for more of whatever kind that one is. Removing a suggestion is remembered and sent back as a
  negative constraint, so *"no, not that"* is answered once rather than every round.

  Only suggestions are steerable. A word somebody typed is theirs; deleting it says nothing about
  what a model should propose, so it is never recorded as a rejection, and renaming a suggestion
  makes it theirs too. A swap is undoable through the same **Undo remove** the chip box already had.

- **Suggestions match how your page set already writes.** A sample of the page set's real button
  labels — with their real capitalization, unlike the duplicate index, which casefolds — goes with
  the request as style context, so suggestions read like the rest of the vocabulary instead of like a
  model. The page being edited leads the sample. Turn it off with **Match the wording style of this
  page set**.

  This goes to the model running on this computer and no further. The one outbound request AAC Editor
  can make still carries the page title and nothing else, and a test pins that style samples, rejected
  suggestions, and existing labels never reach it.

- **The reference article is named, and can be refused.** Wikipedia grounding used to take the first
  search result silently, which is the part of it a user could not argue with: "Mercury" the planet
  and "Mercury" the element look identical in a page title. The article used is now shown under the
  suggestions with a link, along with the runners-up; choosing another one, or **Don't use an article
  at all**, applies to the next round rather than silently discarding suggestions that may already
  have been edited. A candidate with no usable text is passed over instead of grounding nothing.

- **More than one built-in model, chosen by measurement.** `localai` is now a registry of pinned
  models rather than a single hard-coded one. Each entry carries its own publisher, immutable commit,
  byte size and SHA-256; each downloads to its own file, so fetching a second never disturbs one that
  already worked; and each verifies independently. Anything larger than the default is gated on the
  memory this computer is *measured* to have, and a machine whose memory cannot be read is offered the
  small model and nothing bigger. Setup recommends Qwen3 when measured memory
  supports it, and uses the small model on lower-memory computers.

  An entry missing any part of its pin is not offered at all, so nothing unverifiable can be
  downloaded. `scripts/verify_model_pins.py` confirms each pin against the publisher's own metadata
  without downloading the model, and prints the values for an entry that still needs one.

- **An AI eval set with a recorded pass rate.** `tests/fixtures/ai_eval_set.json` is 20 fixed category
  prompts and the rules the prompt already states: a characters page must not come back holding
  "wand", a word button is one to three words, a phrase carries the function its own text supports —
  and something recognisably *of* the category has to come back, so confident nonsense fails rather
  than passing for avoiding the forbidden words.

  The scoring is pure and runs offline on every CI build, because a check that accepts everything
  passes every release and means nothing. The same rules run against the real model on the opt-in
  integration job, and the pass rate is written to the job summary and kept as a build artifact, so a
  prompt edit has a number attached to it instead of a feeling.

  That number **records rather than gates**. CI runs Qwen2.5 0.5B — the cheapest model that exercises
  the real code path, a third the size of the one that ships — and at that size it mostly echoes the
  page title back, scoring around 15%. It is a trend to compare release to release, not a verdict on
  what a user gets, and failing a build on it would mean red on a known baseline. What still gates on
  every build: the offline rule tests, and the smoke test, which fails outright if generation or
  parsing breaks. `TDSNAP_AI_EVAL_FLOOR` gates deliberately where that is wanted.

- **Import a word list.** **More options → Import a word list** takes a paste or a CSV/TSV file. It
  detects the delimiter, works out whether the first row is a header, and guesses which column holds
  the label, the spoken message, the communicative function, and the symbol search words — every guess
  correctable from a dropdown, with a live preview of the rows as the mapping reads them.

  Nothing is added until what will not fit has been named: words already on the page, words repeated
  within the list, words the page has no room for, and rows that cannot become a button at all. A row
  that cannot is identified by its row number *and* by whatever it does hold — *"Row 3, "orphan
  message" — no label"* — so it can be found in the original file. A comma inside a phrase stays inside
  the phrase.

- **Reusable topic templates.** A topic page built once can now be used for the next client.
  **More options → Templates** saves the current buttons — labels, spoken messages, topic-page rows,
  symbol search words, and the page style they were composed for — under a name, kept on that computer
  only.

  A template carries vocabulary and nothing tied to one page set: no page ids, no fingerprints, no
  client's name. Applying one fills the same word list typing fills, so it goes through the same
  capacity check, the same review, and the same confirm step as anything typed by hand — a template can
  never write to a page set on its own. It adds to what is already there rather than replacing it, and
  names anything that would not fit. The cells it was saved with are a preference, not a promise: a
  template built on an 8×5 grid keeps its words on a 4×3 page and takes whatever cells are free.

  The draft autosave, which runs every few seconds, cannot wipe a saved template — an absent
  `templates` key means "leave them alone", and only an explicit empty list clears them. The Settings
  disclosure now names saved templates, because **Clear all saved data** throws them away.

- **Duplicates elsewhere in the page set are pointed out.** Until now a word was checked only against
  the page being edited. The whole page set's labels are now read once per connection, and a word that
  already exists somewhere else is noted with the pages it is on. This is **advisory and never
  blocking**: two pages deliberately carrying "more" is a normal thing for a page set to do. The
  blocking per-page check is unchanged, and a page set whose labels cannot be read simply reports
  nothing rather than affecting anything. New endpoints: `GET /api/tdsnap/vocabulary` and
  `GET /api/pageset/<session_id>/vocabulary`.

- **Multi-page batch edits.** A caseload session is rarely one page. **Queue this page, edit another**
  on the review screen sets a reviewed page aside; the word list then shows what is queued, and
  **Review and apply all** presents the whole batch as one list before anything is written.

  A batch is not a second write path. Each queued page carries the payload its own review froze, and
  the server applies them one page at a time through the same single-page write path — same
  fingerprint guard, same edit-mode session, same rollback. Nothing reaches past one page.

  Every queued page is reported on afterwards: applied, not applied (and why), failed and put back, or
  explicitly not attempted. A run that stops partway must not read as though the pages after it were
  fine, so the ones never tried are named rather than left off the list; warnings stay attached to the
  page that raised them, and a check is shown as passed only where every applied page passed it.

  Whether a failure stops the run depends on what it was. A page that was *refused* — a fingerprint
  that moved, a cell that filled — was never written to, so the rest of the queue still runs. A page
  that was written to and restored means something on screen was not what the app expected, and the
  next thing it would do is drive a different page in that state; that stops the batch.

  Two limits are stated before the batch runs, not after: undo reaches the last page applied and no
  further, and a page can be queued once, because a second edit to it would have been reviewed against
  the page as it is now rather than as the first edit will leave it. The queue is held in the browser
  and deliberately not autosaved — its entries hold live TD Snap fingerprints that a relaunch would
  invalidate — so closing the tab or quitting with pages queued warns first. New endpoint:
  `POST /api/tdsnap/batch`.

- **Undo my last change.** An edit that succeeded used to be final: rollback
  only ever ran on the failure path, so the one mistake this app makes easiest —
  a confident, verified edit to the wrong button — had no way back except doing
  it again by hand. The edit that would reverse the last applied one is now
  retained for the session and offered as **Undo my last change**, on the result
  screen and on the word list.

  It is not a second mechanism. The reverse plan goes through exactly the same
  review, fingerprint guard, edit-mode session, verification, and rollback as
  any other edit — the write path simply gets a plan that points backwards. Its
  review screen names every button it will put back, take away, restore, or move
  home before anything runs.

  Three limits, each stated in the UI rather than discovered:

  - **This process, this session.** The snapshot is never written to disk. An
    undo is only safe while the page is still the page AAC Editor left behind,
    and a snapshot that outlived a restart could not know whether TD Snap had
    synced, been edited by hand, or opened a different page set since. It does
    survive a browser reload, because the server holds it.
  - **One level.** Undoing does not itself become undoable. *"Undo my last
    change"* that re-applies the word somebody just retired is a trap, however
    accurately it is named.
  - **A re-created button is a new button.** Restoring a removed button means
    making one again with the same label and message; its symbol comes from a
    fresh TD Snap search, and a border color outside the five clinical function
    colors cannot be written back. Both are reported at review time.

  Anything else touching the page — a sync, or a person editing in TD Snap —
  ends the offer, because the ordinary fingerprint guard refuses the replay.
  New endpoints: `GET`/`DELETE /api/tdsnap/last-edit` and
  `POST /api/tdsnap/undo`.

- **Move and swap existing TD Snap buttons.** Unlocked existing buttons are now
  movable in the placement grid, by drag or by arrow key, exactly as planned
  buttons already were. Dropping one on another has the two trade places. Moves
  travel as `moves: [{slot, to}]` in the same reviewed edit as additions,
  changes, and removals, and are verified in both cells: the button is in its
  new one, and the one it left is empty.

  TD Snap's accessibility tree exposes no "put this button in that cell"
  command, so a move is the drag a person would do — and it is only ever aimed
  at a cell that is **empty**. What TD Snap does when a button is dropped onto
  an occupied one is not something this project will guess at on somebody's
  vocabulary, so a swap is built from that one primitive: park one button in a
  spare cell, move the other, collect the first. Longer rings of moves are
  broken the same way. A page with no spare cell says so instead of attempting a
  drop whose result cannot be predicted.

- **Symbol control.** Symbol choice was delegated entirely to TD Snap's search
  and surfaced only as a count when it failed. The button editor now offers
  **Let TD Snap add a symbol** and **Symbol search words** per button, so a
  phrase button labelled *more please* — which TD Snap finds nothing for — can
  search `more` instead, and a button that should stay text-only can say so.
  The result names which buttons ended up without a symbol and which used a web
  image rather than TD Snap's own library, instead of reporting a bare number.

  What is *not* here, and why: picking from the candidates a search returns
  needs those candidates to be identifiable, and TD Snap's result list exposes
  neither readable names nor images through its accessibility tree. Choosing
  blind from a list is a lottery, not control, so the choice offered is over the
  search itself. See [ROADMAP.md](ROADMAP.md) for the deviation.

- **Exported files can add to a page that already exists.** The third provider
  could only ever *create* a page, which meant the most ordinary request — three
  more words on a page somebody already uses — worked on Windows with TD Snap
  running and nowhere else. Exported-file sessions now open on the same first
  question the live providers ask, and the add-to-existing path writes cells
  that mirror `add_category_page` row for row: same speak chain, same clone,
  same placement rows.

  It carries the same four guarantees as every other write operation: a review
  naming the exact change, a fingerprint guard against a stale review, whole-file
  validation before and after (with nothing saved unless every check passes),
  and named checks in the result. Existing buttons are listed and **locked**:
  changing and removing on the file path would need their own prior-content
  snapshot and rollback, so until that exists the UI says so rather than
  offering a control it cannot honour. New endpoints:
  `GET /api/pageset/<id>/page/<page_id>/layout` and
  `POST /api/pageset/<id>/page/<page_id>/buttons`.

- **Change and remove existing TD Snap buttons.** Until now the app was
  add-only: fixing a typo, retiring a word, or rewording a phrase was still
  hand work — the exact work this tool exists to eliminate. Selecting **Change
  or remove existing buttons** on the word list opens the page grid, where an
  eligible button can be selected to rewrite its label, rewrite or clear its
  spoken message, or remove it. Additions, changes, and removals travel as one
  reviewed edit through one rollback.

  Three rules hold this open, and none of them are in the UI where they could
  be bypassed:

  - **Only a plain speaking button is ever rewritten.** A button that opens a
    page or runs a TD Snap action stays locked and says why on hover and on
    focus. The accessibility tree cannot tell these apart — a page link and a
    speaking button look identical — so eligibility is read from the page set's
    own stored command sequence.
  - **Prior content is captured before anything is touched, and the edit is
    refused outright when it cannot be read.** Every operation before this was
    additive, so rollback could mean "undo until the page matches its pre-edit
    fingerprint". A fingerprint carries a button's name and position, and
    rewriting a spoken message changes neither — that rollback would have
    stopped on its first check and reported the page restored while the message
    stayed wrong. Rollback now undoes until each touched cell holds its prior
    label *and* spoken message again, read back through TD Snap's own editor.
  - **Nothing else on the page may move.** Verification now checks the cells
    the edit never named, as well as the ones it did, so "these three buttons
    changed" is a checked claim rather than an assumption.

  New endpoint operation `edit_page` on `POST /api/tdsnap/edit-plan`, carrying
  `changes` and `removals` alongside `items`; the older `add_to_existing_page`
  is unchanged and still accepted. `GET /api/tdsnap/page-layout` now reports
  each button's spoken message, whether it can be edited, and why not.

  The Windows UI Automation paths this rides on — selecting an existing button
  and finding TD Snap's delete action — are covered by unit tests against fakes
  but still need the `TDSNAP_LIVE_E2E=1` run on real hardware before release.
  A delete action TD Snap does not expose stops the removal with a message
  naming exactly that, rather than continuing blind.

- **Support report.** A **Copy a support report** action in the footer, and on
  the new error banner, collects app version, OS, Python, packaging mode, and
  the TD Snap, Grid 3, and AI capability flags a bug report needs. It reports
  grid dimensions but never page names, button labels, grid-set names, file
  paths, or user names, so it is safe to paste in full. Backed by a new
  `GET /api/diagnostics` endpoint and `tdsnap.web.diagnostics`.
- **Unexpected-error banner.** `window.onerror` and `unhandledrejection`
  handlers now surface failures that previously left the wizard frozen and
  completely silent, and offer the support report in place.
- **Dark theme.** Follows `prefers-color-scheme`, with a contrast check in CI.
  Light sensitivity is common among AAC users and therapy rooms are often dim.
- **Frontend quality gates.** ESLint, Stylelint, Prettier config, and
  `.editorconfig`, plus JavaScript unit tests (`node --test`) — none of which
  existed for 2474 lines of JS and 700 of CSS. Wired into the browser CI job.
- **Per-module coverage floors** (`scripts/check_coverage.py`) on the code that
  writes to a page set. A single global percentage is bounded by the
  Windows-only automation modules and says little about the write path.
- **Opt-in settings store.** A single `settings.json` in the same per-user data
  folder the built-in AI model already uses, written only the first time
  something is actually saved — a fresh install creates no file. Backed by
  `tdsnap.web.settings` and `GET`/`PUT`/`DELETE /api/settings`, behind the same
  API-token, loopback-host, and custom-header guards as every other mutation.
  Writes are atomic (temp file, then `os.replace`), and a corrupt file is
  renamed aside and the app starts clean rather than failing to launch.
- **Draft autosave and recovery.** The in-progress item list is autosaved
  while composing; on the next launch, a banner offers *"You have an
  unfinished page for X — resume or discard?"* so a crash, a killed tab, or an
  accidental reload doesn't have to mean starting over.
- **Remembered preferences.** The last AAC app chosen, the Ollama host and
  model, and the Wikipedia-grounding checkbox are restored on the next
  launch instead of being re-entered every time.
- **In-composition undo.** Removing a chip and "Arrange automatically" — the
  two composition actions with no other way back — can now be undone with an
  **Undo** button or Ctrl/Cmd+Z while adding buttons.
- **A Settings disclosure.** **What AAC Editor saves**, in the footer, lists
  everything stored in plain language and offers **Clear all saved data**.
- **A server restart no longer orphans an open file-mode session.** Sessions
  used to live only in process memory, so a crash, a port conflict, or a
  launcher killing a stale instance turned every open upload into "Unknown or
  expired session; re-upload the file" even though the edited copy was still
  on disk. The session directory now carries enough metadata to reconstruct
  itself.

### Changed

- **Releases are no longer code-signed, and the executable no longer requests
  UIAccess.** The 2.2.0 release pipeline refused to publish anything SignPath
  had not signed; SignPath Foundation declined the project, and no other free
  Authenticode source exists. A `uiAccess="true"` executable cannot even start
  without a trusted signature, so the manifest now requests plain `asInvoker`
  and the packaged app launches unsigned. What that changes for a user: Windows
  SmartScreen shows *Windows protected your PC* on first run, and live Grid 3
  editing always asks for administrator approval through UAC rather than only
  on portable or development builds — TD Snap editing and exported files are
  unaffected. What does not change: every release still ships a SHA-256
  checksum and a build provenance attestation from the public workflow, and the
  README says how to check both before choosing *Run anyway*. `build.ps1 -Sign`
  still signs with a certificate you supply, for the day one is available.
- **A cell this edit frees is space this edit can use.** The write path always
  accepted a new button in a cell a removal had just emptied — removing a typo
  and typing the correction into the same space is the most ordinary use of the
  feature — but the UI still counted only the cells the page reported empty
  before anything was planned. Capacity, placement, and the preview now account
  for pending edits: a retired or moved-away cell is space, a cell a move is
  headed for is not.
- **One rule for which layout a page uses.** `builder.layout_for_page` and
  `builder.free_slots` are now public and shared, and `pageset.grid_dimension`
  takes a connection. The capacity the picker showed and the cells the writer
  filled were computed by two copies of the same rule in two modules — the exact
  kind of divergence Phase 3 was about. A read-only caller no longer copies a
  512 MB file just to ask a page's grid size, either.
- **Shared Windows UI Automation helper layer** (`tdsnap/uia.py`). `live.py`
  (TD Snap) and `grid3.py` (Grid 3) each drove the same control tree
  independently and had already diverged: walk depth (9 vs 10), cluster
  tolerance (8 vs 6), and retry policy on activating a busy control (30s
  retry vs none). Each divergence was reconciled deliberately — not by
  keeping whichever file was older — and is pinned by a test; see the new
  module's docstring for the reasoning behind each choice, and for the three
  same-named helpers deliberately *not* merged because the two products
  genuinely do them differently.
- **The phrase-function classifier has one source of truth for its test
  contract.** `tdsnap/web/prompts.py`'s `phrase_function` and
  `static/phrases.js`'s `inferPhraseFunction` mirrored five regexes by hand
  with nothing asserting they agreed. `tests/fixtures/phrase_function_cases.json`
  is now run against both implementations, so an edit to one without the
  other fails CI. Fixed one real disagreement found in the process: the JS
  side accepted any truthy `suggested` value as a fallback function, while
  Python only accepted one of the five known functions — a caller passing
  something else now falls back to "comment" in both, not just Python.
- **Function border colors are validated server-side.** The five clinical
  topic-page colors (question/comment/positive/negative/personal) used to be
  whatever `border_color` a request sent, converted without question. The
  write path now rejects any color that isn't one of
  `colors.FUNCTION_BORDER_COLORS` — this is a clinical convention, not a UI
  preference, so nothing else is accepted regardless of source.
- **A reload no longer silently discards planned buttons.** The browser now
  warns before leaving while words or phrases are composed but not yet applied.
  Quitting deliberately says what will be lost instead of asking twice.
- **The frontend is now native ES modules** — `state`, `dom`, `api`, `phrases`,
  `a11y`, `wizard`, `connect`, `chips`, `parents`, `preview`, `ai`, `review`,
  `result`, `support` — instead of one 2591-line file with a single mutable
  object every function could reach. No bundler and no build step were added.
- Ruff now runs `I`, `B`, `SIM`, `RUF`, `S`, and `UP` rather than its minimal
  default set. Deliberate patterns carry per-line suppressions with reasons.
- Accessibility scanning covers the word list, chip editor, placement editor,
  review screen, and support dialog, not just the connect screen.
- The live TD Snap poll pauses while the tab is hidden.
- The AI smoke test skips on a CDN transport failure rather than failing the
  build, while still failing on a genuine download defect.
- Failing to close an uploaded page-set session is recorded for the support
  report rather than being discarded; it previously leaked the session's temp
  directory until the 24-hour sweep with no trace.
- Removed the README's claim that setup adapts between a guided and a compact
  workspace. No code implemented it. See
  [ROADMAP.md](ROADMAP.md) Phase 7, which builds the feature properly.

### Removed

- `docs/UIACCESS_TESTING.md` and the self-signed certificate step in the
  package smoke workflow. Both existed only to exercise a UIAccess claim the
  executable no longer makes.
- `walkthrough-guide.png` and `walkthrough-lead.png`, unreferenced since the
  walkthrough redesign but still shipped in the wheel, the PyInstaller bundle,
  and the installer.

### Fixed

- **Settings read back stale values after any save.** The settings wrapper
  cached the *load promise* rather than the loaded object, so every read after
  a write still saw what the initial `GET` had returned. Invisible until
  something both wrote and re-read in one session — a template saved from the
  Templates dialog did not appear in the list it had just been saved into.
- **`clone_row` could have copied NULL into every column of every cloned row.**
  `sqlite3.Row` implements the sequence protocol, so `name in row` searches
  values rather than column names — an edit that succeeds, validates, and only
  shows as damage when TD Snap opens the page set. Caught by the expanded lint
  rules, and now covered by direct tests.
- The application logo was a 1254×1254 PNG rendered at 32 px. Resized to 128 px,
  preserving the design. With the orphaned images above, this removes about
  1.7 MB from every download.

## [2.2.0]

Never published. The version was bumped in source, but no tag or release was
cut before 2.3.0 superseded it, so these changes first reached users in 2.3.0.

### Added

- Windows installer packaging: Inno Setup installer, PyInstaller spec, UIAccess
  manifest, build and smoke-test scripts, and manifest verification.
- A packaging smoke-test workflow that self-signs, builds, installs,
  health-checks, and uninstalls on Windows.
- SignPath code-signing policy, and a release workflow that refuses to publish
  unless both the application and installer are signed.
- `docs/UIACCESS_TESTING.md` covering the development-only UIAccess signing
  procedure, with explicit teardown.
- Pinned release build inputs in `packaging/release-constraints.txt`.

### Changed

- Renamed from TD Snap Page Builder to **AAC Editor**, reflecting Grid 3 support
  alongside TD Snap.
- Refactored the editor data flow to reduce duplicated logic across the
  exported-file, TD Snap live, and Grid 3 write paths.
- Made CI checks platform independent.
- Added creator attribution and sharpened the README around time saved on
  repetitive AAC editing.

## [2.1.0] - 2026-07-14

First published release. See the
[release notes](https://github.com/rjpenny16/AAC-Editor/releases/tag/v2.1.0).

[Unreleased]: https://github.com/rjpenny16/AAC-Editor/compare/v2.3.0...HEAD
[2.3.0]: https://github.com/rjpenny16/AAC-Editor/compare/v2.1.0...v2.3.0
[2.1.0]: https://github.com/rjpenny16/AAC-Editor/releases/tag/v2.1.0
