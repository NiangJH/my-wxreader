(() => {
  'use strict';

  // Test-only page. It deliberately contains same-size canvases in reader,
  // illustration, bookshelf, login and outside containers so the adapter's
  // container gate — not width/height — is tested.
  const page = document.getElementById('page');
  const ctx = page.getContext('2d');
  const probe = document.getElementById('probe-body');
  const lines = [
    'FIXTURE TEXT ONLY — 这不是微信读书正文。',
    'The quick brown fox jumps over the lazy dog 0123456789',
    '第二行用于观察字号、行高与颜色。',
    '第三行用于观察字间距与换行宽度。',
  ];

  function canvasById(id) {
    return document.getElementById(id);
  }

  function contextById(id) {
    return canvasById(id).getContext('2d');
  }

  function resetCounters(canvas) {
    canvas.__wxrTextDraws = 0;
    canvas.__wxrImageDraws = 0;
    canvas.__wxrSkippedBackgroundFills = 0;
    canvas.__wxrTextDrawsSinceClear = 0;
    canvas.__wxrImageDrawsSinceClear = 0;
    canvas.__wxrBackgroundFillHandled = false;
    canvas.__wxrLayoutClamps = 0;
    canvas.__wxrClipActive = false;
    canvas.__wxrClipStack = [];
  }

  function clear(canvas, context) {
    context.clearRect(0, 0, canvas.width, canvas.height);
  }

  function hexToRgb(hex) {
    const n = parseInt(String(hex).replace('#', ''), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function countColor(context, canvas, hex) {
    const [r, g, b] = hexToRgb(hex);
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] === r && data[i + 1] === g && data[i + 2] === b && data[i + 3] > 0) count += 1;
    }
    return count;
  }

  function inkBounds(context, canvas, hex) {
    const [r, g, b] = hexToRgb(hex);
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let minX = canvas.width;
    let maxX = -1;
    let minY = canvas.height;
    let maxY = -1;
    for (let y = 0; y < canvas.height; y += 1) {
      for (let x = 0; x < canvas.width; x += 1) {
        const i = (y * canvas.width + x) * 4;
        if (data[i] === r && data[i + 1] === g && data[i + 2] === b && data[i + 3] > 0) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    return { minX, maxX, minY, maxY, width: maxX >= minX ? maxX - minX + 1 : 0,
      height: maxY >= minY ? maxY - minY + 1 : 0 };
  }

  // Pixel row bands are a stronger observation than a production coordinate
  // hook: they show where the bitmap actually has ink after all draw calls.
  function inkRowBands(context, canvas, hex) {
    const [r, g, b] = hexToRgb(hex);
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const rows = [];
    for (let y = 0; y < canvas.height; y += 1) {
      let found = false;
      for (let x = 0; x < canvas.width; x += 1) {
        const i = (y * canvas.width + x) * 4;
        if (data[i] === r && data[i + 1] === g && data[i + 2] === b && data[i + 3] > 0) {
          found = true;
          break;
        }
      }
      if (found) rows.push(y);
    }
    const bands = [];
    rows.forEach((row) => {
      const last = bands[bands.length - 1];
      if (last && row === last.maxY + 1) last.maxY = row;
      else bands.push({ minY: row, maxY: row });
    });
    return bands;
  }

  function drawText(canvas, context, color, font) {
    clear(canvas, context);
    resetCounters(canvas);
    context.save();
    context.font = font || '20px "Courier New", monospace';
    context.fillStyle = color || '#00AA00';
    context.fillText('MMMM test 0123', 30, 90);
    const fontAfter = context.font;
    context.restore();
    return fontAfter;
  }

  function draw() {
    const w = page.width;
    const h = page.height;
    ctx.fillStyle = '#f7f1e3';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#2b2b2b';
    ctx.font = '20px "Microsoft YaHei", sans-serif';
    lines.forEach((text, index) => {
      ctx.fillText(text, 28, 56 + index * 64);
    });
    ctx.fillStyle = '#888';
    ctx.font = '12px "Microsoft YaHei", sans-serif';
    ctx.fillText('canvas ' + w + 'x' + h, 28, h - 24);
  }

  function drawProbe() {
    clear(page, ctx);
    ctx.font = '20px "Courier New", monospace';
    ctx.textAlign = 'left';
    ctx.direction = 'ltr';
    ctx.fillStyle = '#112233';
    ctx.fillText('MMMM', 12, 80);
    return inkBounds(ctx, page, '#112233');
  }

  function sample() {
    try {
      const data = ctx.getImageData(40, 40, 1, 1).data;
      return `pixel(40,40)=rgba(${data[0]},${data[1]},${data[2]},${data[3]})`;
    } catch (error) {
      return 'pixel sample failed: ' + error.message;
    }
  }

  function updateProbe() {
    const info = window.__WXREADER_INFO__ ? window.__WXREADER_INFO__() : null;
    const content = document.querySelector('.readerChapterContent');
    const style = content ? getComputedStyle(content) : null;
    probe.textContent = [
      'applied=' + JSON.stringify(info && info.applied),
      'canvasMode=' + (info && info.canvasMode),
      'metrics=' + JSON.stringify(info && {
        elements: info.domElements,
        textNodes: info.domTextNodes,
        readerCanvasCount: info.readerCanvasCount,
        confirmedReaderCanvasCount: info.confirmedReaderCanvasCount,
        uncertain: info.uncertain,
      }),
      'canvases=' + JSON.stringify(info && info.canvases),
      'domFont=' + (style ? style.fontFamily : '?'),
      'domSize=' + (style ? style.fontSize : '?'),
      'domColor=' + (style ? style.color : '?'),
      'domLineHeight=' + (style ? style.lineHeight : '?'),
      'domLetterSpacing=' + (style ? style.letterSpacing : '?'),
      'domWidth=' + (content ? content.getBoundingClientRect().width : '?'),
      'toolbarOpacity=' + getComputedStyle(document.querySelector('.readerTopBar')).opacity,
      sample(),
    ].join('\n');
  }

  function findCanvasInfo(info, id) {
    return (info.canvases || []).find((item) => item.id === id) || null;
  }

  function check(list, name, ok, detail) {
    list.push({ name, ok: !!ok, detail: detail == null ? '' : String(detail) });
  }

  async function run() {
    const results = [];
    const info = window.__WXREADER_INFO__();
    const sameSize = findCanvasInfo(info, 'sameSizeCanvas');
    const illustration = findCanvasInfo(info, 'illustration');
    const shelf = findCanvasInfo(info, 'shelfCanvas');
    const login = findCanvasInfo(info, 'loginCanvas');
    const reader = findCanvasInfo(info, 'page');

    check(results, 'metrics use text nodes, not element count', info.domTextNodes > 0 && info.domTextNodes < info.domElements,
      `textNodes=${info.domTextNodes} elements=${info.domElements}`);
    check(results, 'same-size reader canvas recognized', reader && reader.reader, reader && reader.reason);
    check(results, 'same-size outside canvas not modified', sameSize && !sameSize.reader, sameSize && sameSize.reason);
    check(results, 'same-size illustration canvas not modified', illustration && !illustration.reader, illustration && illustration.reason);
    check(results, 'same-size bookshelf canvas not modified', shelf && !shelf.reader, shelf && shelf.reason);
    check(results, 'same-size login canvas not modified', login && !login.reader, login && login.reason);
    check(results, 'confirmed reader canvas count is explicit', info.confirmedReaderCanvasCount >= 1,
      `confirmed=${info.confirmedReaderCanvasCount} mode=${info.canvasMode}`);
    check(results, 'info does not output book text', !JSON.stringify(info).includes('FIXTURE TEXT') && !JSON.stringify(info).includes('第二段'));

    // Reader-only background gate: the class and layer must exist on the reader
    // page, and must disappear when the reader root is not visible.
    const root = document.querySelector('.readerChapterContent');
    const bgLayer = document.getElementById('wxr-bg');
    check(results, 'reader mode class is active on reader page',
      document.documentElement.classList.contains('wxr-reader-active'));
    check(results, 'reader background layer is visible on reader page',
      !!bgLayer && getComputedStyle(bgLayer).display !== 'none');
    const bgColor = bgLayer ? getComputedStyle(bgLayer).backgroundColor : '';
    check(results, 'reader background layer uses configured rgba',
      /^rgba\(247, 241, 227, 0\.(8|9)/.test(bgColor) || /^rgba\(247, 241, 227, 1\)$/.test(bgColor), bgColor);
    root.style.display = 'none';
    await new Promise((resolve) => setTimeout(resolve, 120));
    check(results, 'non-visible reader root removes reader mode class',
      !document.documentElement.classList.contains('wxr-reader-active'));
    check(results, 'non-visible reader hides background layer',
      !bgLayer || getComputedStyle(bgLayer).display === 'none');
    root.style.display = '';
    await new Promise((resolve) => setTimeout(resolve, 120));
    check(results, 'reader mode returns after root becomes visible',
      document.documentElement.classList.contains('wxr-reader-active'));

    // Pre-text background fill must already be skipped: the old adapter waited
    // for a text draw, leaving the first dark frame visible.
    clear(page, ctx);
    resetCounters(page);
    ctx.fillStyle = '#FF0000';
    ctx.fillRect(0, 0, page.width, page.height);
    check(results, 'reader background fill skipped before first text',
      countColor(ctx, page, '#FF0000') === 0 && page.__wxrSkippedBackgroundFills >= 1,
      `red=${countColor(ctx, page, '#FF0000')} skipped=${page.__wxrSkippedBackgroundFills}`);

    window.__WXREADER_APPLY__({
      fontFamily: 'Arial',
      fontSize: 28,
      textColor: '#112233',
      backgroundColor: '#102030',
      backgroundOpacity: 0.55,
      lineHeight: 2,
      letterSpacing: 2,
      contentWidth: 600,
      padding: 40,
      hideToolbar: false,
    });

    drawText(page, ctx, '#000000', '20px "Courier New", monospace');
    check(results, 'reader fillText uses configured color', countColor(ctx, page, '#112233') > 0,
      `pixels=${countColor(ctx, page, '#112233')}`);

    const readerStyle = getComputedStyle(root);
    check(results, 'DOM reader uses configured font',
      readerStyle.fontFamily.includes('Arial'), readerStyle.fontFamily);
    check(results, 'DOM reader uses configured line height',
      Math.abs(parseFloat(readerStyle.lineHeight) - 56) < 1.5, readerStyle.lineHeight);
    check(results, 'DOM reader uses configured letter spacing',
      Math.abs(parseFloat(readerStyle.letterSpacing) - 2) < 0.1, readerStyle.letterSpacing);
    check(results, 'reader canvas CSS background is transparent',
      getComputedStyle(page).backgroundColor === 'rgba(0, 0, 0, 0)',
      getComputedStyle(page).backgroundColor);

    const officialLikeMenu = document.getElementById('officialLikeMenu');
    const menuStyle = officialLikeMenu ? getComputedStyle(officialLikeMenu) : null;
    const menuItemStyle = officialLikeMenu && officialLikeMenu.querySelector('button')
      ? getComputedStyle(officialLikeMenu.querySelector('button'))
      : null;
    check(results, 'official-like selection menu keeps its surface and label color',
      !!menuStyle && menuStyle.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
      !!menuItemStyle && menuItemStyle.color !== 'rgb(17, 34, 51)',
      `menu=${menuStyle && menuStyle.backgroundColor} item=${menuItemStyle && menuItemStyle.color}`);

    const sameCtx = contextById('sameSizeCanvas');
    const sameFontAfter = drawText(canvasById('sameSizeCanvas'), sameCtx, '#00AA00', '17px "Courier New", monospace');
    check(results, 'outside canvas keeps its text color', countColor(sameCtx, canvasById('sameSizeCanvas'), '#00AA00') > 0 && countColor(sameCtx, canvasById('sameSizeCanvas'), '#112233') === 0);
    check(results, 'outside canvas keeps its font', sameFontAfter.indexOf('17px') === 0, sameFontAfter);

    const loginCtx = contextById('loginCanvas');
    drawText(canvasById('loginCanvas'), loginCtx, '#0088CC', '18px "Courier New", monospace');
    check(results, 'login canvas keeps its text color', countColor(loginCtx, canvasById('loginCanvas'), '#0088CC') > 0 && countColor(loginCtx, canvasById('loginCanvas'), '#112233') === 0);

    const illCtx = contextById('illustration');
    drawText(canvasById('illustration'), illCtx, '#AA00AA', '18px "Courier New", monospace');
    check(results, 'illustration canvas keeps its text color', countColor(illCtx, canvasById('illustration'), '#AA00AA') > 0 && countColor(illCtx, canvasById('illustration'), '#112233') === 0);

    // A full-canvas fill after text is ambiguous (it could be a background
    // repaint or a content wipe).  The adapter must draw it conservatively.
    clear(page, ctx);
    resetCounters(page);
    ctx.font = '20px "Courier New", monospace';
    ctx.fillStyle = '#445566';
    ctx.fillText('background test', 30, 90);
    ctx.fillStyle = '#FF0000';
    ctx.fillRect(0, 0, page.width, page.height);
    check(results, 'post-text full-canvas fill is not silently skipped', countColor(ctx, page, '#FF0000') > 0,
      `red=${countColor(ctx, page, '#FF0000')} skipped=${page.__wxrSkippedBackgroundFills}`);

    // A local rect is content, never a page background.
    clear(page, ctx);
    resetCounters(page);
    ctx.fillStyle = '#FF0000';
    ctx.fillRect(20, 20, 40, 40);
    check(results, 'local fillRect still executes', countColor(ctx, page, '#FF0000') > 0,
      `red=${countColor(ctx, page, '#FF0000')}`);

    // Rotated/skewed full-canvas fill cannot be proven to be an axis-aligned
    // page background; draw it.
    clear(page, ctx);
    resetCounters(page);
    ctx.save();
    ctx.translate(10, 10);
    ctx.rotate(0.15);
    ctx.fillStyle = '#FF0000';
    ctx.fillRect(-20, -20, page.width + 40, page.height + 40);
    ctx.restore();
    check(results, 'transformed full-canvas fill is not skipped', countColor(ctx, page, '#FF0000') > 0,
      `red=${countColor(ctx, page, '#FF0000')}`);

    // A full-canvas fill under a clip is not provably the page background; draw.
    clear(page, ctx);
    resetCounters(page);
    ctx.save();
    ctx.beginPath();
    ctx.rect(10, 10, 80, 80);
    ctx.clip();
    ctx.fillStyle = '#FF0000';
    ctx.fillRect(0, 0, page.width, page.height);
    ctx.restore();
    check(results, 'clipped full-canvas fill is not skipped', countColor(ctx, page, '#FF0000') > 0,
      `red=${countColor(ctx, page, '#FF0000')}`);

    // A reused canvas with an image is not a text background.  A full clear
    // resets the per-clear image guard so a later page background is eligible.
    clear(page, ctx);
    resetCounters(page);
    const stamp = document.createElement('canvas');
    stamp.width = 8;
    stamp.height = 8;
    stamp.getContext('2d').fillRect(0, 0, 8, 8);
    ctx.drawImage(stamp, 4, 4);
    ctx.fillStyle = '#FF0000';
    ctx.fillRect(0, 0, page.width, page.height);
    check(results, 'image-then-full-fill is not skipped', countColor(ctx, page, '#FF0000') > 0,
      `red=${countColor(ctx, page, '#FF0000')} images=${page.__wxrImageDrawsSinceClear}`);

    clear(page, ctx);
    resetCounters(page);
    ctx.drawImage(stamp, 4, 4);
    ctx.clearRect(0, 0, page.width, page.height);
    resetCounters(page);
    ctx.fillStyle = '#FF0000';
    ctx.fillRect(0, 0, page.width, page.height);
    check(results, 'full clear resets image guard for next background', countColor(ctx, page, '#FF0000') === 0 && page.__wxrSkippedBackgroundFills >= 1,
      `red=${countColor(ctx, page, '#FF0000')} skipped=${page.__wxrSkippedBackgroundFills}`);

    // Spacing must preserve center/right alignment, honor maxWidth, and leave
    // complex/RTL text to the browser's shaping.
    window.__WXREADER_APPLY__({ padding: 28, letterSpacing: 2 });
    clear(page, ctx);
    resetCounters(page);
    ctx.font = '20px "Courier New", monospace';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#112233';
    ctx.fillText('MMMM', page.width / 2, 100);
    const centered = inkBounds(ctx, page, '#112233');
    const centerOk = centered.width > 0 && Math.abs((centered.minX + centered.maxX) / 2 - page.width / 2) <= 4;
    check(results, 'letter spacing preserves center alignment', centerOk,
      `bounds=${JSON.stringify(centered)}`);
    ctx.textAlign = 'left';
    clear(page, ctx);
    resetCounters(page);
    ctx.font = '20px "Courier New", monospace';
    ctx.textAlign = 'right';
    ctx.fillStyle = '#112233';
    ctx.fillText('MMMM', page.width - 30, 100);
    const right = inkBounds(ctx, page, '#112233');
    const rightOk = right.width > 0 && Math.abs(right.maxX - (page.width - 30)) <= 3;
    check(results, 'letter spacing preserves right alignment', rightOk,
      `bounds=${JSON.stringify(right)}`);

    clear(page, ctx);
    resetCounters(page);
    ctx.font = '20px "Courier New", monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#112233';
    ctx.fillText('MMMM MMMM MMMM MMMM', 10, 100, 80);
    const constrained = inkBounds(ctx, page, '#112233');
    check(results, 'letter spacing fallback honors maxWidth', constrained.width > 0 && constrained.width <= 84,
      `bounds=${JSON.stringify(constrained)}`);

    const rtl = 'مرحبا بالعالم';
    window.__WXREADER_APPLY__({ letterSpacing: 2 });
    const rtlWidthBefore = ctx.measureText(rtl).width;
    window.__WXREADER_APPLY__({ letterSpacing: 0 });
    const rtlWidthPlain = ctx.measureText(rtl).width;
    window.__WXREADER_APPLY__({ letterSpacing: 2 });
    const rtlWidthSpaced = ctx.measureText(rtl).width;
    check(results, 'RTL measureText is not expanded per character',
      Math.abs(rtlWidthPlain - rtlWidthBefore) < 4 && Math.abs(rtlWidthSpaced - rtlWidthPlain) < 4,
      `before=${rtlWidthBefore.toFixed(2)} plain=${rtlWidthPlain.toFixed(2)} spaced=${rtlWidthSpaced.toFixed(2)}`);
    clear(page, ctx);
    resetCounters(page);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#112233';
    ctx.fillText(rtl, page.width - 30, 120);
    const rtlInk = inkBounds(ctx, page, '#112233');
    check(results, 'RTL text still draws with spacing state', rtlInk.width > 0,
      `bounds=${JSON.stringify(rtlInk)}`);

    // Regression for the reviewer's boundary example.  The adapter may only
    // increase line spacing when the canvas can hold a full page at that
    // spacing; otherwise it must keep official baselines and report the gap,
    // never stack later lines on the last paintable row.
    window.__WXREADER_APPLY__({ fontSize: 20, lineHeight: 2, letterSpacing: 0, padding: 28 });
    const oldHeight = page.height;
    page.height = 300;
    clear(page, ctx);
    resetCounters(page);
    ctx.font = '20px "Courier New", monospace';
    ctx.textAlign = 'left';
    ctx.direction = 'ltr';
    ctx.fillStyle = '#112233';
    ctx.fillText('M', 12, 80);
    const sameLineFirst = inkBounds(ctx, page, '#112233');
    ctx.fillText('M', 20, 80);
    const sameLineSecond = inkBounds(ctx, page, '#112233');
    check(results, 'repeated fillText on one baseline does not drift',
      sameLineFirst.minY === sameLineSecond.minY && sameLineFirst.maxY === sameLineSecond.maxY,
      `first=${JSON.stringify(sameLineFirst)} second=${JSON.stringify(sameLineSecond)}`);
    page.height = 100;
    clear(page, ctx);
    resetCounters(page);
    ctx.font = '20px "Courier New", monospace';
    ctx.textAlign = 'left';
    ctx.direction = 'ltr';
    ctx.fillStyle = '#112233';
    [10, 30, 50, 70, 90].forEach((y) => ctx.fillText('M', 12, y));
    const fallbackBands = inkRowBands(ctx, page, '#112233');
    const fallbackAll = inkBounds(ctx, page, '#112233');
    const fallbackState = page.__wxrLineState || {};
    check(results, 'insufficient canvas keeps official baselines without bottom stacking',
      fallbackState.disabled === true &&
      fallbackState.reason === 'glyph-clipped-at-first-baseline' &&
      fallbackBands.length > 0 &&
      fallbackAll.width > 0 &&
      fallbackAll.maxY < 100,
      `state=${JSON.stringify(fallbackState)} bands=${JSON.stringify(fallbackBands)}`);

    page.height = 300;
    clear(page, ctx);
    resetCounters(page);
    ctx.font = '20px "Courier New", monospace';
    ctx.textAlign = 'left';
    ctx.direction = 'ltr';
    ctx.fillStyle = '#112233';
    [20, 40, 60, 80, 100].forEach((y) => ctx.fillText('M', 12, y));
    const gatedState = page.__wxrLineState || {};
    const gatedAll = inkBounds(ctx, page, '#112233');
    check(results, 'increased line-height is gated off when a full page cannot be proven to fit',
      gatedState.disabled === true &&
      gatedState.reason === 'insufficient-canvas' &&
      gatedAll.width > 0 &&
      gatedAll.maxY < 300,
      `state=${JSON.stringify(gatedState)} bounds=${JSON.stringify(gatedAll)} h=${page.height}`);

    window.__WXREADER_APPLY__({ fontSize: 20, lineHeight: 1, letterSpacing: 0, padding: 28 });
    page.height = 300;
    clear(page, ctx);
    resetCounters(page);
    ctx.font = '20px "Courier New", monospace';
    ctx.textAlign = 'left';
    ctx.direction = 'ltr';
    ctx.fillStyle = '#112233';
    [40, 80, 120, 160, 200].forEach((y) => ctx.fillText('M', 12, y));
    const reducedBands = inkRowBands(ctx, page, '#112233');
    const reducedState = page.__wxrLineState || {};
    const reducedNoOverlap = reducedBands.length === 5 && reducedBands.every((b, i) =>
      b.maxY <= 299 && (i === 0 || b.minY > reducedBands[i - 1].maxY + 1));
    check(results, 'line-height reduction preserves complete glyph bounds',
      reducedState.disabled === false && reducedNoOverlap,
      `state=${JSON.stringify(reducedState)} bands=${JSON.stringify(reducedBands)} h=${page.height}`);

    window.__WXREADER_APPLY__({ fontSize: 20, lineHeight: 2, letterSpacing: 0, padding: 28 });
    page.height = 600;
    clear(page, ctx);
    resetCounters(page);
    ctx.setTransform(2, 0, 0, 2, 0, 0);
    ctx.font = '20px "Courier New", monospace';
    ctx.textAlign = 'left';
    ctx.direction = 'ltr';
    ctx.fillStyle = '#112233';
    [20, 40].forEach((y) => ctx.fillText('M', 12, y));
    const transformedBounds = inkBounds(ctx, page, '#112233');
    const transformedState = page.__wxrLineState || {};
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    check(results, 'line-height gate uses user-space bounds under a 2x transform',
      transformedState.policy && transformedState.policy.bottom === 300 &&
      transformedBounds.width > 0 && transformedBounds.maxX <= page.width - 1,
      `state=${JSON.stringify(transformedState)} bounds=${JSON.stringify(transformedBounds)} bitmap=${page.width}x${page.height}`);
    page.height = oldHeight;

    // Padding plus letter spacing must be clamped by the whole advance, not by
    // the unspaced width; otherwise the final glyphs leave the bitmap.
    window.__WXREADER_APPLY__({ fontSize: 20, lineHeight: 1.7, letterSpacing: 10, padding: 128 });
    clear(page, ctx);
    resetCounters(page);
    ctx.font = '20px "Courier New", monospace';
    ctx.textAlign = 'left';
    ctx.direction = 'ltr';
    ctx.fillStyle = '#112233';
    ctx.fillText('MMMM', 700, 120);
    const spacedInk = inkBounds(ctx, page, '#112233');
    check(results, 'mappedX clamps the spaced text advance inside user-space bounds',
      spacedInk.width > 0 && spacedInk.minX >= 0 && spacedInk.maxX <= page.width - 1,
      `bounds=${JSON.stringify(spacedInk)} canvas=${page.width}`);

    // A 2x transform means the visible user-space box is half the bitmap.  The
    // padding clamp must invert the transform, not compare user x to canvas.width.
    window.__WXREADER_APPLY__({ letterSpacing: 0, padding: 128 });
    clear(page, ctx);
    resetCounters(page);
    ctx.setTransform(2, 0, 0, 2, 0, 0);
    ctx.font = '20px "Courier New", monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#112233';
    ctx.fillText('MMMM', 700, 100);
    const transformedInk = inkBounds(ctx, page, '#112233');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    check(results, 'mappedX inverts the active transform before clamping',
      transformedInk.width > 0 && transformedInk.minX >= 0 && transformedInk.maxX <= page.width - 1,
      `bounds=${JSON.stringify(transformedInk)} bitmap=${page.width}`);

    // start/end follow ctx.direction, not the presence of Arabic glyphs.
    window.__WXREADER_APPLY__({ letterSpacing: 0, padding: 28 });
    clear(page, ctx);
    resetCounters(page);
    ctx.font = '20px "Courier New", monospace';
    ctx.fillStyle = '#112233';
    ctx.direction = 'rtl';
    ctx.textAlign = 'start';
    ctx.fillText('MMMM', page.width - 30, 100);
    const rtlStartInk = inkBounds(ctx, page, '#112233');
    check(results, 'textAlign start honors RTL direction',
      rtlStartInk.width > 0 && Math.abs(rtlStartInk.maxX - (page.width - 30)) <= 4,
      `bounds=${JSON.stringify(rtlStartInk)}`);

    clear(page, ctx);
    resetCounters(page);
    ctx.fillStyle = '#112233';
    ctx.direction = 'rtl';
    ctx.textAlign = 'end';
    ctx.fillText('MMMM', 30, 100);
    const rtlEndInk = inkBounds(ctx, page, '#112233');
    check(results, 'textAlign end honors RTL direction',
      rtlEndInk.width > 0 && Math.abs(rtlEndInk.minX - 30) <= 8,
      `bounds=${JSON.stringify(rtlEndInk)}`);

    ctx.direction = 'rtl';
    window.__WXREADER_APPLY__({ letterSpacing: 5 });
    const directionSpacing = ctx.measureText('MMMM').width;
    window.__WXREADER_APPLY__({ letterSpacing: 0 });
    const directionPlain = ctx.measureText('MMMM').width;
    ctx.direction = 'ltr';
    window.__WXREADER_APPLY__({ letterSpacing: 2 });
    check(results, 'measureText treats direction=rtl as an RTL run',
      Math.abs(directionSpacing - directionPlain) < 1,
      `spaced=${directionSpacing.toFixed(2)} plain=${directionPlain.toFixed(2)}`);

    const same2 = canvasById('sameSizeCanvas');
    clear(same2, sameCtx);
    resetCounters(same2);
    sameCtx.fillStyle = '#0000FF';
    sameCtx.fillRect(0, 0, same2.width, same2.height);
    check(results, 'outside full-canvas fill still executes', countColor(sameCtx, same2, '#0000FF') > 0,
      `blue=${countColor(sameCtx, same2, '#0000FF')}`);

    clear(page, ctx);
    resetCounters(page);
    ctx.fillStyle = '#112233';
    ctx.fillRect(0, 0, 50, 50);
    ctx.clearRect(0, 0, page.width, page.height);
    const alpha = ctx.getImageData(10, 10, 1, 1).data[3];
    check(results, 'clearRect still clears reader canvas', alpha === 0, `alpha=${alpha}`);

    clear(page, ctx);
    resetCounters(page);
    ctx.save();
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#00FF00';
    ctx.strokeText('MMMM', 40, 100);
    const strokePixels = countColor(ctx, page, '#112233');
    const restoredStroke = ctx.strokeStyle;
    ctx.restore();
    check(results, 'strokeText uses configured text color', strokePixels > 0, `pixels=${strokePixels}`);
    check(results, 'strokeStyle restored after strokeText', restoredStroke.toLowerCase() === '#00ff00', restoredStroke);

    const baselineCanvas = canvasById('sameSizeCanvas');
    const baselineCtx = contextById('sameSizeCanvas');
    clear(baselineCanvas, baselineCtx);
    baselineCtx.font = '20px "Courier New", monospace';
    const baselineWidth = baselineCtx.measureText('MMMM').width;
    clear(page, ctx);
    ctx.font = '20px "Courier New", monospace';
    const readerWidth = ctx.measureText('MMMM').width;
    check(results, 'measureText observes configured font', Math.abs(readerWidth - baselineWidth) > 0.5,
      `baseline=${baselineWidth.toFixed(2)} reader=${readerWidth.toFixed(2)}`);
    check(results, 'font restored after measureText', ctx.font.indexOf('20px') === 0, ctx.font);

    window.__WXREADER_APPLY__({ fontSize: 29 });
    await new Promise((resolve) => setTimeout(resolve, 900));
    const after = window.__WXREADER_INFO__();
    check(results, 'apply reports repaint observation (fixture only)', after.applyStats.checked === true && after.applyStats.repaintObserved === true,
      `checked=${after.applyStats.checked} observed=${after.applyStats.repaintObserved}`);

    // Reproduce the user's narrow-window contract: a 720px reading width in a
    // 481px viewport cannot be laid out safely on an opaque Canvas. The adapter
    // must stop shifting glyphs and preserve the official baseline, while still
    // applying the safe text colour.
    window.__WXREADER_LAYOUT_TEST_VIEWPORT__ = 481;
    window.__WXREADER_APPLY__({ contentWidth: 720, padding: 24, fontSize: 36, textColor: '#112233' });
    const fit = window.__WXREADER_INFO__().layoutFit;
    clear(page, ctx);
    resetCounters(page);
    ctx.font = '20px "Courier New", monospace';
    ctx.textAlign = 'left';
    ctx.direction = 'ltr';
    ctx.fillStyle = '#112233';
    ctx.fillText('MMMM', 12, 80);
    const safeBounds = inkBounds(ctx, page, '#112233');
    const safeInfo = window.__WXREADER_INFO__();
    check(results, 'narrow viewport reports fit limitation', fit.limited === true &&
      fit.viewport === 481 && fit.requestedContentWidth === 720,
      JSON.stringify(fit));
    check(results, 'narrow viewport preserves official Canvas glyph size',
      safeBounds.width > 0 && safeBounds.maxY - safeBounds.minY + 1 < 27 &&
      safeInfo.canvases.some((c) => c.id === 'page' && c.safeLayout === true),
      `bounds=${JSON.stringify(safeBounds)} info=${JSON.stringify(safeInfo.canvases.find((c) => c.id === 'page'))}`);

    window.__WXREADER_LAYOUT_TEST_VIEWPORT__ = 0;
    window.__WXREADER_APPLY__({ contentWidth: 600, padding: 40, fontSize: 20, textColor: '#112233' });
    const normalFit = window.__WXREADER_INFO__().layoutFit;
    check(results, 'fixture default path is not marked limited', normalFit.limited === false,
      JSON.stringify(normalFit));

    const failed = results.filter((item) => !item.ok).length;
    return { summary: { total: results.length, failed }, results, info: after };
  }

  window.__WXREADER_TEST__ = { run, draw, drawProbe, inkBounds, page, ctx };

  draw();
  updateProbe();
  window.addEventListener('resize', () => {
    draw();
    setTimeout(updateProbe, 60);
  });
  setInterval(() => {
    draw();
    updateProbe();
  }, 1200);
})();
