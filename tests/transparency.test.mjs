/*
 * Background-transparency semantics.
 *
 * Two layers are covered:
 *   1. ui/settings.js maps the "背景透明度" control (0-100, higher = more
 *      transparent) to the stored opacity field (1 = opaque) and back.
 *   2. inject_core.js turns that stored opacity into the background layer's
 *      alpha, so 100% transparency must produce rgba(..., 0).
 *
 * These tests use the production files and jsdom; they prove the mapping and
 * the generated CSS, not that a real WebView2 window is composited correctly.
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
const ADAPTER = ['inject_core.js', 'inject_canvas.js', 'inject_tail.js']
  .map((name) => readFileSync(path.join(ROOT, 'src-tauri', 'src', name), 'utf8'))
  .join('\n');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function defaultSettings(overrides = {}) {
  return {
    version: 2,
    window: { x: 10, y: 20, width: 480, height: 800, fixed: false, alwaysOnTop: true },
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
      ...(overrides.reading || {}),
    },
    ui: { lastWarning: null },
  };
}

function bootSettings(settings) {
  const dom = new JSDOM(SETTINGS_HTML, {
    url: 'http://localhost/settings.html',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const saved = [];
  dom.window.__TAURI_INTERNALS__ = {
    invoke: async (cmd, args) => {
      switch (cmd) {
        case 'get_settings':
          return {
            settings,
            configPath: 'C:\\test\\config.json',
            dataDir: 'C:\\test',
            productVersion: '2.0.7',
            warnings: [],
            fontsFallback: 'Microsoft YaHei',
          };
        case 'installed_fonts':
          return ['Microsoft YaHei'];
        case 'save_settings':
          saved.push(JSON.parse(JSON.stringify(args.settings)));
          return {
            ok: true,
            errors: [],
            settings: args.settings,
            configPath: 'C:\\test\\config.json',
          };
        default:
          return null;
      }
    },
  };
  dom.window.eval(SETTINGS_JS);
  return { dom, saved };
}

function setSlider(dom, value) {
  const slider = dom.window.document.getElementById('backgroundOpacity');
  slider.value = String(value);
  slider.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
}

test('stored opacity renders as its inverse transparency percentage', async () => {
  for (const [opacity, expected] of [
    [1, '0'],
    [0.92, '8'],
    [0.5, '50'],
    [0, '100'],
  ]) {
    const { dom } = bootSettings(defaultSettings({ reading: { backgroundOpacity: opacity } }));
    await sleep(30);
    const doc = dom.window.document;
    assert.equal(doc.getElementById('backgroundOpacity').value, expected, `opacity ${opacity}`);
    assert.equal(doc.getElementById('backgroundOpacityValue').textContent, `${expected}%`);
    dom.window.close();
  }
});

test('100% transparency saves backgroundOpacity 0 and keeps the label', async () => {
  const { dom, saved } = bootSettings(defaultSettings());
  await sleep(30);
  setSlider(dom, 100);
  await sleep(450);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].reading.backgroundOpacity, 0);
  assert.equal(dom.window.document.getElementById('backgroundOpacityValue').textContent, '100%');
  dom.window.close();
});

test('0% transparency saves fully opaque, 50% saves half alpha', async () => {
  const { dom, saved } = bootSettings(defaultSettings());
  await sleep(30);
  setSlider(dom, 0);
  await sleep(450);
  assert.equal(saved.at(-1).reading.backgroundOpacity, 1);
  setSlider(dom, 50);
  await sleep(450);
  assert.equal(saved.at(-1).reading.backgroundOpacity, 0.5);
  dom.window.close();
});

test('other reading fields are not inverted or clamped by the transparency control', async () => {
  const { dom, saved } = bootSettings(defaultSettings());
  await sleep(30);
  setSlider(dom, 100);
  await sleep(450);
  const reading = saved[0].reading;
  assert.equal(reading.backgroundColor, '#F7F1E3');
  assert.equal(reading.textColor, '#2B2B2B');
  assert.equal(reading.fontSize, 20);
  dom.window.close();
});

test('injected background layer uses stored opacity as alpha', () => {
  const dom = new JSDOM(
    '<!doctype html><html><head></head><body><div class="readerChapterContent"><p>正文</p></div></body></html>',
    { url: 'https://weread.qq.com/', runScripts: 'outside-only' }
  );
  dom.window.__WXREADER_INITIAL__ = defaultSettings().reading;
  dom.window.eval(ADAPTER);

  const bg = dom.window.document.getElementById('wxr-bg');
  assert.ok(bg, 'background layer exists');

  // 100% transparency must also not leave the page's own surface painted on
  // reader pages; the reader-mode class is what gates this.
  const initialCss = dom.window.document.getElementById('wxr-style').textContent;
  assert.match(initialCss, /html\.wxr-reader-active body \{ background: transparent !important; \}/);
  // The real 2.0.8+ reader shell uses snake_case wrappers whose theme
  // background is opaque; they must be part of the cleared reader surface.
  assert.ok(
    initialCss.includes('html.wxr-reader-active .readerChapterContent_container'),
    'reader shell container is cleared'
  );
  assert.ok(
    initialCss.includes('html.wxr-reader-active .wr_horizontalReader_app_content'),
    'horizontal reader app surface is cleared'
  );
  assert.ok(initialCss.includes('background: rgba(247,241,227,0.92)'), initialCss);

  dom.window.__WXREADER_APPLY__({ backgroundColor: '#F7F1E3', backgroundOpacity: 0 });
  assert.equal(bg.style.background, 'rgba(247, 241, 227, 0)');

  dom.window.__WXREADER_APPLY__({ backgroundColor: '#F7F1E3', backgroundOpacity: 0.5 });
  assert.equal(bg.style.background, 'rgba(247, 241, 227, 0.5)');

  dom.window.__WXREADER_APPLY__({ backgroundColor: '#F7F1E3', backgroundOpacity: 1 });
  // jsdom serializes a fully opaque rgba() as rgb(); both mean alpha 1.
  assert.match(bg.style.background, /^rgba?\(247, 241, 227(, 1)?\)$/);

  dom.window.close();
});
