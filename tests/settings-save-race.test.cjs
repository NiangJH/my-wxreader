// Regression for the settings save race: a response for an in-flight save must
// never overwrite edits made while it was pending, and the follow-up save must
// send the newest snapshot.  Loads the real ui/settings.js in a small DOM/IPC
// stub so the test exercises the shipped code instead of a copy.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'ui', 'settings.js'), 'utf8');
const clone = (value) => JSON.parse(JSON.stringify(value));

function createHarness() {
  const elements = new Map();
  const timers = new Map();
  const requests = [];
  const pending = [];
  let timerId = 0;
  const server = {
    settings: {
      reading: {
        fontFamily: 'Microsoft YaHei',
        fontSize: 20,
        textColor: '#222222',
        backgroundColor: '#f7f1e3',
        backgroundOpacity: 0.92,
        lineHeight: 1.7,
        letterSpacing: 0,
        contentWidth: 600,
        padding: 24,
        hideToolbar: true,
      },
      window: { width: 480, height: 800, fixed: false },
      shortcuts: { boss: 'Alt+V', nextPage: 'Alt+C', prevPage: 'Alt+Z' },
    },
    productVersion: '2.0.7',
    configPath: 'C:/tmp/config.json',
    warnings: [],
  };

  function el(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        value: '',
        textContent: '',
        hidden: false,
        innerHTML: '',
        disabled: false,
        checked: false,
        handlers: {},
        classList: { toggle() {}, add() {}, remove() {} },
        addEventListener(name, fn) {
          this.handlers[name] = fn;
        },
        appendChild() {},
      });
    }
    return elements.get(id);
  }

  const invoke = async (command, args) => {
    if (command === 'get_settings') return clone(server);
    if (command === 'installed_fonts') return [];
    if (command === 'save_settings') {
      const snapshot = clone(args.settings);
      const index = requests.length;
      requests.push(snapshot.reading.backgroundOpacity);
      return new Promise((resolve) => {
        pending.push({
          index,
          resolve,
          snapshot,
        });
      });
    }
    if (command === 'close_settings' || command === 'quit_from_settings') return null;
    throw new Error('unexpected command: ' + command);
  };

  const context = {
    window: {
      __TAURI__: { core: { invoke } },
      confirm: () => true,
    },
    document: {
      getElementById: el,
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener() {},
      createElement: () => ({ value: '', textContent: '', appendChild() {} }),
    },
    setTimeout(fn) {
      const id = ++timerId;
      timers.set(id, fn);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    console,
  };
  vm.runInNewContext(source, context);

  const flush = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };

  return {
    server,
    requests,
    pending,
    flush,
    async ready() {
      await flush();
    },
    change(percent) {
      const slider = el('backgroundOpacity');
      slider.value = String(percent);
      slider.handlers.input();
    },
    runTimer() {
      const entry = timers.entries().next();
      assert.equal(entry.done, false, 'expected a pending save debounce timer');
      const [id, fn] = entry.value;
      timers.delete(id);
      fn();
    },
    timerCount() {
      return timers.size;
    },
    reply(index, outcome) {
      assert.ok(pending[index], `no pending save at index ${index}`);
      pending[index].resolve(
        outcome === undefined ? { ok: true, settings: clone(pending[index].snapshot) } : outcome,
      );
    },
    slider: () => el('backgroundOpacity').value,
    label: () => el('backgroundOpacityValue').textContent,
    status: () => el('save-state').textContent,
    errors: () => el('errors').innerHTML,
  };
}

async function start() {
  const harness = createHarness();
  await harness.ready();
  return harness;
}

test('queued save after an in-flight response keeps the newest slider value', async () => {
  const h = await start();
  h.change(50);
  h.runTimer();
  h.change(100);
  h.runTimer(); // second debounce fires while the first save is busy

  assert.deepEqual(h.requests, [0.5]);
  h.reply(0);
  await h.flush();

  assert.deepEqual(h.requests, [0.5, 0], 'follow-up save must send 0, not the stale 0.5');
  h.reply(1);
  await h.flush();

  assert.equal(h.slider(), '100');
  assert.equal(h.label(), '100%');
  assert.equal(h.status(), '已保存');
});

test('response arriving before the second debounce cannot overwrite the new edit', async () => {
  const h = await start();
  h.change(50);
  h.runTimer();
  h.change(100); // schedules a debounce that has not fired yet

  h.reply(0); // server response for 50% arrives first
  await h.flush();
  assert.deepEqual(h.requests, [0.5]);
  assert.equal(h.status(), '应用中…', 'stale success must not report 已保存');

  h.runTimer(); // second debounce now sends the newest snapshot
  assert.deepEqual(h.requests, [0.5, 0]);
  h.reply(1);
  await h.flush();

  assert.equal(h.slider(), '100');
  assert.equal(h.status(), '已保存');
});

test('stale save failure does not revert a newer edit', async () => {
  const h = await start();
  h.change(50);
  h.runTimer();
  h.change(100);
  h.runTimer();

  h.reply(0, {
    ok: false,
    errors: ['旧值被拒绝'],
    settings: { ...clone(h.server.settings), reading: { ...clone(h.server.settings.reading), backgroundOpacity: 0.92 } },
  });
  await h.flush();

  assert.deepEqual(h.requests, [0.5, 0], 'newer edit must be retried, not replaced by server state');
  h.reply(1);
  await h.flush();

  assert.equal(h.slider(), '100');
  assert.equal(h.status(), '已保存');
});

test('current save failure reports the error, reverts to server state and retries on the next edit', async () => {
  const h = await start();
  h.change(50);
  h.runTimer();
  h.reply(0, {
    ok: false,
    errors: ['校验失败'],
    settings: clone(h.server.settings),
  });
  await h.flush();

  assert.deepEqual(h.requests, [0.5]);
  assert.equal(h.status(), '未保存');
  assert.match(h.errors(), /校验失败/);
  assert.equal(String(h.slider()), '8', 'UI reverts to the persisted 0.92 alpha -> 8% transparency');

  h.change(30);
  h.runTimer();
  assert.deepEqual(h.requests, [0.5, 0.7]);
  h.reply(1);
  await h.flush();

  assert.equal(String(h.slider()), '30');
  assert.equal(h.status(), '已保存');
});
