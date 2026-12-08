  function findVisible(selector) {
    try {
      const els = document.querySelectorAll(selector);
      for (const el of els) {
        if (el && el.offsetParent !== null && !el.disabled) return el;
      }
    } catch (_) {}
    return null;
  }

  function firstReaderRoot() {
    for (const selector of READER_ROOT_SELECTORS) {
      try {
        const el = document.querySelector(selector);
        if (el) return el;
      } catch (_) {}
    }
    return null;
  }

  let modeTimer = 0;
  function syncReaderMode() {
    const root = firstReaderRoot();
    let active = false;
    if (root && document.documentElement) {
      try {
        const style = getComputedStyle(root);
        const rect = root.getBoundingClientRect();
        active =
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          Number(style.opacity || 1) > 0 &&
          rect.width > 1 &&
          rect.height > 1;
      } catch (_) {
        active = false;
      }
    }
    document.documentElement.classList.toggle('wxr-reader-active', active);
    return active;
  }

  function scheduleReaderMode() {
    if (modeTimer) return;
    modeTimer = window.setTimeout(() => {
      modeTimer = 0;
      syncReaderMode();
      // The official reader root often appears after initial injection.  Once
      // it exists, measure the live page before deciding that the configured
      // width is safe; this is deliberately not based on contentWidth+padding.
      if (!layoutGuard.latched) {
        const fit = layoutFit(state);
        if (fit.layoutEnabled && !fit.limited) {
          const metrics = measureLayout();
          if (metrics.root && metrics.overflow) ensureStyle();
        }
      }
    }, 40);
  }

  function watchReaderMode() {
    if (!window.MutationObserver || !document.documentElement) return;
    const observer = new MutationObserver(scheduleReaderMode);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style'],
    });
  }

  // Pager buttons.  The forward list is unchanged.  The backward list keeps the
  // historical class names; the current official reader renders the
  // previous-page button with only the shared class `renderTarget_pager_button`
  // and marks the next-page button by adding `renderTarget_pager_button_right`,
  // so that signature is matched separately, with the next-page buttons
  // excluded explicitly.
  const FORWARD_PAGER_SELECTORS = [
    '.renderTarget_pager_button_right',
    '.readerFooter_button_next',
    '.readerNavButton.next',
    '.reader_pager_next',
  ];
  const BACKWARD_PAGER_SELECTORS = [
    '.renderTarget_pager_button_left',
    '.readerFooter_button_prev',
    '.readerNavButton.prev',
    '.reader_pager_prev',
  ];

  function isForwardPagerButton(el) {
    try {
      return FORWARD_PAGER_SELECTORS.some((selector) => el.matches(selector));
    } catch (_) {
      // Fail closed: a pager button that cannot be classified must not be
      // clicked as "previous", or the next-page button could be hit instead.
      return true;
    }
  }

  function isButtonLike(el) {
    if (!el || el.disabled) return false;
    if (el.tagName === 'BUTTON') return true;
    try {
      return el.getAttribute('role') === 'button';
    } catch (_) {
      return false;
    }
  }

  // Current official signature: every pager button carries the shared class and
  // only the next-page button carries `_right`.  Restrict the match to
  // button-like elements and exclude the forward buttons by class - never by
  // DOM order - so a page with either button order still turns backwards.
  function findVisiblePreviousButton() {
    try {
      const els = document.querySelectorAll('.renderTarget_pager_button');
      for (const el of els) {
        if (!isButtonLike(el)) continue;
        if (el.offsetParent === null) continue;
        if (isForwardPagerButton(el)) continue;
        return el;
      }
    } catch (_) {}
    return null;
  }

  window.__WXREADER_PAGE__ = function (direction) {
    const forward = Number(direction) >= 0;
    const selectors = forward ? FORWARD_PAGER_SELECTORS : BACKWARD_PAGER_SELECTORS;
    for (const sel of selectors) {
      const el = findVisible(sel);
      if (el) {
        el.click();
        return true;
      }
    }
    // Only reached for the backward direction: the legacy selectors above did
    // not match, so try the current official signature (shared class, no
    // `_left`) before falling back to the ArrowLeft key event.
    if (!forward) {
      const previous = findVisiblePreviousButton();
      if (previous) {
        previous.click();
        return true;
      }
    }
    const key = forward ? 'ArrowRight' : 'ArrowLeft';
    const target = document.activeElement || document.body || document;
    const event = new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return false;
  };

  function textMetrics(root) {
    if (!root) {
      return {
        domElements: 0,
        domTextNodes: 0,
        domAllTextNodes: 0,
        domTextChars: 0,
      };
    }
    let elements = 0;
    try {
      elements = root.querySelectorAll('*').length;
    } catch (_) {}
    let allTextNodes = 0;
    let nonWhitespaceTextNodes = 0;
    let textChars = 0;
    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        allTextNodes += 1;
        const value = String(node.nodeValue || '');
        if (value.trim()) {
          nonWhitespaceTextNodes += 1;
          textChars += value.trim().length;
        }
        node = walker.nextNode();
      }
    } catch (_) {}
    return {
      domElements: elements,
      domTextNodes: nonWhitespaceTextNodes,
      domAllTextNodes: allTextNodes,
      domTextChars: textChars,
    };
  }

  function canvasMetrics() {
    const root = firstReaderRoot();
    const canvases = Array.from(document.querySelectorAll('canvas')).map((canvas) => {
      const reader = isReaderCanvas(canvas);
      return {
        id: canvas.id || '',
        width: canvas.width,
        height: canvas.height,
        reader,
        reason: reasonFor(canvas),
        textDraws: Number(canvas.__wxrTextDraws || 0),
        imageDraws: Number(canvas.__wxrImageDraws || 0),
        imageDrawsSinceClear: Number(canvas.__wxrImageDrawsSinceClear || 0),
        layoutClamps: Number(canvas.__wxrLayoutClamps || 0),
        skippedBackgroundFills: Number(canvas.__wxrSkippedBackgroundFills || 0),
        safeLayout: !!canvas.__wxrSafeLayout,
        safeLayoutReason: canvas.__wxrSafeLayoutReason || '',
      };
    });
    const readerCanvases = canvases.filter((item) => item.reader);
    const readerTextCanvases = readerCanvases.filter((item) => item.textDraws > 0);
    let canvasMode = 'unknown';
    if (root) {
      canvasMode = readerCanvases.length ? 'canvas' : 'dom';
    } else if (canvases.length) {
      canvasMode = 'uncertain';
    }
    const metrics = textMetrics(root);
    return Object.assign(metrics, {
      readerContentFound: !!root,
      readerCanvasCount: readerCanvases.length,
      confirmedReaderCanvasCount: readerTextCanvases.length,
      canvasMode,
      // A Canvas outside a recognized reader container is never modified and
      // is reported as uncertain rather than guessed from its size.
      uncertain: !root && canvases.length > 0,
      canvases,
    });
  }

  function showNetError(reason) {
    if (!document.body) return false;
    network.errorPage = isErrorPage();
    network.offline = !navigator.onLine;
    network.reason = reason || network.reason || '';
    if (network.bannerShown && document.getElementById('wxr-net-error')) return true;
    network.bannerShown = true;

    const box = document.createElement('div');
    box.id = 'wxr-net-error';
    box.setAttribute('role', 'alert');
    box.setAttribute('data-wxr-net-error', '1');
    box.style.cssText = [
      'position:fixed',
      'top:18px',
      'left:50%',
      'transform:translateX(-50%)',
      'z-index:2147483647',
      'max-width:520px',
      'box-sizing:border-box',
      'padding:14px 16px',
      'border:1px solid #d9c9a8',
      'border-radius:10px',
      'background:#fffdf7',
      'color:#2b2b2b',
      'box-shadow:0 8px 28px rgba(0,0,0,0.22)',
      'font:14px/1.5 "Microsoft YaHei", system-ui, sans-serif',
      'text-align:left',
    ].join(';');

    const title = document.createElement('div');
    title.textContent = '微信读书加载失败';
    title.style.cssText = 'font-weight:700;margin-bottom:4px;';
    const message = document.createElement('div');
    message.textContent =
      (reason ? reason + '。' : '') + '请检查网络连接后重试；也可以先隐藏窗口，网络恢复后再打开。';
    message.style.cssText = 'margin-bottom:10px;';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '重新加载';
    button.style.cssText = [
      'padding:6px 14px',
      'border:0',
      'border-radius:6px',
      'background:#b33a32',
      'color:#fff',
      'font:inherit',
      'cursor:pointer',
    ].join(';');
    button.addEventListener('click', () => {
      network.retries += 1;
      button.disabled = true;
      button.textContent = '正在重试…';
      try {
        location.assign(retryTarget);
      } catch (_) {
        try { location.reload(); } catch (_) {}
      }
    });

    box.appendChild(title);
    box.appendChild(message);
    box.appendChild(button);
    document.body.appendChild(box);
    return true;
  }

  function initNetwork() {
    network.errorPage = isErrorPage();
    network.offline = !navigator.onLine;
    if (network.errorPage) {
      showNetError('无法访问页面（网络或服务不可达）');
    } else if (!navigator.onLine) {
      showNetError('网络连接已断开');
    }
    window.addEventListener('offline', () => {
      network.offline = true;
      showNetError('网络连接已断开');
    });
    window.addEventListener('online', () => {
      network.offline = false;
    });
    if (!network.errorPage && isOfficialHost()) {
      setTimeout(() => {
        if (document.readyState !== 'complete' && !network.bannerShown) {
          showNetError('页面加载超时');
        }
      }, 20000);
    }
  }

  window.__WXREADER_APPLY__ = apply;
  window.__WXREADER_SET_FIXED__ = function (fixed) {
    state.fixed = !!fixed;
    ensureDragStrip();
    return state.fixed;
  };
  window.__WXREADER_RETRY__ = function () {
    network.retries += 1;
    try {
      location.assign(retryTarget);
    } catch (_) {
      location.reload();
    }
  };
  window.__WXREADER_INFO__ = function () {
    const canvasInfo = canvasMetrics();
    return Object.assign(
      {
        applied: state,
        stylePresent: !!document.getElementById('wxr-style'),
        bgLayerPresent: !!document.getElementById('wxr-bg'),
        dragStripPresent: !!document.getElementById('wxr-drag-strip'),
        fixed: !!state.fixed,
        layoutFit: layoutFit(state),
        layoutMetrics: measureLayout(),
        layoutGuard: Object.assign({}, layoutGuard),
        resizeStats: Object.assign({}, resizeStats),
        officialHost: isOfficialHost(),
        fixture: isFixturePage(),
        host: location.hostname,
        path: location.pathname,
        canvasHookAllowed: canvasHookAllowed(),
        network: Object.assign({}, network),
        applyStats: Object.assign({}, applyStats),
      },
      canvasInfo
    );
  };

  patchCanvas();
  let fitTimer = 0;
  function scheduleLayoutFit() {
    if (fitTimer) return;
    fitTimer = window.setTimeout(() => {
      fitTimer = 0;
      resizeStats.observed += 1;
      resizeStats.lastAt = Date.now();
      resizeStats.baselineTextDraws = countReaderTextDraws();
      resizeStats.repaintObserved = false;
      resizeStats.checked = false;
      ensureStyle();
      syncReaderMode();
      // This observes the official page's own repaint.  It never unlocks the
      // latched safe mode: a CSS resize event is a request, not proof that an
      // already-drawn bitmap was redrawn with consistent hit-test coordinates.
      setTimeout(() => {
        resizeStats.checked = true;
        resizeStats.repaintObserved =
          countReaderTextDraws() > resizeStats.baselineTextDraws;
      }, 700);
    }, 100);
  }
  window.addEventListener('resize', scheduleLayoutFit);
  // Fixture-only diagnostic escape hatch.  Production pages have no way to
  // clear the latch except loading a new document.
  window.__WXREADER_TEST_RESET_LAYOUT_GUARD__ = function () {
    if (!isFixturePage()) return false;
    layoutGuard.latched = false;
    layoutGuard.reason = '';
    layoutGuard.latchedViewport = 0;
    ensureStyle();
    return true;
  };
  function initDom() {
    ensureStyle();
    ensureBackgroundLayer();
    ensureDragStrip();
    syncReaderMode();
    watchReaderMode();
    initNetwork();
    document.addEventListener('mousemove', (e) => {
      document.documentElement.classList.toggle('wxr-reveal-toolbar', e.clientY < 56);
    });
  }
  // The initialization script can run before <html>/<head> exists, so DOM work
  // is retried on DOMContentLoaded instead of throwing away the whole adapter.
  ensureStyle();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initDom, { once: true });
  } else {
    initDom();
  }
})();
