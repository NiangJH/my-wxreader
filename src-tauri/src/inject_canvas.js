  function closestAny(el, selectors) {
    for (const selector of selectors) {
      try {
        const found = el.closest(selector);
        if (found) return found;
      } catch (_) {}
    }
    return null;
  }

  function readerRootFor(canvas) {
    if (!canvas || !canvas.isConnected || !canvasHookAllowed()) return null;
    // A non-reader container always wins, even if it sits inside a reader root.
    if (closestAny(canvas, NON_READER_SELECTORS)) return null;
    return closestAny(canvas, READER_ROOT_SELECTORS);
  }

  function isReaderCanvas(canvas) {
    return !!readerRootFor(canvas);
  }

  function reasonFor(canvas) {
    if (!canvasHookAllowed()) return 'not-official-page';
    if (!canvas.isConnected) return 'detached';
    if (closestAny(canvas, NON_READER_SELECTORS)) return 'non-reader-container';
    if (!closestAny(canvas, READER_ROOT_SELECTORS)) return 'unknown-container';
    return 'reader-container';
  }

  function desiredFont(original) {
    const m = /(\d+(?:\.\d+)?)px/.exec(String(original || ''));
    const prefix = m ? String(original).slice(0, m.index) : '';
    return `${prefix}${Number(state.fontSize)}px ${quoteFamily(state.fontFamily)}`;
  }

  let colorProbeContext = null;
  function canonicalColor(value) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) return '';
    try {
      if (!colorProbeContext) {
        const probe = document.createElement('canvas');
        colorProbeContext = probe && probe.getContext ? probe.getContext('2d') : null;
      }
      if (!colorProbeContext) return text.toLowerCase();
      colorProbeContext.fillStyle = '#000000';
      colorProbeContext.fillStyle = text;
      return String(colorProbeContext.fillStyle || '').toLowerCase();
    } catch (_) {
      return text.toLowerCase();
    }
  }

  function hookContext(ctx, canvas) {
    if (!ctx || hookedContexts.has(ctx)) return;
    hookedContexts.add(ctx);
    canvas.__wxrTextDraws = 0;
    canvas.__wxrImageDraws = 0;
    canvas.__wxrSkippedBackgroundFills = 0;
    canvas.__wxrTextDrawsSinceClear = 0;
    canvas.__wxrImageDrawsSinceClear = 0;
    canvas.__wxrBackgroundFillHandled = false;
    canvas.__wxrBackgroundFillColor = '';
    canvas.__wxrLayoutClamps = 0;
    canvas.__wxrClipActive = false;
    canvas.__wxrClipStack = [];
    canvas.__wxrLineState = null;
    canvas.__wxrSafeLayout = false;
    canvas.__wxrSafeLayoutReason = '';

    // Keep the native methods on the context itself.  A second adapter
    // evaluation (for example in another JS world) can otherwise wrap the
    // first wrapper and both map the same call twice.
    function nativeMethod(name) {
      const key = '__wxrNative' + name;
      if (!ctx[key]) ctx[key] = ctx[name];
      return ctx[key];
    }
    const origFillText = nativeMethod('fillText');
    const origStrokeText = nativeMethod('strokeText');
    const origMeasureText = nativeMethod('measureText');
    const origFillRect = nativeMethod('fillRect');
    const origClearRect = nativeMethod('clearRect');
    const origDrawImage = nativeMethod('drawImage');
    const origSave = nativeMethod('save');
    const origRestore = nativeMethod('restore');
    const origClip = nativeMethod('clip');

    function withReaderStyle(fn) {
      const oldFont = ctx.font;
      const oldFill = ctx.fillStyle;
      const oldStroke = ctx.strokeStyle;
      try {
        if (Number(state.fontSize) > 0 && String(oldFont || '').indexOf('px') >= 0) {
          ctx.font = desiredFont(oldFont);
        }
        if (/^#|^rgb|^hsl/.test(String(state.textColor))) {
          // fillText uses fillStyle, strokeText uses strokeStyle. Set both so
          // outlined text is not falsely reported as color-adapted.
          ctx.fillStyle = state.textColor;
          ctx.strokeStyle = state.textColor;
        }
        return fn();
      } finally {
        try { ctx.font = oldFont; } catch (_) {}
        try { ctx.fillStyle = oldFill; } catch (_) {}
        try { ctx.strokeStyle = oldStroke; } catch (_) {}
      }
    }

    function withReaderColor(fn) {
      const oldFill = ctx.fillStyle;
      const oldStroke = ctx.strokeStyle;
      try {
        if (/^#|^rgb|^hsl/.test(String(state.textColor))) {
          ctx.fillStyle = state.textColor;
          ctx.strokeStyle = state.textColor;
        }
        return fn();
      } finally {
        try { ctx.fillStyle = oldFill; } catch (_) {}
        try { ctx.strokeStyle = oldStroke; } catch (_) {}
      }
    }

    function safeCanvasLayout() {
      return typeof layoutFit === 'function' && layoutFit(state).limited;
    }

    function markText() {
      canvas.__wxrTextDraws = Number(canvas.__wxrTextDraws || 0) + 1;
      canvas.__wxrTextDrawsSinceClear = Number(canvas.__wxrTextDrawsSinceClear || 0) + 1;
    }

    let nativeMeasureCanvas = null;
    let nativeMeasureContext = null;
    function nativeTextWidth(text) {
      // Use a detached canvas for the unadapted advance.  This stays native
      // even if a second injection world wraps the page context again.
      if (!nativeMeasureCanvas) {
        nativeMeasureCanvas = document.createElement('canvas');
        nativeMeasureCanvas.width = 8;
        nativeMeasureCanvas.height = 8;
        nativeMeasureContext = nativeMeasureCanvas.getContext('2d');
      }
      if (!nativeMeasureContext) return 0;
      nativeMeasureContext.font = ctx.font;
      return nativeMeasureContext.measureText(String(text)).width;
    }

    // A full-canvas fill is only treated as the page background when the
    // current transform maps the whole user-space rect over the bitmap, the
    // rect has not already been used for content, and no image has been drawn
    // since the last full clear.  Rotation/skew, a clip, a non-source-over
    // composite, a local rect, or a reused canvas with an image all fall back
    // to the original fill.  This is deliberately conservative; it is not a
    // claim that illustrations can never be touched on an unknown page.
    function coversCanvas(x, y, w, h) {
      if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return false;
      if (typeof ctx.getTransform !== 'function') return false;
      let t;
      try { t = ctx.getTransform(); } catch (_) { return false; }
      if (!t || Math.abs(Number(t.b) || 0) > 0.001 || Math.abs(Number(t.c) || 0) > 0.001) return false;
      const x1 = x;
      const x2 = x + w;
      const y1 = y;
      const y2 = y + h;
      const tx1 = t.a * x1 + t.e;
      const tx2 = t.a * x2 + t.e;
      const ty1 = t.d * y1 + t.f;
      const ty2 = t.d * y2 + t.f;
      const left = Math.min(tx1, tx2);
      const right = Math.max(tx1, tx2);
      const top = Math.min(ty1, ty2);
      const bottom = Math.max(ty1, ty2);
      const eps = 0.75;
      return left <= eps && top <= eps && right >= canvas.width - eps && bottom >= canvas.height - eps;
    }

    function nativeTextMetrics(text) {
      if (!nativeMeasureCanvas) {
        nativeMeasureCanvas = document.createElement('canvas');
        nativeMeasureCanvas.width = 8;
        nativeMeasureCanvas.height = 8;
        nativeMeasureContext = nativeMeasureCanvas.getContext('2d');
      }
      if (!nativeMeasureContext) return null;
      nativeMeasureContext.font = ctx.font;
      return nativeMeasureContext.measureText(String(text || 'M'));
    }

    // Canvas text is painted line by line at official-page coordinates.  We can
    // preserve the user's line-height by shifting each subsequent baseline by
    // the difference between the configured line box and the observed one.
    // This is deliberately limited to the confirmed reader canvas; headings
    // and non-text canvases keep their original coordinates.
    // The wrapper measures the current text and leaves only numeric glyph
    // asc/descent hints on the canvas.  Keeping the text out of this diagnostic
    // path means the adapter does not retain body text after the draw call.
    function rememberGlyphMetrics(text) {
      try {
        const m = nativeTextMetrics(text);
        if (!m) return;
        const ascent = Number(m.actualBoundingBoxAscent) || 0;
        const descent = Number(m.actualBoundingBoxDescent) || 0;
        if (ascent > 0 || descent > 0) {
          canvas.__wxrGlyphMetrics = { ascent, descent };
        }
      } catch (_) {}
    }

    function mapY(y) {
      if (canvas.__wxrCanvasSize &&
          (canvas.__wxrCanvasSize.w !== canvas.width || canvas.__wxrCanvasSize.h !== canvas.height)) {
        canvas.__wxrLineState = null;
        canvas.__wxrCanvasSize = { w: canvas.width, h: canvas.height };
      } else if (!canvas.__wxrCanvasSize) {
        canvas.__wxrCanvasSize = { w: canvas.width, h: canvas.height };
      }
      const fontSize = Number(state.fontSize);
      const lineHeight = Number(state.lineHeight);
      const configured = fontSize > 0 && lineHeight > 0 ? fontSize * lineHeight : 0;
      if (!configured) return y;

      const hint = canvas.__wxrGlyphMetrics || null;
      const ascent = Math.max(fontSize * 0.8, Number(hint && hint.ascent) || 0);
      const descent = Math.max(fontSize * 0.2, Number(hint && hint.descent) || 0);
      const glyphHeight = Math.max(fontSize + 1, ascent + descent + 1);
      // A line-height smaller than the glyph box would overlap even if the
      // observed baseline distance were preserved.  Clamp to the safe glyph
      // box and report the clamp instead of pretending the configured value was
      // applied.
      const desired = Math.max(configured, glyphHeight);
      const bounds = typeof userBounds === 'function'
        ? userBounds()
        : { left: 0, right: canvas.width, top: 0, bottom: canvas.height };

      const st = canvas.__wxrLineState;
      if (!st) {
        const firstTop = y - ascent;
        canvas.__wxrLineState = {
          lastY: y,
          lastMapped: y,
          offset: 0,
          clamped: 0,
          reportedClamps: 0,
          disabled: firstTop < bounds.top - 0.5,
          reason: firstTop < bounds.top - 0.5 ? 'glyph-clipped-at-first-baseline' : '',
          firstMapped: y,
          firstAscent: ascent,
          firstDescent: descent,
          glyphHeight,
          policyChecked: false,
        };
        return y;
      }
      if (y < st.lastY - 0.5) {
        // A new page/anchor resets the local line grid.
        st.lastY = y;
        st.lastMapped = y;
        st.offset = 0;
        st.disabled = false;
        st.reason = '';
        st.policyChecked = false;
        st.firstMapped = y;
        st.firstAscent = ascent;
        st.firstDescent = descent;
        st.glyphHeight = glyphHeight;
        return y;
      }

      const newLine = y > st.lastY + 0.5;
      if (!newLine) {
        // Repeated fillText calls for the same baseline (common when the page
        // draws glyph-by-glyph) must not drift.  They share the line mapping.
        const same = y + st.offset;
        if (!Number.isFinite(same)) return y;
        return Math.max(bounds.top, Math.min(bounds.bottom, same));
      }

      const observed = y - st.lastY;
      st.glyphHeight = Math.max(st.glyphHeight || 0, glyphHeight);
      if (!st.disabled && !st.policyChecked && observed > 0.5) {
        // Before applying the first increased line spacing, estimate whether a
        // full page at the original spacing could still fit at the desired
        // spacing.  If not, keep the official baselines for this canvas.  We
        // cannot reconstitute already-painted lines, so this check is done on
        // the first observed line pair and is deliberately conservative.
        const available = (bounds.bottom - st.firstDescent) - (st.firstMapped - st.firstAscent);
        const maxAtOriginal = Math.floor(available / observed) + 1;
        const maxAtDesired = Math.floor(available / desired) + 1;
        st.policy = {
          observed,
          desired,
          available,
          maxAtOriginal,
          maxAtDesired,
          bottom: bounds.bottom,
        };
        if (desired > observed + 0.5 && maxAtDesired < maxAtOriginal) {
          st.disabled = true;
          st.reason = 'insufficient-canvas';
        }
        if (available < desired) {
          st.disabled = true;
          st.reason = 'insufficient-canvas';
        }
        st.policyChecked = true;
      }

      st.lastY = y;
      if (st.disabled) {
        // Safe fallback: preserve the official baseline sequence rather than
        // stacking every later line on the last paintable row.  The report
        // records this as an adaptation gap, not as pagination.
        st.lastMapped = y;
        return y;
      }

      const delta = desired - observed;
      if (Math.abs(delta) > 0.5) st.offset += delta;
      let mapped = y + st.offset;
      const minNext = st.lastMapped + st.glyphHeight;
      if (mapped < minNext) {
        mapped = minNext;
        st.offset = mapped - y;
        st.clamped += 1;
      }
      if (mapped - ascent < bounds.top) {
        mapped = bounds.top + ascent;
        st.offset = mapped - y;
        st.clamped += 1;
      }
      if (mapped + descent > bounds.bottom) {
        // The conservative preflight should prevent this.  If a later line has
        // a larger glyph than the first, stop adapting future lines and keep
        // this one inside the bitmap; the caller must report the gap rather
        // than treat the clamped line as a full reflow.
        mapped = bounds.bottom - descent;
        st.offset = mapped - y;
        st.disabled = true;
        st.reason = 'glyph-bounds-fallback';
        st.clamped += 1;
      }
      if (!Number.isFinite(mapped)) {
        st.disabled = true;
        st.reason = 'non-finite-baseline';
        mapped = y;
      }
      st.lastMapped = mapped;
      if (st.clamped !== st.reportedClamps) {
        canvas.__wxrLayoutClamps = Number(canvas.__wxrLayoutClamps || 0) +
          (st.clamped - st.reportedClamps);
        st.reportedClamps = st.clamped;
      }
      return mapped;
    }

    function effectiveDirection() {
      const raw = String(ctx.direction || '').toLowerCase();
      if (raw === 'rtl' || raw === 'ltr') return raw;
      try {
        const view = canvas.ownerDocument && canvas.ownerDocument.defaultView;
        const style = view && view.getComputedStyle(canvas);
        if (style && (style.direction === 'rtl' || style.direction === 'ltr')) {
          return style.direction;
        }
      } catch (_) {}
      return 'ltr';
    }

    function effectiveAlign() {
      const raw = String(ctx.textAlign || 'start').toLowerCase();
      const dir = effectiveDirection();
      if (raw === 'start') return dir === 'rtl' ? 'right' : 'left';
      if (raw === 'end') return dir === 'rtl' ? 'left' : 'right';
      return raw;
    }

    function isRtlText(text) {
      // Per-character drawing breaks Arabic/Hebrew shaping and bidi order.
      // `start`/`end` follow ctx.direction, not the script's usual direction.
      if (effectiveDirection() === 'rtl') return true;
      return /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(String(text));
    }

    function textWidth(text) {
      const raw = String(text);
      const rtlRun = isRtlText(raw);
      const base = nativeTextWidth(raw);
      const spacing = Number(state.letterSpacing) || 0;
      const count = Array.from(raw).length;
      if (Math.abs(spacing) < 0.01 || count < 1 || rtlRun) return base;
      return base + spacing * (count - 1);
    }

    function userBounds() {
      // Canvas width/height are bitmap pixels, while fillText x/y are in the
      // current user space.  Invert the active transform before comparing the
      // two; otherwise a 2x DPI/scale transform lets padding push glyphs past
      // the visible bitmap while a bitmap-width comparison says they fit.
      const fallback = { left: 0, right: canvas.width, top: 0, bottom: canvas.height };
      try {
        if (typeof ctx.getTransform !== 'function') return fallback;
        const t = ctx.getTransform();
        if (!t) return fallback;
        const det = t.a * t.d - t.b * t.c;
        if (!Number.isFinite(det) || Math.abs(det) < 1e-9) return fallback;
        const inv = {
          a: t.d / det,
          b: -t.b / det,
          c: -t.c / det,
          d: t.a / det,
          e: (t.c * t.f - t.d * t.e) / det,
          f: (t.b * t.e - t.a * t.f) / det,
        };
        const points = [
          [0, 0], [canvas.width, 0], [0, canvas.height], [canvas.width, canvas.height],
        ].map(([px, py]) => ({
          x: inv.a * px + inv.c * py + inv.e,
          y: inv.b * px + inv.d * py + inv.f,
        }));
        const xs = points.map((p) => p.x);
        const ys = points.map((p) => p.y);
        return {
          left: Math.min.apply(null, xs),
          right: Math.max.apply(null, xs),
          top: Math.min.apply(null, ys),
          bottom: Math.max.apply(null, ys),
        };
      } catch (_) {
        return fallback;
      }
    }

    function drawSpacedText(orig, text, x, y, maxWidth) {
      const spacing = Number(state.letterSpacing) || 0;
      const raw = String(text);
      const rtlRun = isRtlText(raw);
      if (Math.abs(spacing) < 0.01 || rtlRun) {
        if (maxWidth === undefined) return orig.call(ctx, raw, x, y);
        return orig.call(ctx, raw, x, y, maxWidth);
      }
      const chars = Array.from(raw);
      if (!chars.length) return;
      const widths = chars.map((ch) => textWidth(ch));
      const total = widths.reduce((a, b) => a + b, 0) + spacing * (chars.length - 1);
      // Canvas maxWidth compresses a whole string.  Per-character drawing does
      // not have an equivalent; fall back to the original string so a caller's
      // maxWidth is never silently discarded.
      if (maxWidth !== undefined && total > maxWidth) {
        return orig.call(ctx, raw, x, y, maxWidth);
      }
      const oldAlign = ctx.textAlign;
      const oldDirection = ctx.direction;
      const align = effectiveAlign();
      try {
        // The per-character coordinates are absolute user-space positions.
        // Use 'left' so each glyph is not centered/right-aligned a second time.
        ctx.textAlign = 'left';
        let cursor = x;
        if (align === 'center') cursor = x - total / 2;
        else if (align === 'right') cursor = x - total;
        for (let i = 0; i < chars.length; i += 1) {
          orig.call(ctx, chars[i], cursor, y);
          cursor += widths[i] + spacing;
        }
      } finally {
        try { ctx.textAlign = oldAlign; } catch (_) {}
        try { ctx.direction = oldDirection; } catch (_) {}
      }
    }

    function mappedX(x, text, maxWidth) {
      // Keep the official margin as the origin and apply only the user's delta;
      // this avoids shifting every line by the default padding twice.
      const delta = Number(state.padding) - DEFAULTS.padding;
      let next = Math.abs(delta) < 0.01 ? x : x + delta;
      const width = textWidth(text);
      const limit = maxWidth === undefined ? width : Math.min(width, maxWidth);
      // Clamp the actual glyph box in user space, not just the anchor.  A
      // right-aligned line anchored near the right edge is already inside;
      // shifting its anchor by a full text width would add a false margin.
      const align = effectiveAlign();
      const bounds = userBounds();
      const left = () => {
        if (align === 'center') return next - limit / 2;
        if (align === 'right') return next - limit;
        return next;
      };
      const l = left();
      if (limit > 0 && l + limit > bounds.right) next -= l + limit - bounds.right;
      if (limit > 0 && left() < bounds.left) next += bounds.left - left();
      if (next < bounds.left) next = bounds.left;
      return next;
    }

    ctx.fillText = function (text, x, y, maxWidth) {
      if (!isReaderCanvas(canvas)) return origFillText.call(ctx, text, x, y, maxWidth);
      if (safeCanvasLayout()) {
        // Narrow window: official glyph coordinates and hit-test/selection are
        // the only reliable contract we have.  Keep them untouched; only the
        // user's text colour is safe to apply without a layout reflow.
        canvas.__wxrSafeLayout = true;
        canvas.__wxrSafeLayoutReason = layoutFit(state).reason;
        markText();
        return withReaderColor(() => {
          if (maxWidth === undefined) return origFillText.call(ctx, text, x, y);
          return origFillText.call(ctx, text, x, y, maxWidth);
        });
      }
      canvas.__wxrSafeLayout = false;
      return withReaderStyle(() => {
        markText();
        rememberGlyphMetrics(text);
        const mappedY = mapY(y);
        const mappedXValue = mappedX(x, text, maxWidth);
        drawSpacedText(origFillText, text, mappedXValue, mappedY, maxWidth);
      });
    };

    ctx.strokeText = function (text, x, y, maxWidth) {
      if (!isReaderCanvas(canvas)) return origStrokeText.call(ctx, text, x, y, maxWidth);
      if (safeCanvasLayout()) {
        canvas.__wxrSafeLayout = true;
        canvas.__wxrSafeLayoutReason = layoutFit(state).reason;
        markText();
        return withReaderColor(() => {
          if (maxWidth === undefined) return origStrokeText.call(ctx, text, x, y);
          return origStrokeText.call(ctx, text, x, y, maxWidth);
        });
      }
      canvas.__wxrSafeLayout = false;
      return withReaderStyle(() => {
        markText();
        rememberGlyphMetrics(text);
        const mappedY = mapY(y);
        const mappedXValue = mappedX(x, text, maxWidth);
        drawSpacedText(origStrokeText, text, mappedXValue, mappedY, maxWidth);
      });
    };

    ctx.measureText = function (text) {
      if (!isReaderCanvas(canvas)) return origMeasureText.call(ctx, text);
      if (safeCanvasLayout()) return origMeasureText.call(ctx, text);
      const raw = String(text);
      const rtlRun = isRtlText(raw);
      return withReaderStyle(() => {
        const metrics = origMeasureText.call(ctx, text);
        const base = nativeTextWidth(raw);
        const spacing = Number(state.letterSpacing) || 0;
        const count = Array.from(raw).length;
        let width = base;
        if (Math.abs(spacing) >= 0.01 && count > 0 && !rtlRun) {
          width = base + spacing * (count - 1);
        }
        if (Math.abs(metrics.width - width) < 0.01) return metrics;
        const copy = Object.create(metrics);
        Object.defineProperty(copy, 'width', {
          value: width,
          enumerable: true,
          configurable: true,
        });
        return copy;
      });
    };

    ctx.save = function () {
      canvas.__wxrClipStack.push(!!canvas.__wxrClipActive);
      return origSave.call(ctx);
    };

    ctx.restore = function () {
      const previous = canvas.__wxrClipStack.pop();
      if (previous !== undefined) canvas.__wxrClipActive = previous;
      return origRestore.call(ctx);
    };

    ctx.clip = function (...args) {
      canvas.__wxrClipActive = true;
      return origClip.apply(ctx, args);
    };

    ctx.clearRect = function (x, y, w, h) {
      if (isReaderCanvas(canvas) && !canvas.__wxrClipActive && coversCanvas(x, y, w, h)) {
        canvas.__wxrLineState = null;
        canvas.__wxrTextDrawsSinceClear = 0;
        canvas.__wxrImageDrawsSinceClear = 0;
        canvas.__wxrBackgroundFillHandled = false;
        canvas.__wxrBackgroundFillColor = '';
      }
      return origClearRect.call(ctx, x, y, w, h);
    };

    ctx.drawImage = function (...args) {
      if (isReaderCanvas(canvas)) {
        canvas.__wxrImageDraws = Number(canvas.__wxrImageDraws || 0) + 1;
        canvas.__wxrImageDrawsSinceClear = Number(canvas.__wxrImageDrawsSinceClear || 0) + 1;
      }
      return origDrawImage.apply(ctx, args);
    };

    // The reader paints its page background as a full-canvas fillRect.  Skip
    // the first qualifying fill after a full clear (before any text/image
    // content) and later full repaints that use the same background colour;
    // the latter happens when a reader repaints without clearing first.
    // Transforms, clips, composites and image content always fall back to the
    // official drawing.
    ctx.fillRect = function (x, y, w, h) {
      const reader = isReaderCanvas(canvas);
      const full = reader && coversCanvas(x, y, w, h);
      if (!full) return origFillRect.call(ctx, x, y, w, h);
      const composite = String(ctx.globalCompositeOperation || 'source-over');
      const firstAfterClear = !canvas.__wxrBackgroundFillHandled;
      const noTextYet = Number(canvas.__wxrTextDrawsSinceClear || 0) === 0;
      const noImageYet = Number(canvas.__wxrImageDrawsSinceClear || 0) === 0;
      if (!canvas.__wxrClipActive && composite === 'source-over' && noImageYet) {
        const fillColor = canonicalColor(ctx.fillStyle);
        const backgroundColor =
          canvas.__wxrBackgroundFillColor || canonicalColor(state.backgroundColor);
        const firstBackground = firstAfterClear && noTextYet;
        const repaintOfBackground = !!fillColor && fillColor === backgroundColor;
        if (firstBackground || repaintOfBackground) {
          canvas.__wxrBackgroundFillHandled = true;
          if (firstBackground) canvas.__wxrBackgroundFillColor = fillColor;
          canvas.__wxrSkippedBackgroundFills =
            Number(canvas.__wxrSkippedBackgroundFills || 0) + 1;
          return;
        }
      }
      canvas.__wxrBackgroundFillHandled = true;
      return origFillRect.call(ctx, x, y, w, h);
    };
  }

  function patchCanvas() {
    if (!canvasHookAllowed()) return;
    const proto = window.HTMLCanvasElement && window.HTMLCanvasElement.prototype;
    if (!proto || proto.__wxreaderPatched) return;
    proto.__wxreaderPatched = true;
    const origGetContext = proto.getContext;
    proto.getContext = function (type, ...args) {
      const ctx = origGetContext.call(this, type, ...args);
      if (String(type).indexOf('2d') === 0 && ctx) hookContext(ctx, this);
      return ctx;
    };
  }
