const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;
const path = require('path');

const BASE_URL = process.env.TDSNAP_WEB_URL || 'http://localhost:8765';
const CAPTURE_DIR = process.env.AAC_CAPTURE_UX_DIR;

async function capture(page, filename) {
  if (CAPTURE_DIR) await page.screenshot({ path: path.join(CAPTURE_DIR, filename), fullPage: true });
}

function fulfillJson(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

function defaultStatus(overrides = {}) {
  return {
    ok: true,
    available: true,
    running: true,
    unlocked: true,
    page: 'Eating',
    grid: { cols: 3, rows: 2 },
    pages: ['Eating', 'Topics Menu Page', 'Games'],
    ...overrides,
  };
}

function defaultLayout(pageName = 'Eating', overrides = {}) {
  return {
    ok: true,
    page: pageName,
    grid: { cols: 3, rows: 2 },
    buttons: [],
    free_slots: [0, 1, 2, 3, 4, 5],
    fingerprint: pageName.toLowerCase().replaceAll(' ', '-') + '-v1',
    ...overrides,
  };
}

/* The suggestion panel renders one state, and the server decides which one
   (see engines.py). These mirror what /api/ai/status returns for each. */
const LOCAL_MODEL = {
  engine_available: false,
  downloaded: false,
  selected: 'small',
  memory_bytes: 8 * 1024 ** 3,
  memory_measured: true,
  choices: [],
  model: { key: 'small', name: 'Local', size: 'about 1 GB', license: 'Apache-2.0' },
  download: { status: 'idle' },
};

const AI_READY = {
  ready: true, engine: 'ollama', state: 'ready',
  summary: 'Ready — suggestions come from your Ollama model (llama3.2).',
  detail: 'Nothing you write leaves this computer.',
  action: '', note: '', can_download: false,
};

const AI_SETUP = {
  ready: false, engine: null, state: 'setup',
  summary: 'Suggestions need a one-time setup.',
  detail: 'AAC Editor downloads a free suggestion model once (about 1 GB) and then works offline.',
  action: 'download', note: '', can_download: true,
};

const AI_DOWNLOADING = {
  ready: false, engine: null, state: 'downloading',
  summary: 'Setting up suggestions…',
  detail: 'You can keep adding words while this finishes.',
  action: '', note: '', can_download: false,
};

const AI_UNAVAILABLE = {
  ready: false, engine: null, state: 'unavailable', launch_mode: 'source',
  summary: "Suggestions aren't included in this copy of AAC Editor.",
  detail: 'Suggestions are not included when AAC Editor is started from launch.bat '
    + 'or launch.sh without the AI extra. Use the installed app.',
  action: '', note: '', can_download: false,
};

const AI_OLLAMA_OFF = {
  ready: false, engine: null, state: 'unavailable', launch_mode: 'installed',
  summary: "Your Ollama server isn't answering.",
  detail: 'You chose Ollama in the suggestion settings. Start Ollama and choose Check again.',
  action: 'ollama', note: '', can_download: false,
};

function readyStatus(overrides = {}) {
  return {
    ok: true,
    ollama: { reachable: true, models: ['llama3.2'] },
    local: LOCAL_MODEL,
    ai: AI_READY,
    ...overrides,
  };
}

async function mockTD(page, options = {}) {
  const status = options.status || defaultStatus();
  const layout = options.layout;
  let visiblePage = status.page;
  await page.route('**/api/tdsnap/status', (route) => {
    const value = typeof status === 'function' ? status(route) : { ...status, page: visiblePage };
    return fulfillJson(route, value);
  });
  await page.route('**/api/tdsnap/page-layout*', async (route) => {
    const requested = new URL(route.request().url()).searchParams.get('page');
    const value = typeof layout === 'function'
      ? await layout(requested, route)
      : layout || defaultLayout(requested || status.page || 'Eating');
    if (value == null) return;
    if (value.page) visiblePage = value.page;
    return fulfillJson(route, value);
  });
}

/* Settings are backed by a real per-machine file, so tests mock the endpoint
   rather than hitting it — the same store persisting across page.goto calls
   in one test lets a test simulate "the next launch" without a real restart.
   Every store starts as a returning user who has answered the welcome
   question, so the welcome only appears in the tests that ask for a first
   run with `firstRun: true`. */
async function mockSettings(page, initial = {}) {
  const store = {
    preferences: initial.firstRun
      ? { ...(initial.preferences || {}) }
      : { experience: 'some', ...(initial.preferences || {}) },
    draft: initial.draft || null,
    templates: initial.templates || [],
  };
  // Every body the page sent, for tests that must show something was never sent.
  // Not enumerable, so the GET below does not echo it back.
  const writes = [];
  Object.defineProperty(store, 'writes', { value: writes });
  const cleared = initial.clearReply || { working_copies_removed: 0, working_copies_open: 0 };
  await page.route('**/api/settings', (route) => {
    const method = route.request().method();
    if (method === 'GET') {
      return fulfillJson(route, {
        ok: true,
        ...store,
        folder: 'C:\\Users\\Test\\AppData\\Local\\tdsnap-editor',
        working_copies_folder: 'C:\\Users\\Test\\AppData\\Local\\Temp\\tdsnap-editor',
      });
    }
    if (method === 'PUT') {
      const body = route.request().postDataJSON() || {};
      writes.push(body);
      store.preferences = body.preferences || {};
      // Mirrors the server: an unfinished page is only ever stored for somebody
      // who turned that on, whatever the page sends.
      store.draft = store.preferences.draft_autosave === true ? body.draft || null : null;
      // Mirrors the server: an absent key leaves saved templates alone, so the
      // draft autosave cannot wipe them.
      if ('templates' in body) store.templates = body.templates || [];
      return fulfillJson(route, { ok: true });
    }
    if (method === 'DELETE') {
      store.preferences = {};
      store.draft = null;
      store.templates = [];
      return fulfillJson(route, { ok: true, ...cleared });
    }
    return route.continue();
  });
  return store;
}

async function openEditor(page) {
  await page.goto(BASE_URL);
  await expect(page.locator('#step-load')).toBeVisible();
  await expect(page.locator('#wizard-progress-label')).toHaveText('Connect');
}

async function connect(page) {
  await openEditor(page);
  await page.locator('#live-connect-btn').click();
  await expect(page.locator('#wizard-items')).toBeVisible();
  await expect(page.locator('#items-heading')).toBeFocused();
}

async function existingItems(page) {
  await connect(page);
  await expect(page.locator('#wizard-progress-label')).toHaveText('Build');
}

async function newItems(page, title = 'Snacks') {
  await connect(page);
  await page.locator('#create-page-btn').click();
  await expect(page.locator('#wizard-title')).toBeVisible();
  await page.locator('#title-input').fill(title);
  await page.locator('#wizard-title .wizard-next').click();
  await expect(page.locator('#wizard-destination')).toBeVisible();
  await page.locator('#wizard-destination .wizard-next').click();
  await expect(page.locator('#wizard-items')).toBeVisible();
}

/* Suggestions sit behind one line on the Build screen until somebody opens
   them (people who build page sets often get them open). */
async function openSuggestions(page) {
  const panel = page.locator('#ai-panel');
  if (!(await panel.evaluate((node) => node.open))) await panel.locator('> summary').click();
}

// Two autosave ticks (draft.js AUTOSAVE_INTERVAL_MS is 2000). Used with
// page.clock.runFor, which runs every timer due in the span, so the ticks are
// guaranteed to have fired rather than probably.
const AUTOSAVE_TICKS = 4000;

/* Advance the page's fake clock by *ms*, running every timer due in that
   span, then wait until every request those timers started has finished.
   Needs page.clock.install() before the page loads. This replaces "sleep N ms
   and assert nothing happened", which proves nothing when N is close to the
   interval being tested. */
async function runClock(page, ms) {
  const pending = new Set();
  const start = (request) => pending.add(request);
  const end = (request) => pending.delete(request);
  page.on('request', start);
  page.on('requestfinished', end);
  page.on('requestfailed', end);
  try {
    await page.clock.runFor(ms);
    // Two round trips let anything the timers queued reach the network.
    await page.evaluate(() => Promise.resolve());
    await page.evaluate(() => Promise.resolve());
    await expect.poll(() => pending.size).toBe(0);
  } finally {
    page.off('request', start);
    page.off('requestfinished', end);
    page.off('requestfailed', end);
  }
}

async function blockingViolations(page) {
  const results = await new AxeBuilder({ page }).analyze();
  return results.violations
    .filter((violation) => ['serious', 'critical'].includes(violation.impact))
    .map(({ id, impact, help, nodes }) => ({ id, impact, help, targets: nodes.map((n) => n.target) }));
}

// Settings are backed by a real file on the machine running the suite, and
// the webServer above is one long-lived process for the whole file — without
// this, one test's autosaved draft would leak into every test after it. Every
// test gets an empty, isolated mock by default; tests that exercise settings
// specifically call mockSettings(page, {...}) again to override it, and the
// most recently registered route wins.
test.beforeEach(async ({ page }) => {
  await mockSettings(page);
});

test.describe('beginner word-adding regressions', () => {
  test('switching between topic rows and words keeps typing and review working', async ({ page }) => {
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await mockTD(page);
    await existingItems(page);
    await page.locator('#word-input').fill('apple, pear');
    await page.locator('#word-input').press('Enter');
    await page.locator('#style-topic').click();
    await page.locator('#style-words').click();
    await expect(page.locator('#word-input')).toBeVisible();
    await page.locator('#word-input').fill('banana');
    await page.locator('#word-input').press('Enter');
    await page.locator('#build-btn').click();
    await expect(page.locator('#review-items li')).toHaveCount(3);
    expect(errors).toEqual([]);
  });

  test('pasting a spreadsheet column replaces selected input and adds separate buttons', async ({ page }) => {
    await mockTD(page);
    await existingItems(page);
    await page.locator('#word-input').fill('replace me');
    await page.locator('#word-input').selectText();
    await page.locator('#word-input').evaluate((input) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text', 'apple\r\npear\tbanana');
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    });
    await expect(page.locator('.chip-body')).toHaveText(['apple', 'pear', 'banana']);
    await expect(page.locator('#word-input')).toHaveValue('');
  });

  test('Escape never repeats the previous save or removal', async ({ page }) => {
    await mockTD(page);
    await existingItems(page);
    await page.locator('#word-input').fill('apple, pear, banana');
    await page.locator('#word-input').press('Enter');
    await page.locator('.chip-body').filter({ hasText: 'apple' }).click();
    await page.locator('#edit-remove').click();
    await page.locator('.chip-body').filter({ hasText: 'pear' }).click();
    await page.keyboard.press('Escape');
    await expect(page.locator('.chip-body')).toHaveText(['pear', 'banana']);
    await page.locator('.chip-body').filter({ hasText: 'pear' }).click();
    await page.locator('#edit-label').fill('grape');
    await page.locator('#edit-save').click();
    await page.locator('.chip-body').filter({ hasText: 'banana' }).click();
    await page.locator('#edit-label').fill('discard this');
    await page.keyboard.press('Escape');
    await expect(page.locator('.chip-body')).toHaveText(['grape', 'banana']);
  });

  test('the draft survives time spent reviewing and choosing a destination', async ({ page }) => {
    await page.clock.install();
    const store = await mockSettings(page, { preferences: { draft_autosave: true } });
    await mockTD(page);
    await existingItems(page);
    await page.locator('#word-input').fill('apple');
    await page.locator('#word-input').press('Enter');
    await expect.poll(() => store.draft?.items.length).toBe(1);
    await page.locator('#build-btn').click();
    // runFor fires every autosave tick due in that span, so at least one tick
    // is guaranteed to have run (a 2200 ms sleep against a 2000 ms interval
    // was not).
    await runClock(page, AUTOSAVE_TICKS);
    expect(store.draft.items[0].label).toBe('apple');
    await page.locator('#review-back-btn').click();
    await page.locator('#choose-page-btn').click();
    await runClock(page, AUTOSAVE_TICKS);
    expect(store.draft.items[0].label).toBe('apple');
  });

  test('renaming an existing button releases its old label for a new word', async ({ page }) => {
    await mockTD(page, { layout: defaultLayout('Eating', {
      content_readable: true,
      buttons: [{ slot: 0, label: 'apple', message: '', editable: true }],
      free_slots: [1, 2, 3, 4, 5],
    }) });
    await existingItems(page);
    await page.locator('#preview .cell.existing').filter({ hasText: 'apple' }).click();
    await page.locator('#edit-label').fill('pear');
    await page.locator('#edit-save').click();
    await page.locator('#word-input').fill('apple, pear');
    await page.locator('#word-input').press('Enter');
    await expect(page.locator('.chip-body')).toHaveText(['apple']);
    await expect(page.locator('#chip-note')).toContainText('pear is already');
  });

  test('a saved rename counts at once, not after the dialog has finished closing', async ({ page }) => {
    await mockTD(page, { layout: defaultLayout('Eating', {
      content_readable: true,
      buttons: [{ slot: 0, label: 'apple', message: '', editable: true }],
      free_slots: [1, 2, 3, 4, 5],
    }) });
    await existingItems(page);
    await page.locator('#preview .cell.existing').filter({ hasText: 'apple' }).click();
    await page.locator('#edit-label').fill('pear');
    // One task, so nothing the browser queued on closing has run in between.
    await page.evaluate(() => {
      document.getElementById('edit-save').click();
      const input = document.getElementById('word-input');
      input.value = 'apple, pear';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('word-add-btn').click();
    });
    await expect(page.locator('.chip-body')).toHaveText(['apple']);
    await expect(page.locator('#chip-note')).toContainText('pear is already');
  });

  test('changing pages does not carry a pending removal to the same label on another page', async ({ page }) => {
    let current = 'Eating';
    await mockTD(page, {
      status: () => defaultStatus({ page: current }),
      layout: (requested) => {
        current = requested || current;
        return defaultLayout(current, {
          content_readable: true,
          buttons: [{ slot: 0, label: 'help', message: '', editable: true }],
          free_slots: [1, 2, 3, 4, 5],
        });
      },
    });
    await existingItems(page);
    await page.locator('#preview .cell.existing').filter({ hasText: 'help' }).click();
    await page.locator('#edit-remove').click();
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(1);
    await page.locator('#choose-page-btn').click();
    await page.locator('#parent-select').selectOption('Games');
    await page.locator('#wizard-destination .wizard-next').click();
    await expect(page.locator('#edit-existing-summary')).toBeHidden();
    await expect(page.locator('#capacity')).toHaveText('5 spaces available');
  });

  test('a smaller destination keeps overflow words without assigning overlapping cells', async ({ page }) => {
    let current = 'Eating';
    await mockTD(page, {
      status: () => defaultStatus({ page: current }),
      layout: (requested) => {
        current = requested || current;
        return defaultLayout(current, current === 'Games' ? { free_slots: [4, 5] } : {});
      },
    });
    await existingItems(page);
    await page.locator('#word-input').fill('apple, pear, banana');
    await page.locator('#word-input').press('Enter');
    await page.locator('#choose-page-btn').click();
    await page.locator('#parent-select').selectOption('Games');
    await page.locator('#wizard-destination .wizard-next').click();
    await expect(page.locator('.chip-body')).toHaveCount(3);
    await page.locator('#build-btn').click();
    await expect(page.locator('#items-error')).toContainText('full');
    await page.getByRole('button', { name: 'Remove banana', exact: true }).click();
    await page.locator('#build-btn').click();
    await expect(page.locator('#review-preview .cell.used')).toHaveCount(2);
  });
});

// Only the connect screen used to be scanned, which left the screens where the
// real work happens — and the modal with the destructive button — unchecked.
test.describe('accessibility past the first screen', () => {
  test('the word list and its chip editor are clean', async ({ page }) => {
    await mockTD(page);
    await existingItems(page);
    await page.locator('#word-input').fill('apple');
    await page.locator('#word-add-btn').click();
    expect(await blockingViolations(page)).toEqual([]);

    await page.locator('#chipbox .chip').first().click();
    await expect(page.locator('#chip-editor')).toBeVisible();
    expect(await blockingViolations(page)).toEqual([]);
  });

  test('the placement editor is clean', async ({ page }) => {
    await mockTD(page);
    await existingItems(page);
    await page.locator('#word-input').fill('apple');
    await page.locator('#word-add-btn').click();
    await expect(page.locator('#layout-field')).toBeVisible();
    expect(await blockingViolations(page)).toEqual([]);
  });

  // A modal makes everything behind it inert to axe, so a scan taken with a
  // dialog open says nothing about the header. These scan each connected
  // state with no dialog, which is how the badge's Label in Name defect hid.
  test('the TD Snap connected screen is clean with no dialog open', async ({ page }) => {
    await mockTD(page);
    await existingItems(page);
    await expect(page.locator('#file-badge')).toBeVisible();
    await expect(page.locator('[role="dialog"]:visible, dialog[open]')).toHaveCount(0);
    expect(await blockingViolations(page)).toEqual([]);
  });

  test('the Grid 3 connected screen is clean with no dialog open', async ({ page }) => {
    mockGrid3(page);
    await connectGrid3(page);
    await expect(page.locator('#file-badge')).toHaveText('Grid 3 · Change app');
    await expect(page.locator('#file-badge')).toHaveAccessibleName('Grid 3 · Change app');
    await expect(page.locator('[role="dialog"]:visible, dialog[open]')).toHaveCount(0);
    expect(await blockingViolations(page)).toEqual([]);
  });

  test('the review screen is clean', async ({ page }) => {
    await mockTD(page);
    await existingItems(page);
    await page.locator('#word-input').fill('apple');
    await page.locator('#word-add-btn').click();
    await page.locator('#build-btn').click();
    await expect(page.locator('#step-result')).toBeVisible();
    expect(await blockingViolations(page)).toEqual([]);
  });
});

test.describe('dark theme', () => {
  test.use({ colorScheme: 'dark' });

  test('has no contrast failures', async ({ page }) => {
    // Light sensitivity is common in this user population, therapy rooms are
    // dim, and TD Snap itself ships dark themes.
    await mockTD(page);
    await existingItems(page);
    await page.locator('#word-input').fill('apple');
    await page.locator('#word-add-btn').click();

    const results = await new AxeBuilder({ page }).withTags(['wcag2aa', 'wcag21aa']).analyze();
    const contrast = results.violations.filter((violation) => violation.id === 'color-contrast');
    expect(contrast.map((v) => v.nodes.map((n) => n.failureSummary))).toEqual([]);
  });
});

test('initial wizard has no serious or critical accessibility violations', async ({ page }) => {
  await openEditor(page);
  const results = await new AxeBuilder({ page }).analyze();
  const blocking = results.violations
    .filter((violation) => ['serious', 'critical'].includes(violation.impact))
    .map(({ id, impact, help, nodes }) => ({
      id,
      impact,
      help,
      targets: nodes.map((node) => node.target),
    }));
  expect(blocking, JSON.stringify(blocking, null, 2)).toEqual([]);
});

test('native window hides the browser-only quit control', async ({ page }) => {
  await page.route('**/api/config', (route) => fulfillJson(route, {
    ok: true,
    token: 'native-test-token',
    native: true,
    elevated: false,
  }));
  await page.goto(BASE_URL);
  await expect(page.locator('#quit-btn')).toBeHidden();
});

/* The Grid 3 mocks: one 3x2 grid, 'hello' at slot 0 (a plain Write cell),
   blanks at 1 and 5, and a workspace cell spanning the right column. */
function mockGrid3(page, { layout = {}, status = {} } = {}) {
  const editPlans = [];
  page.route('**/api/grid3/status', (route) => fulfillJson(route, {
    ok: true,
    available: true,
    installed: true,
    running: true,
    elevated: true,
    needs_elevation: false,
    unlocked: true,
    dirty: false,
    grid_set: 'Super Core 50 copy',
    page: 'Home',
    grid: { cols: 3, rows: 2 },
    ...status,
  }));
  page.route('**/api/grid3/page-layout', (route) => fulfillJson(route, {
    ok: true,
    supported: true,
    grid_set: 'Super Core 50 copy',
    page: 'Home',
    grid: { cols: 3, rows: 2 },
    background: '#F0F0F0',
    preview_aspect: 1.8,
    fingerprint: 'grid3-home-v1',
    free_slots: [1, 5],
    content_readable: true,
    undo: null,
    buttons: [
      { slot: 0, label: 'hello', existing: true, message: 'hi there', function: null,
        symbol: true, editable: true, locked_reason: null },
      { slot: 2, label: '', existing: true, message: null, function: null, symbol: false,
        editable: false,
        locked_reason: 'This cell covers more than one square, so AAC Editor leaves it alone.' },
    ],
    cells: [
      { slot: 0, x: 0, y: 0, label: 'hello', safe_blank: false,
        style: { key: 'Core', background: '#FFFFFF', border: '#333333', foreground: '#111111' },
        rect: { left: 0, top: 0, width: .33, height: .5 } },
      { slot: 1, x: 1, y: 0, label: '', safe_blank: true,
        style: { key: 'Verb', background: '#FFF2CC', border: '#AA8800', foreground: '#111111' },
        rect: { left: .34, top: 0, width: .32, height: .5 } },
      { slot: 2, x: 2, y: 0, label: '', safe_blank: false,
        style: { key: 'Workspace', background: '#DDDDDD', border: '#555555', foreground: '#111111' },
        rect: { left: .67, top: 0, width: .33, height: 1 } },
      { slot: 5, x: 2, y: 1, label: '', safe_blank: true,
        style: { key: 'Other', background: '#DDEEFF', border: '#225588', foreground: '#111111' },
        rect: { left: .34, top: .51, width: .32, height: .49 } },
    ],
    ...layout,
  }));
  page.route('**/api/grid3/probe', (route) => fulfillJson(route, {
    ok: true,
    supported: true,
    checks: { edit_mode: 'pass', undo_without_save: 'pass' },
  }));
  page.route('**/api/grid3/edit-plan', (route) => {
    const body = route.request().postDataJSON();
    editPlans.push({ body, headers: route.request().headers() });
    const created = body.operation === 'create_page';
    return fulfillJson(route, {
      ok: true,
      page: created ? body.title : 'Home',
      parent: 'Home',
      grid_set: 'Super Core 50 copy',
      buttons: body.items.length,
      changed: (body.changes || []).length,
      removed: (body.removals || []).length,
      moved: (body.moves || []).length,
      warnings: [],
      undo: created ? undefined : { page: 'Home', grid: { cols: 3, rows: 2 }, warnings: [],
        restores: { adds: [], changes: [], removals: [], moves: [] } },
      checks: created
        ? { grid3_edit: 'pass', created_grid: 'pass', linked_grid: 'pass', content: 'pass',
            positions: 'pass', untouched_buttons: 'pass', save_completed: 'pass' }
        : { grid3_edit: 'pass', target_grid: 'pass', content: 'pass',
            positions: 'pass', style_preserved: 'pass', save_completed: 'pass' },
    });
  });
  return editPlans;
}

async function connectGrid3(page) {
  await page.goto(BASE_URL);
  await page.locator('#provider-grid3').click();
  await page.locator('#live-connect-btn').click();
  // The open grid is the page, so connecting lands on the word list.
  await expect(page.locator('#wizard-items')).toBeVisible();
}

/* What a Grid 3 user is told before they commit, and when it stops.
 *
 * Grid 3 sits on the first screen beside TD Snap, which does far more, and the
 * narrow one used to say so only by failing. The gate that stops it most often
 * is administrator approval, which is a property of this build being unsigned
 * rather than anything the person did — and a clinician who is not a local
 * administrator could do nothing at all with "Administrator restart was
 * cancelled."
 */
function grid3Guidance(overrides = {}) {
  return {
    state: 'needs-elevation',
    summary: 'Grid 3 editing needs administrator approval.',
    detail:
      'This copy of AAC Editor is not code-signed, so Windows will not let it '
      + 'reach Grid 3 any other way. You will be asked each time you connect, not '
      + 'just once. If you are not an administrator on this computer, someone who '
      + 'is has to approve it. TD Snap editing and exported files need none of this.',
    action: 'elevate',
    ready: false,
    limits: {
      can: [
        'Add new words and phrases to empty single cells on the grid open in Grid 3.',
        'Change, move, or remove a cell that just speaks — and undo that last change.',
        'Create a new grid the size of the open one, linked from one of its empty cells.',
      ],
      cannot: [
        'Change a cell that jumps to another grid, runs a command, or holds a word list, picture, or app.',
        'Open protected .gridsetx grid sets, including WordPower: Grid 3 encrypts them.',
      ],
    },
    ...overrides,
  };
}

test('Grid 3 says what it can and cannot do before anyone commits to it', async ({ page }) => {
  await page.route('**/api/grid3/status', (route) => fulfillJson(route, {
    ok: true, available: true, installed: true, running: false,
    elevated: false, needs_elevation: true, unlocked: true,
    guidance: grid3Guidance(),
  }));
  await page.goto(BASE_URL);

  // Nothing about Grid 3's limits belongs on the TD Snap screen.
  await expect(page.locator('#grid3-limits')).toBeHidden();

  // Choosing the card is enough: the limits are there before the commit, not
  // after the refusal.
  await page.locator('#provider-grid3').click();

  const limits = page.locator('#grid3-limits');
  await expect(limits).toBeVisible();
  await expect(limits).toContainText('empty single cells');
  await expect(limits).toContainText('Change, move, or remove');
  await expect(limits).toContainText('Create a new grid');
  await expect(limits).toContainText('jumps to another grid');
  await expect(limits).toContainText('WordPower');

  // Choosing a different app takes its limits off the screen with it.
  await page.locator('#provider-tdsnap').click();
  await expect(limits).toBeHidden();
});

test('a Grid 3 user who cannot elevate is told why, not just refused', async ({ page }) => {
  await page.route('**/api/grid3/status', (route) => fulfillJson(route, {
    ok: true, available: true, installed: true, running: false,
    elevated: false, needs_elevation: true, unlocked: true,
    guidance: grid3Guidance(),
  }));
  await page.goto(BASE_URL);
  await page.locator('#provider-grid3').click();
  await page.locator('#live-connect-btn').click();

  // Browser mode cannot elevate at all, which is the same dead end a
  // non-administrator reaches in the desktop app.
  await expect(page.locator('#connection-error')).toBeVisible();
  const detail = page.locator('#connection-detail');
  await expect(detail).toBeVisible();
  await expect(detail).toContainText('not code-signed');
  await expect(detail).toContainText('each time you connect');
  await expect(detail).toContainText('TD Snap editing and exported files need none of this');
  await expect(page.locator('#provider-grid3-state'))
    .toHaveText('Administrator approval required');
});

test('the explanation does not follow the user to another AAC app', async ({ page }) => {
  await mockTD(page);
  await page.route('**/api/grid3/status', (route) => fulfillJson(route, {
    ok: true, available: true, installed: true, running: false,
    elevated: false, needs_elevation: true, unlocked: true,
    guidance: grid3Guidance(),
  }));
  await page.goto(BASE_URL);
  await page.locator('#provider-grid3').click();
  await page.locator('#live-connect-btn').click();
  await expect(page.locator('#connection-detail')).toBeVisible();

  await page.locator('#provider-tdsnap').click();
  await page.locator('#live-connect-btn').click();
  await expect(page.locator('#connection-detail')).toBeHidden();
});

test('a full Grid 3 grid offers an action available on the open grid', async ({ page }) => {
  await page.route('**/api/grid3/status', (route) => fulfillJson(route, {
    ok: true, available: true, installed: true, running: true,
    elevated: true, needs_elevation: false, unlocked: true, dirty: false,
    grid_set: 'Test grid set', page: 'Home', grid: { cols: 2, rows: 2 },
  }));
  await page.route('**/api/grid3/page-layout', (route) => fulfillJson(route, {
    ok: true, page: 'Home', grid: { cols: 2, rows: 2 },
    buttons: Array.from({ length: 4 }, (_, slot) => ({ slot, label: `Word ${slot}` })),
    cells: [], free_slots: [], fingerprint: 'full-grid',
  }));
  await page.route('**/api/grid3/probe', (route) => fulfillJson(route, {
    ok: true, checks: { edit_mode: 'pass' },
  }));
  await openEditor(page);
  await page.locator('#provider-grid3').click();
  await page.locator('#live-connect-btn').click();
  await expect(page.locator('#wizard-items')).toBeVisible();
  await expect(page.locator('#parent-capacity')).toHaveText(
    '“Home” is full. Remove an existing cell before adding.',
  );
});

test('Grid 3 uses the active-grid three-step flow and live styled rectangles', async ({ page }) => {
  let submitted = null;
  let mutationHeaders = null;
  await page.route('**/api/grid3/status', (route) => fulfillJson(route, {
    ok: true,
    available: true,
    installed: true,
    running: true,
    elevated: true,
    needs_elevation: false,
    unlocked: true,
    dirty: false,
    grid_set: 'Super Core 50 copy',
    page: 'Home',
    grid: { cols: 3, rows: 2 },
  }));
  await page.route('**/api/grid3/page-layout', (route) => fulfillJson(route, {
    ok: true,
    supported: true,
    grid_set: 'Super Core 50 copy',
    page: 'Home',
    grid: { cols: 3, rows: 2 },
    background: '#F0F0F0',
    preview_aspect: 1.8,
    fingerprint: 'grid3-home-v1',
    free_slots: [1, 5],
    buttons: [{ slot: 0, label: 'hello', existing: true }],
    cells: [
      { slot: 0, x: 0, y: 0, label: 'hello', safe_blank: false,
        style: { key: 'Core', background: '#FFFFFF', border: '#333333', foreground: '#111111' },
        rect: { left: 0, top: 0, width: .33, height: .5 } },
      { slot: 1, x: 1, y: 0, label: '', safe_blank: true,
        style: { key: 'Verb', background: '#FFF2CC', border: '#AA8800', foreground: '#111111' },
        rect: { left: .34, top: 0, width: .32, height: .5 } },
      { slot: 2, x: 2, y: 0, label: '', safe_blank: false,
        style: { key: 'Workspace', background: '#DDDDDD', border: '#555555', foreground: '#111111' },
        rect: { left: .67, top: 0, width: .33, height: 1 } },
      { slot: 5, x: 2, y: 1, label: '', safe_blank: true,
        style: { key: 'Other', background: '#DDEEFF', border: '#225588', foreground: '#111111' },
        rect: { left: .34, top: .51, width: .32, height: .49 } },
    ],
  }));
  await page.route('**/api/grid3/probe', (route) => fulfillJson(route, {
    ok: true,
    supported: true,
    checks: { edit_mode: 'pass', undo_without_save: 'pass' },
  }));
  await page.route('**/api/grid3/edit-plan', (route) => {
    submitted = route.request().postDataJSON();
    mutationHeaders = route.request().headers();
    return fulfillJson(route, {
      ok: true,
      page: 'Home',
      grid_set: 'Super Core 50 copy',
      buttons: 2,
      warnings: [],
      checks: {
        grid3_edit: 'pass', target_grid: 'pass', content: 'pass',
        positions: 'pass', style_preserved: 'pass', save_completed: 'pass',
      },
    });
  });

  await page.goto(BASE_URL);
  await page.locator('#provider-grid3').click();
  await page.locator('#live-connect-btn').click();
  // The open grid is the page, so connecting goes straight to the word list.
  await expect(page.locator('#wizard-items')).toBeVisible();
  await expect(page.locator('#wizard-progress-label')).toHaveText('Build');
  await expect(page.locator('#style-topic')).toBeHidden();
  await expect(page.locator('#capacity')).toHaveText('2 spaces available');
  await page.locator('#word-input').fill('Help');
  await page.locator('#word-add-btn').click();
  await page.locator('#word-input').fill('More');
  await page.locator('#word-add-btn').click();
  await capture(page, 'after-grid3-add-words.png');
  await page.locator('#build-btn').click();
  await expect(page.locator('#result-heading')).toHaveText('Check positions before adding');
  await expect(page.locator('#review-action')).toHaveText('Add 2 buttons to Home');
  await expect(page.locator('#review-preview .cell.used')).toHaveCount(2);
  await expect(page.locator('#confirm-update-label')).toHaveText('Add 2 buttons to Home');
  await page.setViewportSize({ width: 390, height: 760 });
  await page.locator('#review-back-btn').click();
  await expect(page.locator('#preview')).toHaveClass(/grid3-preview/);
  await expect(page.locator('#preview .cell.used')).toHaveCount(2);
  await expect(page.locator('#preview .cell.used').first()).toHaveCSS('background-color', 'rgb(255, 242, 204)');
  await expect(page.locator('#placement-order-wrap')).toBeVisible();
  const reflow = await page.evaluate(() => {
    const frame = document.querySelector('#wizard-items .preview-frame');
    const preview = document.querySelector('#preview');
    return {
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
      previewWidth: preview.getBoundingClientRect().width,
      frameWidth: frame.getBoundingClientRect().width,
    };
  });
  expect(reflow.documentWidth).toBeLessThanOrEqual(reflow.viewportWidth);
  expect(reflow.previewWidth).toBeLessThanOrEqual(reflow.frameWidth);
  await capture(page, 'after-grid3-placement-390.png');
  await page.getByRole('button', { name: 'Move later: Help' }).click();
  await page.locator('#build-btn').click();
  await page.locator('#confirm-update-btn').click();

  await expect(page.locator('#result-heading')).toHaveText('Done — Grid 3 was updated');
  expect(submitted.fingerprint).toBe('grid3-home-v1');
  expect(submitted.items.map((item) => item.slot)).toEqual([5, 1]);
  expect(mutationHeaders['x-aac-editor']).toBe('grid3');
  expect(mutationHeaders['x-tdsnap-token']).toBeTruthy();
});

test('Grid 3 changes, moves and removes speaking cells through the same review', async ({ page }) => {
  const plans = mockGrid3(page);
  await connectGrid3(page);
  await expect(page.locator('#preview .cell.existing.editable').first()).toBeVisible();
  await expect(page.locator('#preview')).toHaveClass(/grid3-preview/);

  // The workspace cell is locked and says why; the Write cell is editable.
  const locked = page.locator('#preview .cell.existing').filter({ hasNotText: 'hello' });
  await expect(locked.first()).toHaveAttribute('title', /covers more than one square/);
  const hello = page.locator('#preview .cell.existing').filter({ hasText: 'hello' });
  await expect(hello).toHaveClass(/editable/);
  await hello.click();
  await expect(page.locator('#chip-editor-title')).toHaveText('Change this button');
  await expect(page.locator('#edit-message')).toHaveValue('hi there');
  await page.locator('#edit-label').fill('hey');
  await page.locator('#edit-save').click();
  await expect(page.locator('#preview .cell.marked-changed')).toHaveCount(1);

  await expect(page.locator('#edit-existing-summary')).toHaveText('Pending: change 1 button on home.');
  await page.locator('#build-btn').click();
  await expect(page.locator('#review-action')).toHaveText('Change 1 button on Home');
  await expect(page.locator('#review-changes')).toContainText('hello');
  await page.locator('#confirm-update-btn').click();
  await expect(page.locator('#result-heading')).toHaveText('Done — Grid 3 was updated');

  expect(plans).toHaveLength(1);
  expect(plans[0].body.operation).toBe('edit_page');
  expect(plans[0].body.changes).toEqual([{ slot: 0, label: 'hey' }]);
  expect(plans[0].body.fingerprint).toBe('grid3-home-v1');
  expect(plans[0].headers['x-aac-editor']).toBe('grid3');
});

test('Grid 3 creates a linked grid the size of the open one, keeping its Back cell free', async ({ page }) => {
  const plans = mockGrid3(page);
  await connectGrid3(page);
  await page.locator('#create-page-btn').click();
  await expect(page.locator('#wizard-title')).toBeVisible();
  await page.locator('#title-input').fill('Snacks');
  await page.locator('#wizard-title .wizard-next').click();
  // No destination step: the link goes on the grid open in Grid 3.
  await expect(page.locator('#wizard-items')).toBeVisible();
  await expect(page.locator('#parent-capacity')).toHaveText(
    '5 empty spaces on the new grid, linked from “Home”.',
  );
  await page.locator('#word-input').fill('apple');
  await page.locator('#word-add-btn').click();
  await page.locator('#word-input').fill('juice');
  await page.locator('#word-add-btn').click();
  await page.locator('#build-btn').click();
  await expect(page.locator('#review-action')).toHaveText('Create Snacks with 2 buttons');
  await expect(page.locator('#review-target')).toHaveText('Snacks, found from Home');
  // The top-left square belongs to Grid 3's Back cell, so the first word lands beside it.
  await page.locator('#review-back-btn').click();
  await expect(page.locator('#preview')).not.toHaveClass(/grid3-preview/);
  const back = page.locator('#preview .cell.existing').filter({ hasText: 'Back' });
  await expect(back).toHaveAttribute('title', /Back cell/);
  await page.locator('#build-btn').click();
  await page.locator('#confirm-update-btn').click();
  await expect(page.locator('#result-heading')).toHaveText('Done — Grid 3 was updated');
  await expect(page.locator('#checks')).toContainText('created the new grid');

  expect(plans).toHaveLength(1);
  expect(plans[0].body.operation).toBe('create_page');
  expect(plans[0].body.title).toBe('Snacks');
  expect(plans[0].body.items.map((item) => item.slot)).toEqual([1, 2]);
  expect(plans[0].body.fingerprint).toBe('grid3-home-v1');
});

test('connect opens TD Snap when it is not already running', async ({ page }) => {
  let checks = 0;
  let launches = 0;
  let releaseFirstStatus;
  const firstStatusGate = new Promise((resolve) => { releaseFirstStatus = resolve; });
  await page.route('**/api/tdsnap/status', async (route) => {
    checks += 1;
    if (checks === 1) await firstStatusGate;
    return fulfillJson(route, checks === 1
      ? { ok: true, available: true, running: false, unlocked: true }
      : defaultStatus({ page: 'Topics Menu Page', pages: ['Topics Menu Page'] }));
  });
  await page.route('**/api/tdsnap/launch', (route) => {
    launches += 1;
    return fulfillJson(route, { ok: true, launched: true });
  });
  await page.route('**/api/tdsnap/page-layout*', (route) =>
    fulfillJson(route, defaultLayout('Topics Menu Page')));

  await openEditor(page);
  await page.locator('#live-connect-btn').click();
  await expect(page.locator('#app-activity')).toContainText('Checking for TD Snap');
  await expect(page.locator('#live-connect-btn')).toHaveAttribute('aria-busy', 'true');
  releaseFirstStatus();
  await expect(page.locator('#wizard-items')).toBeVisible();
  await expect(page.locator('#app-activity')).toBeHidden();
  await expect(page.locator('#live-connect-btn')).toHaveAttribute('aria-busy', 'false');
  expect(launches).toBe(1);
});

test('a followed page missing from the page list is still sent by its own name', async ({ page }) => {
  // TD Snap moved to a page the list read at connect doesn't have (one just
  // created, say). Its live id is its title; it must not become "Page <title>".
  let submitted = null;
  let shown = 'Eating';
  await mockTD(page, {
    status: () => defaultStatus({ page: shown, pages: ['Eating', 'Games'] }),
    layout: (requested) => defaultLayout(requested || shown),
  });
  await page.route('**/api/tdsnap/edit-plan', (route) => {
    submitted = route.request().postDataJSON();
    return fulfillJson(route, { ok: false, error: 'stop here' });
  });

  await connect(page);
  shown = 'Brand New Page';
  await expect(page.locator('#current-page-label')).toHaveText('Brand New Page');
  await page.locator('#word-input').fill('Help');
  await page.locator('#word-input').press('Enter');
  await page.locator('#build-btn').click();
  await expect(page.locator('#review-target')).toHaveText('Brand New Page');
  await page.locator('#confirm-update-btn').click();
  await expect.poll(() => submitted?.page).toBe('Brand New Page');
});

test('open-page path goes straight to Add and edits only after confirmation', async ({ page }) => {
  let submitted = null;
  let editCalls = 0;
  await mockTD(page, {
    status: defaultStatus({ pages: ['Eating', 'Places'] }),
    layout: defaultLayout('Eating', {
      buttons: [{ slot: 0, label: 'Apple' }],
      free_slots: [1, 2, 3, 4, 5],
      fingerprint: 'eating-v1',
    }),
  });
  await page.route('**/api/tdsnap/edit-plan', (route) => {
    editCalls += 1;
    submitted = route.request().postDataJSON();
    return fulfillJson(route, {
      ok: true,
      page: 'Eating',
      buttons: 2,
      warnings: [],
      checks: {
        td_snap_edit: 'pass',
        target_page: 'pass',
        content: 'pass',
        positions: 'pass',
      },
    });
  });

  await connect(page);
  await expect(page.locator('#wizard-progress-label')).toHaveText('Build');
  await expect(page.locator('#parent-select')).toHaveValue('Eating');
  await expect(page.locator('#current-page-label')).toHaveText('Eating');
  await expect(page.locator('#file-badge')).toHaveText('TD Snap · Change app');
  // WCAG 2.5.3 (Label in Name): a voice-control user says what they see, so
  // the accessible name is the visible text and nothing else.
  await expect(page.locator('#file-badge')).toHaveAccessibleName('TD Snap · Change app');
  await expect(page.locator('#file-badge')).not.toHaveAttribute('aria-label', /.*/);
  await page.locator('#choose-page-btn').click();
  await expect(page.locator('#wizard-destination')).toBeVisible();
  await expect(page.locator('#parent-select')).toHaveValue('Eating');
  await page.locator('#wizard-destination .wizard-next').click();
  await expect(page.locator('#wizard-progress-label')).toHaveText('Build');
  await page.locator('#word-input').fill('Help');
  await page.locator('#word-add-btn').click();
  await page.locator('#word-input').fill('More');
  await page.locator('#word-input').press('Enter');
  await capture(page, 'after-add-words.png');
  await page.locator('#build-btn').click();

  await expect(page.locator('#wizard-progress-label')).toHaveText('Check');
  await expect(page.locator('#review-action')).toHaveText('Add 2 buttons to Eating');
  await expect(page.locator('#review-target')).toHaveText('Eating');
  await expect(page.locator('#review-items li')).toHaveCount(2);
  await expect(page.locator('#review-preview .cell.used')).toHaveCount(2);
  await expect(page.locator('#confirm-update-label')).toHaveText('Add 2 buttons to Eating');
  await capture(page, 'after-review-placement.png');
  expect(editCalls).toBe(0);

  await page.locator('#review-back-btn').click();
  await expect(page.locator('#chipbox .chip')).toHaveCount(2);
  await page.locator('#build-btn').click();
  await page.locator('#review-back-btn').click();
  await expect(page.locator('#wizard-progress-label')).toHaveText('Build');
  const help = page.locator('#preview .cell.used').filter({ hasText: 'Help' });
  await help.press('ArrowRight');
  await page.locator('#build-btn').click();
  await expect(page.locator('#review-placement')).toHaveText('The positions you chose');
  expect(editCalls).toBe(0);

  await page.locator('#confirm-update-btn').click();
  await expect(page.locator('#result-heading')).toHaveText('Done — TD Snap was updated');
  await capture(page, 'after-completion.png');
  expect(editCalls).toBe(1);
  expect(submitted).toMatchObject({
    operation: 'add_to_existing_page',
    page: 'Eating',
    fingerprint: 'eating-v1',
  });
  expect(submitted.items.map((item) => item.label)).toEqual(['Help', 'More']);
});

test('new-page secondary path validates the name and retains it', async ({ page }) => {
  let submitted = null;
  await mockTD(page, {
    status: defaultStatus({
      page: 'Topics Menu Page',
      grid: { cols: 5, rows: 5 },
      pages: ['Topics Menu Page', 'Eating', 'Games'],
    }),
    layout: defaultLayout('Topics Menu Page', {
      grid: { cols: 5, rows: 5 },
      free_slots: Array.from({ length: 25 }, (_, index) => index),
      fingerprint: 'topics-v1',
    }),
  });
  await page.route('**/api/tdsnap/page', (route) => {
    submitted = route.request().postDataJSON();
    return fulfillJson(route, {
      ok: true,
      page: 'Snacks',
      parent: 'Eating',
      buttons: 2,
      warnings: [],
      checks: {
        td_snap_edit: 'pass',
        navigation: 'pass',
        content: 'pass',
        symbols: 'pass',
      },
    });
  });

  await connect(page);
  await page.locator('#create-page-btn').click();
  await page.locator('#wizard-title .wizard-next').click();
  await expect(page.locator('#title-error')).toHaveText('Enter a name for the new page.');
  await expect(page.locator('#title-error')).toBeFocused();

  await page.locator('#title-input').fill('Snacks');
  await page.locator('#wizard-title .wizard-next').click();
  await expect(page.locator('#wizard-progress-label')).toHaveText('Build');
  await expect(page.locator('#placement-title')).toContainText('Eating');
  await expect(page.locator('#placement-copy')).toContainText(
    'The new Snacks button will be added to Eating.',
  );
  await expect(page.locator('#parent-select')).toHaveValue('Eating');
  await page.locator('#wizard-destination .wizard-back').click();
  await expect(page.locator('#title-input')).toHaveValue('Snacks');
  await page.locator('#wizard-title .wizard-next').click();
  await page.locator('#wizard-destination .wizard-next').click();

  await page.locator('#word-input').fill('More please');
  await page.locator('#word-add-btn').click();
  await page.locator('#word-input').fill('No thanks');
  await page.locator('#word-add-btn').click();
  await page.locator('#build-btn').click();
  await expect(page.locator('#result-heading')).toHaveText('Check positions before adding');
  await expect(page.locator('#review-target')).toHaveText('Snacks, found from Eating');
  await expect(page.locator('#confirm-update-label')).toHaveText('Create Snacks with 2 buttons');
  expect(submitted).toBeNull();
  await page.locator('#confirm-update-btn').click();

  expect(submitted.parent).toBe('Eating');
  expect(submitted.title).toBe('Snacks');
  expect(submitted.operation).toBe('create_page');
  expect(submitted.items.map((item) => item.label)).toEqual(['More please', 'No thanks']);
});

test('new-page flow checks that the selected parent has room', async ({ page }) => {
  await mockTD(page, {
    status: defaultStatus({ pages: ['Eating', 'Full'] }),
    layout: (requested) => requested === 'Full'
      ? defaultLayout('Full', {
        buttons: [{ slot: 0, label: 'A' }, { slot: 1, label: 'B' }],
        free_slots: [],
      })
      : defaultLayout(requested || 'Eating'),
  });

  await connect(page);
  await page.locator('#create-page-btn').click();
  await page.locator('#title-input').fill('New Page');
  await page.locator('#wizard-title .wizard-next').click();
  await page.locator('#parent-select').selectOption('Full');
  await expect(page.locator('#parent-capacity')).toContainText('full');
  await page.locator('#wizard-destination .wizard-next').click();
  await expect(page.locator('#destination-error')).toContainText('full');
  await expect(page.locator('#wizard-destination')).toBeVisible();
});

test('new-page flow rejects a title that already exists', async ({ page }) => {
  await mockTD(page, {
    status: defaultStatus({ pages: ['Eating', 'Existing'] }),
  });
  await connect(page);
  await page.locator('#create-page-btn').click();
  await page.locator('#title-input').fill(' existing ');
  await page.locator('#wizard-title .wizard-next').click();
  await expect(page.locator('#title-error')).toContainText('already exists');
  await expect(page.locator('#wizard-title')).toBeVisible();
});

test('exported TD Snap file can create and save an edited copy', async ({ page }) => {
  let submitted = null;
  await page.route('**/api/pageset', (route) => fulfillJson(route, {
    ok: true,
    session_id: 'file-session',
    filename: 'sample.sps',
    schema_version: '4.13',
    grid: { cols: 3, rows: 2 },
    pages: [{ id: 1, title: 'Home' }],
    baseline_problems: [],
  }));
  await page.route('**/api/pageset/file-session/page/1/capacity', (route) =>
    fulfillJson(route, { ok: true, free_cells: 2 }));
  await page.route('**/api/pageset/file-session/page', async (route) => {
    submitted = route.request().postDataJSON();
    return fulfillJson(route, {
      ok: true,
      buttons: submitted.items.length,
      edits: 1,
      checks: {
        sqlite_integrity: 'pass', linkage_chains: 'pass', roundtrip_diff: 'pass',
      },
    });
  });
  await page.route('**/api/pageset/file-session/pages', (route) => fulfillJson(route, {
    ok: true, pages: [{ id: 1, title: 'Home' }, { id: 2, title: 'Snacks' }],
  }));

  await openEditor(page);
  await page.locator('#provider-file').click();
  await page.locator('#file-input').setInputFiles({
    name: 'sample.sps',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from('synthetic pageset'),
  });
  // An exported file opens on the page picker; creating a page is a link there.
  await expect(page.locator('#wizard-destination')).toBeVisible();
  await page.locator('#destination-new-btn').click();
  await expect(page.locator('#wizard-title')).toBeVisible();
  await page.locator('#title-input').fill('Snacks');
  await page.locator('#wizard-title .wizard-next').click();
  await expect(page.locator('#parent-capacity')).toContainText('2 empty spaces');
  await page.locator('#wizard-destination .wizard-next').click();
  await page.locator('#word-input').fill('Chips, Apple');
  await page.locator('#word-input').press('Enter');
  await page.locator('#build-btn').click();
  await page.locator('#confirm-update-btn').click();

  await expect(page.locator('#result-heading')).toHaveText('Done — save the edited copy to keep it');
  await expect(page.locator('#file-save-btn')).toBeVisible();
  await expect(page.locator('#file-save-btn')).toHaveAttribute(
    'href', '/api/pageset/file-session/download',
  );
  expect(submitted).toMatchObject({ title: 'Snacks', parent_page_id: 1 });
  expect(submitted.items.map((item) => item.label)).toEqual(['Chips', 'Apple']);
});

test('words are required on the words-and-phrases question', async ({ page }) => {
  await mockTD(page);
  await existingItems(page);
  await page.locator('#build-btn').click();
  await expect(page.locator('#items-error')).toHaveText(
    'Add at least one word or phrase before continuing.',
  );
  await expect(page.locator('#items-error')).toBeFocused();
  await expect(page.locator('#wizard-items')).toBeVisible();
});

test('a step heading is not ringed when the wizard focuses it', async ({ page }) => {
  // Every step heading is focused as its step opens, so a screen reader
  // announces the move. Nothing can Tab to one, so the indicator marks
  // nothing actionable — and half-suppressing it left a stray blue halo
  // around the title of every screen, starting with the first.
  await mockTD(page);
  await openEditor(page);

  const painted = await page.locator('#load-heading').evaluate((heading) => {
    const style = getComputedStyle(heading);
    return {
      focused: document.activeElement === heading,
      outlineWidth: style.outlineWidth,
      boxShadow: style.boxShadow,
    };
  });
  expect(painted.focused).toBe(true);
  expect(painted.boxShadow).toBe('none');
  expect(painted.outlineWidth).toBe('0px');

  // And the same on the next step, which is focused the same way.
  await connect(page);
  const next = await page.locator('#items-heading').evaluate((heading) => ({
    focused: document.activeElement === heading,
    boxShadow: getComputedStyle(heading).boxShadow,
  }));
  expect(next.focused).toBe(true);
  expect(next.boxShadow).toBe('none');
});

test('TD Snap closing mid-session shows one banner, and Check again clears it', async ({ page }) => {
  test.setTimeout(30_000);
  let running = true;
  await mockTD(page, {
    status: () => (running
      ? defaultStatus()
      : { ok: true, available: true, running: false, unlocked: true }),
  });
  await existingItems(page);
  await page.locator('#word-input').fill('apple');
  await page.locator('#word-add-btn').click();
  await expect(page.locator('#live-lost')).toBeHidden();

  running = false;
  await expect(page.locator('#live-lost')).toBeVisible({ timeout: 12_000 });
  await expect(page.locator('#live-lost')).toContainText('can’t see TD Snap');
  await expect(page.locator('#preview-live-text')).toHaveText('Not connected');
  // Planned work is untouched while TD Snap is away.
  await expect(page.locator('#chipbox')).toContainText('apple');
  const results = await new AxeBuilder({ page }).include('#live-lost').analyze();
  expect(results.violations).toEqual([]);

  running = true;
  await page.locator('#live-lost-retry').click();
  await expect(page.locator('#live-lost')).toBeHidden();
  await expect(page.locator('#preview-live-text')).toHaveText('Live · Eating');
  await expect(page.locator('#chipbox')).toContainText('apple');
});

test('locked Windows reports a plain-language connection error', async ({ page }) => {
  let locked = true;
  await page.route('**/api/tdsnap/status', (route) =>
    fulfillJson(route, defaultStatus({ unlocked: !locked })));
  await page.route('**/api/tdsnap/page-layout*', (route) =>
    fulfillJson(route, defaultLayout('Eating')));
  await openEditor(page);
  await page.locator('#live-connect-btn').click();
  await expect(page.locator('#connection-error')).toBeVisible();
  await capture(page, 'after-connection-failure.png');
  await expect(page.locator('#connection-error')).toContainText(
    'AAC Editor couldn’t reach TD Snap. Nothing was changed.',
  );
  await expect(page.locator('#connection-retry')).toBeVisible();
  await expect(page.locator('#connection-help-btn')).toBeVisible();
  await page.locator('#connection-help-btn').click();
  await expect(page.locator('#connection-help-details')).toHaveAttribute('open', '');
  await expect(page.locator('#connection-help-details summary')).toBeFocused();
  locked = false;
  await page.locator('#connection-retry').click();
  await expect(page.locator('#wizard-items')).toBeVisible();
  await expect(page.locator('#step-load')).toBeHidden();
});

test('a request that never resolves exits the connection busy state', async ({ page }) => {
  test.setTimeout(20_000);
  await page.route('**/api/tdsnap/status', async () => {
    await new Promise(() => {});
  });
  await openEditor(page);
  await page.locator('#live-connect-btn').click();
  await expect(page.locator('#connection-error')).toBeVisible({ timeout: 12_000 });
  await expect(page.locator('#connection-error')).toContainText(
    'AAC Editor couldn’t reach TD Snap. Nothing was changed.',
  );
  await expect(page.locator('#live-connect-btn')).toBeEnabled();
  await expect(page.locator('#live-connect-btn')).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('body')).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('#app-activity')).toBeHidden();
});

test('Back from naming a new page returns to the word list on the same page', async ({ page }) => {
  await mockTD(page);
  await existingItems(page);
  await page.locator('#word-input').fill('apple');
  await page.locator('#word-input').press('Enter');
  await page.locator('#create-page-btn').click();
  await expect(page.locator('#wizard-title')).toBeVisible();
  await page.locator('#wizard-title .wizard-back').click();
  // Straight back where the user was — no screen they never saw on the way in.
  await expect(page.locator('#wizard-items')).toBeVisible();
  await expect(page.locator('#current-page-label')).toHaveText('Eating');
  await expect(page.locator('#capacity')).toHaveText('1 button ready to add · 5 spaces left');
  await expect(page.locator('#chipbox .chip')).toHaveCount(1);
});

test('a partial create resumes on the created page without duplicate buttons', async ({ page }) => {
  let created = false;
  await mockTD(page, {
    status: () => defaultStatus({
      page: created ? 'World Cup Final' : 'Topics Menu Page',
      grid: { cols: 3, rows: 2 },
      pages: created ? ['Topics Menu Page', 'World Cup Final'] : ['Topics Menu Page'],
    }),
    layout: (requested) => defaultLayout(requested || 'World Cup Final', {
      buttons: requested === 'World Cup Final' ? [{ slot: 0, label: 'Roar' }] : [],
      free_slots: requested === 'World Cup Final' ? [1, 2, 3, 4, 5] : [0, 1, 2, 3, 4, 5],
      fingerprint: requested === 'World Cup Final' ? 'world-cup-v1' : 'topics-v1',
    }),
  });
  await page.route('**/api/tdsnap/page', (route) => {
    created = true;
    return fulfillJson(route, {
      ok: false,
      error: 'TD Snap stopped after creating the page.',
    }, 400);
  });

  await newItems(page, 'World Cup Final');
  await page.locator('#word-input').fill('Roar, Cheer');
  await page.locator('#word-input').press('Enter');
  await page.locator('#build-btn').click();
  await page.locator('#confirm-update-btn').click();

  await expect(page.locator('#wizard-items')).toBeVisible();
  await expect(page.locator('#current-page-label')).toHaveText('World Cup Final');
  await expect(page.locator('#parent-select')).toHaveValue('World Cup Final');
  await expect(page.locator('#chipbox .chip')).toHaveCount(1);
  await expect(page.locator('#chipbox .chip')).toContainText('Cheer');
  await expect(page.locator('#items-error')).toContainText('created the page');
  await expect(page.locator('#items-error')).toContainText('1 button is already there');
  await expect(page.locator('#items-error')).toContainText('1 button remains');
});

test('live monitoring follows an existing TD Snap page and keeps the full list', async ({ page }) => {
  let statusCalls = 0;
  await page.route('**/api/ai/status*', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 6000));
    return fulfillJson(route, readyStatus());
  });
  await mockTD(page, {
    status: () => {
      statusCalls += 1;
      const current = statusCalls === 1 ? 'Eating' : 'Games';
      return defaultStatus({
        page: current,
        grid: { cols: 2, rows: 2 },
        pages: ['Eating', 'Games', 'Nested Page', 'Topics Menu Page'],
      });
    },
    layout: (requested) => {
      const current = requested || 'Games';
      return defaultLayout(current, {
        grid: { cols: 2, rows: 2 },
        buttons: [{ slot: 0, label: current === 'Games' ? 'Play' : 'Apple' }],
        free_slots: [1, 2, 3],
        fingerprint: current + '-v1',
      });
    },
  });

  await connect(page);
  await expect(page.locator('#parent-select')).toHaveValue('Games', { timeout: 4000 });
  await expect(page.locator('#preview-live-text')).toContainText('Games');
  await expect(page.locator('#preview .cell.existing')).toContainText('Play');
  await expect(page.locator('#parent-select option')).toHaveCount(4);
});

test('the suggestion panel asks again while the model is being checked', async ({ page }) => {
  // It used to ask once, so "Checking the suggestion model…" stayed on screen
  // until the app was reloaded, although the check had finished long before.
  let asked = 0;
  await page.route('**/api/ai/status*', (route) => {
    asked += 1;
    return fulfillJson(route, readyStatus(asked < 3 ? {
      ai: {
        ...AI_DOWNLOADING, summary: 'Checking the suggestion model…', checking: true,
      },
    } : {}));
  });
  await mockTD(page);
  await existingItems(page);
  await expect(page.locator('#ai-panel')).toHaveAttribute('data-ai-state', 'ready', {
    timeout: 12000,
  });
  const settled = asked;
  await page.waitForTimeout(2500);
  expect(asked).toBe(settled); // and stops once there is an answer
});

test('page suggestions are visible while typing', async ({ page }) => {
  await mockTD(page);
  await connect(page);
  await page.locator('#choose-page-btn').click();
  await page.locator('#parent-filter').fill('game');

  await expect(page.locator('#parent-filter')).toBeFocused();
  await expect(page.locator('#parent-select')).toHaveAttribute('size', '2');
  await expect(page.locator('#parent-select option')).toHaveText(['Eating', 'Games']);

  await page.locator('#parent-filter-clear').click();
  await expect(page.locator('#parent-select')).toHaveAttribute('size', '1');
});

test('a new topic page is not changed by live page monitoring', async ({ page }) => {
  await page.clock.install();
  let statusCalls = 0;
  await mockTD(page, {
    status: () => {
      statusCalls += 1;
      return defaultStatus({
        page: statusCalls > 1 ? 'Eating' : 'Topics Menu Page',
        grid: statusCalls > 1 ? { cols: 2, rows: 2 } : { cols: 10, rows: 5 },
        pages: ['Topics Menu Page', 'Eating', 'Games'],
      });
    },
    layout: defaultLayout('Topics Menu Page', {
      grid: { cols: 10, rows: 5 },
      free_slots: Array.from({ length: 50 }, (_, index) => index),
      fingerprint: 'topics-v1',
    }),
  });

  await newItems(page, 'Dinosaurs');
  await page.locator('#style-topic').click();
  await page.locator('#word-input').fill('Roar, Stomp, Chomp, Sleep, Run, Hide');
  await page.locator('#word-input').press('Enter');
  await expect(page.locator('#preview .cell.used')).toHaveCount(6);
  // Run three live-poll intervals (1.5 s each in livewatch.js) on the page's
  // clock, so the poll timer is guaranteed to have fired, rather than sleeping
  // for less than one interval and proving nothing.
  let polled = 0;
  page.on('request', (request) => {
    if (request.url().includes('/api/tdsnap/status')) polled += 1;
  });
  await runClock(page, 4500);
  // In new-page mode the builder owns the grid, so the monitor must not even
  // ask TD Snap which page is open.
  expect(polled).toBe(0);
  await expect(page.locator('#preview .cell.used')).toHaveCount(6);
  await expect(page.locator('#parent-select')).toHaveValue('Topics Menu Page');
});

test('AI suggestions use the chosen existing page and current buttons', async ({ page }) => {
  let request = null;
  await mockTD(page, {
    status: defaultStatus({
      page: 'Breakfast Foods',
      pages: ['Breakfast Foods', 'Topics Menu Page'],
    }),
    layout: defaultLayout('Breakfast Foods', {
      buttons: [{ slot: 0, label: 'Eggs' }, { slot: 1, label: 'Bacon' }],
      free_slots: [2, 3, 4, 5],
      fingerprint: 'breakfast-v1',
    }),
  });
  await page.route('**/api/ai/status*', (route) => fulfillJson(route, readyStatus()));
  await page.route('**/api/ai/words', (route) => {
    request = route.request().postDataJSON();
    return fulfillJson(route, {
      ok: true, words: ['Eggs', 'Waffles'], engine: 'ollama',
      requested: 10, returned: 2, retried: false, note: '',
    });
  });

  await existingItems(page);
  await openSuggestions(page);
  await expect(page.locator('#ai-go')).toBeEnabled();
  await page.locator('#ai-go').click();

  expect(request.category).toBe('Breakfast Foods');
  expect(request.existing).toEqual(['Eggs', 'Bacon']);
  // Eggs is already on the page, so it is never offered; nothing reaches the
  // page until the suggestion is kept.
  await expect(page.locator('#ai-tray .chip')).toHaveCount(1);
  await expect(page.locator('#chipbox .chip')).toHaveCount(0);
  await page.locator('#ai-tray-keep-all').click();
  await expect(page.locator('#chipbox .chip')).toHaveCount(1);
  await expect(page.locator('#chipbox .chip')).toContainText('Waffles');
});

test('AI topic phrases keep meaning-matched colors and rows', async ({ page }) => {
  let request = null;
  await mockTD(page, {
    status: defaultStatus({
      page: 'Topics Menu Page',
      grid: { cols: 5, rows: 5 },
      pages: ['Topics Menu Page'],
    }),
    layout: defaultLayout('Topics Menu Page', {
      grid: { cols: 5, rows: 5 },
      free_slots: Array.from({ length: 25 }, (_, index) => index),
      fingerprint: 'topics-v1',
    }),
  });
  await page.route('**/api/ai/status*', (route) => fulfillJson(route, readyStatus()));
  await page.route('**/api/ai/words', (route) => {
    request = route.request().postDataJSON();
    return fulfillJson(route, {
      ok: true,
      engine: 'ollama',
      requested: 10, returned: 5, retried: false, note: '',
      words: [
        { label: 'Who is your favorite?', function: 'comment' },
        { label: 'The story has magic', function: 'question' },
        { label: 'I love this story', function: 'personal' },
        { label: 'I do not like spiders', function: 'positive' },
        { label: 'I read it with Mom', function: 'comment' },
      ],
    });
  });

  await newItems(page, 'Harry Potter');
  await page.locator('#style-topic').click();
  await openSuggestions(page);
  await expect(page.locator('#ai-go')).toBeEnabled();
  await page.locator('#ai-go').click();
  await expect(page.locator('#ai-tray')).toBeVisible();
  await page.locator('#ai-tray-keep-all').click();

  expect(request.kind).toBe('phrases');
  const expected = [
    ['Who is your favorite?', 'rgb(30, 136, 229)', '0'],
    ['The story has magic', 'rgb(245, 124, 0)', '5'],
    ['I love this story', 'rgb(67, 160, 71)', '10'],
    ['I do not like spiders', 'rgb(229, 57, 53)', '15'],
    ['I read it with Mom', 'rgb(142, 36, 170)', '20'],
  ];
  for (const [label, color, slot] of expected) {
    const cell = page.locator('#preview .cell.used').filter({ hasText: label });
    await expect(cell).toHaveCSS('border-color', color);
    await expect(cell).toHaveAttribute('data-slot', slot);
    await cell.click();
    await expect(cell).toHaveAttribute('aria-pressed', 'true');
    await expect(cell).toHaveCSS('border-color', color);
  }
});

test('another edit refreshes the existing layout before a second submission', async ({ page }) => {
  let layoutCalls = 0;
  const submissions = [];
  await mockTD(page, {
    status: defaultStatus({ page: 'Eating', pages: ['Eating'] }),
    layout: () => {
      layoutCalls += 1;
      return defaultLayout('Eating', {
        buttons: [{ slot: 0, label: layoutCalls > 1 ? 'Apple' : 'Old Apple' }],
        free_slots: [1, 2, 3, 4, 5],
        fingerprint: layoutCalls > 1 ? 'eating-v2' : 'eating-v1',
      });
    },
  });
  await page.route('**/api/tdsnap/edit-plan', (route) => {
    submissions.push(route.request().postDataJSON());
    return fulfillJson(route, {
      ok: true,
      buttons: 1,
      checks: { td_snap_edit: 'pass', content: 'pass', positions: 'pass' },
      warnings: [],
    });
  });

  await existingItems(page);
  await page.locator('#word-input').fill('Pizza');
  await page.locator('#word-add-btn').click();
  await page.locator('#build-btn').click();
  await page.locator('#confirm-update-btn').click();
  await page.locator('#another-btn').click();
  await expect(page.locator('#wizard-items')).toBeVisible();
  await page.locator('#word-input').fill('Pasta');
  await page.locator('#word-add-btn').click();
  await page.locator('#build-btn').click();
  await page.locator('#confirm-update-btn').click();

  expect(submissions).toHaveLength(2);
  expect(submissions[0].fingerprint).toBe('eating-v1');
  expect(submissions[1].fingerprint).toBe('eating-v2');
});

test('existing labels are de-duplicated and page capacity is enforced', async ({ page }) => {
  await mockTD(page, {
    status: defaultStatus({ grid: { cols: 2, rows: 1 }, pages: ['Eating'] }),
    layout: defaultLayout('Eating', {
      grid: { cols: 2, rows: 1 },
      buttons: [{ slot: 0, label: 'Apple' }],
      free_slots: [1],
      fingerprint: 'eating-v1',
    }),
  });
  await existingItems(page);
  await page.locator('#word-input').fill('apple, Banana, Cherry');
  await page.locator('#word-input').press('Enter');
  await expect(page.locator('#chipbox .chip')).toHaveCount(1);
  await expect(page.locator('#chipbox .chip-body')).toContainText('Banana');
  await expect(page.locator('#chip-note')).toContainText(
    'apple is already on Eating, so it wasn’t added.',
  );
  await expect(page.locator('#chip-note')).toContainText('Eating is full.');
  await expect(page.locator('#chip-note')).toContainText('Cherry');
  await expect(page.locator('#word-input')).toBeDisabled();
  await expect(page.locator('#capacity')).toHaveText('1 button ready to add · 0 spaces left');
});

/* A new page is empty, so it has the whole grid. The free-cell list belongs to
   whichever page was open when "Create a new page" was clicked, and leaving it
   in place capped the new page at that page's leftovers — one nearly-full page
   meant one button, with the input disabled and no way to say why. */
test('a new page gets the whole grid, not the free cells of the page it came from', async ({ page }) => {
  await mockTD(page, {
    status: defaultStatus({ grid: { cols: 3, rows: 2 }, pages: ['Eating', 'Topics Menu Page'] }),
    layout: defaultLayout('Eating', {
      grid: { cols: 3, rows: 2 },
      buttons: [0, 1, 2, 3, 4].map((slot) => ({ slot, label: `Button ${slot}` })),
      free_slots: [5],
    }),
  });
  await newItems(page, 'Video games');
  await expect(page.locator('#capacity')).toHaveText('6 spaces available');

  await page.locator('#word-input').fill('Mario, Zelda, Minecraft');
  await page.locator('#word-input').press('Enter');
  await expect(page.locator('#chipbox .chip')).toHaveCount(3);
  await expect(page.locator('#word-input')).toBeEnabled();
  await expect(page.locator('#capacity')).toHaveText('3 buttons ready to add · 3 spaces left');
});

test('duplicate feedback names every skipped button and preserves spelling', async ({ page }) => {
  await mockTD(page, {
    status: defaultStatus({ pages: ['Eating'] }),
    layout: defaultLayout('Eating', {
      buttons: [{ slot: 0, label: 'Apple' }, { slot: 1, label: 'More' }],
      free_slots: [2, 3, 4, 5],
    }),
  });
  await existingItems(page);
  await page.locator('#word-input').fill('aPpLe, MORE, Banana');
  await page.locator('#word-input').press('Enter');
  await expect(page.locator('#chip-note li')).toHaveText(['aPpLe', 'MORE']);
  await expect(page.locator('#chip-note')).toContainText(
    'These buttons are already on Eating, so they weren’t added:',
  );
});

test('a full page uses human capacity language and blocks adding', async ({ page }) => {
  await mockTD(page, {
    status: defaultStatus({ grid: { cols: 1, rows: 1 }, pages: ['Eating'] }),
    layout: defaultLayout('Eating', {
      grid: { cols: 1, rows: 1 },
      buttons: [{ slot: 0, label: 'Apple' }],
      free_slots: [],
    }),
  });
  await existingItems(page);
  await expect(page.locator('#capacity')).toHaveText('Page is full');
  await expect(page.locator('#parent-capacity')).toContainText(
    '“Eating” is full. Choose another page',
  );
  await expect(page.locator('#word-input')).toBeDisabled();
  await expect(page.locator('#word-add-btn')).toBeDisabled();
});

test('button editor validates labels and preserves spoken text and color', async ({ page }) => {
  await mockTD(page);
  await existingItems(page);
  await page.locator('#word-input').fill('Hello, Goodbye');
  await page.locator('#word-input').press('Enter');
  await page.locator('#chipbox .chip-body').filter({ hasText: 'Hello' }).click();
  await page.locator('#edit-label').fill('Goodbye');
  await page.locator('#edit-save').click();
  await expect(page.locator('#chip-editor')).toBeVisible();
  await expect(page.locator('#edit-label')).toHaveJSProperty(
    'validationMessage',
    'Each button needs a unique label.',
  );
  await page.locator('#edit-label').fill('Greeting');
  await page.locator('#edit-message').fill('Hello, it is good to see you');
  await page.locator('#edit-fn-row [data-fn="personal"]').click();
  await page.locator('#edit-save').click();
  await expect(page.locator('#chip-editor')).toBeHidden();
  const greeting = page.locator('#chipbox .chip-body').filter({ hasText: 'Greeting' });
  await expect(greeting).toHaveAttribute('aria-label', /Personal.*speaks/);
  await page.locator('#build-btn').click();
  await expect(page.locator('#review-items')).toContainText('Speaks: Hello, it is good to see you');
});

test('radio groups, headings, and placement work with a keyboard', async ({ page }) => {
  await mockTD(page, {
    status: defaultStatus({ page: 'Topics Menu Page', pages: ['Topics Menu Page'] }),
    layout: defaultLayout('Topics Menu Page'),
  });
  await connect(page);
  await page.locator('#create-page-btn').focus();
  await page.locator('#create-page-btn').press('Enter');
  await expect(page.locator('#title-heading')).toBeFocused();
  await page.locator('#title-input').fill('Keyboard Page');
  await page.locator('#wizard-title .wizard-next').click();
  await page.locator('#wizard-destination .wizard-next').click();
  await page.locator('#style-words').focus();
  await page.locator('#style-words').press('ArrowRight');
  await expect(page.locator('#style-topic')).toHaveAttribute('aria-checked', 'true');
  await page.locator('#word-input').fill('How are you?, Great');
  await page.locator('#word-input').press('Enter');
  await page.locator('#build-btn').click();
  await page.locator('#review-back-btn').click();
  const first = page.locator('#preview .cell.used').filter({ hasText: 'How are you?' });
  await first.press('ArrowRight');
  await expect(page.locator('#preview .cell.used').filter({ hasText: 'How are you?' }))
    .toHaveAttribute('aria-label', /column 2/);
});

test('a page-layout error is visible and a later selection recovers', async ({ page }) => {
  let placesAttempts = 0;
  let releaseFirstPlaces;
  const firstPlacesGate = new Promise((resolve) => { releaseFirstPlaces = resolve; });
  await mockTD(page, {
    status: defaultStatus({ pages: ['Eating', 'Places'] }),
    layout: async (requested, route) => {
      // A single failed read is retried (see the next test), so the first
      // selection fails on every attempt it makes.
      if (requested === 'Places' && ++placesAttempts <= 3) {
        if (placesAttempts === 1) await firstPlacesGate;
        return route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, error: 'TD Snap changed pages during inspection.' }),
        });
      }
      return defaultLayout(requested || 'Eating');
    },
  });

  await connect(page);
  await page.locator('#choose-page-btn').click();
  await page.locator('#parent-select').selectOption('Places');
  await expect(page.locator('#wizard-items .preview-frame')).toHaveAttribute('aria-busy', 'true');
  releaseFirstPlaces();
  await expect(page.locator('#build-error')).toContainText(
    'Couldn’t load the selected page.',
  );
  await expect(page.locator('#parent-capacity')).toContainText('could not be loaded');
  await page.locator('#parent-select').selectOption('Eating');
  await page.locator('#parent-select').selectOption('Places');
  await expect(page.locator('#build-error')).toBeHidden();
  await expect(page.locator('#parent-capacity')).toContainText(
    '6 empty spaces AAC Editor can update safely',
  );
});

test('a page caught mid-navigation is read again rather than reported as an error', async ({ page }) => {
  // TD Snap has no page grid for a moment while it changes pages; a read at
  // that instant used to send the user to the page picker with an error.
  let attempts = 0;
  await mockTD(page, {
    layout: async (requested, route) => {
      if (++attempts === 1) {
        return route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, error: "TD Snap's current page could not be identified." }),
        });
      }
      return defaultLayout(requested || 'Eating');
    },
  });
  await connect(page);
  await expect(page.locator('#current-page-label')).toHaveText('Eating');
  await expect(page.locator('#build-error')).toBeHidden();
  expect(attempts).toBe(2);
});

test('Continue waits for the page being loaded instead of asking for another click', async ({ page }) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  await mockTD(page, {
    status: defaultStatus({ pages: ['Eating', 'Places'] }),
    layout: async (requested) => {
      if (requested === 'Places') await gate;
      return defaultLayout(requested || 'Eating');
    },
  });
  await connect(page);
  await page.locator('#choose-page-btn').click();
  await page.locator('#parent-select').selectOption('Places');
  await page.locator('#wizard-destination .wizard-next').click();
  await expect(page.locator('#destination-error')).toBeHidden();
  release();
  await expect(page.locator('#wizard-items')).toBeVisible();
  await expect(page.locator('#current-page-label')).toHaveText('Places');
});

test('planned words that follow TD Snap to another page say so', async ({ page }) => {
  let visible = 'Eating';
  await mockTD(page, {
    status: () => defaultStatus({ page: visible }),
    layout: (requested) => defaultLayout(requested || visible),
  });
  await existingItems(page);
  await page.locator('#word-input').fill('pizza');
  await page.locator('#word-input').press('Enter');
  visible = 'Games';
  await expect(page.locator('#current-page-label')).toHaveText('Games', { timeout: 10_000 });
  await expect(page.locator('#chip-note')).toContainText('TD Snap is now showing “Games”');
  await expect(page.locator('#chip-note')).toContainText('“Eating”');
});

test('verification warnings appear only after explicit confirmation', async ({ page }) => {
  let releaseEdit;
  const editGate = new Promise((resolve) => { releaseEdit = resolve; });
  await mockTD(page);
  await page.route('**/api/tdsnap/edit-plan', async (route) => {
    await editGate;
    return fulfillJson(route, {
      ok: true,
      buttons: 1,
      checks: { td_snap_edit: 'pass', content: 'pass', symbols: 'partial' },
      warnings: ['TD Snap could not find a symbol for 1 button.'],
    });
  });

  await existingItems(page);
  await page.locator('#word-input').fill('Unusualword');
  await page.locator('#word-add-btn').click();
  await page.locator('#build-btn').click();
  await expect(page.locator('#app-activity')).toBeHidden();
  await page.locator('#confirm-update-btn').click();
  await expect(page.locator('#app-activity')).toContainText('Updating TD Snap and checking');
  await expect(page.locator('#confirm-update-btn')).toHaveAttribute('aria-busy', 'true');
  releaseEdit();
  await expect(page.locator('#checks li.warning')).toContainText('Matching symbols');
  await expect(page.locator('#result-warnings')).toContainText('could not find a symbol');
  await expect(page.locator('#result-heading')).toBeFocused();
});

test('a confirmed edit can run past the API deadline', async ({ page }) => {
  let editStarted;
  let finishEdit;
  const started = new Promise((resolve) => { editStarted = resolve; });
  const finish = new Promise((resolve) => { finishEdit = resolve; });
  await page.clock.install();
  await mockTD(page);
  await page.route('**/api/tdsnap/edit-plan', async (route) => {
    editStarted();
    await finish;
    return fulfillJson(route, { ok: true, buttons: 1, checks: {}, warnings: [] });
  });

  await existingItems(page);
  await page.locator('#word-input').fill('Help');
  await page.locator('#word-add-btn').click();
  await page.locator('#build-btn').click();
  await page.locator('#confirm-update-btn').click();
  await started;
  await page.clock.fastForward(10_001);
  finishEdit();

  await expect(page.locator('#result-heading')).toHaveText('Done \u2014 TD Snap was updated');
});

for (const viewport of [
  { name: '1100 by 800', width: 1100, height: 800, compact: false },
  { name: '760 by 560', width: 760, height: 560, compact: false },
  { name: '200 percent equivalent reflow', width: 550, height: 400, compact: true },
]) {
  test('layout remains readable at ' + viewport.name, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await mockTD(page);
    await connect(page);
    const layout = await page.evaluate(() => {
      const headingElement = document.querySelector('#items-heading');
      const heading = headingElement.getBoundingClientRect();
      const topElement = document.elementFromPoint(heading.left + 4, heading.top + 4);
      return {
        viewportWidth: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        headingTop: heading.top,
        headingVisible: topElement === headingElement || headingElement.contains(topElement),
      };
    });
    expect(layout.documentWidth).toBeLessThanOrEqual(layout.viewportWidth);
    expect(layout.headingTop).toBeGreaterThanOrEqual(0);
    expect(layout.headingVisible).toBe(true);
    await expect(page.locator('#items-heading')).toBeFocused();
    if (!viewport.compact) {
      await page.locator('#word-input').fill('Help');
      await page.locator('#word-add-btn').click();
      await page.locator('#build-btn').click();
      const review = await page.evaluate(() => ({
        headingTop: document.querySelector('#result-heading').getBoundingClientRect().top,
        documentWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
      }));
      expect(review.headingTop).toBeGreaterThanOrEqual(0);
      expect(review.documentWidth).toBeLessThanOrEqual(review.viewportWidth);
      await expect(page.locator('#result-heading')).toBeFocused();
    }
  });
}

test('leaving with planned buttons asks first', async ({ page }) => {
  await mockTD(page);
  await existingItems(page);
  await page.locator('#word-input').fill('apple');
  await page.locator('#word-add-btn').click();
  await expect(page.locator('.chip')).toHaveCount(1);

  let asked = false;
  page.on('dialog', (dialog) => {
    asked = dialog.type() === 'beforeunload';
    return dialog.dismiss();
  });
  await page.close({ runBeforeUnload: true });
  await expect.poll(() => asked).toBe(true);
});

test('leaving with nothing planned does not ask', async ({ page }) => {
  await mockTD(page);
  await existingItems(page);

  let asked = false;
  page.on('dialog', (dialog) => {
    asked = true;
    return dialog.dismiss();
  });
  await page.close({ runBeforeUnload: true });
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(asked).toBe(false);
});

async function applyOneEdit(page, word = 'apple') {
  await page.route('**/api/tdsnap/edit-plan', (route) => fulfillJson(route, {
    ok: true, added: 1, checks: [{ name: 'TD Snap saved the change', ok: true }],
  }));
  await existingItems(page);
  await page.locator('#word-input').fill(word);
  await page.locator('#word-add-btn').click();
  await page.locator('#build-btn').click();
  await page.locator('#confirm-update-btn').click();
  await expect(page.locator('#success-state')).toBeVisible();
}

async function closeAndReportPrompt(page) {
  let asked = false;
  page.on('dialog', (dialog) => {
    if (dialog.type() === 'beforeunload') asked = true;
    return dialog.dismiss();
  });
  await page.close({ runBeforeUnload: true });
  await new Promise((resolve) => setTimeout(resolve, 500));
  return asked;
}

test('leaving after a successful edit does not ask', async ({ page }) => {
  // The words stay in state after a successful edit; they are in the page set
  // by then, so leaving is safe and must not prompt.
  await mockTD(page);
  await applyOneEdit(page);
  expect(await closeAndReportPrompt(page)).toBe(false);
});

test('composing again after a successful edit asks', async ({ page }) => {
  await mockTD(page);
  await applyOneEdit(page);

  await page.locator('#another-btn').click();
  await expect(page.locator('#wizard-items')).toBeVisible();
  await page.locator('#word-input').fill('banana');
  await page.locator('#word-add-btn').click();

  expect(await closeAndReportPrompt(page)).toBe(true);
});

test('an unexpected failure is surfaced instead of failing silently', async ({ page }) => {
  await mockTD(page);
  await openEditor(page);
  await expect(page.locator('#app-error')).toBeHidden();

  await page.evaluate(() => {
    // An unhandled rejection is the shape most of the app's async work takes.
    Promise.reject(new Error('simulated failure'));
  });

  await expect(page.locator('#app-error')).toBeVisible();
  await expect(page.locator('#app-error-text')).toHaveText('simulated failure');
  await page.locator('#app-error-dismiss').click();
  await expect(page.locator('#app-error')).toBeHidden();
});

test('the support report is shown before it is copied, and carries no page content', async ({ page }) => {
  await mockTD(page);
  await page.route('**/api/diagnostics', (route) => fulfillJson(route, {
    ok: true,
    report: {},
    text: 'AAC Editor support report\n\n[app]\n  version: 2.2.0\n',
  }));
  await openEditor(page);

  await page.locator('#support-report-btn').click();
  await expect(page.locator('#support-dialog')).toBeVisible();
  // The dialog opens on "Collecting…" and fills in once the report arrives.
  await expect(page.locator('#support-report-text')).toContainText('AAC Editor support report');
  const report = await page.locator('#support-report-text').textContent();
  // 'Eating' is the mocked open page; the report must not name it.
  expect(report).not.toContain('Eating');
});

test('recent errors travel with the support report', async ({ page }) => {
  await mockTD(page);
  await page.route('**/api/diagnostics', (route) => fulfillJson(route, {
    ok: true,
    report: {},
    text: 'AAC Editor support report\n',
  }));
  await openEditor(page);
  await page.evaluate(() => {
    Promise.reject(new Error('could not verify Grandma Rosa on Breakfast Foods'));
  });
  await expect(page.locator('#app-error')).toBeVisible();

  await page.locator('#app-error-report').click();
  await expect(page.locator('#support-report-text')).toContainText('recent app errors');
  await expect(page.locator('#support-report-text')).toContainText('unhandledrejection: Error');
  // REL-025: a message can name a button or a page, so only the kind travels.
  await expect(page.locator('#support-report-text')).not.toContainText('Grandma');
  await expect(page.locator('#support-report-text')).not.toContainText('Breakfast');
});

test('failed requests travel with the support report as codes and references', async ({ page }) => {
  await mockTD(page);
  await page.route('**/api/diagnostics', (route) => fulfillJson(route, {
    ok: true, report: {}, text: 'AAC Editor support report\n',
  }));
  await page.route('**/api/tdsnap/launch', (route) => fulfillJson(route, {
    ok: false, error: 'TD Snap could not open Grandma Rosa', code: 'WINDOW_NOT_FOUND',
    outcome: 'refused', op: 'c0de',
  }, 400));
  await openEditor(page);
  await page.evaluate(async () => {
    const { api } = await import('/static/api.js');
    await api('/api/tdsnap/launch', { method: 'POST' }).catch(() => {});
  });
  await page.locator('#support-report-btn').click();
  const report = page.locator('#support-report-text');
  await expect(report).toContainText('recent failed requests');
  await expect(report).toContainText('code=WINDOW_NOT_FOUND op=c0de');
  await expect(report).not.toContainText('Grandma');
});

test('diagnostic mode can be switched on, shows while on, and switched off', async ({ page }) => {
  let enabled = false;
  await mockTD(page);
  await page.route('**/api/diagnostic-mode', (route) => {
    if (route.request().method() === 'PUT') enabled = route.request().postDataJSON().enabled;
    return fulfillJson(route, { ok: true, enabled });
  });
  await openEditor(page);
  await expect(page.locator('#diagnostic-indicator')).toBeHidden();
  await page.locator('#settings-panel-btn').click();
  await page.locator('#diagnostic-mode-toggle').check();
  await expect(page.locator('#settings-panel-status')).toContainText('on for the next 24 hours');
  await expect(page.locator('#diagnostic-indicator')).toBeVisible();
  await page.locator('#diagnostic-mode-toggle').uncheck();
  await expect(page.locator('#diagnostic-indicator')).toBeHidden();
  expect(enabled).toBe(false);
});

test('support dialog has no serious or critical accessibility violations', async ({ page }) => {
  await mockTD(page);
  await page.route('**/api/diagnostics', (route) => fulfillJson(route, {
    ok: true, report: {}, text: 'AAC Editor support report\n',
  }));
  await openEditor(page);
  await page.locator('#support-report-btn').click();
  await expect(page.locator('#support-dialog')).toBeVisible();

  const results = await new AxeBuilder({ page }).analyze();
  const blocking = results.violations
    .filter((violation) => ['serious', 'critical'].includes(violation.impact));
  expect(blocking).toEqual([]);
});

test.describe('never lose work: settings, drafts, and undo', () => {
  const draft = {
    provider: 'tdsnap',
    operation: 'existing',
    page_style: 'words',
    active_fn: '',
    target_page: 'Eating',
    title: '',
    items: [
      { label: 'Apple', message: null, fn: '', slot: 0, symbol: true, symbol_query: 'fruit' },
      { label: 'Banana', message: null, fn: '', slot: 1, symbol: false, symbol_query: null },
    ],
    saved_at: 1700000000,
  };

  test('a slow autosave cannot restore a draft after it is cleared', async ({ page }) => {
    const store = { preferences: { experience: 'some' }, draft: null, templates: [] };
    await page.route('**/api/settings', async (route) => {
      const method = route.request().method();
      if (method === 'GET') return fulfillJson(route, { ok: true, ...store });
      if (method === 'PUT') {
        const body = route.request().postDataJSON();
        if (body.draft) await new Promise((resolve) => setTimeout(resolve, 300));
        store.preferences = body.preferences;
        store.draft = body.draft;
        return fulfillJson(route, { ok: true });
      }
      return route.continue();
    });
    await page.goto(BASE_URL);
    await expect(page.locator('#step-load')).toBeVisible();
    await page.evaluate(async (item) => {
      const settings = await import('/static/settings.js');
      await Promise.all([settings.saveDraft(item), settings.clearDraft()]);
    }, draft);
    expect(store.draft).toBeNull();
  });

  test('a slow autosave cannot recreate settings after Clear all', async ({ page }) => {
    const store = { preferences: { experience: 'some' }, draft: null, templates: [] };
    await page.route('**/api/settings', async (route) => {
      const method = route.request().method();
      if (method === 'GET') return fulfillJson(route, { ok: true, ...store });
      if (method === 'PUT') {
        const body = route.request().postDataJSON();
        await new Promise((resolve) => setTimeout(resolve, 300));
        store.preferences = body.preferences;
        store.draft = body.draft;
        return fulfillJson(route, { ok: true });
      }
      if (method === 'DELETE') {
        store.preferences = {};
        store.draft = null;
        store.templates = [];
        return fulfillJson(route, { ok: true });
      }
      return route.continue();
    });
    await page.goto(BASE_URL);
    await expect(page.locator('#step-load')).toBeVisible();
    await page.evaluate(async (item) => {
      const settings = await import('/static/settings.js');
      await Promise.all([settings.saveDraft(item), settings.clearAll()]);
    }, draft);
    expect(store).toEqual({ preferences: {}, draft: null, templates: [] });
  });

  test('the recovery banner offers an unfinished page, and resuming restores its buttons', async ({ page }) => {
    await mockSettings(page, { draft });
    await mockTD(page);
    await openEditor(page);

    const banner = page.locator('#draft-banner');
    await expect(banner).toBeVisible();
    await expect(page.locator('#draft-banner-text')).toContainText('Eating');

    await page.locator('#draft-resume-btn').click();
    await expect(banner).toBeHidden();

    await page.locator('#live-connect-btn').click();
    await expect(page.locator('#wizard-items')).toBeVisible();
    await expect(page.locator('#chipbox .chip')).toHaveCount(2);
    await expect(page.locator('#chipbox .chip-body').filter({ hasText: 'Apple' })).toBeVisible();
    await expect(page.locator('#chipbox .chip-body').filter({ hasText: 'Banana' })).toBeVisible();
    // Each button's symbol choice is part of the work, so it comes back too.
    await expect(
      page.locator('#chipbox .chip-body').filter({ hasText: 'Apple' }),
    ).toHaveAttribute('title', 'Symbol: “fruit”');
    await expect(
      page.locator('#chipbox .chip-body').filter({ hasText: 'Banana' }),
    ).toHaveAttribute('title', 'No symbol');
  });

  test('discarding the recovery banner clears the stored draft and starts empty', async ({ page }) => {
    const store = await mockSettings(page, { draft });
    await mockTD(page);
    await openEditor(page);

    await expect(page.locator('#draft-banner')).toBeVisible();
    await page.locator('#draft-discard-btn').click();
    await expect(page.locator('#draft-banner')).toBeHidden();
    await expect.poll(() => store.draft).toBeNull();

    await page.locator('#live-connect-btn').click();
    await expect(page.locator('#wizard-items')).toBeVisible();
    await expect(page.locator('#chipbox .chip')).toHaveCount(0);
  });

  test('the recovery banner has no serious or critical accessibility violations', async ({ page }) => {
    await mockSettings(page, { draft });
    await mockTD(page);
    await openEditor(page);
    await expect(page.locator('#draft-banner')).toBeVisible();
    expect(await blockingViolations(page)).toEqual([]);
  });

  test('the settings panel lists what is saved and Clear removes it, including a draft', async ({ page }) => {
    await mockSettings(page, {
      preferences: { provider: 'grid3', ollama_host: 'http://localhost:11434' },
      draft,
    });
    await mockTD(page);
    await openEditor(page);
    await page.locator('#draft-discard-btn').click(); // out of the way for this test

    await page.locator('#settings-panel-btn').click();
    const dialog = page.locator('#settings-panel');
    await expect(dialog).toBeVisible();
    await expect(page.locator('#settings-panel-list')).toContainText('grid3');
    await expect(page.locator('#settings-panel-list')).toContainText('localhost:11434');
    expect(await blockingViolations(page)).toEqual([]);

    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#settings-clear-btn').click();
    await expect(page.locator('#settings-panel-status')).toContainText('Cleared');
    await expect(page.locator('#settings-panel-list')).toContainText('Nothing saved yet');
  });

  test('a failed clear does not claim saved data was removed', async ({ page }) => {
    const store = await mockSettings(page, {
      preferences: { provider: 'tdsnap', experience: 'some' },
    });
    await page.route('**/api/settings', (route) => route.request().method() === 'DELETE'
      ? fulfillJson(route, { ok: false, error: 'Could not delete settings.' }, 500)
      : route.fallback());
    await openEditor(page);
    await page.locator('#settings-panel-btn').click();
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#settings-clear-btn').click();
    await expect(page.locator('#settings-panel-status')).toContainText('Couldn’t clear saved data');
    await expect(page.locator('#settings-panel-list')).toContainText('tdsnap');
    expect(store.preferences.provider).toBe('tdsnap');
  });

  test('a failed settings read cannot overwrite a stored draft', async ({ page }) => {
    const draft = { items: [{ label: 'Apple' }] };
    const store = { preferences: { experience: 'some', provider: 'tdsnap' }, draft, templates: [] };
    let readable = false;
    let writes = 0;
    await page.route('**/api/settings', (route) => {
      if (route.request().method() === 'GET') {
        return readable
          ? fulfillJson(route, { ok: true, ...store })
          : fulfillJson(route, { ok: false, error: 'Settings unreadable.' }, 500);
      }
      if (route.request().method() === 'PUT') {
        writes += 1;
        const body = route.request().postDataJSON();
        store.preferences = body.preferences;
        store.draft = body.draft;
        return fulfillJson(route, { ok: true });
      }
      return route.continue();
    });
    await page.goto(BASE_URL);
    await expect(page.locator('#starting-help')).toContainText('Settings unreadable.');
    await page.locator('#starting-continue').click();
    await expect(page.locator('#step-load')).toBeVisible();
    await page.locator('#settings-panel-btn').click();
    await expect(page.locator('#settings-panel-list')).toContainText('Couldn’t read saved data');
    const failed = await page.evaluate(async () => {
      const settings = await import('/static/settings.js');
      return settings.savePreference('provider', 'file');
    });
    expect(failed).toBe(false);
    expect(writes).toBe(0);
    expect(store.draft).toEqual(draft);

    readable = true;
    const saved = await page.evaluate(async () => {
      const settings = await import('/static/settings.js');
      return settings.savePreference('provider', 'file');
    });
    expect(saved).toBe(true);
    expect(store.preferences.provider).toBe('file');
    expect(store.draft).toEqual(draft);
  });

  test('the last chosen AAC app is remembered, and falls back once nothing is stored', async ({ page }) => {
    const store = await mockSettings(page, { preferences: { provider: 'grid3' } });
    await mockTD(page);
    await page.goto(BASE_URL); // no ?provider= query string
    await expect(page.locator('#provider-grid3')).toHaveClass(/selected/);

    // Nothing stored (e.g. after Clear all saved data) falls back to the default.
    store.preferences = {};
    store.draft = null;
    await page.goto(BASE_URL);
    await expect(page.locator('#provider-tdsnap')).toHaveClass(/selected/);
  });

  test('removing a chip can be undone', async ({ page }) => {
    await mockTD(page);
    await existingItems(page);
    await page.locator('#word-input').fill('Apple, Banana');
    await page.locator('#word-input').press('Enter');
    await expect(page.locator('#chipbox .chip')).toHaveCount(2);
    await expect(page.locator('#undo-remove-btn')).toBeHidden();

    await page.getByRole('button', { name: 'Remove Apple' }).click();
    await expect(page.locator('#chipbox .chip')).toHaveCount(1);
    await expect(page.locator('#undo-remove-btn')).toBeVisible();

    await page.locator('#undo-remove-btn').click();
    await expect(page.locator('#chipbox .chip')).toHaveCount(2);
    await expect(page.locator('#chipbox .chip-body').filter({ hasText: 'Apple' })).toBeVisible();
    await expect(page.locator('#undo-remove-btn')).toBeHidden();
  });

  test('undo is scoped to the current session and does not resurrect a stale removal', async ({ page }) => {
    await mockTD(page);
    await existingItems(page);
    await page.locator('#word-input').fill('Apple');
    await page.locator('#word-input').press('Enter');
    await page.getByRole('button', { name: 'Remove Apple' }).click();
    await expect(page.locator('#undo-remove-btn')).toBeVisible();

    await page.locator('#file-badge').click(); // also calls resetConnection, and is reachable from any step
    await expect(page.locator('#step-load')).toBeVisible();
    await page.locator('#live-connect-btn').click();
    await expect(page.locator('#wizard-items')).toBeVisible();
    await expect(page.locator('#undo-remove-btn')).toBeHidden();
  });
});


/* Changing and removing what is already on the page.
 *
 * The safety rules matter more here than anywhere else in the suite: an
 * addition can be undone by deleting a chip, while a change or a removal
 * reaches into vocabulary somebody already relies on. These tests pin that
 * nothing is written before the review names it, that a button AAC Editor
 * must not touch says why, and that the request carries only the fields that
 * actually moved.
 */
test.describe('changing and removing existing buttons', () => {
  const EDITABLE_PAGE = {
    buttons: [
      {
        slot: 0, label: 'aple', message: 'I want an aple', function: null,
        symbol: true, editable: true, locked_reason: null,
      },
      {
        slot: 1, label: 'pear', message: null, function: null,
        symbol: true, editable: true, locked_reason: null,
      },
      {
        slot: 2, label: 'Games', message: null, function: null, symbol: true,
        editable: false,
        locked_reason: 'This button opens another page, so AAC Editor leaves it alone.',
      },
    ],
    free_slots: [3, 4, 5],
    content_readable: true,
    fingerprint: 'eating-v1',
  };

  async function editablePage(page, overrides = {}) {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating', { ...EDITABLE_PAGE, ...overrides }),
    });
  }

  async function openExisting(page, label) {
    await expect(page.locator('#preview')).toBeVisible();
    await page.locator('#preview .cell.existing').filter({ hasText: label }).click();
    await expect(page.locator('#chip-editor')).toBeVisible();
  }

  test('a locked button says why, and cannot be selected', async ({ page }) => {
    await editablePage(page);
    await connect(page);

    const locked = page.locator('#preview .cell.existing').filter({ hasText: 'Games' });
    await expect(locked).toHaveAttribute(
      'title', 'This button opens another page, so AAC Editor leaves it alone.',
    );
    await expect(locked).toHaveAttribute('aria-label', /existing and locked\. This button opens another page/);
    await expect(locked).not.toHaveAttribute('role', 'button');
    await locked.click();
    await expect(page.locator('#chip-editor')).toBeHidden();
  });

  test('a locked button is marked as locked on its face', async ({ page }) => {
    await editablePage(page);
    await connect(page);

    // Which buttons can be touched has to be readable without hovering
    // anything: locked used to differ from eligible by border style alone.
    const locked = page.locator('#preview .cell.existing').filter({ hasText: 'Games' });
    await expect(locked).toHaveClass(/\blocked\b/);
    // The badge is a pseudo-element, which toHaveCSS cannot reach.
    const badge = await locked.evaluate(
      (cell) => getComputedStyle(cell, '::after').content,
    );
    expect(badge).toBe('"locked"');

    const editable = page.locator('#preview .cell.existing').filter({ hasText: 'pear' });
    await expect(editable).not.toHaveClass(/\blocked\b/);
    const noBadge = await editable.evaluate(
      (cell) => getComputedStyle(cell, '::after').content,
    );
    expect(noBadge).toBe('none');
  });

  test('the way in says why it is not on offer, rather than vanishing', async ({ page }) => {
    await editablePage(page, {
      content_readable: false,
      buttons: EDITABLE_PAGE.buttons.map((button) => ({
        ...button,
        editable: false,
        locked_reason: 'AAC Editor couldn’t read what this button holds today.',
      })),
    });
    await connect(page);

    await expect(page.locator('#preview .cell.existing.editable')).toHaveCount(0);
    await expect(page.locator('#edit-existing-summary')).toBeVisible();
    await expect(page.locator('#edit-existing-summary')).toContainText(
      'couldn’t read this page set’s saved button content',
    );
    await expect(page.locator('#edit-existing-summary')).toContainText(
      'Adding new ones still works',
    );
  });

  test('a page of nothing but page links says so too', async ({ page }) => {
    await editablePage(page, {
      buttons: [{
        slot: 0, label: 'Games', message: null, function: null, symbol: true,
        editable: false,
        locked_reason: 'This button opens another page, so AAC Editor leaves it alone.',
      }],
    });
    await connect(page);

    await expect(page.locator('#preview .cell.existing.editable')).toHaveCount(0);
    await expect(page.locator('#edit-existing-summary')).toContainText(
      'Every button on this page opens a page or runs an action',
    );
  });

  test('a pending edit still wins the summary line over any explanation', async ({ page }) => {
    await editablePage(page);
    await connect(page);
    await openExisting(page, 'pear');
    await page.locator('#edit-remove').click();
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(1);

    await expect(page.locator('#edit-existing-summary')).toContainText('Pending:');
    await expect(page.locator('#preview .cell.existing.editable').first()).toBeVisible();
  });

  test('a change and a removal are named in review and sent as one edit', async ({ page }) => {
    let submitted = null;
    let editCalls = 0;
    await editablePage(page);
    await page.route('**/api/tdsnap/edit-plan', (route) => {
      editCalls += 1;
      submitted = route.request().postDataJSON();
      return fulfillJson(route, {
        ok: true,
        page: 'Eating',
        buttons: 1,
        changed: 1,
        removed: 1,
        warnings: [],
        checks: {
          td_snap_edit: 'pass', target_page: 'pass', content: 'pass',
          positions: 'pass', changed_content: 'pass', removed_buttons: 'pass',
          untouched_buttons: 'pass',
        },
      });
    });

    await connect(page);
    await openExisting(page, 'aple');
    await expect(page.locator('#chip-editor-title')).toHaveText('Change this button');
    await expect(page.locator('#chip-editor-note')).toContainText('On the page now: “aple”');
    // The change operation never rewrites a topic-page row, so the dialog
    // does not offer one for a button that already exists.
    await expect(page.locator('#edit-fn-field')).toBeHidden();
    await expect(page.locator('#edit-label')).toHaveValue('aple');
    await expect(page.locator('#edit-message')).toHaveValue('I want an aple');
    await page.locator('#edit-label').fill('apple');
    await page.locator('#edit-save').click();
    await expect(page.locator('#preview .cell.marked-changed')).toHaveCount(1);

    await page.locator('#preview .cell.existing').filter({ hasText: 'pear' }).click();
    await page.locator('#edit-remove').click();
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(1);

    await expect(page.locator('#wizard-items')).toBeVisible();
    await expect(page.locator('#edit-existing-summary')).toHaveText(
      'Pending: change 1 and remove 1 button on eating.',
    );
    await page.locator('#word-input').fill('banana');
    await page.locator('#word-add-btn').click();
    await page.locator('#build-btn').click();

    await expect(page.locator('#review-action')).toHaveText(
      'Add 1, change 1 and remove 1 button on Eating',
    );
    await expect(page.locator('#confirm-update-label')).toHaveText(
      'Add 1, change 1 and remove 1 button on Eating',
    );
    await expect(page.locator('#review-changes li')).toHaveText([
      'aple“aple” becomes “apple”',
    ]);
    await expect(page.locator('#review-removals li')).toHaveText(['pear']);
    expect(editCalls).toBe(0);

    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#result-heading')).toHaveText('Done — TD Snap was updated');
    expect(editCalls).toBe(1);
    expect(submitted).toMatchObject({
      operation: 'edit_page',
      page: 'Eating',
      fingerprint: 'eating-v1',
      changes: [{ slot: 0, label: 'apple' }],
      removals: [1],
    });
    expect(submitted.items.map((item) => item.label)).toEqual(['banana']);
    await expect(page.locator('#result-sub')).toHaveText(
      '“Eating” was updated: 1 added, 1 changed, 1 removed. Nothing else on the page changed.',
    );
    await expect(page.locator('#checks li')).toContainText([
      'TD Snap saved the change',
      'The chosen page was updated',
      'Every requested speaking button is present',
      'Every new button is in the reviewed space',
      'Every changed button says what you asked for',
      'Every removed button is gone',
      'Nothing else on the page changed',
    ]);
  });

  test('a pending change can be taken back, leaving nothing to confirm', async ({ page }) => {
    await editablePage(page);
    await connect(page);
    await openExisting(page, 'aple');
    await page.locator('#edit-remove').click();
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(1);

    await page.locator('#preview .cell.existing').filter({ hasText: 'aple' }).click();
    await expect(page.locator('#edit-revert')).toBeVisible();
    await page.locator('#edit-revert').click();
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(0);

    await expect(page.locator('#edit-existing-summary')).toBeHidden();
    await page.locator('#build-btn').click();
    await expect(page.locator('#items-error')).toHaveText(
      'Add at least one word or phrase before continuing.',
    );
  });

  test('a removal alone is enough to review and confirm', async ({ page }) => {
    let submitted = null;
    await editablePage(page);
    await page.route('**/api/tdsnap/edit-plan', (route) => {
      submitted = route.request().postDataJSON();
      return fulfillJson(route, {
        ok: true, page: 'Eating', buttons: 0, changed: 0, removed: 1,
        warnings: [], checks: { td_snap_edit: 'pass', removed_buttons: 'pass' },
      });
    });

    await connect(page);
    await openExisting(page, 'pear');
    await page.locator('#edit-remove').click();
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(1);
    await page.locator('#build-btn').click();

    await expect(page.locator('#review-action')).toHaveText('Remove 1 button on Eating');
    await expect(page.locator('#review-items-wrap')).toBeHidden();
    await expect(page.locator('#review-changes-wrap')).toBeHidden();
    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#result-heading')).toHaveText('Done — TD Snap was updated');
    expect(submitted).toMatchObject({ operation: 'edit_page', items: [], removals: [1] });
  });

  test('renaming onto a label already on the page is refused before review', async ({ page }) => {
    await editablePage(page);
    await connect(page);
    await openExisting(page, 'aple');
    await page.locator('#edit-label').fill('pear');
    await page.locator('#edit-save').click();

    await expect(page.locator('#chip-editor')).toBeVisible();
    await expect(page.locator('#preview .cell.marked-changed')).toHaveCount(0);
  });

  test('the editor works with a keyboard alone', async ({ page }) => {
    await editablePage(page);
    await connect(page);
    const target = page.locator('#preview .cell.existing').filter({ hasText: 'aple' });
    await target.focus();
    await target.press('Enter');

    await expect(page.locator('#chip-editor')).toBeVisible();
    await page.locator('#edit-label').fill('apple');
    await page.locator('#edit-save').click();
    await expect(page.locator('#preview .cell.marked-changed')).toHaveCount(1);
  });

  test('leaving with a pending removal asks first', async ({ page }) => {
    await editablePage(page);
    await connect(page);
    await openExisting(page, 'pear');
    await page.locator('#edit-remove').click();
    // The removal is recorded when the dialog closes; wait for the grid to show it.
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(1);

    // A pending removal is never autosaved, so the leave prompt is the only
    // thing between the user and losing it.
    const prompted = await page.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    });
    expect(prompted).toBe(true);
  });

  test('the change editor has no serious or critical accessibility violations', async ({ page }) => {
    await editablePage(page);
    await connect(page);
    expect(await blockingViolations(page)).toEqual([]);

    await page.locator('#preview .cell.existing').filter({ hasText: 'aple' }).click();
    await expect(page.locator('#chip-editor')).toBeVisible();
    expect(await blockingViolations(page)).toEqual([]);
    await page.locator('#edit-save').click();

    await page.locator('#preview .cell.existing').filter({ hasText: 'pear' }).click();
    await page.locator('#edit-remove').click();
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(1);
    await page.locator('#build-btn').click();
    await expect(page.locator('#review-removals li')).toHaveCount(1);
    expect(await blockingViolations(page)).toEqual([]);
  });
});

/* Moving what is already on the page, and undoing an edit that has landed.
 *
 * Both reach into vocabulary somebody relies on, so the same rules apply as to
 * changing and removing: nothing is written before the review names it, a
 * locked button says why, and the request carries cells rather than guesses.
 * The undo tests also pin the two things it cannot reach — one edit back, and
 * not past a TD Snap sync — being said before it runs, not after.
 */
test.describe('moving buttons and undoing an applied edit', () => {
  const MOVABLE_PAGE = {
    buttons: [
      {
        slot: 0, label: 'aple', message: 'I want an aple', function: null,
        symbol: true, editable: true, locked_reason: null,
      },
      {
        slot: 1, label: 'pear', message: null, function: null,
        symbol: true, editable: true, locked_reason: null,
      },
      {
        slot: 2, label: 'Games', message: null, function: null, symbol: true,
        editable: false,
        locked_reason: 'This button opens another page, so AAC Editor leaves it alone.',
      },
    ],
    free_slots: [3, 4, 5],
    content_readable: true,
    fingerprint: 'eating-v1',
  };

  const APPLIED = {
    page: 'Eating',
    grid: { cols: 3, rows: 2 },
    restores: {
      adds: [{ label: 'old', message: 'the old one' }],
      changes: [{
        label: 'aple', message: 'I want an aple',
        from: { label: 'apple', message: 'I want an apple' },
      }],
      removals: [{ label: 'banana', message: null }],
      moves: [{ label: 'pear', slot: 4, to: 1 }],
    },
    warnings: ['“old” is re-created with a fresh TD Snap symbol search, which may not find the symbol it had.'],
  };

  async function movablePage(page, overrides = {}) {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating', { ...MOVABLE_PAGE, ...overrides }),
    });
  }

  /* What the server would say it is holding, and what an undo would report. */
  async function mockUndo(page, { available = null, report = null } = {}) {
    const calls = { undo: 0, forgotten: 0, body: null };
    await page.route('**/api/tdsnap/last-edit', (route) => {
      if (route.request().method() === 'DELETE') {
        calls.forgotten += 1;
        return fulfillJson(route, { ok: true });
      }
      return fulfillJson(route, { ok: true, undo: available });
    });
    await page.route('**/api/tdsnap/undo', (route) => {
      calls.undo += 1;
      calls.body = route.request().postDataJSON();
      return fulfillJson(route, {
        ok: true,
        page: 'Eating',
        buttons: 1, changed: 1, removed: 0, moved: 1,
        undone: true,
        undo: null,
        warnings: [],
        checks: {
          td_snap_edit: 'pass', target_page: 'pass', content: 'pass',
          positions: 'pass', changed_content: 'pass', moved_buttons: 'pass',
          untouched_buttons: 'pass', undone: 'pass',
        },
        ...(report || {}),
      });
    });
    return calls;
  }

  test('a button is dragged to an empty cell and named in review', async ({ page }) => {
    let submitted = null;
    await movablePage(page);
    await page.route('**/api/tdsnap/edit-plan', (route) => {
      submitted = route.request().postDataJSON();
      return fulfillJson(route, {
        ok: true, page: 'Eating', buttons: 0, changed: 0, removed: 0, moved: 1,
        warnings: [], undo: null,
        checks: { td_snap_edit: 'pass', moved_buttons: 'pass', untouched_buttons: 'pass' },
      });
    });
    await connect(page);

    const apple = page.locator('#preview .cell.existing').filter({ hasText: 'aple' });
    await apple.focus();
    await apple.press('ArrowDown');

    // The button is drawn where it is going, and the cell it left is empty.
    const moved = page.locator('#preview [data-slot="3"]');
    await expect(moved).toHaveClass(/marked-moved/);
    await expect(moved).toHaveText(/aple/);
    await expect(moved).toHaveAttribute('aria-label', /Moved here from row 1, column 1/);
    await expect(page.locator('#preview [data-slot="0"]')).toHaveText('');

    await expect(page.locator('#edit-existing-summary')).toHaveText(
      'Pending: move 1 button on eating.',
    );
    await page.locator('#build-btn').click();

    await expect(page.locator('#review-action')).toHaveText('Move 1 button on Eating');
    await expect(page.locator('#review-moves li')).toHaveText([
      'aplerow 1, column 1 → row 2, column 1',
    ]);

    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#result-heading')).toHaveText('Done — TD Snap was updated');
    expect(submitted).toMatchObject({
      operation: 'edit_page',
      page: 'Eating',
      fingerprint: 'eating-v1',
      moves: [{ slot: 0, to: 3 }],
      changes: [],
      removals: [],
    });
    await expect(page.locator('#checks li')).toContainText([
      'Every moved button is in its new cell',
    ]);
  });

  test('dropping one button on another sends both halves of the swap', async ({ page }) => {
    let submitted = null;
    await movablePage(page);
    await page.route('**/api/tdsnap/edit-plan', (route) => {
      submitted = route.request().postDataJSON();
      return fulfillJson(route, {
        ok: true, page: 'Eating', buttons: 0, changed: 0, removed: 0, moved: 2,
        warnings: [], undo: null, checks: { td_snap_edit: 'pass', moved_buttons: 'pass' },
      });
    });
    await connect(page);

    // Arrow keys are the keyboard equivalent of dropping one onto the other.
    const apple = page.locator('#preview .cell.existing').filter({ hasText: 'aple' });
    await apple.focus();
    await apple.press('ArrowRight');

    await expect(page.locator('#preview [data-slot="1"]')).toHaveText(/aple/);
    await expect(page.locator('#preview [data-slot="0"]')).toHaveText(/pear/);

    await page.locator('#build-btn').click();
    await expect(page.locator('#review-action')).toHaveText('Move 2 buttons on Eating');
    await page.locator('#confirm-update-btn').click();

    expect(submitted.moves).toEqual([{ slot: 0, to: 1 }, { slot: 1, to: 0 }]);
  });

  test('a locked button is never moved and never landed on', async ({ page }) => {
    await movablePage(page);
    await connect(page);

    const locked = page.locator('#preview .cell.existing').filter({ hasText: 'Games' });
    await expect(locked).not.toHaveAttribute('draggable', 'true');

    // "pear" sits next to the locked button; moving right must do nothing.
    const pear = page.locator('#preview .cell.existing').filter({ hasText: 'pear' });
    await pear.focus();
    await pear.press('ArrowRight');
    await expect(page.locator('#preview [data-slot="1"]')).toHaveText(/pear/);
    await expect(page.locator('#preview [data-slot="2"]')).toHaveText(/Games/);
    await expect(page.locator('#preview .cell.marked-moved')).toHaveCount(0);
  });

  test('a cell a move frees becomes space for a new button', async ({ page }) => {
    await movablePage(page, { free_slots: [3] });
    await connect(page);
    // One free cell to start with: three existing buttons on a six-cell grid,
    // and the page reports only cell 3 as safe to write to.
    await expect(page.locator('#capacity')).toHaveText('1 space available');

    const apple = page.locator('#preview .cell.existing').filter({ hasText: 'aple' });
    await apple.focus();
    await apple.press('ArrowDown');

    // Cell 0 is now free and cell 3 is taken, so the count is unchanged — but
    // the space that is offered has moved with the button.
    await expect(page.locator('#capacity')).toHaveText('1 space available');
    await page.locator('#word-input').fill('banana');
    await page.locator('#word-add-btn').click();
    await expect(page.locator('#preview [data-slot="0"]')).toHaveText(/banana/);
  });

  test('a symbol can be skipped or given its own search words', async ({ page }) => {
    let submitted = null;
    await movablePage(page);
    await page.route('**/api/tdsnap/edit-plan', (route) => {
      submitted = route.request().postDataJSON();
      return fulfillJson(route, {
        ok: true, page: 'Eating', buttons: 2, changed: 0, removed: 0, moved: 0,
        undo: null,
        warnings: ['TD Snap found no symbol for "more please". It was added without one — add one in TD Snap, or try different symbol search words.'],
        checks: { td_snap_edit: 'pass', symbols: 'partial' },
      });
    });
    await connect(page);
    await page.locator('#word-input').fill('more please, quiet');
    await page.locator('#word-input').press('Enter');

    await page.locator('.chip-body').filter({ hasText: 'more please' }).click();
    await expect(page.locator('#edit-symbol-field')).toBeVisible();
    await page.locator('#edit-symbol-query').fill('more');
    await page.locator('#edit-save').click();

    await page.locator('.chip-body').filter({ hasText: 'quiet' }).click();
    await page.locator('#edit-symbol').uncheck();
    // The search words are meaningless once no symbol is wanted, so they go.
    await expect(page.locator('#edit-symbol-query-row')).toBeHidden();
    await page.locator('#edit-save').click();

    await expect(
      page.locator('.chip-body').filter({ hasText: 'quiet' }),
    ).toHaveAttribute('title', 'No symbol');
    await page.locator('#build-btn').click();
    await expect(page.locator('#review-items li')).toHaveText([
      'more pleaseSymbol search: more',
      'quietNo symbol',
    ]);

    await page.locator('#confirm-update-btn').click();
    expect(submitted.items.map(
      ({ label, symbol, symbol_query: query }) => ({ label, symbol, query }),
    )).toEqual([
      { label: 'more please', symbol: true, query: 'more' },
      { label: 'quiet', symbol: false, query: null },
    ]);
    // The warning names the button, not a count.
    await expect(page.locator('#result-warnings')).toContainText('"more please"');
  });

  test('an applied edit is offered back, reviewed, and replayed in reverse', async ({ page }) => {
    await movablePage(page);
    const calls = await mockUndo(page, { available: APPLIED });
    await connect(page);

    // Offered on the word list, where somebody who carried on would notice.
    await expect(page.locator('#undo-last-btn')).toBeVisible();
    await page.locator('#undo-last-btn').click();

    await expect(page.locator('#result-heading')).toHaveText(
      'Check what undoing will put back',
    );
    await expect(page.locator('#review-action')).toHaveText(
      'Add 1, change 1, move 1 and remove 1 button on Eating',
    );
    await expect(page.locator('#review-items-wrap h3')).toHaveText('Buttons to put back');
    await expect(page.locator('#review-items li')).toHaveText(['oldSpeaks: the old one']);
    await expect(page.locator('#review-changes li')).toHaveText([
      'apple“apple” becomes “aple” · speaks “I want an aple”',
    ]);
    await expect(page.locator('#review-moves li')).toHaveText([
      'pearrow 2, column 2 → row 1, column 2',
    ]);
    await expect(page.locator('#review-removals li')).toHaveText(['banana']);
    // What it cannot reach is stated before it runs.
    await expect(page.locator('#review-undo-note')).toContainText(
      'cannot reach back past a sync in TD Snap',
    );
    await expect(page.locator('#review-undo-note')).toContainText(
      'fresh TD Snap symbol search',
    );
    // An undo has no placement to adjust.
    await expect(page.locator('#review-placement-section')).toBeHidden();
    expect(calls.undo).toBe(0);

    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#result-heading')).toHaveText(
      'Done — the last change was undone in TD Snap',
    );
    expect(calls.undo).toBe(1);
    await expect(page.locator('#result-sub')).toContainText(
      'There is nothing left to undo from this session.',
    );
    await expect(page.locator('#checks li')).toContainText([
      'The previous change was put back',
    ]);
    // Single level: once spent, the control goes.
    await expect(page.locator('#undo-edit-btn')).toBeHidden();
  });

  test('nothing is offered to undo until an edit has been applied', async ({ page }) => {
    await movablePage(page);
    await mockUndo(page, { available: null });
    await connect(page);

    await expect(page.locator('#undo-last-btn')).toBeHidden();
    await page.locator('#word-input').fill('banana');
    await page.locator('#word-add-btn').click();
    await expect(page.locator('#undo-last-btn')).toBeHidden();
  });

  test('a refused undo says the page was left alone', async ({ page }) => {
    await movablePage(page);
    await mockUndo(page, { available: APPLIED });
    await page.route('**/api/tdsnap/undo', (route) => fulfillJson(route, {
      ok: false,
      error: 'The target page changed after preview. Refresh the layout and review the edit again.',
      code: 'FINGERPRINT_CHANGED', outcome: 'refused', op: 'b0b1',
    }, 400));
    await connect(page);
    await page.locator('#undo-last-btn').click();
    await page.locator('#confirm-update-btn').click();

    const error = page.locator('#review-error');
    await expect(error).toContainText('The undo was not started.');
    await expect(error).toContainText('Nothing was changed.');
    await expect(error).toContainText('Refresh the page and review the edit again.');
    await expect(error).toContainText('Reference b0b1');
  });

  test('an edit whose symbols were not checked does not read as a plain success', async ({ page }) => {
    // REL-014: the heading was "Done" whatever the checks said.
    await mockTD(page);
    await page.route('**/api/tdsnap/edit-plan', (route) => fulfillJson(route, {
      ok: true, page: 'Eating', buttons: 1, warnings: [],
      outcome: 'verified_with_gaps', unverified: ['symbols'],
      checks: { td_snap_edit: 'pass', content: 'pass', symbols: 'partial' },
    }));
    await existingItems(page);
    await page.locator('#word-input').fill('apple');
    await page.locator('#word-add-btn').click();
    await page.locator('#build-btn').click();
    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#result-eyebrow')).toHaveText('Done — check the notes');
    await expect(page.locator('#result-heading')).toContainText('Done, with notes');
    await expect(page.locator('#result-warnings')).toContainText('Not checked automatically: symbols');
  });

  test('an undo that could not finish never claims the page is as it was', async ({ page }) => {
    // It used to say "the page is as it was before this undo" whatever happened.
    await movablePage(page);
    await mockUndo(page, { available: APPLIED });
    await page.route('**/api/tdsnap/undo', (route) => fulfillJson(route, {
      ok: false,
      error: 'TD Snap did not verify apple. TD Snap could not verify restoration of the reviewed page.',
      code: 'VERIFY_MISMATCH', outcome: 'partial', op: 'c4fe',
    }, 400));
    await connect(page);
    await page.locator('#undo-last-btn').click();
    await page.locator('#confirm-update-btn').click();

    const error = page.locator('#review-error');
    await expect(error).toContainText('may be partly changed');
    await expect(error).toContainText('Do not retry until you have checked the page.');
    await expect(error).not.toContainText('as it was');
  });

  test('starting over stops offering an undo for a page set that may change', async ({ page }) => {
    await movablePage(page);
    const calls = await mockUndo(page, { available: APPLIED });
    await connect(page);
    await expect(page.locator('#undo-last-btn')).toBeVisible();

    await page.locator('#choose-page-btn').click();
    await page.locator('#reset-btn').click();

    await expect(page.locator('#step-load')).toBeVisible();
    expect(calls.forgotten).toBe(1);
  });

  test('the undo review has no serious or critical accessibility violations', async ({ page }) => {
    await movablePage(page);
    await mockUndo(page, { available: APPLIED });
    await connect(page);
    await page.locator('#undo-last-btn').click();
    await expect(page.locator('#review-undo-note')).toBeVisible();

    expect(await blockingViolations(page)).toEqual([]);
  });
});


/* Adding to a page that already exists in an exported file.
 *
 * The third provider could only ever create a page, which meant the most
 * ordinary request — three more words on a page somebody already uses — was
 * possible on Windows and nowhere else. These pin that it now walks the same
 * two routes as a live connection, and that the review still names the page.
 */
test.describe('exported file adds to an existing page', () => {
  const SESSION = {
    ok: true,
    session_id: 'file-session',
    filename: 'sample.sps',
    schema_version: '4.13',
    grid: { cols: 3, rows: 2 },
    pages: [{ id: 1, title: 'Home' }, { id: 2, title: 'Eating' }],
    baseline_problems: [],
  };

  const LAYOUT = {
    ok: true,
    page: 'Home',
    grid: { cols: 3, rows: 2 },
    buttons: [{
      slot: 0, label: 'apple', message: null, function: null, symbol: false,
      editable: false,
      locked_reason: 'AAC Editor only adds buttons in exported files.',
    }],
    free_slots: [1, 2, 3, 4, 5],
    content_readable: false,
    fingerprint: 'file-home-v1',
  };

  async function openFile(page, routes = {}) {
    await page.route('**/api/pageset', (route) => fulfillJson(route, SESSION));
    await page.route('**/api/pageset/file-session/pages', (route) =>
      fulfillJson(route, { ok: true, pages: SESSION.pages }));
    await page.route('**/api/pageset/file-session/page/*/layout', (route) =>
      fulfillJson(route, LAYOUT));
    for (const [pattern, handler] of Object.entries(routes)) {
      await page.route(pattern, handler);
    }
    await openEditor(page);
    await page.locator('#provider-file').click();
    await page.locator('#file-input').setInputFiles({
      name: 'sample.sps',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('synthetic pageset'),
    });
    await expect(page.locator('#wizard-destination')).toBeVisible();
  }

  test('the file connected screen is clean with no dialog open', async ({ page }) => {
    await openFile(page);
    await expect(page.locator('#file-badge')).toHaveAccessibleName('sample.sps · Change file');
    await expect(page.locator('[role="dialog"]:visible, dialog[open]')).toHaveCount(0);
    expect(await blockingViolations(page)).toEqual([]);
  });

  test('switching from live search to a full exported page clears search and gives file guidance', async ({ page }) => {
    await mockTD(page);
    await page.route('**/api/pageset', (route) => fulfillJson(route, SESSION));
    await page.route('**/api/pageset/file-session/page/1/layout', (route) =>
      fulfillJson(route, { ...LAYOUT, free_slots: [] }));
    await connect(page);
    await page.locator('#choose-page-btn').click();
    await page.locator('#parent-filter').fill('Game');
    await page.locator('#file-badge').click();
    await page.locator('#provider-file').click();
    await page.locator('#file-input').setInputFiles({
      name: 'sample.sps',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('synthetic pageset'),
    });
    await expect(page.locator('#wizard-destination')).toBeVisible();
    await expect(page.locator('#parent-filter')).toHaveValue('');
    await expect(page.locator('#parent-capacity')).toHaveText(
      '“Home” is full. Choose another page or create a new page.',
    );
  });

  test('buttons are added to a chosen page and the review names it', async ({ page }) => {
    let submitted = null;
    await openFile(page, {
      '**/api/pageset/file-session/page/1/buttons': (route) => {
        submitted = route.request().postDataJSON();
        return fulfillJson(route, {
          ok: true, buttons: submitted.items.length, edits: 1,
          checks: {
            sqlite_integrity: 'pass', linkage_chains: 'pass',
            roundtrip_diff: 'pass', target_page: 'pass', positions: 'pass',
          },
        });
      },
    });

    // Adding to an existing page leads; the file opens on the page picker.
    await expect(page.locator('#parent-capacity')).toContainText('5 empty spaces');
    await page.locator('#wizard-destination .wizard-next').click();

    // Existing buttons are shown and locked, and say so.
    await expect(page.locator('#preview .cell.existing')).toHaveText(/apple/);
    await expect(page.locator('#preview .cell.existing')).toHaveAttribute(
      'title', 'AAC Editor only adds buttons in exported files.',
    );
    await expect(page.locator('#preview .cell.existing.editable')).toHaveCount(0);

    await page.locator('#word-input').fill('Chips, Juice');
    await page.locator('#word-input').press('Enter');
    await page.locator('#build-btn').click();
    await expect(page.locator('#review-action')).toHaveText('Add 2 buttons to Home');
    await expect(page.locator('#review-target')).toHaveText('Home');

    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#result-heading')).toHaveText('Done — save the edited copy to keep it');
    await expect(page.locator('#file-save-btn')).toBeVisible();
    expect(submitted.fingerprint).toBe('file-home-v1');
    expect(submitted.items.map((item) => item.slot)).toEqual([1, 2]);
    expect(submitted.items.map((item) => item.label)).toEqual(['Chips', 'Juice']);
    // No page is created on this path, so no title travels with it.
    expect(submitted.title).toBeUndefined();
  });

  test('a stale review is refused and says how to recover', async ({ page }) => {
    await openFile(page, {
      '**/api/pageset/file-session/page/1/buttons': (route) => fulfillJson(route, {
        ok: false,
        error: 'This page changed after the preview. Reload the page and review the edit again.',
      }, 400),
    });
    await page.locator('#wizard-destination .wizard-next').click();
    await page.locator('#word-input').fill('Chips');
    await page.locator('#word-input').press('Enter');
    await page.locator('#build-btn').click();
    await page.locator('#confirm-update-btn').click();

    await expect(page.locator('#review-error')).toContainText(
      'This page changed after the preview.',
    );
  });

  const APPLIED = (route) => fulfillJson(route, {
    ok: true, buttons: 1, edits: 1,
    checks: { sqlite_integrity: 'pass', target_page: 'pass', positions: 'pass' },
  });

  async function addOneWord(page) {
    await page.locator('#wizard-destination .wizard-next').click();
    await page.locator('#word-input').fill('Chips');
    await page.locator('#word-input').press('Enter');
    await page.locator('#build-btn').click();
    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#success-state')).toBeVisible();
  }

  test('a full suggested page hands the new page link to one with room, and it stays there', async ({ page }) => {
    let submitted = null;
    await openFile(page, {
      '**/api/pageset/file-session/page/*/capacity': (route) => fulfillJson(route, {
        ok: true, free_cells: route.request().url().includes('/page/2/') ? 0 : 3,
      }),
      '**/api/pageset/file-session/page': (route) => {
        submitted = route.request().postDataJSON();
        return fulfillJson(route, { ok: true, buttons: 1, edits: 1, checks: { navigation: 'pass' } });
      },
    });
    await page.locator('#destination-new-btn').click();
    // "Snacks" belongs with Eating, which is full.
    await page.locator('#title-input').fill('Snacks');
    await page.locator('#wizard-title .wizard-next').click();
    await expect(page.locator('#parent-select')).toHaveValue('1');
    await expect(page.locator('#placement-copy')).toContainText('“Eating” has no empty space');
    await expect(page.locator('#destination-error')).toBeHidden();
    await page.locator('#wizard-destination .wizard-next').click();
    // Changing the layout must not move the link back onto the full page.
    await page.locator('#style-topic').click();
    await page.locator('#word-input').fill('Can I have chips?');
    await page.locator('#word-input').press('Enter');
    await page.locator('#build-btn').click();
    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#success-state')).toBeVisible();
    expect(submitted.parent_page_id).toBe(1);
  });

  test('a file opens on its own home page', async ({ page }) => {
    await openFile(page, {
      '**/api/pageset': (route) => fulfillJson(route, { ...SESSION, home_page_id: 2 }),
    });
    await expect(page.locator('#parent-select')).toHaveValue('2');
  });

  test('the edited copy can be saved from the header at any time', async ({ page }) => {
    await openFile(page, { '**/api/pageset/file-session/page/1/buttons': APPLIED });
    // Nothing to save before an edit.
    await expect(page.locator('#header-save-btn')).toBeHidden();
    await addOneWord(page);
    const save = page.locator('#header-save-btn');
    await expect(save).toBeVisible();
    await expect(save).toHaveText('Save edited copy');
    await expect(save).toHaveAttribute('href', '/api/pageset/file-session/download');
    await expect(save).toHaveAttribute('download', 'sample.edited.sps');
    // Moving on to the next page keeps it within reach.
    await page.locator('#another-btn').click();
    await expect(page.locator('#wizard-items')).toBeVisible();
    await expect(save).toBeVisible();
  });

  test('starting over asks before an unsaved edited copy is thrown away', async ({ page }) => {
    await openFile(page, { '**/api/pageset/file-session/page/1/buttons': APPLIED });
    await addOneWord(page);
    const messages = [];
    page.once('dialog', (dialog) => {
      messages.push(dialog.message());
      return dialog.dismiss();
    });
    await page.locator('#file-badge').click();
    expect(messages[0]).toContain("hasn't been saved");
    // Cancelled: still working in the same file.
    await expect(page.locator('#step-result')).toBeVisible();
    await expect(page.locator('#file-badge')).toBeVisible();
  });

  test('a reload picks the same edited copy back up', async ({ page }) => {
    await page.route('**/api/pageset/file-session', (route) => fulfillJson(route, {
      ...SESSION, edits: 1, unsaved: true,
    }));
    await openFile(page, { '**/api/pageset/file-session/page/1/buttons': APPLIED });
    await addOneWord(page);
    page.once('dialog', (dialog) => dialog.accept());
    await page.reload();
    await expect(page.locator('#wizard-destination')).toBeVisible();
    await expect(page.locator('#file-badge')).toHaveText('sample.sps · Change file');
    await expect(page.locator('#destination-intro')).toContainText('Picked up where you left off');
    await expect(page.locator('#header-save-btn')).toBeVisible();
  });

  test('a reload whose session is gone starts cleanly on the first screen', async ({ page }) => {
    await page.route('**/api/pageset/file-session', (route) => fulfillJson(route, {
      ok: false, error: 'Unknown or expired session; re-upload the file.',
    }, 400));
    await openFile(page);
    await page.reload();
    await expect(page.locator('#step-load')).toBeVisible();
    await expect(page.locator('#app-error')).toBeHidden();
  });
});

test('real TD Snap edit is explicit opt-in', async ({ page }) => {
  test.skip(
    process.env.TDSNAP_LIVE_E2E !== '1',
    'set TDSNAP_LIVE_E2E=1 to add a real Playwright Test page to the open TD Snap set',
  );
  await openEditor(page);
  await page.locator('#live-connect-btn').click();
  await page.locator('#create-page-btn').click();
  await page.locator('#title-input').fill('Playwright Test');
  await page.locator('#wizard-title .wizard-next').click();
  await page.locator('#wizard-destination .wizard-next').click();
  await page.locator('#word-input').fill('hello');
  await page.locator('#word-add-btn').click();
  await page.locator('#build-btn').click();
  await page.locator('#confirm-update-btn').click();
  await expect(page.locator('#result-heading')).toHaveText(
    'Done — TD Snap was updated',
    { timeout: 30_000 },
  );
});


/* Importing a word list.
 *
 * The chip box already took a comma-separated paste; this is the shape the
 * work actually arrives in — a column of labels beside a column of sentences,
 * out of a spreadsheet. These pin the two things that make it safe to use: a
 * comma inside a phrase stays inside the phrase, and everything that will not
 * fit is named on screen before a single button is added.
 */
test.describe('importing a word list', () => {
  async function openImport(page) {
    await existingItems(page);
    await page.locator('#import-list-btn').click();
    await expect(page.locator('#import-dialog')).toBeVisible();
  }

  test('a pasted spreadsheet column maps itself and keeps phrases intact', async ({ page }) => {
    await mockTD(page);
    await openImport(page);

    await page.locator('#import-text').fill(
      'Label\tWhat it says\tFunction\n'
      + 'more\tI want more, please\tQuestion\n'
      + 'all done\tI am all done\tPositive\n'
      + 'help\t\t'
    );

    // The header is recognised and the columns are mapped without being asked.
    await expect(page.locator('#import-has-header')).toBeChecked();
    await expect(page.locator('#import-column-0')).toHaveValue('label');
    await expect(page.locator('#import-column-1')).toHaveValue('message');
    await expect(page.locator('#import-column-2')).toHaveValue('fn');
    await expect(page.locator('#import-summary')).toContainText('3 buttons ready to add');
    // The preview shows the rows as the mapping reads them.
    await expect(page.locator('#import-preview tbody tr').first())
      .toContainText('I want more, please');

    await page.locator('#import-add-btn').click();
    await expect(page.locator('#import-dialog')).toBeHidden();

    await expect(page.locator('#chipbox .chip')).toHaveCount(3);
    // The comma is punctuation inside the phrase, not a second button.
    await expect(page.locator('.chip-body').filter({ hasText: 'more' }).first())
      .toHaveAttribute('title', 'Speaks: “I want more, please”');
  });

  test('a single column of words needs no mapping at all', async ({ page }) => {
    await mockTD(page);
    await openImport(page);

    await page.locator('#import-text').fill('apple\npear\nplum');

    await expect(page.locator('#import-has-header')).not.toBeChecked();
    await expect(page.locator('#import-summary')).toContainText('3 buttons ready to add');
    await page.locator('#import-add-btn').click();
    await expect(page.locator('#chipbox .chip')).toHaveCount(3);
  });

  test('what will not fit is named before anything is added', async ({ page }) => {
    // Two free cells, and one of the imported words is already on the page.
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating', {
        buttons: [{
          slot: 0, label: 'apple', message: null, function: null, symbol: true,
          editable: false, locked_reason: 'Existing TD Snap button',
        }],
        free_slots: [1, 2],
      }),
    });
    await openImport(page);

    await page.locator('#import-text').fill('apple\npear\nplum\ncherry\nmango');

    const summary = page.locator('#import-summary');
    await expect(summary).toContainText('2 buttons ready to add');
    await expect(summary).toContainText('Already on Eating');
    await expect(summary).toContainText('apple');
    await expect(summary).toContainText('does not have room for 2 of these');
    await expect(summary).toContainText('cherry');
    await expect(page.locator('#import-add-btn')).toHaveText('Add 2 buttons');

    await page.locator('#import-add-btn').click();
    await expect(page.locator('#chipbox .chip')).toHaveCount(2);
    await expect(page.locator('#capacity')).toHaveText('2 buttons ready to add · 0 spaces left');
  });

  test('a row that cannot become a button says which row and why', async ({ page }) => {
    await mockTD(page);
    await openImport(page);

    await page.locator('#import-text').fill(
      'Label,Message\n'
      + 'more,I want more\n'
      + ',orphan message\n'
      + 'more,repeated label\n'
    );

    const summary = page.locator('#import-summary');
    await expect(summary).toContainText('1 button ready to add');
    // A row with no label is still identified by what it does hold, so the
    // user can find it in their file.
    await expect(summary).toContainText('Row 3, “orphan message” — no label');
    await expect(summary).toContainText('Row 4, “more” — repeated in this list');
  });

  test('an unrecognised header is visible in the preview and correctable', async ({ page }) => {
    await mockTD(page);
    await openImport(page);

    await page.locator('#import-text').fill('col1\tcol2\napple\tI want an apple');

    // Nothing in the header is recognisable, so the first row is treated as
    // vocabulary — and the preview shows exactly that, rather than hiding it.
    await expect(page.locator('#import-has-header')).not.toBeChecked();
    await expect(page.locator('#import-summary')).toContainText('2 buttons ready to add');
    await expect(page.locator('#import-preview tbody')).toContainText('col1');

    // One checkbox fixes it, and the second column can then be mapped.
    await page.locator('#import-has-header').check();
    await page.locator('#import-column-1').selectOption('message');
    await expect(page.locator('#import-summary')).toContainText('1 button ready to add');

    await page.locator('#import-add-btn').click();
    await expect(page.locator('#chipbox .chip')).toHaveCount(1);
    await expect(page.locator('.chip-body').filter({ hasText: 'apple' }))
      .toHaveAttribute('title', 'Speaks: “I want an apple”');
  });

  test('an import waits until a label column is chosen', async ({ page }) => {
    await mockTD(page);
    await openImport(page);

    await page.locator('#import-text').fill('col1\tcol2\napple\tI want an apple');
    await page.locator('#import-column-0').selectOption('');

    await expect(page.locator('#import-summary'))
      .toContainText('Choose which column holds the button label');
    await expect(page.locator('#import-add-btn')).toBeDisabled();
  });

  test('the import dialog has no serious or critical accessibility violations', async ({ page }) => {
    await mockTD(page);
    await openImport(page);
    await page.locator('#import-text').fill('Label\tMessage\napple\tI want an apple');
    await expect(page.locator('#import-mapping')).toBeVisible();

    expect(await blockingViolations(page)).toEqual([]);
  });
});


/* Page-set-wide duplicate detection.
 *
 * The blocking per-page check is unchanged: a word already on *this* page is
 * still skipped. This is the other half — the same word on some *other* page
 * is worth knowing about and must never be blocked, because two pages
 * deliberately carrying "more" is a normal thing for a page set to do.
 */
test.describe('duplicates elsewhere in the page set', () => {
  async function withVocabulary(page, labels) {
    await page.route('**/api/tdsnap/vocabulary', (route) =>
      fulfillJson(route, { ok: true, available: true, labels }));
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
  }

  test('a word already on another page is noted, and still added', async ({ page }) => {
    await withVocabulary(page, { more: ['Core Words', 'Feelings'] });
    await existingItems(page);

    await page.locator('#word-input').fill('more');
    await page.locator('#word-add-btn').click();

    const note = page.locator('#chip-note');
    await expect(note).toContainText('Already elsewhere in this page set');
    await expect(note).toContainText('“more” on Core Words, Feelings');
    await expect(note).toContainText('nothing is skipped');
    // Advisory means advisory: the button is on the list and reviewable.
    await expect(page.locator('#chipbox .chip')).toHaveCount(1);
    await page.locator('#build-btn').click();
    await expect(page.locator('#review-action')).toContainText('Add 1 button');
  });

  test('the page being edited is not named twice', async ({ page }) => {
    // "apple" is on Eating, which is the page being edited, and on Snacks.
    await withVocabulary(page, { apple: ['Eating', 'Snacks'] });
    await existingItems(page);

    await page.locator('#word-input').fill('apple');
    await page.locator('#word-add-btn').click();

    const note = page.locator('#chip-note');
    await expect(note).toContainText('“apple” on Snacks');
    await expect(note).not.toContainText('Eating');
  });

  test('a word that exists nowhere else says nothing at all', async ({ page }) => {
    await withVocabulary(page, { more: ['Core Words'] });
    await existingItems(page);

    await page.locator('#word-input').fill('kayak');
    await page.locator('#word-add-btn').click();

    await expect(page.locator('#chip-note')).toHaveText('');
  });

  test('an unreadable page set simply says nothing', async ({ page }) => {
    await page.route('**/api/tdsnap/vocabulary', (route) =>
      fulfillJson(route, { ok: true, available: false, labels: {} }));
    await mockTD(page);
    await existingItems(page);

    await page.locator('#word-input').fill('more');
    await page.locator('#word-add-btn').click();

    await expect(page.locator('#chip-note')).toHaveText('');
    await expect(page.locator('#chipbox .chip')).toHaveCount(1);
  });

  test('an import names what already exists elsewhere', async ({ page }) => {
    await withVocabulary(page, { more: ['Core Words'], help: ['Core Words'] });
    await existingItems(page);
    await page.locator('#import-list-btn').click();

    await page.locator('#import-text').fill('more\nhelp\nkayak');

    const summary = page.locator('#import-summary');
    await expect(summary).toContainText('3 buttons ready to add');
    await expect(summary).toContainText('Already elsewhere in this page set');
    await expect(summary).toContainText('“more” on Core Words');
    await expect(summary).toContainText('“help” on Core Words');
  });
});


/* Reusable topic templates.
 *
 * The caseload case: an SLP builds a good Swimming page once and wants it for
 * the next client, and the next. These pin the parts that make that reuse
 * safe — a template carries vocabulary and nothing tied to one page set, it
 * survives the draft autosave that runs between saving and reusing it, and
 * applying it to a page that cannot hold it all says so rather than dropping
 * words quietly.
 */
test.describe('reusable topic templates', () => {
  async function openTemplates(page) {
    await page.locator('#templates-btn').click();
    await expect(page.locator('#templates-dialog')).toBeVisible();
  }

  test('a topic page saved once is added to a different page set', async ({ page }) => {
    const store = await mockSettings(page);
    await mockTD(page, {
      status: defaultStatus({ pages: ['Topics Menu Page'], grid: { cols: 4, rows: 3 } }),
      layout: defaultLayout('Topics Menu Page', {
        grid: { cols: 4, rows: 3 },
        free_slots: Array.from({ length: 12 }, (_, index) => index),
        fingerprint: 'topics-v1',
      }),
    });

    await newItems(page, 'Swimming');
    await page.locator('#style-topic').click();
    await page.locator('#word-input').fill('Splash, Jump in, Too cold');
    await page.locator('#word-input').press('Enter');
    await expect(page.locator('#chipbox .chip')).toHaveCount(3);

    await openTemplates(page);
    await page.locator('#template-name').fill('Swimming');
    await page.locator('#template-save-btn').click();
    await expect(page.locator('#template-save-hint')).toContainText('Saved “Swimming”');
    await expect(page.locator('#template-list li')).toContainText('3 buttons');
    await expect(page.locator('#template-list li')).toContainText('topic-page rows');

    // What was stored is vocabulary, not this page set: no page id, no
    // fingerprint, no title.
    expect(store.templates).toHaveLength(1);
    const saved = JSON.stringify(store.templates[0]);
    expect(saved).not.toContain('topics-v1');
    expect(saved).not.toContain('Topics Menu Page');
    expect(store.templates[0].page_style).toBe('topic');
    expect(store.templates[0].items.map((item) => item.label))
      .toEqual(['Splash', 'Jump in', 'Too cold']);

    // The next launch, against a different page set, reuses it.
    await page.locator('#templates-dialog button[value="close"]').click();
    await mockTD(page, {
      status: defaultStatus({ pages: ['Activities'], grid: { cols: 4, rows: 3 } }),
      layout: defaultLayout('Activities', {
        grid: { cols: 4, rows: 3 },
        free_slots: Array.from({ length: 12 }, (_, index) => index),
        fingerprint: 'activities-v1',
      }),
    });
    await newItems(page, 'Pool');
    await openTemplates(page);
    await page.locator('#template-list button[aria-label="Use template Swimming"]').click();

    await expect(page.locator('#template-summary')).toContainText('Added 3 buttons from “Swimming”');
    await page.locator('#templates-dialog button[value="close"]').click();
    await expect(page.locator('#chipbox .chip')).toHaveCount(3);
    // The saved page style came with it, so the topic-page rows are back.
    await expect(page.locator('#style-topic')).toHaveAttribute('aria-checked', 'true');
  });

  test('the autosaved draft does not wipe a saved template', async ({ page }) => {
    const store = await mockSettings(page, { preferences: { draft_autosave: true } });
    await mockTD(page);

    await existingItems(page);
    await page.locator('#word-input').fill('apple');
    await page.locator('#word-input').press('Enter');
    await openTemplates(page);
    await page.locator('#template-name').fill('Snacks');
    await page.locator('#template-save-btn').click();
    await expect(page.locator('#template-save-hint')).toContainText('Saved “Snacks”');
    await page.locator('#templates-dialog button[value="close"]').click();

    // The draft autosave writes preferences and draft every few seconds and
    // says nothing about templates; the template must still be there after.
    await page.locator('#word-input').fill('pear');
    await page.locator('#word-input').press('Enter');
    await expect.poll(() => store.draft && store.draft.items.length).toBe(2);
    expect(store.templates.map((template) => template.name)).toEqual(['Snacks']);

    await openTemplates(page);
    await expect(page.locator('#template-list li')).toContainText('Snacks');
  });

  test('a failed template save stays absent when draft autosave overlaps it', async ({ page }) => {
    const store = await mockSettings(page);
    await page.route('**/api/settings', async (route) => {
      if (route.request().method() === 'PUT' && 'templates' in route.request().postDataJSON()) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return fulfillJson(route, { ok: false, error: 'Could not save settings.' }, 500);
      }
      return route.fallback();
    });
    await page.goto(BASE_URL);
    const result = await page.evaluate(async () => {
      const settings = await import('/static/settings.js');
      await settings.getTemplates();
      const saved = await Promise.all([
        settings.saveTemplate({ name: 'Swimming', page_style: 'words', items: [] }),
        settings.saveDraft({ items: [{ label: 'Splash' }] }),
      ]);
      return { saved, templates: (await settings.getTemplates()).map((item) => item.name) };
    });
    expect(result.saved).toEqual([false, true]);
    expect(result.templates).toEqual([]);
    expect(store.templates).toEqual([]);
  });

  test('a template too big for the page names what would not fit', async ({ page }) => {
    await mockSettings(page, {
      templates: [{
        name: 'Swimming',
        page_style: 'words',
        saved_at: 1700000000,
        items: [
          { label: 'Splash', message: null, fn: '', slot: 0, symbol: true, symbol_query: null },
          { label: 'Jump in', message: null, fn: '', slot: 1, symbol: true, symbol_query: null },
          { label: 'Too cold', message: null, fn: '', slot: 2, symbol: true, symbol_query: null },
          { label: 'apple', message: null, fn: '', slot: 3, symbol: true, symbol_query: null },
        ],
      }],
    });
    // One free cell besides the two the template will fill, and "apple" is
    // already on the page.
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating', {
        buttons: [{
          slot: 0, label: 'apple', message: null, function: null, symbol: true,
          editable: false, locked_reason: 'Existing TD Snap button',
        }],
        free_slots: [1, 2],
      }),
    });

    await existingItems(page);
    await openTemplates(page);
    await page.locator('#template-list button[aria-label="Use template Swimming"]').click();

    const summary = page.locator('#template-summary');
    await expect(summary).toContainText('Added 2 buttons from “Swimming”');
    await expect(summary).toContainText('Already on Eating');
    await expect(summary).toContainText('apple');
    await expect(summary).toContainText('Eating does not have room for');
    await expect(summary).toContainText('Too cold');

    await page.locator('#templates-dialog button[value="close"]').click();
    await expect(page.locator('#chipbox .chip')).toHaveCount(2);
    await expect(page.locator('#capacity')).toHaveText('2 buttons ready to add · 0 spaces left');
  });

  test('a template saved on a bigger grid keeps its words and re-slots them', async ({ page }) => {
    await mockSettings(page, {
      templates: [{
        name: 'Swimming',
        page_style: 'words',
        saved_at: 1700000000,
        // Cells from an 8x5 page; none of these exist on a 3x2 one.
        items: [
          { label: 'Splash', message: 'Big splash', fn: '', slot: 31, symbol: true, symbol_query: null },
          { label: 'Jump in', message: null, fn: '', slot: 37, symbol: false, symbol_query: null },
        ],
      }],
    });
    await mockTD(page);

    await existingItems(page);
    await openTemplates(page);
    await page.locator('#template-list button[aria-label="Use template Swimming"]').click();
    await expect(page.locator('#template-summary')).toContainText('Added 2 buttons');
    await page.locator('#templates-dialog button[value="close"]').click();

    await expect(page.locator('#chipbox .chip')).toHaveCount(2);
    await expect(page.locator('#preview .cell.used')).toHaveCount(2);
    // The message and the "no symbol" choice travelled with the words.
    await expect(page.locator('.chip-body').filter({ hasText: 'Splash' }))
      .toHaveAttribute('title', 'Speaks: “Big splash”');
  });

  test('deleting a template removes it for the next launch too', async ({ page }) => {
    const store = await mockSettings(page, {
      templates: [
        { name: 'Swimming', page_style: 'words', saved_at: 1, items: [{ label: 'Splash', message: null, fn: '', slot: null, symbol: true, symbol_query: null }] },
        { name: 'Zoo', page_style: 'words', saved_at: 2, items: [{ label: 'Lion', message: null, fn: '', slot: null, symbol: true, symbol_query: null }] },
      ],
    });
    await mockTD(page);

    await existingItems(page);
    await openTemplates(page);
    // Sorted by name, so Swimming is first and Zoo second.
    await expect(page.locator('#template-list li strong')).toHaveText(['Swimming', 'Zoo']);

    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#template-list button[aria-label="Delete template Swimming"]').click();
    await expect(page.locator('#template-list li strong')).toHaveText(['Zoo']);
    await expect(page.locator('#template-save-hint')).toContainText('Deleted “Swimming”');
    expect(store.templates.map((template) => template.name)).toEqual(['Zoo']);
  });

  test('a failed template deletion keeps the saved template visible', async ({ page }) => {
    const store = await mockSettings(page, {
      templates: [
        { name: 'Swimming', page_style: 'words', saved_at: 1, items: [{ label: 'Splash', message: null, fn: '', slot: null, symbol: true, symbol_query: null }] },
      ],
    });
    await mockTD(page);
    await existingItems(page);
    await openTemplates(page);
    await page.route('**/api/settings', (route) => route.request().method() === 'PUT'
      ? fulfillJson(route, { ok: false, error: 'Could not save settings.' }, 500)
      : route.fallback());

    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#template-list button[aria-label="Delete template Swimming"]').click();
    await expect(page.locator('#template-save-hint')).toContainText('could not be deleted');
    await expect(page.locator('#template-list li strong')).toHaveText(['Swimming']);
    expect(store.templates.map((template) => template.name)).toEqual(['Swimming']);
  });

  test('the settings panel names the templates Clear all would throw away', async ({ page }) => {
    await mockSettings(page, {
      templates: [
        { name: 'Zoo', page_style: 'words', saved_at: 2, items: [{ label: 'Lion', message: null, fn: '', slot: null, symbol: true, symbol_query: null }] },
        { name: 'Swimming', page_style: 'words', saved_at: 1, items: [{ label: 'Splash', message: null, fn: '', slot: null, symbol: true, symbol_query: null }] },
      ],
    });
    await mockTD(page);
    await openEditor(page);

    await page.locator('#settings-panel-btn').click();
    await expect(page.locator('#settings-panel')).toBeVisible();
    // Named, and never "Nothing saved yet" while they are on disk.
    await expect(page.locator('#settings-panel-list')).toContainText('Saved templates');
    await expect(page.locator('#settings-panel-list')).toContainText('Swimming, Zoo');

    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#settings-clear-btn').click();
    await expect(page.locator('#settings-panel-list')).toContainText('Nothing saved yet');
  });

  test('saving without a name says so instead of saving', async ({ page }) => {
    const store = await mockSettings(page);
    await mockTD(page);

    await existingItems(page);
    await page.locator('#word-input').fill('apple');
    await page.locator('#word-input').press('Enter');
    await openTemplates(page);
    await page.locator('#template-save-btn').click();

    await expect(page.locator('#template-save-hint'))
      .toContainText('Give the template a name');
    await expect(page.locator('#template-name')).toBeFocused();
    expect(store.templates).toEqual([]);
  });

  test('the templates dialog has no serious or critical accessibility violations', async ({ page }) => {
    await mockSettings(page, {
      templates: [{
        name: 'Swimming', page_style: 'words', saved_at: 1,
        items: [{ label: 'Splash', message: null, fn: '', slot: null, symbol: true, symbol_query: null }],
      }],
    });
    await mockTD(page);

    await existingItems(page);
    await openTemplates(page);
    await expect(page.locator('#template-list li')).toContainText('Swimming');

    expect(await blockingViolations(page)).toEqual([]);
  });
});


/* Multi-page batch.
 *
 * A caseload session is rarely one page. What these pin is that queueing does
 * not weaken any of the guarantees a single page has: each queued page carries
 * the payload its own review froze, the batch is reviewed as one list before
 * anything is written, and every queued page is reported on afterwards —
 * including the ones never attempted, which is the failure mode a batch is
 * uniquely able to hide.
 */
test.describe('queueing several pages and applying them together', () => {
  function threePages() {
    return {
      status: defaultStatus({ pages: ['Eating', 'Games', 'Swimming'] }),
      layout: (requested) => defaultLayout(requested || 'Eating'),
    };
  }

  async function composeFor(page, pageName, word) {
    await page.locator('#wizard-items .wizard-back').click();
    await expect(page.locator('#wizard-destination')).toBeVisible();
    await page.locator('#parent-select').selectOption(pageName);
    await page.locator('#wizard-destination .wizard-next').click();
    await expect(page.locator('#wizard-items')).toBeVisible();
    await page.locator('#word-input').fill(word);
    await page.locator('#word-input').press('Enter');
    await page.locator('#build-btn').click();
    await expect(page.locator('#step-result')).toBeVisible();
  }

  async function queueFor(page, pageName, word) {
    await composeFor(page, pageName, word);
    await page.locator('#queue-add-btn').click();
    await expect(page.locator('#wizard-items')).toBeVisible();
  }

  test('two queued pages are applied in order and each is reported', async ({ page }) => {
    let submitted = null;
    await mockTD(page, threePages());
    await page.route('**/api/tdsnap/batch', (route) => {
      submitted = route.request().postDataJSON();
      return fulfillJson(route, {
        ok: true,
        applied: 2,
        undo_page: 'Games',
        undo: null,
        results: [
          { page: 'Eating', status: 'applied',
            report: { page: 'Eating', buttons: 1, changed: 0, removed: 0, moved: 0,
                      checks: { td_snap_edit: 'pass', content: 'pass', positions: 'pass' },
                      warnings: [] } },
          { page: 'Games', status: 'applied',
            report: { page: 'Games', buttons: 1, changed: 0, removed: 0, moved: 0,
                      checks: { td_snap_edit: 'pass', content: 'pass', positions: 'pass' },
                      warnings: [] } },
        ],
      });
    });

    await existingItems(page);
    await queueFor(page, 'Eating', 'apple');
    // The queue is visible while the next page is composed, and the chip box
    // was cleared rather than carrying the first page's words along.
    await expect(page.locator('#queue-banner')).toBeVisible();
    await expect(page.locator('#queue-list li')).toHaveCount(1);
    await expect(page.locator('#chipbox .chip')).toHaveCount(0);

    await queueFor(page, 'Games', 'chess');
    await expect(page.locator('#queue-list li')).toHaveCount(2);

    await page.locator('#queue-review-btn').click();
    await expect(page.locator('#step-result')).toBeVisible();
    await expect(page.locator('#result-eyebrow')).toHaveText('Check');
    await expect(page.locator('#review-action')).toContainText('Apply 2 queued pages');
    await expect(page.locator('#review-queue li')).toHaveCount(2);
    await expect(page.locator('#review-queue li').first()).toContainText('Eating');
    // Undo is single-level; the review says so rather than leaving it to be
    // discovered after two pages have been written.
    await expect(page.locator('#review-undo-note')).toContainText('Undo reaches back one page only');

    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#success-state')).toBeVisible();

    // Each queued page went over as its own entry, in the order queued, with
    // the fingerprint its own review was checked against.
    expect(submitted.entries.map((entry) => entry.page)).toEqual(['Eating', 'Games']);
    expect(submitted.entries[0].items.map((item) => item.label)).toEqual(['apple']);
    expect(submitted.entries[0].fingerprint).toBe('eating-v1');
    expect(submitted.entries[1].fingerprint).toBe('games-v1');

    await expect(page.locator('#result-heading')).toContainText('2 pages were updated');
    await expect(page.locator('#batch-outcome li')).toHaveCount(2);
    await expect(page.locator('#batch-outcome li').first()).toContainText('Applied');
    // The queue is spent, not silently still holding the pages just written.
    await expect(page.locator('#queue-banner')).toBeHidden();
  });

  test('a page that could not be applied is named, and so is the one never tried', async ({ page }) => {
    await mockTD(page, threePages());
    await page.route('**/api/tdsnap/batch', (route) => fulfillJson(route, {
      ok: true,
      applied: 1,
      undo_page: 'Eating',
      undo: null,
      results: [
        { page: 'Eating', status: 'applied',
          report: { page: 'Eating', buttons: 1, changed: 0, removed: 0, moved: 0,
                    checks: { td_snap_edit: 'pass', content: 'pass', symbols: 'partial' },
                    warnings: ['TD Snap found no symbol for “apple”.'] } },
        { page: 'Games', status: 'failed',
          error: 'TD Snap did not verify it. The original page was restored.' },
        { page: 'Swimming', status: 'skipped' },
      ],
    }));

    await existingItems(page);
    await queueFor(page, 'Eating', 'apple');
    await queueFor(page, 'Games', 'chess');
    await queueFor(page, 'Swimming', 'splash');
    await page.locator('#queue-review-btn').click();
    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#success-state')).toBeVisible();

    await expect(page.locator('#result-eyebrow')).toHaveText('Partly complete');
    await expect(page.locator('#result-heading')).toContainText('1 of 3 pages were applied');
    const outcome = page.locator('#batch-outcome li');
    await expect(outcome).toHaveCount(3);
    await expect(outcome.nth(1)).toContainText('put back the way it was');
    await expect(outcome.nth(1)).toContainText('The original page was restored');
    // The page nobody touched says so, rather than being left off the list.
    await expect(outcome.nth(2)).toContainText('Swimming');
    await expect(outcome.nth(2)).toContainText('Not attempted');
    // A warning stays attached to the page that raised it.
    await expect(page.locator('#result-warnings')).toContainText('Eating: TD Snap found no symbol');
    // One page's partial check is not hidden behind the other page's pass.
    await expect(page.locator('#checks li.warning')).toContainText('needs review');
  });

  test('a page already in the queue cannot be queued twice, and says why', async ({ page }) => {
    await mockTD(page, threePages());

    await existingItems(page);
    await queueFor(page, 'Eating', 'apple');
    await composeFor(page, 'Eating', 'pear');

    await expect(page.locator('#queue-add-btn')).toBeHidden();
    await expect(page.locator('#queue-add-note'))
      .toContainText('“Eating” is already in the queue');
    // Applying this one page on its own is still available.
    await expect(page.locator('#confirm-update-btn')).toBeVisible();
  });

  test('a queued page can be taken back out', async ({ page }) => {
    await mockTD(page, threePages());

    await existingItems(page);
    await queueFor(page, 'Eating', 'apple');
    await queueFor(page, 'Games', 'chess');
    await expect(page.locator('#queue-list li')).toHaveCount(2);

    await page.locator('#queue-list button[aria-label="Remove Eating from the queue"]').click();
    await expect(page.locator('#queue-list li')).toHaveCount(1);
    await expect(page.locator('#queue-list li')).toContainText('Games');
    await expect(page.locator('#queue-review-btn')).toHaveText('Review and apply 1 page');
  });

  test('work left in the chip box is named as not being in the batch', async ({ page }) => {
    await mockTD(page, threePages());

    await existingItems(page);
    await queueFor(page, 'Eating', 'apple');
    // Compose something for another page but do not queue it.
    await page.locator('#wizard-items .wizard-back').click();
    await page.locator('#parent-select').selectOption('Games');
    await page.locator('#wizard-destination .wizard-next').click();
    await page.locator('#word-input').fill('chess');
    await page.locator('#word-input').press('Enter');

    await page.locator('#queue-review-btn').click();
    await expect(page.locator('#review-undo-note'))
      .toContainText('Not in this batch, and not applied by it');
    await expect(page.locator('#review-undo-note')).toContainText('Games');
  });

  test('the queue is not offered where a batch cannot be applied', async ({ page }) => {
    // Creating a new page is not an edit to an existing one, so there is
    // nothing to batch — the button must not promise otherwise.
    await mockTD(page, threePages());

    await newItems(page, 'Dinosaurs');
    await page.locator('#word-input').fill('Roar');
    await page.locator('#word-input').press('Enter');
    await page.locator('#build-btn').click();
    await expect(page.locator('#step-result')).toBeVisible();
    await expect(page.locator('#queue-add-btn')).toBeHidden();
    await expect(page.locator('#queue-add-note')).toBeHidden();
  });

  test('quitting with pages queued warns that they would be lost', async ({ page }) => {
    // The queue is held only in this tab and deliberately not autosaved: every
    // entry carries a live fingerprint that would be stale on the next launch.
    // So losing it has to be hard, which is what this guards.
    await mockTD(page, threePages());
    await existingItems(page);
    await queueFor(page, 'Eating', 'apple');

    let asked = "";
    page.on('dialog', (dialog) => {
      asked = dialog.message();
      return dialog.dismiss();
    });
    await page.locator('#quit-btn').click();
    await expect.poll(() => asked).toContain('1 page queued but not yet applied');
    // Dismissed, so the app is still running and the queue is still there.
    await expect(page.locator('#queue-list li')).toHaveCount(1);
  });

  test('the batch review has no serious or critical accessibility violations', async ({ page }) => {
    await mockTD(page, threePages());

    await existingItems(page);
    await queueFor(page, 'Eating', 'apple');
    await queueFor(page, 'Games', 'chess');
    await page.locator('#queue-review-btn').click();
    await expect(page.locator('#review-queue li')).toHaveCount(2);

    expect(await blockingViolations(page)).toEqual([]);
  });
});

/* Getting suggestions started, steering them, and the model behind them.
 *
 * Two things are pinned here. The first is that the panel says one thing at a
 * time and offers one next step: it used to be two disclosures deep, with a
 * download card and a set of Ollama terminal instructions on screen together,
 * and a status line that could describe one engine while the request ran the
 * other.
 *
 * The second is that nothing a model returns reaches somebody's page without
 * being kept. Suggestions arrive as candidates; keeping one adds it, and
 * discarding one is remembered and sent back as "not this". Around that sit
 * the rest of the steers — more of one kind, a swap in place, style samples
 * describing how the page set already writes a button — and the Wikipedia
 * lookup, the only outbound request the app makes, which is named, refusable,
 * and carries none of it.
 */
test.describe('suggestions: setup, steering, and what reaches the page', () => {
  /* Answer every AI request, recording what was asked. `replies` is consumed
     one generation at a time so a test can say what the second round returns. */
  async function mockAi(page, replies, { status = readyStatus() } = {}) {
    const asked = [];
    const queue = [...replies];
    await page.route('**/api/ai/status*', (route) => fulfillJson(
      route, typeof status === 'function' ? status() : status,
    ));
    await page.route('**/api/ai/words', (route) => {
      asked.push(route.request().postDataJSON());
      const reply = queue.length > 1 ? queue.shift() : queue[0];
      return fulfillJson(route, {
        ok: true,
        engine: 'ollama',
        requested: 10,
        returned: (reply.words || []).length,
        retried: false,
        note: '',
        ...reply,
      });
    });
    return asked;
  }

  async function ready(page) {
    await openSuggestions(page);
    await expect(page.locator('#ai-go')).toBeEnabled();
  }

  /* Style matching, the Wikipedia opt-in and the engine choice live behind one
     disclosure now, so that somebody who has never used this is asked nothing
     before the button that does the thing. */
  async function openSettings(page) {
    await page.locator('#ai-options > summary').click();
  }

  /* Ask, then keep everything — the one-click equivalent of what the panel
     used to do on its own. */
  async function suggestInto(page, title = 'Snacks') {
    await newItems(page, title);
    await ready(page);
    await page.locator('#ai-go').click();
    await expect(page.locator('#ai-tray')).toBeVisible();
    await page.locator('#ai-tray-keep-all').click();
  }

  function trayChip(page, label) {
    return page.locator('#ai-tray .chip', { hasText: label });
  }

  /* ---------- getting started ---------- */

  test('a copy started without the AI extra says so and never mentions Ollama', async ({ page }) => {
    // REL-028: launch.bat installed no engine, so the panel fell back to
    // Ollama and showed its connection error to people who never chose it.
    await mockTD(page);
    await mockAi(page, [{ words: [] }], {
      status: readyStatus({
        ollama: { reachable: false, models: [], checked: false },
        ai: AI_UNAVAILABLE,
      }),
    });
    await existingItems(page);
    await openSuggestions(page);

    await expect(page.locator('#ai-state-pill')).toHaveText('Not available');
    await expect(page.locator('#ai-summary')).toContainText("aren't included");
    await expect(page.locator('#ai-detail')).toContainText('launch.bat');
    await expect(page.locator('#ai-stage-ready')).toBeHidden();
    await expect(page.locator('#ai-stage-setup')).toBeHidden();
    await expect(page.locator('#ai-ollama-btn-alt')).toBeHidden();
    await expect(page.locator('#ai-summary')).not.toContainText('Ollama');
  });

  test('somebody who chose Ollama and has it stopped is told so, with the steps', async ({ page }) => {
    await mockTD(page);
    await mockSettings(page, { preferences: { ai_engine: 'ollama' } });
    await mockAi(page, [{ words: [] }], {
      status: readyStatus({ ollama: { reachable: false, models: [] }, ai: AI_OLLAMA_OFF }),
    });
    await existingItems(page);
    await openSuggestions(page);

    await expect(page.locator('#ai-summary')).toContainText('Ollama');
    await page.locator('#ai-ollama-btn-alt').click();
    await expect(page.locator('.ai-setup-steps')).toBeVisible();
    await expect(page.locator('.ai-setup-steps')).toContainText('ollama pull llama3.2');
  });

  test('a build with its own model offers one button, not two competing setups', async ({ page }) => {
    await mockTD(page);
    await mockAi(page, [{ words: [] }], {
      status: readyStatus({
        ollama: { reachable: false, models: [] },
        local: { ...LOCAL_MODEL, engine_available: true },
        ai: AI_SETUP,
      }),
    });
    await existingItems(page);
    await openSuggestions(page);

    await expect(page.locator('#ai-state-pill')).toHaveText('Setup needed');
    await expect(page.locator('#ai-download-btn')).toBeVisible();
    await expect(page.locator('#ai-summary')).toContainText('one-time setup');
    await expect(page.locator('#ai-stage-setup')).toContainText('about 1 GB');
    // The terminal instructions are not on screen beside it.
    await expect(page.locator('.ai-setup-steps')).toBeHidden();
    await expect(page.locator('#ai-advanced')).not.toHaveAttribute('open', '');

    // ... but they are one click away for somebody who already runs Ollama,
    // and asking for them is choosing Ollama.
    await page.locator('#ai-ollama-btn').click();
    await expect(page.locator('#ai-advanced')).toHaveAttribute('open', '');
    await expect(page.locator('.ai-setup-steps')).toBeVisible();
    await expect(page.locator('#ai-engine')).toHaveValue('ollama');
  });

  test('the panel knows where it stands before anybody opens anything', async ({ page }) => {
    // The status used to be checked when a disclosure was opened, so "is this
    // ready?" could not be answered until after you had gone looking.
    let checks = 0;
    await mockTD(page);
    await page.route('**/api/ai/status*', (route) => {
      checks += 1;
      return fulfillJson(route, readyStatus());
    });
    await existingItems(page);

    await expect(page.locator('#ai-state-pill')).toHaveText('Ready');
    await expect(page.locator('#ai-summary')).toContainText('llama3.2');
    expect(checks).toBeGreaterThan(0);
  });

  test('setup is one button that reports itself and says when it is done', async ({ page }) => {
    await mockTD(page);
    let started = false;
    let finished = false;
    await page.route('**/api/ai/status*', (route) => fulfillJson(route, readyStatus({
      ollama: { reachable: false, models: [] },
      local: { ...LOCAL_MODEL, engine_available: true, downloaded: finished },
      ai: finished ? { ...AI_READY, engine: 'local' } : started ? AI_DOWNLOADING : AI_SETUP,
    })));
    await page.route('**/api/ai/download', (route) => {
      if (route.request().method() === 'POST') {
        started = true;
        return fulfillJson(route, { ok: true, download: { status: 'downloading', done: 0, total: 1e9 } });
      }
      const download = finished
        ? { status: 'ready', done: 1e9, total: 1e9 }
        : { status: 'downloading', done: 5e8, total: 1e9 };
      finished = true;
      return fulfillJson(route, { ok: true, download });
    });
    await existingItems(page);
    await openSuggestions(page);

    await page.locator('#ai-download-btn').click();
    // The work is described while it runs, and the editor keeps working.
    await expect(page.locator('#ai-state-pill')).toHaveText('Setting up…');
    await expect(page.locator('#ai-progress-text')).toContainText('50%', { timeout: 5000 });
    await expect(page.locator('#ai-progress-text')).toContainText('Keep working');
    await expect(page.locator('#word-input')).toBeEnabled();

    await expect(page.locator('#ai-state-pill')).toHaveText('Ready', { timeout: 5000 });
    await expect(page.locator('#ai-status')).toContainText('ready');
    await openSuggestions(page);
    await expect(page.locator('#ai-go')).toBeEnabled();
  });

  test('a setup that fails says so and leaves the button that retries it', async ({ page }) => {
    await mockTD(page);
    await page.route('**/api/ai/status*', (route) => fulfillJson(route, readyStatus({
      ollama: { reachable: false, models: [] },
      local: { ...LOCAL_MODEL, engine_available: true },
      ai: AI_SETUP,
    })));
    await page.route('**/api/ai/download', (route) => {
      if (route.request().method() === 'POST') {
        return fulfillJson(route, { ok: true, download: { status: 'downloading' } });
      }
      return fulfillJson(route, {
        ok: true,
        download: { status: 'error', done: 0, total: 0, error: 'The connection was lost.' },
      });
    });
    await existingItems(page);
    await openSuggestions(page);

    await page.locator('#ai-download-btn').click();
    await expect(page.locator('#ai-download-status')).toContainText(
      'The connection was lost.', { timeout: 5000 },
    );
    await expect(page.locator('#ai-download-btn')).toBeEnabled();
    await expect(page.locator('#ai-state-pill')).toHaveText('Setup needed');
  });

  test('the models Ollama actually has are offered rather than typed from memory', async ({ page }) => {
    await mockTD(page);
    await mockAi(page, [{ words: [] }], {
      status: readyStatus({ ollama: { reachable: true, models: ['qwen2.5:7b', 'phi4'] } }),
    });
    await existingItems(page);
    await openSuggestions(page);
    await openSettings(page);
    await page.locator('#ai-advanced-summary').click();

    await expect(page.locator('#ai-model-options option')).toHaveCount(2);
    // The default "llama3.2" is not installed here, so the box points at one
    // that is instead of failing with "model not found".
    await expect(page.locator('#ai-model')).toHaveValue('qwen2.5:7b');
    await expect(page.locator('#ai-model-hint')).toContainText('phi4');
  });

  /* ---------- nothing reaches the page unasked ---------- */

  test('suggestions wait to be kept, and discarding one is remembered', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    const asked = await mockAi(page, [{ words: ['Kale', 'Chips'] }]);

    await newItems(page, 'Snacks');
    await ready(page);
    await page.locator('#ai-go').click();

    // On offer, and nowhere near the page.
    await expect(page.locator('#ai-tray .chip')).toHaveCount(2);
    await expect(page.locator('#chipbox .chip')).toHaveCount(0);
    await expect(page.locator('#ai-status')).toContainText('Nothing is on your page yet');
    // Nothing was discarded yet, so the first ask carried no negative
    // constraints at all.
    expect(asked[0].avoid).toEqual([]);

    await trayChip(page, 'Chips').getByRole('button', { name: 'Keep Chips' }).click();
    await expect(page.locator('#chipbox .chip')).toHaveCount(1);
    await expect(page.locator('#chipbox .chip')).toContainText('Chips');
    await expect(page.locator('#ai-tray .chip')).toHaveCount(1);

    await trayChip(page, 'Kale').getByRole('button', { name: 'Discard Kale' }).click();
    await expect(page.locator('#ai-tray')).toBeHidden();

    await page.locator('#ai-go').click();
    expect(asked[1].avoid).toEqual(['Kale']);
    // The page's own words are a different kind of "don't repeat" and stay
    // where they were.
    expect(asked[1].existing).toContain('Chips');
  });

  test('candidates on offer are told apart from words on the page', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    const asked = await mockAi(page, [{ words: ['Kale'] }, { words: ['Chips'] }]);

    await newItems(page, 'Snacks');
    await ready(page);
    await page.locator('#ai-go').click();
    await expect(page.locator('#ai-tray .chip')).toHaveCount(1);

    await page.locator('#ai-tray-more').click();
    // Not rejected and not on the page — only used up, which is a third thing
    // to tell a model.
    expect(asked[1].already).toEqual(['Kale']);
    expect(asked[1].avoid).toEqual([]);
    expect(asked[1].existing).not.toContain('Kale');
  });

  test('a suggestion already on the page is never offered a second time', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating', {
        buttons: [{ slot: 0, label: 'Chips' }],
        free_slots: [1, 2, 3, 4, 5],
      }),
    });
    await mockAi(page, [{ words: ['Chips', 'Kale'] }]);

    await existingItems(page);
    await ready(page);
    await page.locator('#ai-go').click();

    await expect(page.locator('#ai-tray .chip')).toHaveCount(1);
    await expect(page.locator('#ai-tray')).toContainText('Kale');
    await expect(page.locator('#ai-status')).toContainText('already here');
  });

  test('discarding the whole round answers "not these" once', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    const asked = await mockAi(page, [{ words: ['Kale', 'Beets'] }]);

    await newItems(page, 'Snacks');
    await ready(page);
    await page.locator('#ai-go').click();
    await page.locator('#ai-tray-clear').click();

    await expect(page.locator('#ai-tray')).toBeHidden();
    await expect(page.locator('#chipbox .chip')).toHaveCount(0);
    await page.locator('#ai-go').click();
    expect(asked[1].avoid).toEqual(['Kale', 'Beets']);
  });

  test('a full page says so instead of quietly dropping what it cannot take', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ page: 'Eating', grid: { cols: 2, rows: 1 } }),
      layout: defaultLayout('Eating', {
        grid: { cols: 2, rows: 1 },
        buttons: [{ slot: 0, label: 'Eggs' }],
        free_slots: [1],
      }),
    });
    await mockAi(page, [{ words: ['Kale', 'Chips', 'Beets'] }]);

    await existingItems(page);
    await ready(page);
    await page.locator('#ai-go').click();
    await page.locator('#ai-tray-keep-all').click();

    await expect(page.locator('#chipbox .chip')).toHaveCount(1);
    await expect(page.locator('#ai-status')).toContainText('page filled up');
    await expect(page.locator('#ai-tray .chip')).toHaveCount(2);
    await expect(page.locator('#ai-tray-note')).toContainText('page is full');
    await expect(page.locator('#ai-tray-keep-all')).toBeDisabled();
  });

  test('candidates for one page are not left on offer for another', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ page: 'Eating', pages: ['Eating', 'Games'] }),
    });
    await mockAi(page, [{ words: ['Kale', 'Chips'] }]);

    await existingItems(page);
    await ready(page);
    await page.locator('#ai-go').click();
    await expect(page.locator('#ai-tray .chip')).toHaveCount(2);

    await page.locator('#choose-page-btn').click();
    await page.locator('#parent-select').selectOption('Games');
    await expect(page.locator('#ai-tray')).toBeHidden();
  });

  test('a candidate the user has since typed is not kept twice', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    await mockAi(page, [{ words: ['Kale', 'Chips'] }]);

    await newItems(page, 'Snacks');
    await ready(page);
    await page.locator('#ai-go').click();
    await expect(page.locator('#ai-tray .chip')).toHaveCount(2);

    // Typing one of them by hand does not redraw the tray, so the check has to
    // happen when the candidate is kept, not only when it is drawn.
    await page.locator('#word-input').fill('Chips');
    await page.locator('#word-add-btn').click();
    await trayChip(page, 'Chips').getByRole('button', { name: 'Keep Chips' }).click();

    await expect(page.locator('#chipbox .chip')).toHaveCount(1);
    await expect(page.locator('#ai-status')).toContainText('already here');

    // And "Keep all" does not smuggle one in either.
    await page.locator('#word-input').fill('Kale');
    await page.locator('#word-add-btn').click();
    await expect(page.locator('#chipbox .chip')).toHaveCount(2);
    await page.locator('#ai-tray-keep-all').click();
    await expect(page.locator('#chipbox .chip')).toHaveCount(2);
    await expect(page.locator('#ai-tray')).toBeHidden();
  });

  test('keeping a whole round is undoable in one step', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    await mockAi(page, [{ words: ['Kale', 'Chips'] }]);

    await suggestInto(page);
    await expect(page.locator('#chipbox .chip')).toHaveCount(2);
    await page.locator('#undo-remove-btn').click();
    await expect(page.locator('#chipbox .chip')).toHaveCount(0);
  });

  /* ---------- steering ---------- */

  test('a word the user typed is never treated as a discarded suggestion', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    const asked = await mockAi(page, [{ words: ['Chips'] }]);

    await newItems(page, 'Snacks');
    await page.locator('#word-input').fill('Pretzel');
    await page.locator('#word-add-btn').click();
    await page.locator('#chipbox .chip', { hasText: 'Pretzel' })
      .getByRole('button', { name: 'Remove Pretzel' }).click();
    await ready(page);
    await page.locator('#ai-go').click();

    expect(asked[0].avoid).toEqual([]);
  });

  test('one kept suggestion is swapped for another, in place', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    const asked = await mockAi(page, [
      { words: ['Kale', 'Chips'] },
      { words: ['Chips', 'Popcorn'] },
    ]);

    await suggestInto(page);
    const kale = page.locator('#chipbox .chip', { hasText: 'Kale' });
    await kale.getByRole('button', { name: /^Edit Kale/ }).click();
    await expect(page.locator('#edit-ai-field')).toBeVisible();
    await page.locator('#edit-ai-regenerate').click();

    // Replaced where it sat, and the one it replaced counts as discarded.
    await expect(page.locator('#chipbox .chip')).toHaveCount(2);
    await expect(page.locator('#chipbox')).toContainText('Popcorn');
    await expect(page.locator('#chipbox')).not.toContainText('Kale');
    // The word being replaced is a "not this" for the regenerate request
    // itself, and a remembered one for every request after it.
    expect(asked[1].avoid).toEqual(['Kale']);
    await page.locator('#ai-go').click();
    expect(asked[2].avoid).toEqual(['Kale']);
    // ... and it is undoable like any other removal.
    await page.locator('#undo-remove-btn').click();
    await expect(page.locator('#chipbox')).toContainText('Kale');
  });

  test('"more like this" asks for more of one kind, and offers them', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    const asked = await mockAi(page, [
      { words: ['Chips'] },
      { words: ['Pretzels', 'Popcorn'] },
    ]);

    await suggestInto(page);
    await page.locator('#chipbox .chip', { hasText: 'Chips' })
      .getByRole('button', { name: /^Edit Chips/ }).click();
    await page.locator('#edit-ai-more').click();

    expect(asked[1].like).toEqual(['Chips']);
    // They are offered, not added: "more like this" is still a suggestion.
    await expect(page.locator('#chipbox .chip')).toHaveCount(1);
    await expect(page.locator('#ai-tray .chip')).toHaveCount(2);
    await expect(page.locator('#ai-status')).toContainText('more like “Chips”');
  });

  test('the per-item controls belong to suggestions, not to typed words', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    await mockAi(page, [{ words: ['Chips'] }]);

    await newItems(page, 'Snacks');
    await page.locator('#word-input').fill('Pretzel');
    await page.locator('#word-add-btn').click();
    await page.locator('#chipbox .chip', { hasText: 'Pretzel' })
      .getByRole('button', { name: /^Edit Pretzel/ }).click();
    await expect(page.locator('#edit-ai-field')).toBeHidden();
    await page.locator('#chip-editor button[value="cancel"]').click();

    // A suggestion the user renames becomes their word, and stops offering to
    // regenerate something they already decided on.
    await ready(page);
    await page.locator('#ai-go').click();
    await page.locator('#ai-tray-keep-all').click();
    await page.locator('#chipbox .chip', { hasText: 'Chips' })
      .getByRole('button', { name: /^Edit Chips/ }).click();
    await expect(page.locator('#edit-ai-field')).toBeVisible();
    await page.locator('#edit-label').fill('Crisps');
    await page.locator('#edit-save').click();
    await page.locator('#chipbox .chip', { hasText: 'Crisps' })
      .getByRole('button', { name: /^Edit Crisps/ }).click();
    await expect(page.locator('#edit-ai-field')).toBeHidden();
  });

  test('suggestions are asked to match how the page set already writes', async ({ page }) => {
    await page.route('**/api/tdsnap/vocabulary', (route) => fulfillJson(route, {
      ok: true,
      available: true,
      labels: { 'i want more': ['Core Words'] },
      samples: ['I want more', 'All done'],
    }));
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating', {
        buttons: [{ slot: 0, label: 'Eggs' }],
        free_slots: [1, 2, 3, 4, 5],
      }),
    });
    const asked = await mockAi(page, [{ words: ['Chips'] }]);

    await existingItems(page);
    await ready(page);
    await page.locator('#ai-go').click();

    // The page being edited leads, then the rest of the page set.
    expect(asked[0].style).toEqual(['Eggs', 'I want more', 'All done']);

    // Turning it off means the prompt says nothing about style at all.
    await openSettings(page);
    await page.locator('#ai-style').uncheck();
    await page.locator('#ai-go').click();
    expect(asked[1].style).toEqual([]);
  });

  test('the engine the user chose is the one the request asks for', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    const asked = await mockAi(page, [{ words: ['Chips'] }]);

    await existingItems(page);
    await ready(page);
    await page.locator('#ai-go').click();
    expect(asked[0].engine).toBe('auto');

    await openSettings(page);
    await page.locator('#ai-engine').selectOption('ollama');
    await page.locator('#ai-go').click();
    expect(asked[1].engine).toBe('ollama');
  });

  test('an engine that stood in for the chosen one says so', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    await mockAi(page, [{
      words: ['Chips'],
      engine: 'local',
      note: "Ollama wasn't reachable, so these came from the built-in model on this computer.",
    }]);

    await existingItems(page);
    await ready(page);
    await page.locator('#ai-go').click();
    await expect(page.locator('#ai-status')).toContainText("Ollama wasn't reachable");
  });

  /* ---------- the reference lookup ---------- */

  test('exact article and pasted reference reach suggestions and clear stale candidates', async ({ page }) => {
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }), layout: defaultLayout('Eating'),
    });
    const asked = await mockAi(page, [{ words: ['Bluey', 'Bingo'], grounding: {
      used: true, title: 'Pasted reference text', url: '', alternatives: [],
    } }]);
    await newItems(page, 'Bluey characters');
    await ready(page);
    await page.getByText('Use a specific reference page', { exact: false }).click();
    await page.locator('#ai-reference-page').fill('https://en.wikipedia.org/wiki/List_of_Bluey_characters');
    await page.locator('#ai-reference-text').fill('Bluey and Bingo are sisters.');
    await page.locator('#ai-go').click();
    await expect(page.locator('#ai-tray .chip')).toHaveCount(2);
    expect(asked[0].reference_page).toContain('List_of_Bluey_characters');
    expect(asked[0].reference_text).toBe('Bluey and Bingo are sisters.');
    await expect(page.locator('#ai-grounding-link')).toHaveText('Pasted reference text');
    await expect(page.locator('#ai-grounding-link')).not.toHaveAttribute('href');
    await expect(page.locator('#ai-grounding-pick')).toBeHidden();
    expect(await blockingViolations(page)).toEqual([]);
    await capture(page, 'ai-reference.png');
    await page.locator('#ai-request').fill('Only Bingo');
    await expect(page.locator('#ai-tray')).toBeHidden();
    await expect(page.locator('#ai-grounding-source')).toBeHidden();
    await page.locator('#ai-reference-text').fill('Bingo is Bluey’s sister.');
    await page.locator('#ai-go').click();
    await expect(page.locator('#ai-tray')).toBeVisible();
    expect(asked[1].reference_text).toBe('Bingo is Bluey’s sister.');
    expect(asked[1].request).toBe('Only Bingo');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#ai-reference-text')).toBeVisible();
    expect(await blockingViolations(page)).toEqual([]);
    await capture(page, 'ai-reference-mobile.png');
    expect(errors).toEqual([]);
  });

  test('an already working built-in model can be upgraded in settings', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }), layout: defaultLayout('Eating'),
    });
    const local = { ...LOCAL_MODEL, engine_available: true, downloaded: true, choices: [
      { key: 'small', name: 'Small', supported: true, downloaded: true, size: '1 GB', summary: 'Small model.' },
      { key: 'large', name: 'Large', supported: true, downloaded: false, size: '4.7 GB', summary: 'Larger model.' },
    ] };
    await mockAi(page, [{ words: [] }], { status: readyStatus({ local }) });
    const downloads = [];
    await page.route('**/api/ai/download', (route) => {
      if (route.request().method() === 'POST') downloads.push(route.request().postDataJSON());
      return fulfillJson(route, { ok: true, download: { status: 'downloading', done: 0, total: 100 } });
    });
    await newItems(page, 'Snacks');
    await ready(page);
    await openSettings(page);
    await expect(page.locator('#ai-upgrade-model')).toBeVisible();
    await expect(page.locator('#ai-upgrade-download')).toBeHidden();
    await page.locator('#ai-upgrade-model').selectOption('large');
    await expect(page.locator('#ai-upgrade-note')).toContainText('Larger model.');
    await page.locator('#ai-upgrade-download').click();
    expect(downloads).toEqual([{ model_key: 'large' }]);
    await expect(page.locator('#ai-stage-downloading')).toBeVisible();
  });

  test('the reference article is named, and can be refused', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    const asked = await mockAi(page, [{
      words: ['Quicksilver'],
      grounding: {
        used: true,
        title: 'Mercury (element)',
        url: 'https://en.wikipedia.org/wiki/Mercury_(element)',
        alternatives: ['Mercury (planet)'],
      },
    }]);

    await newItems(page, 'Mercury');
    await ready(page);
    await openSettings(page);
    await page.locator('#ai-grounding').check();
    await page.locator('#ai-go').click();

    const source = page.locator('#ai-grounding-source');
    await expect(source).toBeVisible();
    await expect(page.locator('#ai-grounding-link')).toHaveText('Mercury (element)');
    await expect(page.locator('#ai-grounding-link'))
      .toHaveAttribute('href', 'https://en.wikipedia.org/wiki/Mercury_(element)');

    await page.locator('#ai-grounding-pick').selectOption('Mercury (planet)');
    await expect(page.locator('#ai-grounding-note'))
      .toContainText('Suggest again to use “Mercury (planet)”');
    // Refusing arms the next request rather than silently throwing away
    // suggestions the user may already have kept.
    await expect(page.locator('#ai-tray .chip')).toHaveCount(1);

    await page.locator('#ai-go').click();
    expect(asked[1].grounding_title).toBe('Mercury (planet)');
    expect(asked[1].grounding_exclude).toEqual(['Mercury (element)']);
  });

  test('refusing every article turns the lookup off rather than guessing', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    const asked = await mockAi(page, [{
      words: ['Quicksilver'],
      grounding: {
        used: true, title: 'Mercury (element)',
        url: 'https://en.wikipedia.org/wiki/Mercury_(element)', alternatives: [],
      },
    }]);

    await newItems(page, 'Mercury');
    await ready(page);
    await openSettings(page);
    await page.locator('#ai-grounding').check();
    await page.locator('#ai-go').click();
    await page.locator('#ai-grounding-pick').selectOption('none');

    await expect(page.locator('#ai-grounding')).not.toBeChecked();
    await page.locator('#ai-go').click();
    expect(asked[1].grounding).toBe(false);
  });

  test('nothing the user composed is offered to the reference lookup', async ({ page }) => {
    /* The browser cannot see what the server sends to Wikipedia, so what this
       pins is the half it owns: the request that carries style samples and
       rejections carries only the page title as the thing to look up. The
       server side is pinned in tests/test_ai.py. */
    await page.route('**/api/tdsnap/vocabulary', (route) => fulfillJson(route, {
      ok: true, available: true, labels: {}, samples: ['I want more'],
    }));
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    const asked = await mockAi(page, [{ words: ['Kale'] }]);

    await newItems(page, 'Snacks');
    await ready(page);
    await openSettings(page);
    await page.locator('#ai-grounding').check();
    await page.locator('#ai-go').click();
    await trayChip(page, 'Kale').getByRole('button', { name: 'Discard Kale' }).click();
    await page.locator('#ai-go').click();

    const request = asked[1];
    expect(request.category).toBe('Snacks');
    expect(request.grounding).toBe(true);
    expect(request.avoid).toEqual(['Kale']);
    expect(request.style).toContain('I want more');
    // The only article-shaped fields are article titles this app was told
    // about, never the user's own words.
    expect(request.grounding_title).toBeNull();
    expect(request.grounding_exclude).toEqual([]);
  });

  /* ---------- which model ---------- */

  test('a bigger model is offered only where the machine was measured to hold it', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    await mockAi(page, [{ words: ['Chips'] }], {
      status: readyStatus({
        ollama: { reachable: false, models: [] },
        ai: AI_SETUP,
        local: {
          ...LOCAL_MODEL,
          engine_available: true,
          model: { key: 'small', name: 'Small', size: '1 GB', license: 'Apache-2.0' },
          choices: [
            {
              key: 'small', name: 'Small', license: 'Apache-2.0', size: '1 GB',
              summary: 'Runs on a clinic laptop.', downloaded: false,
              supported: true, reason: '',
            },
            {
              key: 'large', name: 'Large', license: 'Apache-2.0', size: '4.7 GB',
              summary: 'Better on niche topics.', downloaded: false,
              supported: false,
              reason: 'This computer has about 8 GB of memory; Large needs about 16 GB.',
            },
          ],
        },
      }),
    });

    await newItems(page, 'Snacks');
    await openSuggestions(page);

    const row = page.locator('#ai-model-choice-row');
    await expect(row).toBeVisible();
    // Present but unpickable, with the measured reason said out loud rather
    // than the option quietly missing.
    await expect(page.locator('#ai-model-choice option[value="large"]')).toBeDisabled();
    await expect(page.locator('#ai-model-choice')).toHaveValue('small');
    await expect(page.locator('#ai-model-choice-note')).toContainText('needs about 16 GB');
  });

  test('a single built-in model shows no picker at all', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    await mockAi(page, [{ words: ['Chips'] }], {
      status: readyStatus({
        ollama: { reachable: false, models: [] },
        ai: AI_SETUP,
        local: {
          ...LOCAL_MODEL,
          engine_available: true,
          memory_bytes: 0,
          memory_measured: false,
          choices: [{
            key: 'small', name: 'Small', license: 'Apache-2.0', size: '1 GB',
            summary: 'Runs on a clinic laptop.', downloaded: false,
            supported: true, reason: '',
          }],
        },
      }),
    });

    await newItems(page, 'Snacks');
    await expect(page.locator('#ai-model-choice-row')).toBeHidden();
  });

  test('the panel and its tray have no serious or critical accessibility violations', async ({ page }) => {
    await mockTD(page, {
      status: defaultStatus({ pages: ['Eating'] }),
      layout: defaultLayout('Eating'),
    });
    await mockAi(page, [{
      words: ['Kale', 'Chips'],
      grounding: {
        used: true, title: 'Snack', url: 'https://en.wikipedia.org/wiki/Snack',
        alternatives: ['Snack food'],
      },
    }]);

    await newItems(page, 'Snacks');
    await ready(page);
    await openSettings(page);
    await page.locator('#ai-grounding').check();
    await page.locator('#ai-go').click();
    await expect(page.locator('#ai-tray .chip')).toHaveCount(2);
    expect(await blockingViolations(page)).toEqual([]);

    await page.locator('#ai-tray-keep-all').click();
    await page.locator('#chipbox .chip', { hasText: 'Kale' })
      .getByRole('button', { name: /^Edit Kale/ }).click();
    await expect(page.locator('#edit-ai-field')).toBeVisible();
    expect(await blockingViolations(page)).toEqual([]);
  });
});

/* First run: one question, remembered, and every answer lands in a working
   editor with every tool present. The answer shapes hints only. */
test.describe('welcome and how much help to show', () => {
  test('a first run asks one question, and the answer is remembered', async ({ page }) => {
    const store = await mockSettings(page, { firstRun: true });
    await mockTD(page);
    await page.goto(BASE_URL);
    await expect(page.locator('#step-welcome')).toBeVisible();
    await expect(page.locator('#welcome-heading')).toBeFocused();
    await expect(page.locator('.wizard-progress')).toBeHidden();
    await expect(page.locator('#step-load')).toBeHidden();
    await capture(page, 'welcome.png');
    expect(await blockingViolations(page)).toEqual([]);

    // One tab stop, arrow keys move the choice.
    const some = page.locator('#step-welcome [data-level="some"]');
    await some.focus();
    await some.press('ArrowUp');
    await expect(page.locator('#step-welcome [data-level="new"]')).toHaveAttribute('aria-checked', 'true');
    await page.locator('#welcome-start-btn').click();

    await expect(page.locator('#step-load')).toBeVisible();
    await expect(page.locator('#wizard-progress-label')).toHaveText('Connect');
    await expect(page.locator('#connection-help-details')).toHaveAttribute('open', '');
    await expect.poll(() => store.preferences.experience).toBe('new');

    // The next launch goes straight to connecting.
    await page.goto(BASE_URL);
    await expect(page.locator('#step-load')).toBeVisible();
    await expect(page.locator('#step-welcome')).toBeHidden();
  });

  test('Skip lands in the usual editor and is remembered too', async ({ page }) => {
    const store = await mockSettings(page, { firstRun: true });
    await mockTD(page);
    await page.goto(BASE_URL);
    await page.locator('#welcome-skip-btn').click();
    await expect(page.locator('#step-load')).toBeVisible();
    await expect.poll(() => store.preferences.experience).toBe('some');
    await page.locator('#live-connect-btn').click();
    await expect(page.locator('#wizard-items')).toBeVisible();
    await expect(page.locator('#workspace-tips')).toBeHidden();
  });

  test('a link that names an app is not interrupted', async ({ page }) => {
    await mockSettings(page, { firstRun: true });
    await mockTD(page);
    await page.goto(`${BASE_URL}/?provider=tdsnap`);
    await expect(page.locator('#step-load')).toBeVisible();
    await expect(page.locator('#step-welcome')).toBeHidden();
  });

  test('somebody new gets the tips once, and can bring them back', async ({ page }) => {
    const store = await mockSettings(page, { preferences: { experience: 'new' } });
    await mockTD(page);
    await connect(page);
    await expect(page.locator('#workspace-tips')).toBeVisible();
    await expect(page.locator('#preview-hint')).toBeVisible();
    await page.locator('#word-input').fill('apple, pear, more');
    await page.locator('#word-input').press('Enter');
    await capture(page, 'build-new-user.png');
    expect(await blockingViolations(page)).toEqual([]);
    await page.locator('#tips-dismiss').click();
    await expect(page.locator('#workspace-tips')).toBeHidden();
    await expect(page.locator('#word-input')).toBeFocused();
    await expect.poll(() => store.preferences.tips_seen).toBe(true);

    await page.locator('#help-menu > summary').click();
    await page.locator('#help-tour-btn').click();
    await expect(page.locator('#workspace-tips')).toBeVisible();
    await expect(page.locator('#tips-heading')).toBeFocused();

    await page.goto(BASE_URL);
    await page.locator('#live-connect-btn').click();
    await expect(page.locator('#wizard-items')).toBeVisible();
    await expect(page.locator('#workspace-tips')).toBeHidden();
  });

  test('somebody who builds page sets often gets fewer hints and every tool', async ({ page }) => {
    await mockSettings(page, { preferences: { experience: 'expert' } });
    await mockTD(page);
    await connect(page);
    await expect(page.locator('#ai-panel')).toHaveAttribute('open', '');
    await expect(page.locator('#preview-hint')).toHaveClass('sr-only');
    await expect(page.locator('#wizard-items .expert-only')).toBeVisible();
    await expect(page.locator('#workspace-tips')).toBeHidden();
    // Hints go; controls stay.
    for (const id of ['#style-topic', '#import-list-btn', '#templates-btn', '#create-page-btn',
      '#choose-page-btn', '#build-btn']) {
      await expect(page.locator(id)).toBeVisible();
    }
  });

  test('Help reopens the question and returns to the same place', async ({ page }) => {
    const store = await mockSettings(page);
    await mockTD(page);
    await connect(page);
    await page.locator('#word-input').fill('apple');
    await page.locator('#word-add-btn').click();

    await page.locator('#help-menu > summary').click();
    await page.locator('#help-level-btn').click();
    await expect(page.locator('#step-welcome')).toBeVisible();
    await expect(page.locator('#step-welcome [data-level="some"]')).toHaveAttribute('aria-checked', 'true');
    await page.locator('#step-welcome [data-level="expert"]').click();
    await page.locator('#welcome-start-btn').click();

    await expect(page.locator('#wizard-items')).toBeVisible();
    await expect(page.locator('#chipbox .chip')).toHaveCount(1);
    await expect(page.locator('#ai-panel')).toHaveAttribute('open', '');
    await expect.poll(() => store.preferences.experience).toBe('expert');
  });

  test('the saved answer is listed, and clearing it brings the welcome back', async ({ page }) => {
    await mockSettings(page, { preferences: { experience: 'new' } });
    await mockTD(page);
    await page.goto(BASE_URL);
    await page.locator('#settings-panel-btn').click();
    await expect(page.locator('#settings-panel-list')).toContainText('How much help you asked for');
    await expect(page.locator('#settings-panel-list')).toContainText('New to this');
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#settings-clear-btn').click();
    await expect(page.locator('#settings-panel-status')).toContainText('Cleared');
    await page.goto(BASE_URL);
    await expect(page.locator('#step-welcome')).toBeVisible();
  });

  test('the page is on the Build screen, and review goes back to it', async ({ page }) => {
    await mockTD(page);
    await connect(page);
    await page.locator('#word-input').fill('apple');
    await page.locator('#word-add-btn').click();
    await expect(page.locator('#preview .cell.used')).toHaveText(/apple/);
    await page.locator('#build-btn').click();
    await expect(page.locator('#wizard-progress-label')).toHaveText('Check');
    await page.locator('#review-back-btn').click();
    await expect(page.locator('#wizard-progress-label')).toHaveText('Build');
    await expect(page.locator('#preview .cell.used')).toHaveText(/apple/);
  });
});

/* ROADMAP Phase 9: Open Board Format. One board joins the word list on any
   connection; on an exported file a whole set becomes linked pages through the
   ordinary review. The single-board test goes through the real server's
   reader, so what the dialog shows is what tdsnap/obf.py actually made of the
   file. */
test.describe('Open Board files', () => {
  const SNACKS_BOARD = {
    format: 'open-board-0.1',
    id: 'snacks',
    name: 'Snacks',
    buttons: [
      { id: 1, label: 'more', vocalization: 'I want more' },
      { id: 2, label: 'drinks', load_board: { id: 'drinks', path: 'drinks.obf' } },
      { id: 3, label: 'all done', image_id: 'pic' },
      { id: 4, label: 'clear', action: ':clear' },
    ],
    grid: { rows: 2, columns: 2, order: [[1, 2], [3, 4]] },
    images: [{ id: 'pic', url: 'https://example.org/pic.png' }],
  };

  test('one board joins the word list in its own layout, and what it leaves out is named', async ({ page }) => {
    await mockTD(page);
    await page.route('**/api/tdsnap/export*', (route) => fulfillJson(route, {
      ok: true, boards: 12, buttons: 240, links: 11, root: 'Home',
      skipped: [{ board: 'Home', label: 'Back', reason: 'opens a page that is not one of this page set’s own pages' }],
      notes: ['Symbols are not included.'],
    }));
    await existingItems(page);
    await page.locator('#boards-btn').click();
    await expect(page.locator('#boards-dialog')).toBeVisible();
    await page.locator('#boards-file').setInputFiles({
      name: 'snacks.obf',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(SNACKS_BOARD)),
    });

    const summary = page.locator('#boards-summary');
    await expect(summary).toContainText('snacks.obf has one board, “Snacks”.');
    await expect(summary).toContainText('2 words from “Snacks” can go on Eating, in the same places as on the board.');
    await expect(summary).toContainText('drinks');
    await expect(summary).toContainText('“clear” on Snacks — performs an action (:clear)');
    await expect(summary).toContainText('Pictures on 1 button are not brought across.');
    // A whole set as linked pages needs an exported file; live TD Snap says so.
    await expect(page.locator('#boards-pages-btn')).toBeHidden();
    expect(await blockingViolations(page)).toEqual([]);

    await page.locator('#boards-export-check').click();
    await expect(page.locator('#boards-export-summary')).toContainText('12 pages, 240 buttons, and 11 links');
    await expect(page.locator('#boards-export-summary')).toContainText('“Back” on Home');
    await expect(page.locator('#boards-export-link')).toHaveAttribute('href', '/api/tdsnap/export.obz?page=Eating');

    await page.locator('#boards-words-btn').click();
    await expect(page.locator('#boards-dialog')).toBeHidden();
    await expect(page.locator('#chipbox .chip')).toHaveCount(2);
    // The board's own cells: "more" top left, "all done" at the start of row two.
    await expect(page.locator('#preview .cell').nth(0)).toContainText('more');
    await expect(page.locator('#preview .cell').nth(3)).toContainText('all done');

    await page.locator('#build-btn').click();
    await expect(page.locator('#review-items')).toContainText('Speaks: I want more');
    await expect(page.locator('#review-action')).toHaveText('Add 2 buttons to Eating');
  });

  test('an exported file takes a whole set as linked pages through the review', async ({ page }) => {
    let applied = null;
    const plan = {
      grid: { cols: 3, rows: 2 },
      root: 'core',
      parent: { id: 1, title: 'Home' },
      pages: [
        { board_id: 'core', title: 'Quick Core', name: 'Quick Core', renamed: false,
          rearranged: false, source_grid: { rows: 2, cols: 3 },
          cells: [{ slot: 0, label: 'want', message: null, border_color: null, link: null },
            { slot: 1, label: 'food', message: null, border_color: null, link: 'food' }] },
        { board_id: 'food', title: 'Food (2)', name: 'Food', renamed: true,
          rearranged: true, source_grid: { rows: 4, cols: 6 },
          cells: [{ slot: 0, label: 'apple', message: null, border_color: null, link: null }] },
      ],
      skipped: [{ board: 'Quick Core', label: 'clear', reason: 'performs an action (:clear) rather than speaking or opening a board' }],
      notes: ['Pictures on 3 buttons are not brought across.'],
      counts: { pages: 2, buttons: 3, links: 1 },
    };
    await page.route('**/api/pageset', (route) => fulfillJson(route, {
      ok: true, session_id: 'file-session', filename: 'sample.sps', schema_version: '4.13',
      grid: { cols: 3, rows: 2 }, pages: [{ id: 1, title: 'Home' }], baseline_problems: [],
    }));
    await page.route('**/api/pageset/file-session/pages', (route) =>
      fulfillJson(route, { ok: true, pages: [{ id: 1, title: 'Home' }] }));
    await page.route('**/api/pageset/file-session/page/*/layout', (route) => fulfillJson(route, {
      ok: true, page: 'Home', grid: { cols: 3, rows: 2 }, buttons: [],
      free_slots: [0, 1, 2, 3, 4, 5], content_readable: false, fingerprint: 'home-v1',
    }));
    await page.route('**/api/obf/read', (route) => fulfillJson(route, {
      ok: true, filename: 'core.obz',
      boardset: {
        format: 'open-board-0.1', root: 'core', skipped: plan.skipped, notes: plan.notes,
        boards: [
          { id: 'core', name: 'Quick Core', rows: 2, columns: 3, cells: [
            { row: 0, col: 0, label: 'want', message: null, border: null, link: null },
            { row: 0, col: 1, label: 'food', message: null, border: null, link: 'food' }] },
          { id: 'food', name: 'Food', rows: 4, columns: 6, cells: [
            { row: 0, col: 0, label: 'apple', message: null, border: null, link: null }] },
        ],
      },
    }));
    await page.route('**/api/pageset/file-session/boards', (route) =>
      fulfillJson(route, { ok: true, filename: 'core.obz', plan, fingerprint: 'plan-v1' }));
    await page.route('**/api/pageset/file-session/boards/apply', (route) => {
      applied = route.request().postDataJSON();
      return fulfillJson(route, {
        ok: true, pages: 2, buttons: 3, links: 1, edits: 1,
        root: { id: 7, title: 'Quick Core' }, parent: { id: 1, title: 'Home' },
        checks: { sqlite_integrity: 'pass', linkage_chains: 'pass', roundtrip_diff: 'pass',
          positions: 'pass', board_links: 'pass', navigation: 'pass' },
      });
    });

    await openEditor(page);
    await page.locator('#provider-file').click();
    await page.locator('#file-input').setInputFiles({
      name: 'sample.sps', mimeType: 'application/octet-stream', buffer: Buffer.from('x'),
    });
    await page.locator('#wizard-destination .wizard-next').click();
    await expect(page.locator('#wizard-items')).toBeVisible();

    await page.locator('#boards-btn').click();
    await expect(page.locator('#boards-export-lead')).toContainText('including the changes made here');
    await page.locator('#boards-file').setInputFiles({
      name: 'core.obz', mimeType: 'application/zip', buffer: Buffer.from('PK'),
    });
    await expect(page.locator('#boards-pick-row')).toBeVisible();
    await expect(page.locator('#boards-pages-btn')).toHaveText('Add all 2 boards as linked pages');
    await expect(page.locator('#boards-pages-note')).toContainText('The first board opens from Home.');
    await page.locator('#boards-pages-btn').click();

    await expect(page.locator('#step-result')).toBeVisible();
    await expect(page.locator('#review-action')).toHaveText('Create 2 linked pages from core.obz');
    await expect(page.locator('#review-target')).toHaveText('Quick Core, found from Home');
    await expect(page.locator('#review-count')).toHaveText('2 pages · 3 buttons · 1 link');
    await expect(page.locator('#review-items li')).toHaveCount(2);
    await expect(page.locator('#review-items')).toContainText('renamed from “Food”, which is already taken');
    await expect(page.locator('#review-undo-note')).toContainText('“clear” on Quick Core');
    await expect(page.locator('#review-undo-note')).toContainText('Pictures on 3 buttons');
    await expect(page.locator('#review-placement-section')).toBeHidden();
    await expect(page.locator('#queue-add-btn')).toBeHidden();
    expect(await blockingViolations(page)).toEqual([]);

    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#result-heading')).toHaveText('Done — save the edited copy to keep it');
    await expect(page.locator('#result-sub')).toHaveText(
      '2 pages with 3 buttons were added, linked the way the boards were, and “Home” now opens “Quick Core”.',
    );
    await expect(page.locator('#checks')).toContainText('Every imported link opens the page its board opened');
    expect(applied).toEqual({ fingerprint: 'plan-v1' });
  });
});

test.describe('private by default: what is kept, and what can leave', () => {
  const olderDraft = {
    provider: 'tdsnap',
    operation: 'existing',
    page_style: 'words',
    active_fn: '',
    target_page: 'Eating',
    title: '',
    items: [
      { label: 'Apple', message: null, fn: '', slot: 0, symbol: true, symbol_query: null },
      { label: 'Banana', message: null, fn: '', slot: 1, symbol: true, symbol_query: null },
    ],
    saved_at: 1700000000,
  };
  const closePanel = (page) => page.locator('#settings-panel button[value="close"]').click();
  // Reply to /api/ai/words with each of *replies* in turn (the last one repeats).
  async function mockAi(page, replies) {
    const asked = [];
    const queue = [...replies];
    await page.route('**/api/ai/status*', (route) => fulfillJson(route, readyStatus()));
    await page.route('**/api/ai/words', (route) => {
      asked.push(route.request().postDataJSON());
      const reply = queue.length > 1 ? queue.shift() : queue[0];
      return fulfillJson(route, {
        ok: true, engine: 'ollama', requested: 10, returned: reply.words.length,
        retried: false, note: '', ...reply,
      });
    });
    return asked;
  }

  test('nothing somebody builds is written to disk unless they asked for that', async ({ page }) => {
    await page.clock.install();
    const store = await mockSettings(page);
    await mockTD(page);
    await existingItems(page);
    await page.locator('#word-input').fill('private word, another one');
    await page.locator('#word-input').press('Enter');
    await expect(page.locator('#chipbox .chip')).toHaveCount(2);
    await runClock(page, AUTOSAVE_TICKS);

    expect(store.draft).toBeNull();
    expect(store.writes.every((body) => !body.draft)).toBe(true);
    expect(JSON.stringify(store.writes)).not.toContain('private word');
  });

  test('keeping an unfinished page is a choice: on saves it, off deletes it', async ({ page }) => {
    await page.clock.install();
    const store = await mockSettings(page);
    await mockTD(page);
    await existingItems(page);

    await page.locator('#settings-panel-btn').click();
    await expect(page.locator('#draft-autosave-toggle')).not.toBeChecked();
    await page.locator('#draft-autosave-toggle').check();
    await expect(page.locator('#settings-panel-status')).toContainText('will keep an unfinished page');
    expect(store.preferences.draft_autosave).toBe(true);
    await closePanel(page);

    await page.locator('#word-input').fill('apple');
    await page.locator('#word-input').press('Enter');
    await runClock(page, AUTOSAVE_TICKS);
    await expect.poll(() => store.draft?.items.length).toBe(1);

    await page.locator('#settings-panel-btn').click();
    await expect(page.locator('#draft-autosave-toggle')).toBeChecked();
    await expect(page.locator('#settings-panel-list')).toContainText('Unfinished page');
    await page.locator('#draft-autosave-toggle').uncheck();
    await expect(page.locator('#settings-panel-status')).toContainText('deleted');
    expect(store.preferences.draft_autosave).toBe(false);
    expect(store.draft).toBeNull();
    await closePanel(page);

    // Off means off: what is typed from here on is not kept.
    await page.locator('#word-input').fill('pear');
    await page.locator('#word-input').press('Enter');
    await runClock(page, AUTOSAVE_TICKS);
    expect(store.draft).toBeNull();
  });

  test('the choice is remembered for the next launch', async ({ page }) => {
    const store = await mockSettings(page, { preferences: { draft_autosave: true } });
    await mockTD(page);
    await existingItems(page);
    await page.locator('#word-input').fill('apple');
    await page.locator('#word-input').press('Enter');
    await expect.poll(() => store.draft?.items.length).toBe(1);

    await page.goto(BASE_URL);
    await page.locator('#settings-panel-btn').click();
    await expect(page.locator('#draft-autosave-toggle')).toBeChecked();
  });

  test('a draft an older version kept is offered once, then deleted unless drafts are on', async ({ page }) => {
    const store = await mockSettings(page, { draft: olderDraft });
    await mockTD(page);
    await openEditor(page);

    await expect(page.locator('#draft-banner')).toBeVisible();
    await expect(page.locator('#draft-banner')).toContainText('Keep an unfinished page');
    await page.locator('#draft-resume-btn').click();
    await expect.poll(() => store.draft).toBeNull();

    // Deleting what was kept does not cost the person the words they asked for.
    await page.locator('#live-connect-btn').click();
    await expect(page.locator('#chipbox .chip')).toHaveCount(2);
  });

  test('a draft is kept after it is answered when drafts are on', async ({ page }) => {
    await page.clock.install();
    const store = await mockSettings(page, {
      draft: olderDraft, preferences: { draft_autosave: true },
    });
    await mockTD(page);
    await openEditor(page);
    await page.locator('#draft-resume-btn').click();
    await runClock(page, AUTOSAVE_TICKS);
    expect(store.draft).not.toBeNull();
  });

  test('the Wikipedia lookup starts off every time and is never remembered', async ({ page }) => {
    await page.clock.install();
    const store = await mockSettings(page);
    await mockTD(page);
    await existingItems(page);
    await openSuggestions(page);
    await page.locator('#ai-options > summary').click();
    await expect(page.locator('#ai-grounding')).not.toBeChecked();
    await page.locator('#ai-grounding').check();
    await expect(page.locator('#ai-grounding')).toBeChecked();
    // Any debounced preference save would have fired inside this span.
    await runClock(page, AUTOSAVE_TICKS);
    expect(JSON.stringify(store.writes)).not.toContain('ai_grounding');

    // The next launch starts unticked, whatever was chosen before.
    await page.goto(BASE_URL);
    await expect(page.locator('#ai-grounding')).not.toBeChecked();
    expect(store.preferences.ai_grounding).toBeUndefined();
  });

  test('the saved-data panel says where things are kept and what can leave', async ({ page }) => {
    await mockSettings(page, { preferences: { provider: 'tdsnap' } });
    await mockTD(page);
    await openEditor(page);
    await page.locator('#settings-panel-btn').click();

    const dialog = page.locator('#settings-panel');
    await expect(dialog).toContainText('never sent to anyone');
    await expect(dialog).toContainText('huggingface.co');
    await expect(dialog).toContainText('en.wikipedia.org');
    await expect(dialog).toContainText('no analytics, no crash reports, and no update checks');
    await expect(dialog).toContainText('A working copy of an exported file');
    await expect(page.locator('#settings-folder-line')).toContainText('tdsnap-editor');
    await expect(page.locator('#working-copies-folder-line')).toContainText('Temp');
    await expect(page.locator('#draft-autosave-toggle')).not.toBeChecked();
    expect(await blockingViolations(page)).toEqual([]);
  });

  test('Clear all says exactly what it removed and what it left', async ({ page }) => {
    const store = await mockSettings(page, {
      preferences: { provider: 'grid3' },
      clearReply: { working_copies_removed: 2, working_copies_open: 1 },
    });
    await mockTD(page);
    await openEditor(page);
    await page.locator('#settings-panel-btn').click();
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#settings-clear-btn').click();

    const status = page.locator('#settings-panel-status');
    await expect(status).toContainText('Cleared your saved settings, templates, and any unfinished page');
    await expect(status).toContainText('Removed 2 leftover temporary copies of a page set');
    await expect(status).toContainText('open right now stays until you close it');
    await expect(status).toContainText('suggestion model is not personal data');
    await expect(page.locator('#settings-panel-list')).toContainText('Nothing saved yet');
    expect(store.preferences).toEqual({});
  });

  test('Clear all does not claim more than it did when nothing else was left', async ({ page }) => {
    await mockSettings(page, { preferences: { provider: 'grid3' } });
    await mockTD(page);
    await openEditor(page);
    await page.locator('#settings-panel-btn').click();
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#settings-clear-btn').click();
    const status = page.locator('#settings-panel-status');
    await expect(status).toContainText('Cleared');
    await expect(status).not.toContainText('leftover');
    await expect(status).not.toContainText('open right now');
    await expect(status).not.toContainText('Nothing is saved on this computer anymore');
  });

  test('the page never contacts anything but the app that served it', async ({ page }) => {
    const own = new URL(BASE_URL).origin;
    const outside = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return; // data: and blob:
      if (url.origin !== own) outside.push(request.url());
    });
    await mockSettings(page);
    await mockTD(page);
    await existingItems(page);
    await page.locator('#word-input').fill('apple, pear');
    await page.locator('#word-input').press('Enter');
    await openSuggestions(page);
    await page.locator('#settings-panel-btn').click();
    await closePanel(page);
    await page.locator('#build-btn').click();
    await expect(page.locator('#review-items li')).toHaveCount(2);
    expect(outside).toEqual([]);

    // And the browser itself would refuse if the page ever tried: the app's own
    // policy stops a request to anywhere else before it is made.
    const violated = await page.evaluate(() => new Promise((resolve) => {
      document.addEventListener(
        'securitypolicyviolation', (event) => resolve(event.violatedDirective), { once: true },
      );
      fetch('https://example.invalid/probe').catch(() => {});
    }));
    expect(violated).toBe('connect-src');
    expect(outside).toEqual([]);
  });

  test('the reference link only ever points at a Wikipedia article', async ({ page }) => {
    await mockSettings(page);
    await mockTD(page);
    const reply = (url) => ({
      words: ['Waffles'],
      grounding: { used: true, title: 'Breakfast', url, alternatives: [] },
    });
    // Whatever the server names, the page only follows a link to an English Wikipedia article.
    const asked = await mockAi(page, [
      reply('javascript:alert(document.domain)'),
      reply('https://evil.example/wiki/Breakfast'),
      reply('https://en.wikipedia.org.evil.example/wiki/Breakfast'),
      reply('https://en.wikipedia.org/wiki/Breakfast'),
    ]);
    await existingItems(page);
    await openSuggestions(page);
    await page.locator('#ai-options > summary').click();
    await page.locator('#ai-grounding').check();
    const link = page.locator('#ai-grounding-link');
    for (const expected of [null, null, null, 'https://en.wikipedia.org/wiki/Breakfast']) {
      await page.locator('#ai-go').click();
      await expect(page.locator('#ai-grounding-source')).toBeVisible();
      await expect.poll(async () => link.getAttribute('href')).toBe(expected);
      await page.locator('#ai-tray-clear').click();
    }
    expect(asked).toHaveLength(4);
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(link).toHaveAttribute('target', '_blank');
  });
});


/* A Grid 3 .gridset opened as a file.
 *
 * Its XML is the grid set's stored content, so unlike an exported TD Snap file
 * the speaking cells are editable, and the whole edit (adds, changes, moves,
 * removals) goes to one route with one fingerprint.
 */
test.describe('a Grid 3 grid-set file', () => {
  const SESSION = {
    ok: true,
    session_id: 'grid-session',
    filename: 'My Grids.gridset',
    format: 'gridset',
    schema_version: null,
    grid: { cols: 3, rows: 2 },
    pages: [{ id: 101, title: 'Food' }, { id: 202, title: 'Home' }],
    home_page_id: 202,
    baseline_problems: [],
  };
  const LAYOUT = {
    ok: true,
    page: 'Home',
    grid: { cols: 3, rows: 2 },
    buttons: [
      { slot: 0, label: 'hello', message: 'hello', existing: true, function: null,
        symbol: false, editable: true, locked_reason: null },
      { slot: 3, label: 'Food', message: null, existing: true, function: null,
        symbol: false, editable: false,
        locked_reason: 'This cell opens another grid, so AAC Editor leaves it alone.' },
    ],
    free_slots: [1, 2, 4, 5],
    content_readable: true,
    can_edit_existing: true,
    fingerprint: 'gridset-home-v1',
  };

  test('changes and adds cells through one reviewed edit', async ({ page }) => {
    let submitted = null;
    let path = null;
    await page.route('**/api/pageset', (route) => fulfillJson(route, SESSION));
    await page.route('**/api/pageset/grid-session/pages', (route) =>
      fulfillJson(route, { ok: true, pages: SESSION.pages }));
    await page.route('**/api/pageset/grid-session/page/*/layout', (route) =>
      fulfillJson(route, LAYOUT));
    await page.route('**/api/pageset/grid-session/page/202/edit', (route) => {
      path = new URL(route.request().url()).pathname;
      submitted = route.request().postDataJSON();
      return fulfillJson(route, {
        ok: true, page: 'Home', buttons: 1, changed: 1, moved: 0, removed: 0, edits: 1,
        grid: { cols: 3, rows: 2 }, warnings: [],
        checks: { target_grid: 'pass', content: 'pass', package_entries: 'pass' },
      });
    });
    await openEditor(page);
    await page.locator('#provider-file').click();
    await page.locator('#file-input').setInputFiles({
      name: 'My Grids.gridset',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('synthetic grid set'),
    });
    await expect(page.locator('#wizard-destination')).toBeVisible();
    await page.locator('#wizard-destination .wizard-next').click();

    await expect(page.locator('#preview-lock-note')).toBeHidden();
    const locked = page.locator('#preview .cell.existing').filter({ hasText: 'Food' });
    await expect(locked).toHaveAttribute('title', /opens another grid/);
    const hello = page.locator('#preview .cell.existing').filter({ hasText: 'hello' });
    await expect(hello).toHaveClass(/editable/);
    await hello.click();
    await page.locator('#edit-label').fill('hi');
    await page.locator('#edit-save').click();
    await page.locator('#word-input').fill('drink');
    await page.locator('#word-input').press('Enter');
    await page.locator('#build-btn').click();
    await expect(page.locator('#review-changes')).toContainText('hello');
    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#result-heading')).toHaveText('Done — save the edited copy to keep it');
    await expect(page.locator('#live-result-note')).toContainText('Grid 3');

    expect(path).toBe('/api/pageset/grid-session/page/202/edit');
    expect(submitted.fingerprint).toBe('gridset-home-v1');
    expect(submitted.changes).toEqual([{ slot: 0, label: 'hi' }]);
    expect(submitted.items.map((item) => item.label)).toEqual(['drink']);
    expect(submitted.removals).toEqual([]);
    expect(await blockingViolations(page)).toEqual([]);
  });
});

/* Shutdown safety and recovery (REL-007, REL-021, roadmap B3). */
test.describe('quitting and coming back', () => {
  test('quit is refused while an edit is running, and the app stays open', async ({ page }) => {
    await mockTD(page);
    await page.route('**/api/quit', (route) => fulfillJson(route, {
      ok: false, code: 'BUSY', outcome: 'refused',
      error: 'An edit to the AAC app is running. Wait for it to finish, then quit.',
    }, 409));
    await openEditor(page);
    const messages = [];
    page.on('dialog', (dialog) => {
      messages.push(dialog.message());
      return dialog.accept();
    });
    await page.locator('#quit-btn').click();
    await expect.poll(() => messages.length).toBe(2);
    expect(messages[1]).toContain('Wait for it to finish');
    await expect(page.locator('#quit-screen')).toBeHidden();
    await expect(page.locator('main')).toBeVisible();
  });

  test('quitting with unsaved file edits asks first, then keeps them', async ({ page }) => {
    const bodies = [];
    await mockTD(page);
    await page.route('**/api/quit', (route) => {
      const body = route.request().postDataJSON();
      bodies.push(body);
      return body.force
        ? fulfillJson(route, { ok: true, kept: 1 })
        : fulfillJson(route, {
          ok: false, code: 'UNSAVED', outcome: 'refused', unsaved: [{ filename: 'a.sps', edits: 1 }],
          error: 'There are edits to an exported file that have not been saved. '
            + 'They will be kept and offered the next time AAC Editor starts.',
        }, 409);
    });
    await openEditor(page);
    const messages = [];
    page.on('dialog', (dialog) => {
      messages.push(dialog.message());
      return dialog.accept();
    });
    await page.locator('#quit-btn').click();
    await expect(page.locator('#quit-screen')).toBeVisible();
    expect(messages[1]).toContain('offered the next time');
    expect(bodies).toEqual([{ force: false }, { force: true }]);
  });

  test('an unsaved copy from last time is offered, and can be discarded', async ({ page }) => {
    let closed = 0;
    await mockTD(page);
    await page.route('**/api/pageset/recoverable', (route) => fulfillJson(route, {
      ok: true,
      sessions: [{ session_id: 'old-session', filename: 'client.sps', edits: 2,
        modified: 1700000000 }],
    }));
    await page.route('**/api/pageset/old-session/close', (route) => {
      closed += 1;
      return fulfillJson(route, { ok: true });
    });
    await openEditor(page);
    await expect(page.locator('#recover-banner')).toBeVisible();
    await expect(page.locator('#recover-banner-text')).toContainText('client.sps');
    page.once('dialog', (dialog) => dialog.accept());
    // The list is read again for the next copy, and may still hold this one.
    const listed = page.waitForResponse('**/api/pageset/recoverable');
    await page.locator('#recover-discard-btn').click();
    await listed;
    await page.evaluate(() => new Promise((resolve) => { setTimeout(resolve, 50); }));
    await expect(page.locator('#recover-banner')).toBeHidden();
    await expect.poll(() => closed).toBe(1);
  });

  test('an unsaved copy waits while something else is open', async ({ page }) => {
    await mockTD(page);
    await page.route('**/api/pageset/recoverable', (route) => fulfillJson(route, {
      ok: true,
      sessions: [{ session_id: 'old-session', filename: 'client.sps', edits: 2,
        modified: 1700000000 }],
    }));
    await connect(page);
    const remembered = () => page.evaluate(() => JSON.stringify(window.sessionStorage));
    const before = await remembered();
    await page.locator('#recover-open-btn').click();
    await expect(page.locator('#recover-banner')).toBeVisible();
    await expect(page.locator('#recover-banner-text')).toContainText('client.sps');
    await expect(page.locator('#recover-banner-text')).toContainText('at the top');
    expect(await remembered()).toBe(before);
  });

  test('an unsaved copy from last time can be opened again', async ({ page }) => {
    await mockTD(page);
    await page.route('**/api/pageset/recoverable', (route) => fulfillJson(route, {
      ok: true,
      sessions: [{ session_id: 'old-session', filename: 'client.sps', edits: 2,
        modified: 1700000000 }],
    }));
    await page.route('**/api/pageset/old-session', (route) => fulfillJson(route, {
      ok: true, session_id: 'old-session', filename: 'client.sps', schema_version: '4.13',
      grid: { cols: 3, rows: 2 }, pages: [{ id: 1, title: 'Home' }], baseline_problems: [],
      edits: 2, unsaved: true,
    }));
    await page.route('**/api/pageset/old-session/pages', (route) =>
      fulfillJson(route, { ok: true, pages: [{ id: 1, title: 'Home' }] }));
    await openEditor(page);
    await page.locator('#recover-open-btn').click();
    await expect(page.locator('#file-badge')).toHaveText('client.sps · Change file');
    await expect(page.locator('#header-save-btn')).toBeVisible();
  });
});

test('an edit a previous run never finished is reported at start', async ({ page }) => {
  let acknowledged = 0;
  await mockTD(page);
  await page.route('**/api/interrupted', (route) => fulfillJson(route, {
    ok: true, edits: [{ op: 'aa11', app: 'tdsnap', kind: 'post:tdsnap.edit-plan', at: 1700000000 }],
  }));
  await page.route('**/api/interrupted/ack', (route) => {
    acknowledged += 1;
    return fulfillJson(route, { ok: true });
  });
  await openEditor(page);
  await expect(page.locator('#interrupted-banner')).toBeVisible();
  await expect(page.locator('#interrupted-text')).toContainText('TD Snap edit');
  await expect(page.locator('#interrupted-text')).toContainText('reference aa11');
  await page.locator('#interrupted-ack-btn').click();
  await expect(page.locator('#interrupted-banner')).toBeHidden();
  await expect.poll(() => acknowledged).toBe(1);
});

test('a restarted app is reported as a restart, not as TD Snap going away', async ({ page }) => {
  // REL-009: a restarted server has a new token; every protected call then
  // failed with 403 and the live poll called that "TD Snap not found".
  let token = 'token-one';
  await page.route('**/api/config', (route) => fulfillJson(route, {
    ok: true, token, native: false, elevated: false,
  }));
  await mockTD(page);
  await page.route('**/api/tdsnap/status', (route) => {
    if (route.request().headers()['x-tdsnap-token'] !== token) {
      return fulfillJson(route, { ok: false, code: 'TOKEN_STALE', error: 'stale' }, 403);
    }
    return fulfillJson(route, defaultStatus());
  });
  await connect(page);
  token = 'token-two';  // the app restarts
  await expect(page.locator('#restart-banner')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#live-lost')).toBeHidden();
});

test('a token that never loaded is fetched again and the request retried', async ({ page }) => {
  let configCalls = 0;
  await page.route('**/api/config', (route) => {
    configCalls += 1;
    return configCalls === 1
      ? route.abort()
      : fulfillJson(route, { ok: true, token: 'late-token', native: false, elevated: false });
  });
  await mockTD(page);
  await page.route('**/api/tdsnap/status', (route) => {
    if (route.request().headers()['x-tdsnap-token'] !== 'late-token') {
      return fulfillJson(route, { ok: false, code: 'TOKEN_STALE', error: 'stale' }, 403);
    }
    return fulfillJson(route, defaultStatus());
  });
  await connect(page);
  await expect(page.locator('#restart-banner')).toBeHidden();
  expect(configCalls).toBeGreaterThan(1);
});

test('a lost answer to an applied edit is checked, not guessed', async ({ page }) => {
  // H-14: the edit may have landed even though its response never arrived.
  let requestId = null;
  await mockTD(page);
  await page.route('**/api/tdsnap/edit-plan', (route) => {
    requestId = route.request().headers()['x-aac-request'];
    return route.abort('connectionreset');
  });
  await page.route('**/api/operation-result/*', (route) => fulfillJson(route, {
    ok: true, known: true, done: true, outcome: 'verified', op: 'beef', succeeded: true,
  }));
  await existingItems(page);
  await page.locator('#word-input').fill('apple');
  await page.locator('#word-add-btn').click();
  await page.locator('#build-btn').click();
  await page.locator('#confirm-update-btn').click();
  const error = page.locator('#review-error');
  await expect(error).toContainText('went through, but its answer was lost');
  await expect(error).toContainText('Do not apply it again');
  expect(requestId).toBeTruthy();
});

test('leaving the review is blocked while an edit is being applied', async ({ page }) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await mockTD(page);
  await page.route('**/api/tdsnap/edit-plan', async (route) => {
    await held;
    return fulfillJson(route, {
      ok: true, page: 'Eating', buttons: 1, warnings: [], outcome: 'verified',
      checks: { td_snap_edit: 'pass' },
    });
  });
  await existingItems(page);
  await page.locator('#word-input').fill('apple');
  await page.locator('#word-add-btn').click();
  await page.locator('#build-btn').click();
  await page.locator('#confirm-update-btn').click();
  await expect(page.locator('#review-back-btn')).toBeDisabled();
  await expect(page.locator('#file-badge')).toBeDisabled();
  release();
  await expect(page.locator('#result-heading')).toContainText('Done');
  await expect(page.locator('#file-badge')).toBeEnabled();
});

test('when local AI is not ready, a request to paste into an assistant is offered', async ({ page }) => {
  // Roadmap D7: the owner's own workaround, made a guided path. It must
  // make no network request of its own.
  await mockTD(page);
  await page.route('**/api/ai/status*', (route) => fulfillJson(route, readyStatus({
    ai: { ...AI_UNAVAILABLE },
  })));
  const outbound = [];
  page.on('request', (request) => {
    if (!request.url().startsWith('http://127.0.0.1') && !request.url().startsWith('http://localhost')) {
      outbound.push(request.url());
    }
  });
  await existingItems(page);
  await openSuggestions(page);
  await expect(page.locator('#ai-manual')).toBeVisible();
  await expect(page.locator('#ai-manual-prompt')).toContainText('"Eating"');
  await expect(page.locator('#ai-manual-prompt')).toContainText('Separate them with commas');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.locator('#ai-manual-copy').click();
  await expect(page.locator('#ai-manual-status')).toContainText(/Copied|Ctrl\+C/);
  await page.locator('#ai-manual-paste').click();
  await expect(page.locator('#word-input')).toBeFocused();
  expect(outbound).toEqual([]);
});

test('the assistant fallback is not shown once suggestions are ready', async ({ page }) => {
  await mockTD(page);
  await page.route('**/api/ai/status*', (route) => fulfillJson(route, readyStatus()));
  await existingItems(page);
  await openSuggestions(page);
  await expect(page.locator('#ai-manual')).toBeHidden();
});

test('an answer to an older suggestion request never replaces a newer one', async ({ page }) => {
  // Roadmap D4: the slower, older reply used to be shown over the newer one.
  let calls = 0;
  let releaseFirst;
  const firstHeld = new Promise((resolve) => { releaseFirst = resolve; });
  await mockTD(page);
  await page.route('**/api/ai/status*', (route) => fulfillJson(route, readyStatus()));
  await page.route('**/api/ai/words', async (route) => {
    calls += 1;
    const words = calls === 1 ? ['Stale'] : ['Fresh'];
    if (calls === 1) await firstHeld;
    return fulfillJson(route, {
      ok: true, engine: 'local', requested: 10, returned: 1, retried: false, note: '', words,
    });
  });
  await existingItems(page);
  await openSuggestions(page);
  await expect(page.locator('#ai-go')).toBeEnabled();
  await page.locator('#ai-go').click();
  await expect.poll(() => calls).toBe(1);
  await page.evaluate(() => document.getElementById('ai-go').removeAttribute('disabled'));
  await page.locator('#ai-go').click();
  await expect(page.locator('#ai-tray')).toContainText('Fresh');
  releaseFirst();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('#ai-tray')).not.toContainText('Stale');
});

test('the model download poll stops after repeated failures and says so', async ({ page }) => {
  await page.clock.install();
  let polls = 0;
  await mockTD(page);
  await page.route('**/api/ai/status*', (route) => fulfillJson(route, readyStatus({
    ai: AI_DOWNLOADING, local: { ...LOCAL_MODEL, download: { status: 'downloading' } },
  })));
  await page.route('**/api/ai/download', (route) => {
    polls += 1;
    return fulfillJson(route, { ok: false, error: 'boom' }, 500);
  });
  await existingItems(page);
  await runClock(page, 120_000);
  const settled = polls;
  await runClock(page, 60_000);
  expect(polls).toBe(settled);
  expect(polls).toBeLessThanOrEqual(10);
  await openSuggestions(page);
  await expect(page.locator('#ai-progress-text')).toContainText('stopped hearing');
});

/* Work somebody has planned but not applied lives only in this window. These
 * tests pin the ways it used to disappear without a word: a run that stopped,
 * a page that could not be read, a detour, an undo, an import.
 */
test.describe('planned work is never dropped silently', () => {
  const button = (slot, label) => ({
    slot, label, message: null, function: null, symbol: true, editable: true, locked_reason: null,
  });
  const CONTENT = {
    Eating: [button(0, 'aple'), button(1, 'pear')],
    Games: [button(0, 'chess')],
    Swimming: [],
  };
  const layoutOf = (name) => defaultLayout(name, {
    buttons: CONTENT[name] || [], free_slots: [2, 3, 4, 5], content_readable: true,
  });

  async function mockPages(page, options = {}) {
    await mockTD(page, {
      status: options.status || defaultStatus({ pages: ['Eating', 'Games', 'Swimming'] }),
      layout: options.layout || ((requested) => layoutOf(requested || 'Eating')),
    });
  }

  async function removePear(page) {
    await page.locator('#preview .cell.existing').filter({ hasText: 'pear' }).click();
    await page.locator('#edit-remove').click();
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(1);
  }

  async function addWord(page, word) {
    await page.locator('#word-input').fill(word);
    await page.locator('#word-input').press('Enter');
  }

  async function goTo(page, name) {
    await page.locator('#wizard-items .wizard-back').click();
    await page.locator('#parent-select').selectOption(name);
    await page.locator('#wizard-destination .wizard-next').click();
    await expect(page.locator('#wizard-items')).toBeVisible();
    await expect(page.locator('#current-page-label')).toHaveText(name);
  }

  const asksToLeave = (page) => page.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });

  async function queueWord(page, word) {
    await addWord(page, word);
    await page.locator('#build-btn').click();
    await page.locator('#queue-add-btn').click();
    await expect(page.locator('#wizard-items')).toBeVisible();
  }

  const batchReply = (results) => (route) => fulfillJson(route, {
    ok: true, applied: results.filter((item) => item.status === 'applied').length,
    undo_page: null, undo: null,
    results: results.map((item) => item.status === 'applied'
      ? { ...item, report: { page: item.page, buttons: 1, changed: 0, removed: 0, moved: 0,
        checks: { td_snap_edit: 'pass' }, warnings: [] } }
      : item),
  });

  test('pages a stopped run did not apply stay in the queue', async ({ page }) => {
    await mockPages(page);
    await page.route('**/api/tdsnap/batch', batchReply([
      { page: 'Eating', status: 'applied' },
      { page: 'Games', status: 'failed', outcome: 'rolled_back', error: 'TD Snap did not verify it.' },
      { page: 'Swimming', status: 'skipped' },
    ]));
    await existingItems(page);
    await queueWord(page, 'apple');
    await goTo(page, 'Games');
    await removeChessAndQueue(page);
    await goTo(page, 'Swimming');
    await queueWord(page, 'splash');
    await page.locator('#queue-review-btn').click();
    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#success-state')).toBeVisible();
    await expect(page.locator('#result-sub')).toContainText('still in the queue');
    expect(await asksToLeave(page)).toBe(true);

    await page.locator('#another-btn').click();
    await expect(page.locator('#wizard-items')).toBeVisible();
    await expect(page.locator('#queue-list li')).toHaveCount(2);
    await expect(page.locator('#queue-list li').nth(0)).toContainText('Games');
    await expect(page.locator('#queue-list li').nth(0)).toContainText('TD Snap did not verify it.');
    await expect(page.locator('#queue-list li').nth(1)).toContainText('Swimming');

    // The page may have moved on since it was reviewed, so its work can be
    // taken back out and reviewed again: the words and the removal alike.
    await page.locator('#queue-list button[aria-label="Change what is queued for Games"]').click();
    await expect(page.locator('#current-page-label')).toHaveText('Games');
    await expect(page.locator('#queue-list li')).toHaveCount(1);
    await expect(page.locator('#chipbox .chip')).toHaveCount(1);
    await expect(page.locator('#chipbox .chip-body')).toContainText('checkers');
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(1);
  });

  async function removeChessAndQueue(page) {
    await page.locator('#preview .cell.existing').filter({ hasText: 'chess' }).click();
    await page.locator('#edit-remove').click();
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(1);
    await queueWord(page, 'checkers');
  }

  test('taking a page out of the queue does not replace work already open', async ({ page }) => {
    await mockPages(page);
    await existingItems(page);
    await queueWord(page, 'apple');
    await goTo(page, 'Games');
    await addWord(page, 'go');
    await page.locator('#queue-list button[aria-label="Change what is queued for Eating"]').click();
    await expect(page.locator('#chip-note')).toContainText('Finish or remove');
    await expect(page.locator('#queue-list li')).toHaveCount(1);
    await expect(page.locator('#chipbox .chip-body')).toContainText('go');
  });

  test('taking a page out of the queue does not replace newer changes kept for it', async ({ page }) => {
    await mockPages(page);
    await existingItems(page);
    await goTo(page, 'Games');
    await removeChessAndQueue(page);
    await page.locator('#preview .cell.existing').filter({ hasText: 'chess' }).click();
    await page.locator('#edit-label').fill('chess set');
    await page.locator('#edit-label').press('Enter');
    await expect(page.locator('#preview')).toContainText('chess set');
    await goTo(page, 'Eating');
    await page.locator('#queue-list button[aria-label="Change what is queued for Games"]').click();
    await expect(page.locator('#chip-note')).toContainText('newer changes');
    await expect(page.locator('#queue-list li')).toHaveCount(1);
    await expect(page.locator('#current-page-label')).toHaveText('Eating');
    await goTo(page, 'Games');
    await expect(page.locator('#preview')).toContainText('chess set');
  });

  test('going back from undoing an applied edit starts fresh, and guards what comes next', async ({ page }) => {
    await mockPages(page);
    await page.route('**/api/tdsnap/edit-plan', (route) => fulfillJson(route, {
      ok: true, page: 'Eating', buttons: 1, changed: 0, removed: 0, moved: 0, warnings: [],
      checks: { td_snap_edit: 'pass' },
      undo: { page: 'Eating', grid: { cols: 3, rows: 2 }, warnings: [],
        restores: { adds: [], changes: [], removals: [{ label: 'melon', message: null }], moves: [] } },
    }));
    await existingItems(page);
    await addWord(page, 'melon');
    await page.locator('#build-btn').click();
    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#success-state')).toBeVisible();
    await page.locator('#undo-edit-btn').click();
    await page.locator('#review-back-btn').click();
    await expect(page.locator('#wizard-items')).toBeVisible();
    await expect(page.locator('#chipbox .chip')).toHaveCount(0);
    await removePear(page);
    expect(await asksToLeave(page)).toBe(true);
    await goTo(page, 'Games');
    await expect(page.locator('#chip-note')).toContainText('is kept');
  });

  test('a lost answer to a queued run never says nothing was changed', async ({ page }) => {
    await mockPages(page);
    await page.route('**/api/tdsnap/batch', (route) => route.abort('connectionreset'));
    // One page went in and the next was refused: the run as a whole says refused.
    await page.route('**/api/operation-result/*', (route) => fulfillJson(route, {
      ok: true, known: true, done: true, outcome: 'refused', op: 'beef', succeeded: true,
    }));
    await existingItems(page);
    await queueWord(page, 'apple');
    await goTo(page, 'Games');
    await queueWord(page, 'go');
    await page.locator('#queue-review-btn').click();
    await page.locator('#confirm-update-btn').click();
    const error = page.locator('#review-error');
    await expect(error).toContainText('some of the queued pages may have been changed');
    await expect(error).not.toContainText('Nothing was changed');
    await expect(error).not.toContainText('safe to try again');
  });

  test('buttons that were not in the batch are still there after it', async ({ page }) => {
    await mockPages(page);
    await page.route('**/api/tdsnap/batch', batchReply([{ page: 'Eating', status: 'applied' }]));
    await existingItems(page);
    await queueWord(page, 'apple');
    await goTo(page, 'Games');
    await addWord(page, 'go');
    await page.locator('#queue-review-btn').click();
    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#success-state')).toBeVisible();
    expect(await asksToLeave(page)).toBe(true);

    await page.locator('#another-btn').click();
    await expect(page.locator('#current-page-label')).toHaveText('Games');
    await expect(page.locator('#chipbox .chip-body')).toContainText('go');
  });

  test('undoing the last change keeps what was planned since', async ({ page }) => {
    await mockPages(page);
    const undo = {
      page: 'Eating', grid: { cols: 3, rows: 2 }, warnings: [],
      restores: { adds: [], changes: [], removals: [{ label: 'kiwi', message: null }], moves: [] },
    };
    await page.route('**/api/tdsnap/last-edit', (route) => fulfillJson(route, { ok: true, undo }));
    await page.route('**/api/tdsnap/undo', (route) => fulfillJson(route, {
      ok: true, page: 'Eating', buttons: 0, changed: 0, removed: 1, moved: 0, undone: true,
      undo: null, warnings: [], checks: { undone: 'pass' },
    }));
    await existingItems(page);
    await addWord(page, 'melon');
    await removePear(page);
    await page.locator('#undo-last-btn').click();
    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#success-state')).toBeVisible();
    expect(await asksToLeave(page)).toBe(true);

    await page.locator('#another-btn').click();
    await expect(page.locator('#wizard-items')).toBeVisible();
    await expect(page.locator('#chipbox .chip-body')).toContainText('melon');
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(1);
  });

  test('changes planned on one page wait there while another is open', async ({ page }) => {
    await mockPages(page);
    await existingItems(page);
    await removePear(page);
    await goTo(page, 'Games');
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(0);
    await expect(page.locator('#chip-note')).toContainText('1 planned change to “Eating” is kept');
    expect(await asksToLeave(page)).toBe(true);

    await goTo(page, 'Eating');
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(1);
  });

  test('a page that could not be read for a moment keeps its planned changes', async ({ page }) => {
    let broken = false;
    await mockPages(page, {
      layout: (requested, route) => {
        if (!broken) return layoutOf(requested || 'Eating');
        void fulfillJson(route, { ok: false, error: 'TD Snap changed pages.' }, 400);
        return null;
      },
    });
    await existingItems(page);
    await removePear(page);
    broken = true;
    await page.locator('#wizard-items .wizard-back').click();
    await page.locator('#parent-select').selectOption('Games');
    await expect(page.locator('#parent-capacity')).toContainText('could not be loaded');
    expect(await asksToLeave(page)).toBe(true);
    broken = false;
    await page.locator('#parent-select').selectOption('Eating');
    await page.locator('#wizard-destination .wizard-next').click();
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(1);
  });

  test('looking at Create a new page and going back keeps planned changes', async ({ page }) => {
    await mockPages(page);
    await existingItems(page);
    await removePear(page);
    await page.locator('#create-page-btn').click();
    await expect(page.locator('#wizard-title')).toBeVisible();
    expect(await asksToLeave(page)).toBe(true);
    await page.locator('#wizard-title .wizard-back').click();
    await expect(page.locator('#wizard-items')).toBeVisible();
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(1);
  });

  test('TD Snap opening another page keeps the changes planned on this one', async ({ page }) => {
    let visible = 'Eating';
    await mockPages(page, {
      status: () => defaultStatus({ page: visible, pages: ['Eating', 'Games', 'Swimming'] }),
      layout: (requested) => layoutOf(requested || visible),
    });
    await existingItems(page);
    await removePear(page);
    await addWord(page, 'melon');
    visible = 'Games';
    await expect(page.locator('#current-page-label')).toHaveText('Games', { timeout: 10_000 });
    await expect(page.locator('#chip-note')).toContainText('1 planned change to “Eating” is kept');
    await expect(page.locator('#chip-note')).toContainText('TD Snap is now showing “Games”');
    visible = 'Eating';
    await expect(page.locator('#current-page-label')).toHaveText('Eating', { timeout: 10_000 });
    await expect(page.locator('#preview .cell.marked-removed')).toHaveCount(1);
  });

  const DRAFT = {
    provider: 'tdsnap', operation: 'existing', page_style: 'words', active_fn: '',
    target_page: 'Games', title: '', saved_at: 1700000000,
    items: [{ label: 'go', message: null, fn: '', slot: 3, symbol: true, symbol_query: null }],
  };

  async function resume(page, draft) {
    await mockSettings(page, { draft });
    await mockPages(page);
    await openEditor(page);
    await page.locator('#draft-resume-btn').click();
    await page.locator('#live-connect-btn').click();
  }

  test('a resumed draft goes back to the page it was for', async ({ page }) => {
    await resume(page, DRAFT);
    await expect(page.locator('#current-page-label')).toHaveText('Games');
    await expect(page.locator('#chipbox .chip-body')).toContainText('go');
    await page.locator('#build-btn').click();
    await expect(page.locator('#review-target')).toHaveText('Games');
  });

  test('a resumed new page keeps its name and is still a new page', async ({ page }) => {
    await resume(page, { ...DRAFT, operation: 'new', target_page: '', title: 'Board games' });
    await expect(page.locator('#wizard-title')).toBeVisible();
    await expect(page.locator('#title-input')).toHaveValue('Board games');
    await page.locator('#wizard-title .wizard-next').click();
    await page.locator('#wizard-destination .wizard-next').click();
    await expect(page.locator('#chipbox .chip-body')).toContainText('go');
    await page.locator('#build-btn').click();
    await expect(page.locator('#review-action')).toHaveText('Create Board games with 1 button');
  });

  test('a resumed draft whose page is not here says where its buttons went', async ({ page }) => {
    await resume(page, { ...DRAFT, target_page: 'Dinosaurs' });
    await expect(page.locator('#wizard-items')).toBeVisible();
    await expect(page.locator('#chipbox .chip-body')).toContainText('go');
    await expect(page.locator('#chip-note')).toContainText('“Dinosaurs”');
    await expect(page.locator('#chip-note')).toContainText('“Eating”');
  });

  test('Clear all asks first, and names the unsaved copy it would delete', async ({ page }) => {
    const store = await mockSettings(page, { preferences: { provider: 'tdsnap' } });
    await mockPages(page);
    await page.route('**/api/pageset/recoverable', (route) => fulfillJson(route, {
      ok: true, sessions: [
        { session_id: 'old', filename: 'client.sps', edits: 2, modified: 1700000000 }],
    }));
    await openEditor(page);
    await page.locator('#settings-panel-btn').click();
    const messages = [];
    page.once('dialog', (dialog) => { messages.push(dialog.message()); return dialog.dismiss(); });
    await page.locator('#settings-clear-btn').click();
    await expect.poll(() => messages.length).toBe(1);
    expect(messages[0]).toContain('client.sps');
    expect(store.preferences.provider).toBe('tdsnap');

    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#settings-clear-btn').click();
    await expect(page.locator('#settings-panel-status')).toContainText('Cleared');
    expect(store.preferences).toEqual({});
    // The banner no longer offers a copy that is gone.
    await expect(page.locator('#recover-banner')).toBeHidden();
  });

  test('deleting a template asks first', async ({ page }) => {
    const store = await mockSettings(page, { templates: [
      { name: 'Zoo', page_style: 'words', saved_at: 2, items: [{ label: 'Lion', message: null, fn: '', slot: null, symbol: true, symbol_query: null }] },
    ] });
    await mockPages(page);
    await existingItems(page);
    await page.locator('#templates-btn').click();
    const messages = [];
    page.once('dialog', (dialog) => { messages.push(dialog.message()); return dialog.dismiss(); });
    await page.locator('#template-list button[aria-label="Delete template Zoo"]').click();
    await expect.poll(() => messages.length).toBe(1);
    expect(messages[0]).toContain('Zoo');
    expect(store.templates).toHaveLength(1);
  });

  test('discarding one unsaved copy offers the next', async ({ page }) => {
    const sessions = ['a.sps', 'b.sps'].map((filename, index) => (
      { session_id: `old-${index}`, filename, edits: 1, modified: 1700000000 - index }));
    await mockPages(page);
    await page.route('**/api/pageset/recoverable', (route) => fulfillJson(route, { ok: true, sessions }));
    await page.route('**/api/pageset/old-*/close', (route) => {
      sessions.shift();
      return fulfillJson(route, { ok: true });
    });
    await openEditor(page);
    await expect(page.locator('#recover-banner-text')).toContainText('a.sps');
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#recover-discard-btn').click();
    await expect(page.locator('#recover-banner-text')).toContainText('b.sps');
    await expect(page.locator('#recover-banner')).toBeVisible();
  });

  test('the window asks before closing on planned work', async ({ page }) => {
    await mockPages(page);
    await existingItems(page);
    expect(await page.evaluate(() => window.aacMayClose())).toBe(true);
    await addWord(page, 'melon');
    const messages = [];
    page.once('dialog', (dialog) => { messages.push(dialog.message()); return dialog.dismiss(); });
    expect(await page.evaluate(() => window.aacMayClose())).toBe(false);
    expect(messages[0]).toContain('will be lost');
    page.once('dialog', (dialog) => dialog.accept());
    expect(await page.evaluate(() => window.aacMayClose())).toBe(true);
  });
});

test.describe('planned work in an exported file', () => {
  const pages = [{ id: 1, title: 'Home' }, { id: 2, title: 'Eating' }];

  async function openFile(page, { unsaved = () => true } = {}) {
    await page.route('**/api/pageset', (route) => fulfillJson(route, {
      ok: true, session_id: 'file-session', filename: 'sample.sps', schema_version: '4.13',
      grid: { cols: 3, rows: 2 }, pages, baseline_problems: [],
    }));
    await page.route('**/api/pageset/file-session', (route) => fulfillJson(route, {
      ok: true, session_id: 'file-session', filename: 'sample.sps', pages, edits: 1,
      unsaved: unsaved(),
    }));
    await page.route('**/api/pageset/file-session/pages', (route) =>
      fulfillJson(route, { ok: true, pages }));
    await page.route('**/api/pageset/file-session/page/*/layout', (route) => fulfillJson(route, {
      ok: true, page: route.request().url().includes('/page/1/') ? 'Home' : 'Eating',
      grid: { cols: 3, rows: 2 }, buttons: [], free_slots: [0, 1, 2, 3, 4, 5],
      content_readable: false, fingerprint: 'v1',
    }));
    await page.route('**/api/pageset/file-session/page/*/buttons', (route) => fulfillJson(route, {
      ok: true, buttons: 1, edits: 1, checks: { sqlite_integrity: 'pass' },
    }));
    await openEditor(page);
    await page.locator('#provider-file').click();
    await page.locator('#file-input').setInputFiles({
      name: 'sample.sps', mimeType: 'application/octet-stream', buffer: Buffer.from('x'),
    });
    await expect(page.locator('#wizard-destination')).toBeVisible();
  }

  async function addWord(page, word) {
    await page.locator('#word-input').fill(word);
    await page.locator('#word-input').press('Enter');
  }

  test('importing whole boards keeps the buttons planned beside them', async ({ page }) => {
    const cells = [{ row: 0, col: 0, label: 'want', message: null, border: null, link: null }];
    await page.route('**/api/obf/read', (route) => fulfillJson(route, {
      ok: true, filename: 'core.obz', boardset: {
        format: 'open-board-0.1', root: 'core', skipped: [], notes: [],
        boards: ['core', 'food'].map((id) => ({ id, name: id, rows: 1, columns: 1, cells })),
      },
    }));
    await openFile(page);
    await page.route('**/api/pageset/file-session/boards', (route) => fulfillJson(route, {
      ok: true, filename: 'core.obz', fingerprint: 'plan-v1', plan: {
        grid: { cols: 3, rows: 2 }, root: 'core', parent: { id: 1, title: 'Home' }, skipped: [],
        notes: [], counts: { pages: 1, buttons: 1, links: 0 },
        pages: [{ board_id: 'core', title: 'core', name: 'core', renamed: false, rearranged: false,
          source_grid: { rows: 1, cols: 1 },
          cells: [{ slot: 0, label: 'want', message: null, border_color: null, link: null }] }],
      },
    }));
    await page.route('**/api/pageset/file-session/boards/apply', (route) => fulfillJson(route, {
      ok: true, pages: 1, buttons: 1, links: 0, edits: 1, checks: { sqlite_integrity: 'pass' },
      root: { id: 7, title: 'core' }, parent: { id: 1, title: 'Home' },
    }));
    await page.locator('#wizard-destination .wizard-next').click();
    await addWord(page, 'melon');
    await page.locator('#boards-btn').click();
    await page.locator('#boards-file').setInputFiles({
      name: 'core.obz', mimeType: 'application/zip', buffer: Buffer.from('PK'),
    });
    await page.locator('#boards-pages-btn').click();
    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#success-state')).toBeVisible();
    await page.locator('#another-btn').click();
    await expect(page.locator('#wizard-items')).toBeVisible();
    await expect(page.locator('#chipbox .chip-body')).toContainText('melon');
  });

  test('a resumed draft opens the page it was for', async ({ page }) => {
    await mockSettings(page, { draft: {
      provider: 'file', operation: 'existing', page_style: 'words', active_fn: '',
      target_page: 'Eating', title: '', saved_at: 1700000000,
      items: [{ label: 'melon', message: null, fn: '', slot: 3, symbol: true, symbol_query: null }],
    } });
    await page.goto(BASE_URL);
    await page.locator('#draft-resume-btn').click();
    await openFileAfterResume(page);
    await expect(page.locator('#parent-select')).toHaveValue('2');
    await page.locator('#wizard-destination .wizard-next').click();
    await expect(page.locator('#current-page-label')).toHaveText('Eating');
    await expect(page.locator('#chipbox .chip-body')).toContainText('melon');
  });

  async function openFileAfterResume(page) {
    await page.route('**/api/pageset', (route) => fulfillJson(route, {
      ok: true, session_id: 'file-session', filename: 'sample.sps', schema_version: '4.13',
      grid: { cols: 3, rows: 2 }, pages, baseline_problems: [],
    }));
    await page.route('**/api/pageset/file-session/page/*/layout', (route) => fulfillJson(route, {
      ok: true, page: route.request().url().includes('/page/1/') ? 'Home' : 'Eating',
      grid: { cols: 3, rows: 2 }, buttons: [], free_slots: [0, 1, 2, 3, 4, 5],
      content_readable: false, fingerprint: 'v1',
    }));
    await page.locator('#provider-file').click();
    await page.locator('#file-input').setInputFiles({
      name: 'sample.sps', mimeType: 'application/octet-stream', buffer: Buffer.from('x'),
    });
    await expect(page.locator('#wizard-destination')).toBeVisible();
  }

  test('a download counts as saved only once AAC Editor has sent it', async ({ page }) => {
    let unsaved = true;
    await openFile(page, { unsaved: () => unsaved });
    await page.route('**/api/pageset/file-session/download', (route) => route.fulfill({
      status: 200, contentType: 'application/octet-stream', body: 'x',
      headers: { 'Content-Disposition': 'attachment; filename="sample.edited.sps"' },
    }));
    await page.locator('#wizard-destination .wizard-next').click();
    await addWord(page, 'melon');
    await page.locator('#build-btn').click();
    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#success-state')).toBeVisible();
    const save = page.locator('#header-save-btn');
    await save.click();
    const checked = page.waitForResponse('**/api/pageset/file-session');
    await checked;
    await expect(save).toHaveText('Save edited copy');
    unsaved = false;
    await expect(save).toHaveText('Save again');
  });
});

/* The first screen used to stay completely blank until the app's own files and
 * two requests had all arrived, and for good if any one of them never did. */
test.describe('starting up', () => {
  test('says it is starting straight away, then gets out of the way', async ({ page }) => {
    let answer;
    const held = new Promise((resolve) => { answer = resolve; });
    await page.route('**/api/config', async (route) => { await held; await route.continue(); });
    await page.goto(BASE_URL);
    await expect(page.locator('#starting-heading')).toBeVisible();
    await expect(page.locator('#starting-help')).toBeHidden();
    answer();
    await expect(page.locator('#step-load')).toBeVisible();
    await expect(page.locator('#step-starting')).toBeHidden();
  });

  test('a file that never loads leaves a way to try again, not a blank window', async ({ page }) => {
    let broken = true;
    await page.route('**/static/templates.js', (route) => broken ? route.abort() : route.continue());
    await page.goto(BASE_URL);
    await expect(page.locator('#starting-help')).toBeVisible({ timeout: 15_000 });
    broken = false;
    await page.locator('#starting-retry').click();
    await expect(page.locator('#step-load')).toBeVisible();
  });

  test('an app that is not answering is named, with Try again', async ({ page }) => {
    let broken = true;
    await page.route('**/api/config', (route) => broken ? route.abort() : route.continue());
    await page.goto(BASE_URL);
    await expect(page.locator('#starting-heading')).toHaveText('AAC Editor could not start');
    await expect(page.locator('#starting-help')).toContainText('not answering');
    await expect(page.locator('#step-load')).toBeHidden();
    expect((await new AxeBuilder({ page }).include('#step-starting').analyze()).violations).toEqual([]);
    broken = false;
    await page.locator('#starting-retry').click();
    await expect(page.locator('#step-load')).toBeVisible();
  });

  test('settings that cannot be read are explained instead of looking like a first run', async ({ page }) => {
    await page.route('**/api/settings', (route) => fulfillJson(route, {
      ok: false, error: 'AAC Editor could not read its saved settings just now.',
    }, 400));
    await page.goto(BASE_URL);
    await expect(page.locator('#starting-help')).toContainText('could not read its saved settings');
    await expect(page.locator('#step-welcome')).toBeHidden();
    await page.locator('#starting-continue').click();
    await expect(page.locator('#step-load')).toBeVisible();
    await expect(page.locator('#step-welcome')).toBeHidden();
  });
});

test.describe('small things that left people stuck', () => {
  const nativeFile = async (page, api) => {
    await page.addInitScript((methods) => {
      window.pywebview = { api: Object.fromEntries(Object.entries(methods)
        .map(([name, value]) => [name, async () => value])) };
    }, api);
    await page.route('**/api/config', (route) => fulfillJson(route, {
      ok: true, token: 'test-token', native: true, elevated: false }));
    await page.route('**/api/pageset/s1/page/*/layout', (route) => fulfillJson(route, {
      ok: true, page: 'Home', grid: { cols: 3, rows: 2 }, buttons: [],
      free_slots: [0, 1, 2, 3, 4, 5], content_readable: false, fingerprint: 'v1' }));
    await page.route('**/api/pageset/s1/pages', (route) => fulfillJson(route, {
      ok: true, pages: [{ id: 1, title: 'Home' }] }));
    await page.route('**/api/pageset/s1/page/*/buttons', (route) => fulfillJson(route, {
      ok: true, buttons: 1, edits: 1, checks: { sqlite_integrity: 'pass' } }));
  };
  const OPENED = { ok: true, session_id: 's1', filename: 'home.sps', schema_version: '4.13',
    grid: { cols: 3, rows: 2 }, pages: [{ id: 1, title: 'Home' }], baseline_problems: [] };

  async function editThenLeaveTheResult(page) {
    await openEditor(page);
    await page.locator('#provider-file').click();
    await page.locator('#live-connect-btn').click();
    await page.locator('#wizard-destination .wizard-next').click();
    await page.locator('#word-input').fill('melon');
    await page.locator('#word-input').press('Enter');
    await page.locator('#build-btn').click();
    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#success-state')).toBeVisible();
    await page.locator('#another-btn').click();
    await expect(page.locator('#wizard-items')).toBeVisible();
  }

  test('saving from the header says where the file went, on any screen', async ({ page }) => {
    await nativeFile(page, { open_pageset: OPENED,
      save_pageset: { ok: true, path: 'C:\\Users\\Test\\home.edited.sps' } });
    await editThenLeaveTheResult(page);
    await page.locator('#header-save-btn').click();
    await expect(page.locator('#save-result')).toBeVisible();
    await expect(page.locator('#save-result')).toContainText('home.edited.sps');
  });

  test('a save that fails is just as visible', async ({ page }) => {
    await nativeFile(page, { open_pageset: OPENED,
      save_pageset: { ok: false, error: 'The folder is read-only.' } });
    await editThenLeaveTheResult(page);
    await page.locator('#header-save-btn').click();
    await expect(page.locator('#save-result')).toBeVisible();
    await expect(page.locator('#save-result')).toContainText('could not be saved. The folder is read-only.');
  });

  test('a file that is not a page set is called that, not a connection problem', async ({ page }) => {
    await page.route('**/api/pageset', (route) => fulfillJson(route, {
      ok: false, error: '“notes.txt” is not a TD Snap page set.' }, 400));
    await openEditor(page);
    await page.locator('#provider-file').click();
    await expect(page.locator('#provider-file strong')).toHaveText('Exported file');
    await page.locator('#file-input').setInputFiles({
      name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    const box = page.locator('#connection-error');
    await expect(box).toContainText('That file could not be opened.');
    await expect(box).toContainText('is not a TD Snap page set');
    await expect(box).not.toContainText('reach');
    await expect(page.locator('#connection-help-btn')).toBeHidden();
    await expect(page.locator('#connection-retry')).toHaveText('Choose a file');
  });

  test('an arrow-key move that cannot happen says why', async ({ page }) => {
    await mockTD(page, { layout: defaultLayout('Eating', {
      buttons: [{ slot: 1, label: 'pear', message: null, function: null, symbol: true,
        editable: false, locked_reason: 'It opens another page.' }],
      free_slots: [0, 2, 3, 4, 5], content_readable: true }) });
    await existingItems(page);
    await page.locator('#word-input').fill('melon');
    await page.locator('#word-input').press('Enter');
    const melon = page.locator('#preview .cell').filter({ hasText: 'melon' });
    await melon.focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#chip-note')).toContainText('“pear” is in that space');
    await expect(melon).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(page.locator('#chip-note')).toContainText('edge of the page');
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('#chip-note')).toBeEmpty();
  });

  test('another app cannot be picked while one is being connected', async ({ page }) => {
    let answer;
    const held = new Promise((resolve) => { answer = resolve; });
    await mockTD(page);
    await page.route('**/api/tdsnap/status', async (route) => {
      await held;
      await fulfillJson(route, defaultStatus());
    });
    await openEditor(page);
    await page.locator('#live-connect-btn').click();
    await expect(page.locator('#provider-grid3')).toBeDisabled();
    answer();
    await expect(page.locator('#wizard-items')).toBeVisible();
  });

  test('a page being applied cannot also be queued', async ({ page }) => {
    let answer;
    const held = new Promise((resolve) => { answer = resolve; });
    await mockTD(page);
    await page.route('**/api/tdsnap/buttons', async (route) => {
      await held;
      await fulfillJson(route, { ok: false, error: 'TD Snap changed.', outcome: 'refused' }, 400);
    });
    await existingItems(page);
    await page.locator('#word-input').fill('melon');
    await page.locator('#word-input').press('Enter');
    await page.locator('#build-btn').click();
    await page.locator('#confirm-update-btn').click();
    await expect(page.locator('#queue-add-btn')).toBeDisabled();
    answer();
    await expect(page.locator('#review-error')).toBeVisible();
    await expect(page.locator('#queue-add-btn')).toBeEnabled();
  });

  test('what Undo and Open Board files do is said accurately', async ({ page }) => {
    await mockSettings(page, { firstRun: true });
    await mockTD(page);
    await page.goto(BASE_URL);
    await expect(page.locator('#step-welcome')).toContainText('You can undo your last change to a live page.');
    await page.locator('#welcome-skip-btn').click();
    await page.locator('#live-connect-btn').click();
    await expect(page.locator('#boards-hint')).toContainText('.obf');
  });
});
