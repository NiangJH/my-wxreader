/* my-wxreader page adapter.
 *
 * Injected before the official page loads. It never extracts, stores or exports
 * book text: it only adjusts presentation (CSS and a narrow Canvas 2D text
 * drawing shim) and exposes a page-turn helper for the global shortcuts.
 *
 * Canvas policy (deliberately conservative):
 *   - only on weread.qq.com (or the local fixture used by the regression test)
 *   - only inside a recognized reader-content container
 *   - never inside login/QR/bookshelf/illustration/control containers
 *   - if the container cannot be confirmed, nothing is modified and the page
 *     reports "uncertain" instead of guessing from canvas dimensions.
 */
(() => {
  'use strict';

  const DEFAULTS = {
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
  };

  const READER_ROOT_SELECTORS = [
    '.readerChapterContent',
    '.readerChapterContentContainer',
    '.readerContent',
    '.readerPage',
    '#readerChapterContent',
  ];

  // These containers are never正文. The list is intentionally explicit rather
  // than a broad [class*="canvas"] guess, so unrelated official canvases stay
  // untouched.
  const NON_READER_SELECTORS = [
    '.readerControls',
    '.readerTopBar',
    '.readerFooter',
    '.readerToolbar',
    '.readerCatalog',
    '.readerSettingsPanel',
    '.login',
    '.loginDialog',
    '.loginPanel',
    '.loginPage',
    '.qrCode',
    '.qrcode',
    '.qrLogin',
    '.bookshelf',
    '.bookShelf',
    '.shelfPage',
    '.bookList',
    '.readerIllustration',
    '.illustration',
    '.imageViewer',
    '.readerImage',
    '[data-wxr-nonreader]',
  ];

  const OFFICIAL_HOST = 'weread.qq.com';
  const retryTarget =
    typeof window.__WXREADER_TARGET_URL__ === 'string' &&
    window.__WXREADER_TARGET_URL__
      ? window.__WXREADER_TARGET_URL__
      : 'https://weread.qq.com/';

  let state = Object.assign({}, DEFAULTS, window.__WXREADER_INITIAL__ || {});
  if (typeof window.__WXREADER_FIXED__ === 'boolean') state.fixed = window.__WXREADER_FIXED__;
  // Keep the hook guard across re-injection in the same page.  If the adapter
  // script is evaluated twice, a fresh WeakSet would wrap the existing wrapper
  // and measureText would add spacing twice.
  const hookedContexts = window.__WXREADER_HOOKED_CONTEXTS__ ||
    new WeakSet();
  window.__WXREADER_HOOKED_CONTEXTS__ = hookedContexts;
  const applyStats = {
    requested: 0,
    lastRequestAt: 0,
    baselineTextDraws: 0,
    repaintObserved: false,
    checked: false,
  };
  // A page that has once been too narrow stays on the official layout until a
  // new document is loaded.  Widening the window (or shrinking contentWidth)
  // must not silently re-enable the old font/coordinate rewriting path: that
  // path caused the reported misalignment and has not been proven safe on a
  // real reading page.
  const layoutGuard = {
    latched: false,
    reason: '',
    latchedViewport: 0,
  };
  const resizeStats = {
    observed: 0,
    lastAt: 0,
    baselineTextDraws: 0,
    repaintObserved: false,
    checked: false,
  };
  let lastLayoutMetrics = null;
  const network = {
    errorPage: false,
    offline: false,
    bannerShown: false,
    retries: 0,
    target: retryTarget,
    reason: '',
  };

  function isOfficialHost() {
    const host = String(location.hostname || '').toLowerCase();
    return host === OFFICIAL_HOST || host.endsWith('.' + OFFICIAL_HOST);
  }

  function isFixturePage() {
    return (
      (location.hostname === 'tauri.localhost' || location.hostname === 'localhost') &&
      /\/fixture\.html$/.test(location.pathname)
    );
  }

  function canvasHookAllowed() {
    return isOfficialHost() || isFixturePage();
  }

  function isErrorPage() {
    return location.protocol === 'chrome-error:';
  }

  function quoteFamily(name) {
    return '"' + String(name || DEFAULTS.fontFamily).replace(/["\\]/g, '') + '"';
  }

  function parseColor(value) {
    const v = String(value || '').trim();
    const m = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(v);
    if (!m) return { r: 247, g: 241, b: 227, a: 1 };
    const n = parseInt(m[1], 16);
    return {
      r: (n >> 16) & 255,
      g: (n >> 8) & 255,
      b: n & 255,
      a: m[2] ? parseInt(m[2], 16) / 255 : 1,
    };
  }

  function rgba(value, opacity) {
    const c = parseColor(value);
    const a = Math.max(0, Math.min(1, Number(opacity))) * c.a;
    return `rgba(${c.r},${c.g},${c.b},${a})`;
  }

  function viewportWidth() {
    try {
      return Number(document.documentElement.clientWidth || window.innerWidth || 0);
    } catch (_) {
      return 0;
    }
  }

  function layoutReaderRoot() {
    for (const selector of READER_ROOT_SELECTORS) {
      try {
        const el = document.querySelector(selector);
        if (el) return el;
      } catch (_) {}
    }
    return null;
  }

  function layoutReaderCanvas(canvas) {
    if (!canvas || !canvas.isConnected) return false;
    try {
      if (canvas.closest(NON_READER_SELECTORS.join(','))) return false;
      return !!canvas.closest(READER_ROOT_SELECTORS.join(','));
    } catch (_) {
      return false;
    }
  }

  // These are observations, not conclusions about the configured width.  In
  // particular, contentWidth is a max-width in the official CSS: adding
  // padding to it (720 + 2*24) is only a worst-case configuration assumption,
  // not proof that the live element was 768px wide.
  function measureLayout() {
    const viewport = viewportWidth();
    const root = layoutReaderRoot();
    let rootRect = null;
    if (root) {
      try {
        const r = root.getBoundingClientRect();
        rootRect = {
          left: Math.round(r.left * 100) / 100,
          right: Math.round(r.right * 100) / 100,
          width: Math.round(r.width * 100) / 100,
          height: Math.round(r.height * 100) / 100,
          boxSizing: getComputedStyle(root).boxSizing,
        };
      } catch (_) {}
    }
    const canvases = [];
    let maxRight = rootRect ? rootRect.right : 0;
    try {
      document.querySelectorAll('canvas').forEach((canvas) => {
        if (!layoutReaderCanvas(canvas)) return;
        let rect = null;
        try {
          const r = canvas.getBoundingClientRect();
          rect = {
            id: canvas.id || '',
            left: Math.round(r.left * 100) / 100,
            right: Math.round(r.right * 100) / 100,
            cssWidth: Math.round(r.width * 100) / 100,
            cssHeight: Math.round(r.height * 100) / 100,
            bitmapWidth: Number(canvas.width) || 0,
            bitmapHeight: Number(canvas.height) || 0,
          };
          if (rect.right > maxRight) maxRight = rect.right;
        } catch (_) {}
        if (rect) canvases.push(rect);
      });
    } catch (_) {}
    let docScrollWidth = 0;
    let bodyScrollWidth = 0;
    try { docScrollWidth = Number(document.documentElement.scrollWidth) || 0; } catch (_) {}
    try { bodyScrollWidth = Number(document.body && document.body.scrollWidth) || 0; } catch (_) {}
    const scrollWidth = Math.max(docScrollWidth, bodyScrollWidth, maxRight);
    const overflow = viewport > 0 && scrollWidth > viewport + 1;
    const metrics = {
      measured: true,
      viewport,
      root: rootRect,
      canvases,
      docScrollWidth,
      bodyScrollWidth,
      maxRight: Math.round(maxRight * 100) / 100,
      overflow,
      horizontalOverflowPx: Math.max(0, Math.round((scrollWidth - viewport) * 100) / 100),
    };
    lastLayoutMetrics = metrics;
    return metrics;
  }

  function layoutFit(s) {
    const requestedWidth = Number(s.contentWidth) || 0;
    const padding = Number(s.padding) || 0;
    let viewport = viewportWidth();
    const fixtureOverride = isFixturePage() && Number(window.__WXREADER_LAYOUT_TEST_VIEWPORT__) > 0;
    // Fixture-only viewport override: the Canvas regression can exercise the
    // narrow branch without changing the test window.  It is deliberately not
    // allowed to latch production-like state; layout-fit.ps1 resizes the real
    // test window instead.
    if (fixtureOverride) {
      viewport = Number(window.__WXREADER_LAYOUT_TEST_VIEWPORT__);
    }
    const fixtureLayoutTest = isFixturePage() &&
      window.__WXREADER_LAYOUT_TEST_ACTIVE__ === true;
    // Ordinary fixture tests keep their historical pass-through mode.  The
    // layout-fit regression opts in explicitly and uses the real resized
    // window's clientWidth, not the synthetic override.
    const layoutEnabled = isOfficialHost() || fixtureLayoutTest || fixtureOverride;
    // This is configuration arithmetic, not a measurement of the live element.
    // It is only a candidate for the synthetic Canvas test and for reporting;
    // production enters safe mode only after measureLayout() observes overflow.
    const required = requestedWidth + padding * 2;
    const configuredNarrow = layoutEnabled && viewport > 0 && required > viewport - 8;
    // The synthetic fixture override can report the candidate immediately so
    // the 55-case Canvas regression stays fast.  It must not latch: it uses a
    // fake viewport and must be reversible for the same fixture process.
    const limited = layoutGuard.latched || (fixtureOverride && configuredNarrow);
    let reason = 'layout-not-limited-before-measurement';
    if (layoutGuard.latched) {
      reason = 'narrow-safe-mode-latched-until-new-document';
    } else if (limited) {
      reason = 'configured-width-exceeds-viewport';
    }
    return {
      viewport,
      requestedContentWidth: requestedWidth,
      requestedPadding: padding,
      requiredWidth: required,
      configuredRequiredWidth: required,
      widthBasis: 'configured content-box width + 2 * padding; not a live element measurement',
      layoutEnabled,
      configuredNarrow,
      limited,
      latched: layoutGuard.latched,
      latchReason: layoutGuard.reason,
      reason,
    };
  }

  function buildCss(s) {
    const bg = rgba(s.backgroundColor, s.backgroundOpacity);
    const fit = layoutFit(s);
    // Never strip the surface of an official menu/popover/toolbar when clearing
    // white inner text backgrounds.  Exclude both the overlay root and every
    // descendant, because clearing a menu item's own background also blends the
    // labels into the page.  The :has() fallback catches an unclassed menu
    // wrapper that contains buttons.
    const overlayExclusion = [
      '[class*="menu" i]', '[class*="menu" i] *',
      '[class*="popover" i]', '[class*="popover" i] *',
      '[class*="dialog" i]', '[class*="dialog" i] *',
      '[class*="modal" i]', '[class*="modal" i] *',
      '[class*="toolbar" i]', '[class*="toolbar" i] *',
      '[class*="control" i]', '[class*="control" i] *',
      '[class*="selection" i]', '[class*="selection" i] *',
      '[class*="action" i]', '[class*="action" i] *',
      '[class*="button" i]', '[class*="button" i] *',
      '[class*="toast" i]', '[class*="toast" i] *',
      '[role="menu"]', '[role="menu"] *',
      '[role="dialog"]', '[role="dialog"] *',
      '[role="tooltip"]', '[role="tooltip"] *',
      '[role="listbox"]', '[role="listbox"] *',
      'button', 'button *', 'a', 'a *',
      'input', 'input *', 'textarea', 'textarea *', 'select', 'select *',
    ].map((selector) => `:not(:is(${selector}))`).join('');
    const toolbarHide = s.hideToolbar
      ? `
      html.wxr-reader-active .readerTopBar,
      html.wxr-reader-active .readerFooter,
      html.wxr-reader-active .readerControls,
      html.wxr-reader-active .readerToolbar,
      html.wxr-reader-active .readerCatalog,
      html.wxr-reader-active .readerSettingsPanel,
      html.wxr-reader-active .readerTopBarContainer { opacity: 0 !important; pointer-events: none !important; }
      html.wxr-reader-active.wxr-reveal-toolbar .readerTopBar,
      html.wxr-reader-active.wxr-reveal-toolbar .readerFooter,
      html.wxr-reader-active.wxr-reveal-toolbar .readerControls { opacity: 1 !important; pointer-events: auto !important; }`
      : '';

    return `
      /* Never make login/bookshelf/illustration pages transparent.  The reader
         mode class is added only after a real reader root is confirmed. */
      #wxr-bg {
        display: none;
        position: fixed; inset: 0; z-index: 0;
        background: ${bg}; pointer-events: none;
      }
      html.wxr-reader-active #wxr-bg { display: block; }
      html.wxr-reader-active,
      html.wxr-reader-active body { background: transparent !important; }
      html.wxr-reader-active #app,
      html.wxr-reader-active .app,
      html.wxr-reader-active .readerApp,
      html.wxr-reader-active .reader_content,
      html.wxr-reader-active .reader_contentWrapper,
      html.wxr-reader-active .readerChapterContent,
      html.wxr-reader-active .readerChapterContentContainer,
      /* 2.0.8+ reader shell: the real wrappers are snake_case, and both carry
         an opaque theme background (#262628 / #1c1c1d).  Without these the
         100% setting only made the injected layer transparent and exposed
         this site surface, while 50%/0% masked it. */
      html.wxr-reader-active .readerChapterContent_container,
      html.wxr-reader-active .wr_horizontalReader_app_content,
      html.wxr-reader-active .wr_verticalReader_app_content,
      html.wxr-reader-active .readerPage,
      html.wxr-reader-active .readerBackground,
      html.wxr-reader-active .readerBody,
      html.wxr-reader-active .reader_box,
      html.wxr-reader-active .reader_head {
        background-color: transparent !important;
        background-image: none !important;
      }
      html.wxr-reader-active .readerChapterContent {
        position: relative;
        z-index: 1;
        color: ${s.textColor} !important;
        ${fit.limited ? '' : `
        font-family: ${quoteFamily(s.fontFamily)} !important;
        font-size: ${Number(s.fontSize)}px !important;
        line-height: ${Number(s.lineHeight)} !important;
        letter-spacing: ${Number(s.letterSpacing)}px !important;
        max-width: ${Number(s.contentWidth)}px !important;
        margin-left: auto !important;
        margin-right: auto !important;
        padding-left: ${Number(s.padding)}px !important;
        padding-right: ${Number(s.padding)}px !important;
        box-sizing: content-box !important;
        overflow-wrap: anywhere !important;
        `}
      }
      /* Narrow windows: apply no local layout CSS at all.  In particular do
         not cap or scale the official canvas: its selection/hit-test/pagination
         layer is owned by the official page and cannot be proven consistent
         after a CSS scale.  If the official layout itself still overflows, the
         note reports that residual instead of pretending it was fixed. */
      /* Reader text containers often have a white/grey inner background.  Only
         neutral text/block elements are cleared; media and controls keep their
         own painting. */
      html.wxr-reader-active .readerChapterContent :is(div, p, section, article, main, span, li, ul, ol, h1, h2, h3, h4, h5, h6)${overlayExclusion}:not(:has(button, a, input, textarea, select, [role="button"], [role="menuitem"], [role="menu"])) {
        background-color: transparent !important;
        background-image: none !important;
      }
      html.wxr-reader-active .readerChapterContent canvas {
        background-color: transparent !important;
        background-image: none !important;
      }
      #wxr-drag-strip {
        position: fixed; top: 0; left: 8px; right: 8px; height: 34px;
        z-index: 2147483647; cursor: move; background: transparent;
        -webkit-app-region: drag; app-region: drag;
        -webkit-user-select: none; user-select: none;
      }
      #wxr-drag-strip.wxr-drag-disabled { display: none; }
      /* Compact right-edge tab: collapsed by default, so it never covers the
         last body line or the previous/next controls.  Opening it is an explicit
         user action and the panel can be closed again. */
      #wxr-fit-note {
        display: none;
        position: fixed; right: 0; top: 50%; transform: translateY(-50%);
        z-index: 2147483646; pointer-events: auto;
        color: #5b4b38; font: 12px/1.4 "Microsoft YaHei", system-ui, sans-serif;
      }
      #wxr-fit-note[hidden] { display: none !important; }
      html.wxr-reader-active #wxr-fit-note:not([hidden]) { display: block; }
      #wxr-fit-note .wxr-note-toggle {
        writing-mode: vertical-rl;
        display: block; margin: 0; padding: 8px 5px;
        border: 1px solid rgba(120, 90, 60, .38); border-right: 0;
        border-radius: 8px 0 0 8px;
        background: rgba(255, 253, 247, .94); color: #6b5540;
        font: 12px/1.2 "Microsoft YaHei", system-ui, sans-serif;
        letter-spacing: .08em; cursor: pointer;
        box-shadow: 0 1px 5px rgba(80, 60, 40, .12);
      }
      #wxr-fit-note .wxr-note-toggle:hover { background: #fffdf7; }
      #wxr-fit-note .wxr-note-toggle:focus-visible {
        outline: 2px solid #8a6a45; outline-offset: 2px;
      }
      #wxr-fit-note .wxr-note-panel {
        display: none;
        position: fixed; right: 28px; top: 50%; transform: translateY(-50%);
        box-sizing: border-box;
        width: min(300px, calc(100vw - 44px));
        max-height: min(62vh, 360px); overflow: auto;
        padding: 12px 14px;
        border: 1px solid rgba(120, 90, 60, .45); border-radius: 8px;
        background: rgba(255, 253, 247, .98); color: #4e4030;
        box-shadow: 0 6px 22px rgba(60, 45, 30, .22);
        text-align: left;
      }
      #wxr-fit-note.wxr-note-expanded .wxr-note-panel { display: block; }
      #wxr-fit-note .wxr-note-title {
        margin: 0 26px 6px 0; font: 600 13px/1.35 "Microsoft YaHei", system-ui, sans-serif;
        color: #3f3324;
      }
      #wxr-fit-note .wxr-note-body { margin: 0; font-size: 12px; line-height: 1.55; }
      #wxr-fit-note .wxr-note-close {
        position: absolute; top: 6px; right: 8px;
        width: 24px; height: 24px; padding: 0; margin: 0;
        border: 0; border-radius: 4px; background: transparent;
        color: #6b5540; font: 18px/1 "Microsoft YaHei", sans-serif; cursor: pointer;
      }
      #wxr-fit-note .wxr-note-close:hover { background: rgba(120, 90, 60, .12); }
      html.wxr-reader-active .readerChapterContent :is(div, p, section, article, main, span, li, ul, ol, h1, h2, h3, h4, h5, h6)${overlayExclusion} {
        ${fit.limited ? '' : 'font-family: inherit !important;'} color: inherit !important;
      }
      ${toolbarHide}
    `;
  }

  function fitNoteText(fit, metrics) {
    if (!fit.limited) return '';
    const residual = metrics && metrics.overflow
      ? `页面仍有横向超出（${metrics.horizontalOverflowPx}px），可能仍有裁切。`
      : '';
    return '当前页暂停自定义字体、字号、行高、字间距、阅读区宽度、内边距，保留官方排版；文字颜色和背景仍保留。' +
      `选区、翻页以页面本身为准。${residual}刷新页面后重新检测。`;
  }

  function ensureFitNote(fit, metrics) {
    if (!document.body) return;
    let note = document.getElementById('wxr-fit-note');
    if (!note) {
      note = document.createElement('div');
      note.id = 'wxr-fit-note';
      note.setAttribute('role', 'status');
      note.setAttribute('aria-live', 'polite');
      document.body.appendChild(note);
    }
    if (!note.querySelector('.wxr-note-toggle')) {
      note.textContent = '';
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'wxr-note-toggle';
      toggle.textContent = '排版';
      toggle.setAttribute('aria-label', '窄窗排版保护说明');
      toggle.setAttribute('aria-expanded', 'false');
      toggle.setAttribute('aria-controls', 'wxr-fit-note-panel');
      const panel = document.createElement('div');
      panel.className = 'wxr-note-panel';
      panel.id = 'wxr-fit-note-panel';
      const title = document.createElement('div');
      title.className = 'wxr-note-title';
      title.textContent = '窄窗排版保护';
      const body = document.createElement('p');
      body.className = 'wxr-note-body';
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'wxr-note-close';
      close.textContent = '×';
      close.setAttribute('aria-label', '收起排版保护说明');
      panel.appendChild(title);
      panel.appendChild(body);
      panel.appendChild(close);
      note.appendChild(toggle);
      note.appendChild(panel);
      const setExpanded = (expanded) => {
        note.classList.toggle('wxr-note-expanded', expanded);
        toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      };
      toggle.addEventListener('click', () => {
        setExpanded(!note.classList.contains('wxr-note-expanded'));
      });
      close.addEventListener('click', (event) => {
        event.stopPropagation();
        setExpanded(false);
        toggle.focus();
      });
    }
    const body = note.querySelector('.wxr-note-body');
    const text = fitNoteText(fit, metrics);
    if (body && body.textContent !== text) body.textContent = text;
    note.hidden = !fit.limited;
    if (!fit.limited) {
      note.classList.remove('wxr-note-expanded');
      const toggle = note.querySelector('.wxr-note-toggle');
      if (toggle) toggle.setAttribute('aria-expanded', 'false');
    }
  }

  function ensureStyle() {
    const parent = document.head || document.documentElement;
    if (!parent) return false;
    let el = document.getElementById('wxr-style');
    if (!el) {
      el = document.createElement('style');
      el.id = 'wxr-style';
      parent.appendChild(el);
    }
    let fit = layoutFit(state);
    document.documentElement.classList.toggle('wxr-layout-limited', fit.limited);
    el.textContent = buildCss(state);
    let metrics = measureLayout();
    // A configured width is only an assumption.  If applying the non-limited
    // CSS actually makes the live reader overflow, fall back to official layout
    // and latch there instead of waiting for the user to resize.
    if (fit.layoutEnabled && !fit.limited && metrics.root && metrics.overflow) {
      layoutGuard.latched = true;
      layoutGuard.reason = 'measured-overflow-after-applying-layout';
      layoutGuard.latchedViewport = fit.viewport;
      layoutGuard.initialMetrics = {
        overflow: metrics.overflow,
        horizontalOverflowPx: metrics.horizontalOverflowPx,
        viewport: metrics.viewport,
        root: metrics.root,
        docScrollWidth: metrics.docScrollWidth,
        bodyScrollWidth: metrics.bodyScrollWidth,
      };
      fit = layoutFit(state);
      document.documentElement.classList.toggle('wxr-layout-limited', fit.limited);
      el.textContent = buildCss(state);
      metrics = measureLayout();
    }
    ensureFitNote(fit, metrics);
    lastLayoutMetrics = metrics;
    return true;
  }

  function ensureBackgroundLayer() {
    if (!document.body) return;
    let bg = document.getElementById('wxr-bg');
    if (!bg) {
      bg = document.createElement('div');
      bg.id = 'wxr-bg';
      bg.setAttribute('aria-hidden', 'true');
      document.body.insertBefore(bg, document.body.firstChild);
    }
    bg.style.background = rgba(state.backgroundColor, state.backgroundOpacity);
  }

  function ensureDragStrip() {
    if (!document.body) return;
    let strip = document.getElementById('wxr-drag-strip');
    if (!strip) {
      strip = document.createElement('div');
      strip.id = 'wxr-drag-strip';
      strip.setAttribute('aria-hidden', 'true');
      strip.title = '拖动窗口';
      document.body.insertBefore(strip, document.body.firstChild);
    }
    strip.classList.toggle('wxr-drag-disabled', !!state.fixed);
  }

  function countReaderTextDraws() {
    let total = 0;
    try {
      document.querySelectorAll('canvas').forEach((canvas) => {
        total += Number(canvas.__wxrTextDraws || 0);
      });
    } catch (_) {}
    return total;
  }

  function apply(next) {
    state = Object.assign({}, state, next || {});
    ensureStyle();
    ensureBackgroundLayer();
    ensureDragStrip();
    syncReaderMode();
    applyStats.requested += 1;
    applyStats.lastRequestAt = Date.now();
    applyStats.baselineTextDraws = countReaderTextDraws();
    applyStats.repaintObserved = false;
    applyStats.checked = false;
    // Resize is only a request. It is not proof that the official page
    // repainted an existing bitmap; __WXREADER_INFO__ reports what was observed.
    try {
      window.dispatchEvent(new Event('resize'));
    } catch (_) {}
    setTimeout(() => {
      applyStats.checked = true;
      applyStats.repaintObserved = countReaderTextDraws() > applyStats.baselineTextDraws;
    }, 700);
    return state;
  }

