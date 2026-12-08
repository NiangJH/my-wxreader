/*
 * Page-turn regression for the injected page adapter.
 *
 * The test evaluates the same three source files that lib.rs concatenates into
 * the WebView initialization script (inject_core.js + inject_canvas.js +
 * inject_tail.js), so `window.__WXREADER_PAGE__` is the production function, not
 * a copy.  Only the DOM is simulated (jsdom); no network and no official page.
 *
 * These fixtures prove selector matching, click target, direction exclusion and
 * disabled/hidden handling.  They do not prove that the real page's DOM still
 * matches these signatures: that remains a manual, logged-in check.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const SOURCE_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'src-tauri',
  'src'
);
const ADAPTER = ['inject_core.js', 'inject_canvas.js', 'inject_tail.js']
  .map((name) => readFileSync(path.join(SOURCE_DIR, name), 'utf8'))
  .join('\n');

// The current official signature (observed read-only on the live reader page):
// the previous-page button only carries the shared class, the next-page button
// additionally carries `renderTarget_pager_button_right`.
const CURRENT_PREV =
  '<button type="button" class="renderTarget_pager_button">上一页</button>';
const CURRENT_NEXT =
  '<button type="button" class="renderTarget_pager_button renderTarget_pager_button_right">下一页</button>';

// jsdom has no layout engine, so offsetParent/offsetWidth are always null/0,
// while the adapter uses `offsetParent !== null` as its visibility test.  Each
// fixture therefore states the layout fact the adapter reads instead of relying
// on jsdom to compute layout: visible -> non-null offsetParent, hidden -> null.
// A fixed-position element itself has offsetParent === null in Chromium, while a
// button inside a fixed ancestor reports that ancestor as its offsetParent.
function setLayout(el, visible) {
  Object.defineProperty(el, 'offsetParent', {
    configurable: true,
    get: () => (visible ? el.ownerDocument.body : null),
  });
  return el;
}

function watchClicks(el) {
  const state = { count: 0 };
  el.addEventListener('click', () => {
    state.count += 1;
  });
  return state;
}

function boot(bodyHtml) {
  const dom = new JSDOM(`<!doctype html><html><body>${bodyHtml}</body></html>`, {
    url: 'https://weread.qq.com/web/reader/fixture',
    runScripts: 'outside-only',
  });
  const { window } = dom;
  window.eval(ADAPTER);
  const keyEvents = [];
  window.document.addEventListener('keydown', (event) => keyEvents.push(event.key));
  return {
    document: window.document,
    turn(direction) {
      return window.__WXREADER_PAGE__(direction);
    },
    keyEvents,
    close() {
      window.close();
    },
  };
}

test('R1-03/R3-01 current signature: previous button (shared class, no _left) turns backwards', (t) => {
  const page = boot(`<main>${CURRENT_PREV}${CURRENT_NEXT}</main>`);
  t.after(() => page.close());
  const prev = page.document.querySelector('button');
  const next = page.document.querySelectorAll('button')[1];
  setLayout(prev, true);
  setLayout(next, true);
  const prevClicks = watchClicks(prev);
  const nextClicks = watchClicks(next);

  assert.equal(page.turn(-1), true, 'a matched button reports true');
  assert.equal(prevClicks.count, 1, 'previous button clicked exactly once');
  assert.equal(nextClicks.count, 0, 'next button never clicked');
  // R7-05: a hit clicks the button only; it must not also dispatch ArrowLeft.
  assert.deepEqual(page.keyEvents, [], 'no extra key event after a hit');
});

test('R2-03 current signature: next button first in DOM still turns backwards', (t) => {
  const page = boot(`<main>${CURRENT_NEXT}${CURRENT_PREV}</main>`);
  t.after(() => page.close());
  const buttons = page.document.querySelectorAll('button');
  const next = buttons[0];
  const prev = buttons[1];
  setLayout(prev, true);
  setLayout(next, true);
  const prevClicks = watchClicks(prev);
  const nextClicks = watchClicks(next);

  assert.equal(page.turn(-1), true);
  assert.equal(prevClicks.count, 1);
  assert.equal(nextClicks.count, 0, 'DOM order does not make the next button the previous one');
  assert.deepEqual(page.keyEvents, []);
});

test('R3-06 forward paging is unchanged: next button clicked, previous untouched', (t) => {
  const page = boot(`<main>${CURRENT_NEXT}${CURRENT_PREV}</main>`);
  t.after(() => page.close());
  const buttons = page.document.querySelectorAll('button');
  const next = buttons[0];
  const prev = buttons[1];
  setLayout(prev, true);
  setLayout(next, true);
  const prevClicks = watchClicks(prev);
  const nextClicks = watchClicks(next);

  assert.equal(page.turn(1), true);
  assert.equal(nextClicks.count, 1);
  assert.equal(prevClicks.count, 0);
  assert.deepEqual(page.keyEvents, []);
});

test('R3-01 direction is taken from the argument, not guessed', (t) => {
  const page = boot(`<main>${CURRENT_PREV}${CURRENT_NEXT}</main>`);
  t.after(() => page.close());
  const prev = page.document.querySelector('button');
  const next = page.document.querySelectorAll('button')[1];
  setLayout(prev, true);
  setLayout(next, true);
  const prevClicks = watchClicks(prev);
  const nextClicks = watchClicks(next);

  assert.equal(page.turn(-1), true);
  assert.equal(page.turn(1), true);
  assert.equal(prevClicks.count, 1);
  assert.equal(nextClicks.count, 1);
});

test('R2-07 only the next-page button exists: previous falls back, never clicks next', (t) => {
  const page = boot(`<main>${CURRENT_NEXT}</main>`);
  t.after(() => page.close());
  const next = page.document.querySelector('button');
  setLayout(next, true);
  const nextClicks = watchClicks(next);

  assert.equal(page.turn(-1), false, 'no previous button means the key fallback runs');
  assert.equal(nextClicks.count, 0, 'the next-page button is excluded from the previous match');
  assert.deepEqual(page.keyEvents, ['ArrowLeft']);
});

test('R4-03 disabled previous button is not clicked and falls back to the key event', (t) => {
  const page = boot(
    `<main><button type="button" class="renderTarget_pager_button" disabled>上一页</button>${CURRENT_NEXT}</main>`
  );
  t.after(() => page.close());
  const prev = page.document.querySelector('button');
  const next = page.document.querySelectorAll('button')[1];
  setLayout(prev, true); // laid out, but disabled
  setLayout(next, true);
  const prevClicks = watchClicks(prev);
  const nextClicks = watchClicks(next);

  assert.equal(page.turn(-1), false);
  assert.equal(prevClicks.count, 0, 'a disabled button must not be clicked');
  assert.equal(nextClicks.count, 0);
  assert.deepEqual(page.keyEvents, ['ArrowLeft']);
});

test('R4-04 hidden previous button (offsetParent null) is not clicked', (t) => {
  const page = boot(`<main>${CURRENT_PREV}${CURRENT_NEXT}</main>`);
  t.after(() => page.close());
  const prev = page.document.querySelector('button');
  const next = page.document.querySelectorAll('button')[1];
  setLayout(prev, false);
  setLayout(next, true);
  const prevClicks = watchClicks(prev);
  const nextClicks = watchClicks(next);

  assert.equal(page.turn(-1), false);
  assert.equal(prevClicks.count, 0);
  assert.equal(nextClicks.count, 0, 'a hidden previous button must not make the next button eligible');
  assert.deepEqual(page.keyEvents, ['ArrowLeft']);
});

test('R3-03 unknown pager signature: no button is clicked, including next', (t) => {
  const page = boot(
    `<main><button type="button" class="renderTarget_pager_button_unknown">上一页</button>${CURRENT_NEXT}</main>`
  );
  t.after(() => page.close());
  const unknown = page.document.querySelector('button');
  const next = page.document.querySelectorAll('button')[1];
  setLayout(unknown, true);
  setLayout(next, true);
  const unknownClicks = watchClicks(unknown);
  const nextClicks = watchClicks(next);

  assert.equal(page.turn(-1), false);
  assert.equal(unknownClicks.count, 0);
  assert.equal(nextClicks.count, 0, 'an unrecognized signature must not fall through to the next button');
  assert.deepEqual(page.keyEvents, ['ArrowLeft']);
});

test('R3-02 historical previous-page selectors still match', async (t) => {
  const legacy = [
    'renderTarget_pager_button_left',
    'readerFooter_button_prev',
    'readerNavButton prev',
    'reader_pager_prev',
  ];
  for (const signature of legacy) {
    await t.test(signature, () => {
      const classes = signature.split(' ');
      const page = boot(
        `<main><button type="button" class="${classes.join(' ')}">上一页</button>${CURRENT_NEXT}</main>`
      );
      try {
        const prev = page.document.querySelector('button');
        const next = page.document.querySelectorAll('button')[1];
        setLayout(prev, true);
        setLayout(next, true);
        const prevClicks = watchClicks(prev);
        const nextClicks = watchClicks(next);

        assert.equal(page.turn(-1), true, `${signature} is matched by the legacy selector`);
        assert.equal(prevClicks.count, 1);
        assert.equal(nextClicks.count, 0);
        assert.deepEqual(page.keyEvents, []);
      } finally {
        page.close();
      }
    });
  }
});

test('R3-05 a fixed-position button itself (offsetParent null) is not clicked', (t) => {
  const page = boot(`<main>${CURRENT_PREV}${CURRENT_NEXT}</main>`);
  t.after(() => page.close());
  const prev = page.document.querySelector('button');
  const next = page.document.querySelectorAll('button')[1];
  // The button itself is position:fixed -> Chromium reports offsetParent null.
  setLayout(prev, false);
  setLayout(next, true);
  const prevClicks = watchClicks(prev);
  const nextClicks = watchClicks(next);

  assert.equal(page.turn(-1), false);
  assert.equal(prevClicks.count, 0);
  assert.equal(nextClicks.count, 0);
});

test('R3-05 a button inside a fixed ancestor (offsetParent non-null) is clicked', (t) => {
  const page = boot(
    `<main><div class="renderTarget_pager" style="position:fixed">${CURRENT_PREV}</div>${CURRENT_NEXT}</main>`
  );
  t.after(() => page.close());
  const prev = page.document.querySelector('button');
  const next = page.document.querySelectorAll('button')[1];
  // A button inside a fixed container reports that container as offsetParent.
  setLayout(prev, true);
  setLayout(next, true);
  const prevClicks = watchClicks(prev);
  const nextClicks = watchClicks(next);

  assert.equal(page.turn(-1), true);
  assert.equal(prevClicks.count, 1);
  assert.equal(nextClicks.count, 0);
});

test('R3-01 a non-button element with the shared class is not clicked', (t) => {
  const page = boot(
    `<main><div class="renderTarget_pager_button">上一页容器</div>${CURRENT_NEXT}</main>`
  );
  t.after(() => page.close());
  const container = page.document.querySelector('div');
  const next = page.document.querySelectorAll('button')[0];
  setLayout(container, true);
  setLayout(next, true);
  const containerClicks = watchClicks(container);
  const nextClicks = watchClicks(next);

  assert.equal(page.turn(-1), false, 'only button-like pager controls are eligible');
  assert.equal(containerClicks.count, 0);
  assert.equal(nextClicks.count, 0);
  assert.deepEqual(page.keyEvents, ['ArrowLeft']);
});

test('R3-01 a role="button" control is still eligible', (t) => {
  const page = boot(
    `<main><span role="button" class="renderTarget_pager_button">上一页</span>${CURRENT_NEXT}</main>`
  );
  t.after(() => page.close());
  const prev = page.document.querySelector('span');
  const next = page.document.querySelector('button');
  setLayout(prev, true);
  setLayout(next, true);
  const prevClicks = watchClicks(prev);
  const nextClicks = watchClicks(next);

  assert.equal(page.turn(-1), true);
  assert.equal(prevClicks.count, 1);
  assert.equal(nextClicks.count, 0);
});

test('R1-01 no pager control at all: key fallback runs and nothing is thrown', (t) => {
  const page = boot('<main><p>无翻页控件</p></main>');
  t.after(() => page.close());

  assert.equal(page.turn(-1), false);
  assert.equal(page.turn(1), false);
  assert.deepEqual(page.keyEvents, ['ArrowLeft', 'ArrowRight']);
});
