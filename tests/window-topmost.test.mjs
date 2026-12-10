/*
 * "窗口始终置顶" settings control.
 *
 * Covers the settings-page half of the approved cases:
 *   - B-01/B-02: a missing field renders as enabled, an explicit false as
 *     disabled (the backend normalizes the stored value, this only proves the
 *     form does not invert it).
 *   - B-06/B-07 (UI half): toggling the checkbox saves window.alwaysOnTop
 *     immediately, without touching window.fixed.
 *   - B-15 (UI half): a second toggle while the first save is in flight is not
 *     dropped; the final value is submitted last and the UI keeps it.
 *
 * These tests use the production settings page with jsdom.  They prove the
 * mapping and the save queue, not the native topmost bit of a real window.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SETTINGS_HTML = readFileSync(path.join(ROOT, 'ui', 'settings.html'), 'utf8')
  .replace('<script src="settings.js"></script>', '');
const SETTINGS_JS = readFileSync(path.join(ROOT, 'ui', 'settings.js'), 'utf8');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function settingsWith(windowOverrides = {}) {
  return {
    version: 2,
    window: {
      x: 10,
      y: 20,
      width: 480,
      height: 800,
      fixed: false,
      alwaysOnTop: true,
      ...windowOverrides,
    },
    shortcuts: { boss: 'Alt+V', nextPage: 'Alt+C', prevPage: 'Alt+Z' },
    reading: {
      fontFamily: 'Microsoft YaHei',
      fontSize: 20,
      textColor: '#2B2B2B',
      backgroundColor: '#F7F1E3',
      backgroundOpacity: 0.92,
      lineHeight: 1.7,
      letterSpacing: 0,
      contentWidth: 720,
      padding: 24,
      hideToolbar: true,
    },
    ui: { lastWarning: null },
  };
}

function boot(settings, options = {}) {
  const dom = new JSDOM(SETTINGS_HTML, {
    url: 'http://localhost/settings.html',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const saved = [];
  const saveDelay = options.saveDelayMs || 0;
  dom.window.__TAURI_INTERNALS__ = {
    invoke: async (cmd, args) => {
      switch (cmd) {
        case 'get_settings':
          return {
            settings,
            configPath: 'C:\\test\\config.json',
            dataDir: 'C:\\test',
            productVersion: '2.0.8',
            warnings: [],
            fontsFallback: 'Microsoft YaHei',
          };
        case 'installed_fonts':
          return ['Microsoft YaHei'];
        case 'save_settings': {
          saved.push(JSON.parse(JSON.stringify(args.settings)));
          if (saveDelay) await sleep(saveDelay);
          return {
            ok: true,
            errors: [],
            settings: args.settings,
            configPath: 'C:\\test\\config.json',
          };
        }
        default:
          return null;
      }
    },
  };
  dom.window.eval(SETTINGS_JS);
  return { dom, saved };
}

function toggle(dom, checked) {
  const box = dom.window.document.getElementById('windowAlwaysOnTop');
  box.checked = checked;
  box.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
}

test('missing alwaysOnTop renders as enabled, explicit false stays disabled', async () => {
  const enabled = boot(settingsWith({ alwaysOnTop: undefined }));
  await sleep(30);
  assert.equal(
    enabled.dom.window.document.getElementById('windowAlwaysOnTop').checked,
    true
  );
  enabled.dom.window.close();

  const disabled = boot(settingsWith({ alwaysOnTop: false }));
  await sleep(30);
  assert.equal(
    disabled.dom.window.document.getElementById('windowAlwaysOnTop').checked,
    false
  );
  disabled.dom.window.close();
});

test('unchecking saves alwaysOnTop false immediately and keeps fixed untouched', async () => {
  const { dom, saved } = boot(settingsWith({ alwaysOnTop: true, fixed: false }));
  await sleep(30);
  toggle(dom, false);
  await sleep(120);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].window.alwaysOnTop, false);
  assert.equal(saved[0].window.fixed, false);
  const doc = dom.window.document;
  assert.equal(doc.getElementById('windowAlwaysOnTop').checked, false);
  dom.window.close();
});

test('re-checking saves alwaysOnTop true again', async () => {
  const { dom, saved } = boot(settingsWith({ alwaysOnTop: false }));
  await sleep(30);
  toggle(dom, true);
  await sleep(120);
  assert.equal(saved.at(-1).window.alwaysOnTop, true);
  assert.equal(dom.window.document.getElementById('windowAlwaysOnTop').checked, true);
  dom.window.close();
});

test('a toggle during an in-flight save is submitted last, not dropped', async () => {
  const { dom, saved } = boot(settingsWith({ alwaysOnTop: true }), { saveDelayMs: 150 });
  await sleep(30);
  toggle(dom, false); // starts the first (slow) save
  await sleep(40);
  toggle(dom, true); // arrives while the first save is still running
  await sleep(500);
  assert.ok(saved.length >= 2, `expected a queued second save, got ${saved.length}`);
  assert.equal(saved[0].window.alwaysOnTop, false);
  assert.equal(saved.at(-1).window.alwaysOnTop, true);
  const doc = dom.window.document;
  assert.equal(doc.getElementById('windowAlwaysOnTop').checked, true);
  assert.equal(doc.getElementById('save-state').textContent, '已保存');
  dom.window.close();
});
