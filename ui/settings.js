(() => {
  'use strict';

  const invoke =
    (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) ||
    (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);

  if (!invoke) {
    document.body.innerHTML =
      '<p style="padding:24px;color:#a33a32">无法连接应用后端：Tauri IPC 不可用。</p>';
    return;
  }

  let current = null;
  let saveTimer = null;
  let recording = null;
  let busy = false;
  // Each committed edit bumps this version.  A save captures the version and a
  // snapshot before awaiting, so a response for an older version can never
  // overwrite a newer edit; the follow-up save submits the newest snapshot.
  let editRevision = 0;
  // Set when a value changes while a save is in flight; the latest value is
  // submitted again afterwards instead of being dropped by the busy guard.
  let savePending = false;

  const $ = (id) => document.getElementById(id);
  const versionLine = $('version-line');
  const warningBox = $('warning');
  const errorsBox = $('errors');
  const saveState = $('save-state');

  const FIELD_PATHS = {
    fontFamily: ['reading', 'fontFamily'],
    fontSize: ['reading', 'fontSize'],
    textColor: ['reading', 'textColor'],
    backgroundColor: ['reading', 'backgroundColor'],
    backgroundOpacity: ['reading', 'backgroundOpacity'],
    lineHeight: ['reading', 'lineHeight'],
    letterSpacing: ['reading', 'letterSpacing'],
    contentWidth: ['reading', 'contentWidth'],
    padding: ['reading', 'padding'],
    hideToolbar: ['reading', 'hideToolbar'],
    windowWidth: ['window', 'width'],
    windowHeight: ['window', 'height'],
    windowFixed: ['window', 'fixed'],
    windowAlwaysOnTop: ['window', 'alwaysOnTop'],
    bossShortcut: ['shortcuts', 'boss'],
    nextPageShortcut: ['shortcuts', 'nextPage'],
    prevPageShortcut: ['shortcuts', 'prevPage'],
  };

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function getPath(obj, path) {
    return path.reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
  }

  function setPath(obj, path, value) {
    let cursor = obj;
    for (let i = 0; i < path.length - 1; i += 1) {
      cursor[path[i]] = cursor[path[i]] || {};
      cursor = cursor[path[i]];
    }
    cursor[path[path.length - 1]] = value;
  }

  function status(text, isError) {
    saveState.textContent = text;
    saveState.classList.toggle('error', !!isError);
  }

  function showErrors(list) {
    if (!list || !list.length) {
      errorsBox.hidden = true;
      errorsBox.innerHTML = '';
      return;
    }
    errorsBox.hidden = false;
    errorsBox.innerHTML = '<ul>' + list.map((e) => `<li>${escapeHtml(e)}</li>`).join('') + '</ul>';
  }

  function showWarning(text) {
    if (!text) {
      warningBox.hidden = true;
      return;
    }
    warningBox.hidden = false;
    warningBox.textContent = text;
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function colorInputValue(value) {
    return /^#[0-9a-fA-F]{6}/.test(String(value)) ? String(value).slice(0, 7) : '#000000';
  }

  // The stored field keeps its historical meaning: backgroundOpacity is the
  // alpha of the optional background layer (1 = opaque).  The settings control
  // is transparency, so the UI must invert it instead of silently redefining
  // existing saved preferences.  alpha = 1 - transparency.
  function clampPercent(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(100, n));
  }

  function transparencyPercent(opacity) {
    const n = Number(opacity);
    const alpha = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
    return Math.round((1 - alpha) * 100);
  }

  function opacityFromTransparency(percent) {
    return 1 - clampPercent(percent) / 100;
  }

  function applyFixedUi(fixed) {
    const isFixed = !!fixed;
    $('windowWidth').disabled = isFixed;
    $('windowHeight').disabled = isFixed;
    $('fixed-hint').textContent = isFixed
      ? '已固定：本窗口不能移动或缩放（含面板宽高和系统入口）；仍可点击、选字、翻页和老板键。'
      : '未固定：可拖顶部小区域移动，拖四边/四角缩放。';
    $('reset-btn').textContent = isFixed
      ? '恢复默认（保留窗口位置/大小/固定）'
      : '恢复默认';
  }

  function render() {
    if (!current) return;
    const r = current.settings.reading;
    const w = current.settings.window;
    const s = current.settings.shortcuts;
    $('fontFamily').value = r.fontFamily;
    $('fontSize').value = r.fontSize;
    $('textColor').value = colorInputValue(r.textColor);
    $('backgroundColor').value = colorInputValue(r.backgroundColor);
    // backgroundOpacity is stored as opacity (1 = opaque).  The control is
    // labelled transparency, so show the inverse; 100% must mean alpha 0.
    $('backgroundOpacity').value = transparencyPercent(r.backgroundOpacity);
    $('backgroundOpacityValue').textContent = transparencyPercent(r.backgroundOpacity) + '%';
    $('lineHeight').value = r.lineHeight;
    $('letterSpacing').value = r.letterSpacing;
    $('contentWidth').value = r.contentWidth;
    $('padding').value = r.padding;
    $('hideToolbar').checked = !!r.hideToolbar;
    $('windowWidth').value = w.width;
    $('windowHeight').value = w.height;
    $('windowFixed').checked = !!w.fixed;
    // Older configs have no field at all; the backend normalizes a missing
    // window.alwaysOnTop to the documented default (enabled).
    $('windowAlwaysOnTop').checked = w.alwaysOnTop !== false;
    applyFixedUi(w.fixed);
    $('bossShortcut').value = s.boss;
    $('nextPageShortcut').value = s.nextPage;
    $('prevPageShortcut').value = s.prevPage;
    versionLine.textContent = `v${current.productVersion} · 配置：${current.configPath}`;
    $('config-path').textContent = current.configPath;
    if (current.warnings && current.warnings.length) {
      showWarning(current.warnings.join('；'));
    } else {
      showWarning('');
    }
  }

  function readField(id) {
    const el = $(id);
    switch (id) {
      case 'fontFamily':
      case 'textColor':
      case 'backgroundColor':
      case 'bossShortcut':
      case 'nextPageShortcut':
      case 'prevPageShortcut':
        return el.value.trim();
      case 'hideToolbar':
      case 'windowFixed':
      case 'windowAlwaysOnTop':
        return el.checked;
      case 'backgroundOpacity':
        return opacityFromTransparency(el.value);
      default: {
        const n = Number(el.value);
        return Number.isFinite(n) ? n : null;
      }
    }
  }

  function commit(id, immediate) {
    if (!current) return;
    const value = readField(id);
    if (value === null) return;
    const path = FIELD_PATHS[id];
    if (!path) return;
    setPath(current.settings, path, value);
    editRevision += 1;
    status('应用中…');
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, immediate ? 0 : 320);
  }

  async function saveNow() {
    if (!current) return;
    if (busy) {
      // A save is in flight; keep the newest values for a follow-up request
      // instead of dropping them on the busy guard.
      savePending = true;
      return;
    }
    savePending = false;
    busy = true;
    // Capture the version and a snapshot before awaiting.  A response for an
    // older version must never overwrite edits made while it was in flight.
    const revision = editRevision;
    const snapshot = clone(current.settings);
    try {
      const outcome = await invoke('save_settings', { settings: snapshot });
      if (revision !== editRevision) {
        // Newer local edits are already queued; let that save decide the final
        // status instead of reporting success for the stale snapshot.
        return;
      }
      if (outcome && outcome.ok) {
        current.settings = outcome.settings;
        showErrors([]);
        applyFixedUi(current.settings.window.fixed);
        status('已保存');
        $('backgroundOpacityValue').textContent =
          transparencyPercent(current.settings.reading.backgroundOpacity) + '%';
      } else if (outcome) {
        showErrors(outcome.errors || ['保存失败']);
        status('未保存', true);
        current.settings = outcome.settings || current.settings;
        render();
      } else {
        showErrors(['保存失败：后端未返回结果']);
        status('未保存', true);
      }
    } catch (error) {
      showErrors([String(error && error.message ? error.message : error)]);
      status('保存失败', true);
    } finally {
      busy = false;
      if (savePending) saveNow();
    }
  }

  async function load() {
    try {
      current = await invoke('get_settings');
      render();
      const fonts = await invoke('installed_fonts');
      const list = $('font-list');
      list.innerHTML = '';
      const unique = Array.from(new Set(fonts)).sort((a, b) => a.localeCompare(b));
      for (const name of unique) {
        const option = document.createElement('option');
        option.value = name;
        list.appendChild(option);
      }
    } catch (error) {
      status('加载失败', true);
      showErrors([String(error && error.message ? error.message : error)]);
    }
  }

  // Live application for sliders / colours; committed values for text inputs.
  const liveIds = [
    'backgroundOpacity', 'textColor', 'backgroundColor', 'hideToolbar',
    'windowFixed', 'windowAlwaysOnTop',
  ];
  for (const id of liveIds) {
    const el = $(id);
    el.addEventListener('input', () => {
      if (id === 'backgroundOpacity') {
        $('backgroundOpacityValue').textContent = el.value + '%';
      }
      commit(id, id === 'windowFixed' || id === 'windowAlwaysOnTop');
    });
  }
  for (const id of ['fontSize', 'lineHeight', 'letterSpacing', 'contentWidth', 'padding', 'windowWidth', 'windowHeight']) {
    $(id).addEventListener('input', () => commit(id, false));
    $(id).addEventListener('change', () => commit(id, true));
  }
  $('fontFamily').addEventListener('change', () => commit('fontFamily', true));

  // Shortcut recorder.
  function stopRecording() {
    if (!recording) return;
    const input = $(recording.id);
    input.classList.remove('recording');
    input.placeholder = '';
    const button = document.querySelector(`[data-record="${recording.id}"]`);
    if (button) {
      button.classList.remove('recording');
      button.textContent = '录制';
    }
    recording = null;
  }

  function keyName(event) {
    if (event.key.length === 1) return event.key.toUpperCase();
    const map = {
      ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down',
      ' ': 'Space', Escape: 'Escape', Enter: 'Enter', Tab: 'Tab',
      Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
    };
    return map[event.key] || (event.key.startsWith('F') ? event.key : '');
  }

  document.querySelectorAll('[data-record]').forEach((button) => {
    button.addEventListener('click', () => {
      stopRecording();
      const id = button.getAttribute('data-record');
      const input = $(id);
      recording = { id };
      input.classList.add('recording');
      input.placeholder = '请按下组合键（Esc 取消）';
      button.classList.add('recording');
      button.textContent = '按下…';
      input.focus();
    });
  });

  document.addEventListener('keydown', (event) => {
    if (!recording) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      stopRecording();
      return;
    }
    if (event.key === 'Backspace') {
      stopRecording();
      return;
    }
    const key = keyName(event);
    if (!key) return;
    const mods = [];
    if (event.ctrlKey) mods.push('Ctrl');
    if (event.altKey) mods.push('Alt');
    if (event.shiftKey) mods.push('Shift');
    if (!mods.length) {
      showErrors(['快捷键至少需要一个修饰键（Ctrl/Alt/Shift）']);
      return;
    }
    const value = mods.concat(key).join('+');
    const id = recording.id;
    stopRecording();
    $(id).value = value;
    commit(id, true);
  }, true);

  $('save-btn').addEventListener('click', () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveNow();
  });

  $('reset-btn').addEventListener('click', async () => {
    const fixed = current && current.settings && current.settings.window.fixed;
    const message = fixed
      ? '恢复阅读样式、快捷键等默认值？固定窗口的位置、大小和固定状态会保留。'
      : '恢复所有阅读样式、窗口尺寸与快捷键的默认值？';
    if (!window.confirm(message)) return;
    try {
      const outcome = await invoke('reset_defaults');
      if (outcome && outcome.ok) {
        current.settings = outcome.settings;
        render();
        showErrors([]);
        status('已恢复默认');
      } else {
        showErrors((outcome && outcome.errors) || ['恢复默认失败']);
        status('未恢复', true);
        // The backend keeps the previous settings on failure; show those.
        if (outcome && outcome.settings) {
          current.settings = outcome.settings;
          render();
        }
      }
    } catch (error) {
      showErrors([String(error && error.message ? error.message : error)]);
      status('恢复失败', true);
    }
  });

  $('close-btn').addEventListener('click', () => invoke('close_settings'));

  $('quit-btn').addEventListener('click', async () => {
    if (!window.confirm('退出 my-wxreader？托盘图标也会消失。')) return;
    await invoke('quit_from_settings');
  });

  load();
})();
