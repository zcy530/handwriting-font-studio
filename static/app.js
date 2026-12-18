/* =========================================================
   笔迹工坊 · iPad 手写造字前端引擎
   - 120Hz/240Hz Apple Pencil 压感平滑笔迹 + 防手掌误触
   - 零导入导出：落笔自动实时同步到 Mac 硬盘
   - 一键编译真实 .ttf + 实时 @font-face 渲染 + iPad 一键安装
   ========================================================= */

(() => {
  const CANVAS_SIZE = 600;

  // Curated character packs (deduplicated)
  const dedupe = (str) => Array.from(new Set(Array.from(str)));

  const PACKS = [
    { id: "digits", label: "123 数字", chars: dedupe("0123456789") },
    { id: "upper", label: "ABC 大写", chars: dedupe("ABCDEFGHIJKLMNOPQRSTUVWXYZ") },
    { id: "lower", label: "abc 小写", chars: dedupe("abcdefghijklmnopqrstuvwxyz") },
    {
      id: "punct",
      label: "!?。标点",
      chars: dedupe("，。！？、；：“”‘’（）【】《》—…·.,!?:;'\"()+-=/@#%&~"),
    },
    {
      id: "cjk_core",
      label: "核心汉字 50",
      chars: dedupe(
        "的一是不了在人有我他这个们中来上大为和国地到以说时要就出会可也你对生能而子那得于着下自之年过发后作里"
      ),
    },
    {
      id: "cjk_more",
      label: "常用汉字 150",
      chars: dedupe(
        "用道行所然家种事成方多经么去法学如都同现当没动面起看定天分还进好小部其些主样理心她本前开但因只从想实日军者意无力它与长把机十民第公此已工使情明性知全三又关点正业外将两高间由问很最重并物手应战向头文体政美相见被利什二等产或新己制身果加西斯月话合回特代内信表化老给世位次度门任常先海通教儿原东声提立及比员解水名真论处走义各入几口认条平系气题活尔更别打女变四神总何电数安少报才结反受目太量再感建务做接必场件计管期市直德资命山金指克许统区保至队形社便空决治展马科司五基眼书非则听白却界达光放强即像难且权思王象完设式色路记南品住告类求据程北边死张该交规万取拉格望觉术领共确传师观清今切院让识候带导争运笑飞风步改收根干造言联持组每济车亲极林服快办议往元英士证近失转夫令准布始怎呢存未远叫台单影具罗字爱击流备兵连调深商算质团红集百需价花党华城石级整府离况亚请技际约示复病息究线似官火断精满支视消越器容照须九增研写称企八功吗包片史委乎查轻易早曾除农找装广显吧阿李标谈吃图念六引历首医局突专费号另周较注语仅考落青随选列武"
      ).slice(0, 150),
    },
    {
      id: "custom",
      label: "✍️ 贴文案补字",
      chars: dedupe("用AI做一套属于自己的手写体！Hello2026"),
    },
  ];

  const FULLWIDTH_PUNCT = new Set(
    Array.from("，。！？、；：“”‘’（）【】《》—…·～￥「」『』〈〉〔〕—―")
  );

  function isFullwidth(ch) {
    if (!ch) return true;
    if (FULLWIDTH_PUNCT.has(ch)) return true;
    const cp = ch.codePointAt(0);
    return (
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0xff00 && cp <= 0xffef)
    );
  }

  const BRUSH_PRESETS = {
    fountain: { name: "圆润钢笔", size: 22, thinning: 0.42, streamline: 0.48, taper: 12 },
    calligraphy: { name: "秀丽笔", size: 28, thinning: 0.72, streamline: 0.42, taper: 20 },
    marker: { name: "马克笔", size: 24, thinning: 0.08, streamline: 0.55, taper: 4 },
    fineliner: { name: "细签字笔", size: 14, thinning: 0.22, streamline: 0.5, taper: 8 },
  };

  // Global app state
  const state = {
    packId: "digits",
    charIndex: 0,
    savedMap: {}, // codepoint string -> { char, codepoint, svg_path, stroke_count, updated_at }
    currentStrokes: [], // [{ points: [[x,y,p],...], brush: {...} }]
    activeStroke: null,
    activePointerId: null,
    brushPreset: "fountain",
    brushSize: 22,
    showGuide: true,
    pencilOnly: false,
    skipDone: false,
    soundEnabled: false,
    lanUrl: "",
    meta: {},
    baseFonts: [],
    loadedFontFamily: null,
    saveTimer: null,
    audioCtx: null,
  };

  // DOM refs
  const $ = (id) => document.getElementById(id);
  const guideCanvas = $("guideCanvas");
  const drawCanvas = $("drawCanvas");
  const guideCtx = guideCanvas.getContext("2d");
  const drawCtx = drawCanvas.getContext("2d");

  // Setup crisp Retina backing store for canvases
  function setupCanvasDPI() {
    const dpr = Math.min(window.devicePixelRatio || 2, 3);
    [guideCanvas, drawCanvas].forEach((cvs) => {
      cvs.width = CANVAS_SIZE * dpr;
      cvs.height = CANVAS_SIZE * dpr;
      const ctx = cvs.getContext("2d");
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    });
  }

  /* =========================================================
     Smooth Variable-Radius Capsule Chain Ink Engine
     (Exact tangent-bridged circles — mathematically immune to
      start/end notches, sharp-turn bowties, or loop gaps!)
     ========================================================= */
  function strokePointsToCircles(rawPoints, brushCfg) {
    if (!rawPoints || rawPoints.length === 0) return [];
    const size = brushCfg.size || 22;
    const thinning = brushCfg.thinning ?? 0.42;
    const streamline = brushCfg.streamline ?? 0.48;
    const preset = brushCfg.preset || "fountain";

    // Floor Apple Pencil's light touchdown value so stroke starts stay lush and full
    const minPFloor = preset === "calligraphy" ? 0.16 : 0.30;
    const alpha = 1 - streamline * 0.68;

    let sx = rawPoints[0][0];
    let sy = rawPoints[0][1];
    let sp = Math.max(minPFloor, rawPoints[0][2] ?? 0.5);
    const pts = [{ x: sx, y: sy, p: sp, dist: 0 }];
    let totalLen = 0;

    for (let i = 1; i < rawPoints.length; i++) {
      const rx = rawPoints[i][0];
      const ry = rawPoints[i][1];
      const rp = Math.max(minPFloor, rawPoints[i][2] ?? 0.5);
      sx += (rx - sx) * alpha;
      sy += (ry - sy) * alpha;
      sp += (rp - sp) * 0.25;

      const prev = pts[pts.length - 1];
      const d = Math.hypot(sx - prev.x, sy - prev.y);
      if (d >= 2.8 || i === rawPoints.length - 1) {
        totalLen += d;
        pts.push({ x: sx, y: sy, p: sp, dist: totalLen });
      }
    }

    return pts.map((pt) => {
      const pClamped = Math.max(0.10, Math.min(1.0, pt.p));
      let r = (size * 0.5) * (1 - thinning * (0.58 - pClamped));
      if (preset === "calligraphy" && totalLen > 20) {
        const tEnd = Math.min(1, (totalLen - pt.dist) / 22);
        r *= 0.62 + 0.38 * Math.sin(tEnd * Math.PI * 0.5);
      }
      r = Math.max(2.2, Math.min(size * 0.9, r));
      return { x: pt.x, y: pt.y, r };
    });
  }

  function drawStrokeCapsules(ctx, stroke) {
    const circles = strokePointsToCircles(stroke.points, stroke.brush || {});
    if (!circles.length) return;

    const c0 = circles[0];
    ctx.beginPath();
    ctx.arc(c0.x, c0.y, c0.r, 0, Math.PI * 2);
    ctx.fill();

    for (let i = 0; i < circles.length - 1; i++) {
      const a = circles[i];
      const b = circles[i + 1];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.hypot(dx, dy);

      ctx.beginPath();
      ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
      ctx.fill();

      if (d > Math.abs(b.r - a.r) + 0.01) {
        const theta = Math.atan2(dy, dx);
        const cosA = Math.max(-1, Math.min(1, (a.r - b.r) / d));
        const alpha = Math.acos(cosA);
        const a1 = theta + alpha;
        const a2 = theta - alpha;
        ctx.beginPath();
        ctx.moveTo(a.x + Math.cos(a1) * a.r, a.y + Math.sin(a1) * a.r);
        ctx.lineTo(b.x + Math.cos(a1) * b.r, b.y + Math.sin(a1) * b.r);
        ctx.lineTo(b.x + Math.cos(a2) * b.r, b.y + Math.sin(a2) * b.r);
        ctx.lineTo(a.x + Math.cos(a2) * a.r, a.y + Math.sin(a2) * a.r);
        ctx.closePath();
        ctx.fill();
      }
    }
  }

  // Lightweight instant SVG stroke preview while waiting ~10ms for exact backend union SVG
  function strokesToQuickSvgMarkup(strokes, color = "#25334a") {
    const els = [];
    for (const s of strokes) {
      const circles = strokePointsToCircles(s.points, s.brush || {});
      if (!circles.length) continue;
      if (circles.length === 1) {
        const c = circles[0];
        els.push(`<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${c.r.toFixed(1)}" fill="${color}"/>`);
      } else {
        const avgW = (circles.reduce((acc, c) => acc + c.r, 0) / circles.length) * 2;
        const d = circles
          .map((c, idx) => `${idx === 0 ? "M" : "L"} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
          .join(" ");
        els.push(
          `<path d="${d}" fill="none" stroke="${color}" stroke-width="${avgW.toFixed(1)}" stroke-linecap="round" stroke-linejoin="round"/>`
        );
      }
    }
    return els.join("");
  }

  /* =========================================================
     Canvas Guide Grid & Ink Rendering
     ========================================================= */
  function getCurrentPack() {
    return PACKS.find((p) => p.id === state.packId) || PACKS[0];
  }

  function getCurrentChar() {
    const pack = getCurrentPack();
    if (!pack.chars.length) return "0";
    if (state.charIndex >= pack.chars.length) state.charIndex = 0;
    return pack.chars[state.charIndex];
  }

  function drawGuideLayer() {
    const ctx = guideCtx;
    ctx.clearRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
    const ch = getCurrentChar();
    const full = isFullwidth(ch);

    // Subtle misty-blue paper background
    ctx.fillStyle = "#f6faff";
    ctx.fillRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);

    if (full) {
      // CJK 米字格 matching exact 50..550 -> 0..1000 UPM Em box
      ctx.strokeStyle = "#b5cff6";
      ctx.lineWidth = 2;
      ctx.setLineDash([]);
      ctx.strokeRect(50, 50, 500, 500);

      // Inner safe guide box (subtle)
      ctx.strokeStyle = "#dce9fc";
      ctx.lineWidth = 1.2;
      ctx.setLineDash([6, 6]);
      ctx.strokeRect(90, 90, 420, 420);

      // Crosshairs + diagonals
      ctx.strokeStyle = "#c9defa";
      ctx.lineWidth = 1.3;
      ctx.setLineDash([7, 7]);
      ctx.beginPath();
      ctx.moveTo(300, 50);
      ctx.lineTo(300, 550);
      ctx.moveTo(50, 300);
      ctx.lineTo(550, 300);
      ctx.stroke();

      ctx.strokeStyle = "#dceafa";
      ctx.beginPath();
      ctx.moveTo(50, 50);
      ctx.lineTo(550, 550);
      ctx.moveTo(550, 50);
      ctx.lineTo(50, 550);
      ctx.stroke();
      ctx.setLineDash([]);
    } else {
      // Latin / Digit 四线三格 matching exact LXGWWenKai metrics!
      // Cap height y=135 (font 710), x-height y=250 (font 480), Baseline y=490 (font 0), Descender y=580 (font -180)
      const drawHLine = (y, color, width, dash = [], label = "") => {
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.setLineDash(dash);
        ctx.beginPath();
        ctx.moveTo(36, y);
        ctx.lineTo(564, y);
        ctx.stroke();
        ctx.setLineDash([]);
        if (label) {
          ctx.fillStyle = "#95a7c4";
          ctx.font = "600 13px -apple-system, sans-serif";
          ctx.textAlign = "left";
          ctx.textBaseline = "bottom";
          ctx.fillText(label, 40, y - 4);
        }
      };

      // Center vertical guide
      ctx.strokeStyle = "#e5edf8";
      ctx.lineWidth = 1.2;
      ctx.setLineDash([6, 6]);
      ctx.beginPath();
      ctx.moveTo(300, 80);
      ctx.lineTo(300, 580);
      ctx.stroke();
      ctx.setLineDash([]);

      drawHLine(135, "#c5d6f2", 1.6, [], "大写 / 数字顶线");
      drawHLine(250, "#d7e3f6", 1.4, [7, 6], "小写中线");
      drawHLine(490, "#7ea3df", 2.4, [], "基线（字母落脚处）");
      drawHLine(580, "#dde6f5", 1.4, [5, 5], "g/p/y 下伸线");
    }

    // Translucent tracing reference glyph
    if (state.showGuide) {
      ctx.save();
      ctx.fillStyle = "rgba(60, 85, 125, 0.11)";
      ctx.textAlign = "center";
      if (full) {
        ctx.font = '400 410px "Kaiti SC", "STKaiti", "PingFang SC", serif';
        ctx.textBaseline = "middle";
        ctx.fillText(ch, 300, 312);
      } else {
        ctx.font = '400 500px -apple-system, "PingFang SC", "Helvetica Neue", sans-serif';
        ctx.textBaseline = "alphabetic";
        ctx.fillText(ch, 300, 490);
      }
      ctx.restore();
    }
  }

  function redrawInkLayer() {
    drawCtx.clearRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
    drawCtx.fillStyle = "#1f2a3c";

    for (const stroke of state.currentStrokes) {
      drawStrokeCapsules(drawCtx, stroke);
    }
    if (state.activeStroke) {
      drawStrokeCapsules(drawCtx, state.activeStroke);
    }
  }

  /* =========================================================
     Apple Pencil & Pointer Event Handling
     ========================================================= */
  function getCanvasCoords(e) {
    const rect = drawCanvas.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * CANVAS_SIZE;
    const y = ((e.clientY - rect.top) / rect.height) * CANVAS_SIZE;
    return [x, y];
  }

  function computePressure(e, prevPt) {
    if (e.pointerType === "pen") {
      // Apple Pencil gives smooth real pressure [0..1]
      return Math.max(0.08, Math.min(1.0, e.pressure > 0 ? e.pressure : 0.5));
    }
    // Simulated subtle velocity pressure for mouse / finger testing
    if (!prevPt) return 0.55;
    const [x, y] = getCanvasCoords(e);
    const speed = Math.hypot(x - prevPt[0], y - prevPt[1]);
    const simulated = 0.72 - Math.min(0.38, speed * 0.012);
    return Math.max(0.25, Math.min(0.8, simulated));
  }

  function getActiveBrushConfig() {
    const preset = BRUSH_PRESETS[state.brushPreset] || BRUSH_PRESETS.fountain;
    return {
      preset: state.brushPreset,
      size: state.brushSize,
      thinning: preset.thinning,
      streamline: preset.streamline,
      taper: preset.taper,
    };
  }

  function onPointerDown(e) {
    // Auto-enable palm rejection the first time Apple Pencil touches screen!
    if (e.pointerType === "pen" && !state.pencilOnly && !localStorage.getItem("myfont_pencil_manual")) {
      state.pencilOnly = true;
      updateToggleButtons();
    }
    if (state.pencilOnly && e.pointerType !== "pen") {
      return;
    }
    if (state.activePointerId !== null) return;

    e.preventDefault();
    drawCanvas.setPointerCapture(e.pointerId);
    state.activePointerId = e.pointerId;

    const [x, y] = getCanvasCoords(e);
    const p = computePressure(e, null);
    state.activeStroke = {
      brush: getActiveBrushConfig(),
      points: [[+x.toFixed(2), +y.toFixed(2), +p.toFixed(3)]],
    };
    redrawInkLayer();
  }

  function onPointerMove(e) {
    if (state.activePointerId !== e.pointerId || !state.activeStroke) return;
    e.preventDefault();

    const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    const pts = state.activeStroke.points;
    for (const ev of events) {
      const [x, y] = getCanvasCoords(ev);
      const prev = pts[pts.length - 1];
      if (!prev || Math.hypot(x - prev[0], y - prev[1]) >= 1.2) {
        const p = computePressure(ev, prev);
        pts.push([+x.toFixed(2), +y.toFixed(2), +p.toFixed(3)]);
      }
    }
    redrawInkLayer();
  }

  function onPointerUp(e) {
    if (state.activePointerId !== e.pointerId) return;
    e.preventDefault();
    state.activePointerId = null;
    if (state.activeStroke) {
      state.currentStrokes.push(state.activeStroke);
      state.activeStroke = null;
      redrawInkLayer();
      playSoftTick(520, 0.035);
      scheduleAutoSave();
    }
  }

  // Prevent iOS Safari bounce/gesture scrolling on canvas
  drawCanvas.addEventListener("pointerdown", onPointerDown, { passive: false });
  drawCanvas.addEventListener("pointermove", onPointerMove, { passive: false });
  drawCanvas.addEventListener("pointerup", onPointerUp, { passive: false });
  drawCanvas.addEventListener("pointercancel", onPointerUp, { passive: false });
  drawCanvas.addEventListener("touchstart", (e) => e.preventDefault(), { passive: false });

  /* =========================================================
     Gentle Therapeutic Sound Effect (Optional Web Audio)
     ========================================================= */
  function playSoftTick(freq = 560, dur = 0.045) {
    if (!state.soundEnabled) return;
    try {
      if (!state.audioCtx) {
        state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      }
      const ctx = state.audioCtx;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, ctx.currentTime);
      gain.gain.setValueAtTime(0.06, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + dur);
    } catch (_) {}
  }

  /* =========================================================
     Auto-Sync Save & Load with Mac Backend
     ========================================================= */
  function setSyncState(mode, text) {
    const dot = $("syncDot");
    dot.className = "sync-dot" + (mode === "saving" ? " saving" : mode === "offline" ? " offline" : "");
    $("syncText").textContent = text;
  }

  let toastTimer = null;
  function flashSavedToast(msg = "已存 Mac ✓") {
    const el = $("savedToast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 1100);
  }

  function scheduleAutoSave() {
    clearTimeout(state.saveTimer);
    const ch = getCurrentChar();
    const cp = ch.codePointAt(0);
    if (state.currentStrokes.length > 0) {
      state.savedMap[String(cp)] = {
        char: ch,
        codepoint: cp,
        svg_path: state.savedMap[String(cp)]?.svg_path || "",
        quick_svg: strokesToQuickSvgMarkup(state.currentStrokes),
        stroke_count: state.currentStrokes.length,
        updated_at: Date.now() / 1000,
      };
    } else {
      delete state.savedMap[String(cp)];
    }
    renderCharGridTile(cp);
    updateCounters();
    renderLivePreview();

    state.saveTimer = setTimeout(() => persistCurrentGlyph(ch, cp), 220);
  }

  async function persistCurrentGlyph(ch = null, cp = null) {
    clearTimeout(state.saveTimer);
    const targetChar = ch || getCurrentChar();
    const targetCp = cp ?? targetChar.codePointAt(0);
    const strokesSnapshot = state.currentStrokes;

    setSyncState("saving", "正在同步到 Mac...");
    try {
      const res = await fetch("/api/glyph", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          char: targetChar,
          codepoint: targetCp,
          strokes: strokesSnapshot,
          brush: getActiveBrushConfig(),
        }),
      });
      if (!res.ok) throw new Error("save failed");
      const data = await res.json();
      setSyncState("ok", "已实时同步到 Mac");
      if (data.saved && data.svg_path) {
        state.savedMap[String(targetCp)] = {
          char: targetChar,
          codepoint: targetCp,
          svg_path: data.svg_path,
          stroke_count: strokesSnapshot.length,
          updated_at: data.updated_at,
        };
        renderCharGridTile(targetCp);
        renderLivePreview();
        flashSavedToast("已存 Mac ✓");
      } else if (data.deleted) {
        delete state.savedMap[String(targetCp)];
        renderCharGridTile(targetCp);
        renderLivePreview();
      }
      updateCounters();
    } catch (err) {
      setSyncState("offline", "连接断开，请检查同 Wi-Fi");
    }
  }

  async function loadCurrentGlyphFromMac() {
    const ch = getCurrentChar();
    const cp = ch.codePointAt(0);
    state.currentStrokes = [];
    state.activeStroke = null;
    drawGuideLayer();
    redrawInkLayer();
    updateStageHeader();

    if (state.savedMap[String(cp)]) {
      try {
        const res = await fetch(`/api/glyph/${cp}`);
        const data = await res.json();
        if (data.exists && Array.isArray(data.strokes)) {
          // Ensure user didn't already switch away while loading
          if (getCurrentChar() === ch) {
            state.currentStrokes = data.strokes;
            redrawInkLayer();
          }
        }
      } catch (_) {}
    }
  }

  /* =========================================================
     Navigation & UI Rendering
     ========================================================= */
  function renderPackTabs() {
    const container = $("packTabs");
    container.innerHTML = "";
    for (const pack of PACKS) {
      const done = pack.chars.filter((c) => state.savedMap[String(c.codePointAt(0))]).length;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pack-tab" + (pack.id === state.packId ? " active" : "");
      btn.innerHTML = `<span>${pack.label}</span><span class="tab-count">${done}/${pack.chars.length}</span>`;
      btn.addEventListener("click", () => selectPack(pack.id));
      container.appendChild(btn);
    }
  }

  function updateCounters() {
    $("totalSavedCount").textContent = Object.keys(state.savedMap).length;
    renderPackTabs();
    const pack = getCurrentPack();
    const done = pack.chars.filter((c) => state.savedMap[String(c.codePointAt(0))]).length;
    $("currentPackProgress").textContent = `本组已完成 ${done} / ${pack.chars.length}（第 ${state.charIndex + 1} 格）`;
    $("gridPackTitle").textContent = pack.label;
    $("gridPackStat").textContent = `${done} / ${pack.chars.length}`;
  }

  function updateStageHeader() {
    const ch = getCurrentChar();
    const pack = getCurrentPack();
    $("currentCharBadge").textContent = ch;
    $("currentCharTitle").textContent = `${pack.label} · 「${ch}」`;
    updateCounters();
  }

  function renderCharGrid() {
    const pack = getCurrentPack();
    const grid = $("charGrid");
    grid.innerHTML = "";

    pack.chars.forEach((ch, idx) => {
      const cp = ch.codePointAt(0);
      const saved = state.savedMap[String(cp)];
      const tile = document.createElement("button");
      tile.type = "button";
      tile.className = "char-tile" + (saved ? " done" : "") + (idx === state.charIndex ? " active" : "");
      tile.dataset.cp = String(cp);
      tile.dataset.idx = String(idx);

      if (saved && (saved.quick_svg || saved.svg_path)) {
        const inner = saved.quick_svg
          ? saved.quick_svg
          : `<path d="${saved.svg_path}" fill="#25334a" fill-rule="evenodd"/>`;
        tile.innerHTML = `<svg viewBox="0 0 600 600">${inner}</svg><span class="tile-tag">${escapeHtml(ch)}</span>`;
      } else {
        tile.innerHTML = `<span class="tile-placeholder">${escapeHtml(ch)}</span>`;
      }

      tile.addEventListener("click", async () => {
        if (idx === state.charIndex) return;
        await flushPendingSave();
        state.charIndex = idx;
        renderCharGridActive();
        await loadCurrentGlyphFromMac();
      });
      grid.appendChild(tile);
    });
    scrollActiveTileIntoView();
  }

  function renderCharGridTile(cp) {
    const tile = document.querySelector(`.char-tile[data-cp="${cp}"]`);
    if (!tile) return;
    const saved = state.savedMap[String(cp)];
    const ch = String.fromCodePoint(cp);
    tile.classList.toggle("done", !!saved);
    if (saved && (saved.quick_svg || saved.svg_path)) {
      const inner = saved.quick_svg
        ? saved.quick_svg
        : `<path d="${saved.svg_path}" fill="#25334a" fill-rule="evenodd"/>`;
      tile.innerHTML = `<svg viewBox="0 0 600 600">${inner}</svg><span class="tile-tag">${escapeHtml(ch)}</span>`;
    } else {
      tile.innerHTML = `<span class="tile-placeholder">${escapeHtml(ch)}</span>`;
    }
  }

  function renderCharGridActive() {
    document.querySelectorAll(".char-tile").forEach((el) => {
      el.classList.toggle("active", Number(el.dataset.idx) === state.charIndex);
    });
    scrollActiveTileIntoView();
  }

  function scrollActiveTileIntoView() {
    const active = document.querySelector(".char-tile.active");
    if (active) {
      active.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
    }
  }

  async function flushPendingSave() {
    if (state.saveTimer) {
      await persistCurrentGlyph();
    }
  }

  async function selectPack(packId, jumpToFirstUnwritten = false) {
    await flushPendingSave();
    state.packId = packId;
    const pack = getCurrentPack();
    $("customBar").classList.toggle("hidden", packId !== "custom");

    if (jumpToFirstUnwritten || state.skipDone) {
      const idx = pack.chars.findIndex((c) => !state.savedMap[String(c.codePointAt(0))]);
      state.charIndex = idx >= 0 ? idx : 0;
    } else {
      state.charIndex = 0;
    }
    renderPackTabs();
    renderCharGrid();
    await loadCurrentGlyphFromMac();
  }

  async function stepChar(delta) {
    await flushPendingSave();
    const pack = getCurrentPack();
    const n = pack.chars.length;
    if (!n) return;

    let nextIdx = (state.charIndex + delta + n) % n;
    if (state.skipDone) {
      for (let step = 1; step <= n; step++) {
        const cand = (state.charIndex + delta * step + n * 10) % n;
        const cp = pack.chars[cand].codePointAt(0);
        if (!state.savedMap[String(cp)]) {
          nextIdx = cand;
          break;
        }
      }
    }
    state.charIndex = nextIdx;
    playSoftTick(delta > 0 ? 660 : 440, 0.045);
    renderCharGridActive();
    await loadCurrentGlyphFromMac();
  }

  function escapeHtml(s) {
    return s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /* =========================================================
     Live Typing Preview (Instant SVG Stitch OR Real .ttf!)
     ========================================================= */
  function renderLivePreview() {
    const text = $("previewInput").value || "";
    const stage = $("previewStage");

    if (state.loadedFontFamily) {
      stage.classList.add("using-ttf");
      stage.style.fontFamily = `"${state.loadedFontFamily}", sans-serif`;
      stage.textContent = text;
      $("previewModeBadge").textContent = `真实 .ttf 渲染中`;
      $("previewNote").textContent = "你现在看到的就是刚生成的真实 .ttf 字体效果（写完新字后可再点一次生成更新）";
      return;
    }

    stage.classList.remove("using-ttf");
    stage.style.fontFamily = "";
    $("previewModeBadge").textContent = "实时笔迹预览";
    $("previewNote").textContent = "深墨色 = 你亲笔写的字，浅灰 = 暂未写（生成时自动由开源手写体兜底）";

    const frag = document.createDocumentFragment();
    for (const ch of Array.from(text)) {
      if (ch === "\n") {
        const br = document.createElement("span");
        br.className = "pv-break";
        frag.appendChild(br);
        continue;
      }
      if (ch === " ") {
        const sp = document.createElement("span");
        sp.className = "pv-space";
        frag.appendChild(sp);
        continue;
      }
      const cp = ch.codePointAt(0);
      const saved = state.savedMap[String(cp)];
      if (saved && (saved.quick_svg || saved.svg_path)) {
        const wrap = document.createElement("span");
        wrap.className = "pv-glyph";
        const vb = isFullwidth(ch) ? "40 40 520 520" : "110 80 380 510";
        const inner = saved.quick_svg
          ? saved.quick_svg
          : `<path d="${saved.svg_path}" fill="#223047" fill-rule="evenodd"/>`;
        wrap.innerHTML = `<svg viewBox="${vb}">${inner}</svg>`;
        frag.appendChild(wrap);
      } else {
        const span = document.createElement("span");
        span.className = "pv-fallback";
        span.textContent = ch;
        frag.appendChild(span);
      }
    }
    stage.innerHTML = "";
    stage.appendChild(frag);
  }

  /* =========================================================
     Build Font & Dynamic @font-face Loading
     ========================================================= */
  async function loadGeneratedFontFace(fontUrl, familyLabel) {
    const uniqueName = `MyHandPreview_${Date.now()}`;
    try {
      const face = new FontFace(uniqueName, `url(${fontUrl})`);
      await face.load();
      document.fonts.add(face);
      state.loadedFontFamily = uniqueName;
      $("ttfTestArea").style.fontFamily = `"${uniqueName}", sans-serif`;
      renderLivePreview();
    } catch (e) {
      console.warn("FontFace preview load failed:", e);
    }
  }

  async function runBuildFont() {
    await flushPendingSave();
    const btn = $("btnRunBuild");
    const fontName = $("fontNameInput").value.trim() || "SheylaHand";
    const mode = document.querySelector('input[name="buildMode"]:checked')?.value || "merge";
    const baseFont = $("baseFontSelect").value;
    const latinScale = parseFloat($("optLatinScale").value);
    const cjkScale = parseFloat($("optCjkScale").value);
    const baselineOffset = parseFloat($("optBaseline").value);
    const letterSpacing = parseFloat($("optSpacing").value);

    btn.disabled = true;
    btn.textContent = mode === "merge" ? "⏳ 正在合并本地底库并编译 .ttf..." : "⏳ 正在编译纯亲笔 .ttf...";

    try {
      const res = await fetch("/api/build", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          font_name: fontName,
          mode,
          base_font: baseFont,
          latin_scale: latinScale,
          cjk_scale: cjkScale,
          baseline_offset: baselineOffset,
          letter_spacing: letterSpacing,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        alert(data.detail || "生成失败，请检查是否已经写了至少一个字。");
        return;
      }

      const b = data.build;
      const sizeMb =
        b.size_bytes >= 1024 * 1024
          ? `${(b.size_bytes / (1024 * 1024)).toFixed(1)} MB`
          : `${Math.max(1, Math.round(b.size_bytes / 1024))} KB`;

      $("resultHeadline").textContent = `🎉 「${b.font_name}」生成成功！（耗时 ${b.elapsed_sec}s）`;
      $("resultMeta").innerHTML =
        `已写入你的亲笔字形 <strong>${b.written_glyphs}</strong> 个 · 字库总字数 <strong>${b.total_glyphs.toLocaleString()}</strong> · 文件大小 ${sizeMb}<br/>` +
        `Mac 本地已自动保存至：<code>${escapeHtml(b.path)}</code>`;

      $("btnDownloadTtf").href = b.download_url;
      $("btnDownloadTtf").download = b.filename;
      $("btnInstallIpad").href = b.mobileconfig_url;
      $("ttfTestArea").value = $("previewInput").value || "Hello 2026! 今天也要开心写字 ✨ 0123456789";

      $("buildResultBox").classList.remove("hidden");
      await loadGeneratedFontFace(b.download_url, b.font_name);
      playSoftTick(780, 0.09);
    } catch (err) {
      alert("生成字体时遇到网络错误，请确认 Mac 服务正在运行。");
    } finally {
      btn.disabled = false;
      btn.textContent = "✨ 重新编译生成 .ttf 字体";
    }
  }

  /* =========================================================
     UI Controls & Event Wiring
     ========================================================= */
  function updateToggleButtons() {
    $("toggleGuide").classList.toggle("active", state.showGuide);
    $("togglePencilOnly").classList.toggle("active", state.pencilOnly);
    $("togglePencilOnly").textContent = state.pencilOnly ? "防误触: 仅笔" : "防误触: 关";
    $("toggleSkipDone").classList.toggle("active", state.skipDone);
    $("toggleSound").classList.toggle("active", state.soundEnabled);
  }

  function applyCustomText(saveToServer = true) {
    const raw = $("customTextInput").value || "";
    const chars = dedupe(raw.replace(/[\s\r\n]/g, ""));
    const customPack = PACKS.find((p) => p.id === "custom");
    if (!chars.length) {
      $("customHint").textContent = "请先粘贴一些想要补写的文字哦";
      return;
    }
    customPack.chars = chars;
    const missing = chars.filter((c) => !state.savedMap[String(c.codePointAt(0))]).length;
    $("customHint").textContent = `共提取 ${chars.length} 个不重复字符，其中 ${missing} 个还没写过`;
    const firstMissing = chars.findIndex((c) => !state.savedMap[String(c.codePointAt(0))]);
    state.charIndex = firstMissing >= 0 ? firstMissing : 0;
    renderPackTabs();
    renderCharGrid();
    loadCurrentGlyphFromMac();

    if (saveToServer) {
      fetch("/api/meta", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ custom_text: raw }),
      }).catch(() => {});
    }
  }

  function bindEvents() {
    $("toggleGuide").addEventListener("click", () => {
      state.showGuide = !state.showGuide;
      updateToggleButtons();
      drawGuideLayer();
    });

    $("togglePencilOnly").addEventListener("click", () => {
      state.pencilOnly = !state.pencilOnly;
      localStorage.setItem("myfont_pencil_manual", "1");
      updateToggleButtons();
    });

    $("toggleSkipDone").addEventListener("click", () => {
      state.skipDone = !state.skipDone;
      updateToggleButtons();
    });

    $("toggleSound").addEventListener("click", () => {
      state.soundEnabled = !state.soundEnabled;
      updateToggleButtons();
      if (state.soundEnabled) playSoftTick(600, 0.05);
    });

    // Brush presets
    document.querySelectorAll(".brush-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.preset;
        state.brushPreset = key;
        state.brushSize = BRUSH_PRESETS[key].size;
        $("brushSizeSlider").value = state.brushSize;
        $("brushSizeVal").textContent = state.brushSize;
        document.querySelectorAll(".brush-btn").forEach((b) => b.classList.toggle("active", b === btn));
      });
    });

    $("brushSizeSlider").addEventListener("input", (e) => {
      state.brushSize = Number(e.target.value);
      $("brushSizeVal").textContent = state.brushSize;
    });

    // Action buttons
    $("btnUndo").addEventListener("click", () => {
      if (!state.currentStrokes.length) return;
      state.currentStrokes.pop();
      redrawInkLayer();
      playSoftTick(380, 0.035);
      scheduleAutoSave();
    });

    $("btnClear").addEventListener("click", () => {
      if (!state.currentStrokes.length) return;
      state.currentStrokes = [];
      redrawInkLayer();
      playSoftTick(300, 0.04);
      scheduleAutoSave();
    });

    $("btnPrev").addEventListener("click", () => stepChar(-1));
    $("btnNext").addEventListener("click", () => stepChar(1));

    // Keyboard shortcuts (for Mac / iPad Magic Keyboard!)
    window.addEventListener("keydown", (e) => {
      if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
      if (e.key === "ArrowRight") {
        e.preventDefault();
        stepChar(1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        stepChar(-1);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        $("btnUndo").click();
      }
    });

    // Custom text pack
    $("btnApplyCustom").addEventListener("click", () => applyCustomText(true));

    // Live preview typing
    let pvTimer = null;
    $("previewInput").addEventListener("input", () => {
      renderLivePreview();
      clearTimeout(pvTimer);
      pvTimer = setTimeout(() => {
        fetch("/api/meta", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ preview_text: $("previewInput").value }),
        }).catch(() => {});
      }, 600);
    });

    // Build modal
    $("btnOpenBuild").addEventListener("click", () => {
      $("buildModal").classList.remove("hidden");
    });
    $("btnCloseBuild").addEventListener("click", () => {
      $("buildModal").classList.add("hidden");
    });
    $("buildModal").addEventListener("click", (e) => {
      if (e.target === $("buildModal")) $("buildModal").classList.add("hidden");
    });

    document.querySelectorAll('input[name="buildMode"]').forEach((radio) => {
      radio.addEventListener("change", () => {
        const mode = document.querySelector('input[name="buildMode"]:checked').value;
        $("modeCardMerge").classList.toggle("active", mode === "merge");
        $("modeCardPure").classList.toggle("active", mode === "pure");
        $("baseFontRow").classList.toggle("hidden", mode === "pure");
      });
    });

    const syncSlider = (inputId, labelId, fmt) => {
      $(inputId).addEventListener("input", (e) => {
        $(labelId).textContent = fmt(Number(e.target.value));
      });
    };
    syncSlider("optLatinScale", "valLatinScale", (v) => v.toFixed(2));
    syncSlider("optCjkScale", "valCjkScale", (v) => v.toFixed(2));
    syncSlider("optBaseline", "valBaseline", (v) => String(v));
    syncSlider("optSpacing", "valSpacing", (v) => String(v));

    $("btnRunBuild").addEventListener("click", runBuildFont);
    $("btnRevealMac").addEventListener("click", () => {
      fetch("/api/reveal-in-finder", { method: "POST" }).catch(() => {});
    });

    // Connect QR modal
    $("btnConnectModal").addEventListener("click", () => {
      $("connectModal").classList.remove("hidden");
    });
    $("btnCloseConnect").addEventListener("click", () => {
      $("connectModal").classList.add("hidden");
    });
    $("connectModal").addEventListener("click", (e) => {
      if (e.target === $("connectModal")) $("connectModal").classList.add("hidden");
    });
    $("btnCopyUrl").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(state.lanUrl);
        $("btnCopyUrl").textContent = "已复制 ✓";
        setTimeout(() => ($("btnCopyUrl").textContent = "复制网址"), 1400);
      } catch (_) {}
    });
  }

  /* =========================================================
     Bootstrap
     ========================================================= */
  async function init() {
    setupCanvasDPI();
    bindEvents();
    updateToggleButtons();

    try {
      const [statusRes, glyphsRes] = await Promise.all([
        fetch("/api/status"),
        fetch("/api/glyphs"),
      ]);
      const status = await statusRes.json();
      const glyphsData = await glyphsRes.json();

      state.lanUrl = status.lan_url;
      state.meta = status.meta || {};
      state.baseFonts = status.base_fonts || [];
      state.savedMap = glyphsData.glyphs || {};

      // Populate connect QR modal
      $("lanUrlText").textContent = state.lanUrl;
      $("qrBox").innerHTML = `<img src="/api/qr.svg" alt="iPad 扫码连接二维码" />`;

      // Populate base font selector
      const sel = $("baseFontSelect");
      sel.innerHTML = "";
      state.baseFonts.forEach((bf) => {
        const opt = document.createElement("option");
        opt.value = bf.filename;
        opt.textContent = bf.label;
        sel.appendChild(opt);
      });

      // Restore meta preferences
      $("fontNameInput").value = state.meta.font_name || "SheylaHand";
      $("customTextInput").value = state.meta.custom_text || "用AI做一套属于自己的手写体！Hello 2026";
      $("previewInput").value =
        state.meta.preview_text || "Hello 2026! 今天也要开心写字，做一套属于自己的中英文手写体 ✨ 0123456789";

      const opts = state.meta.build_options || {};
      const merge = document.querySelector('input[name="buildMode"][value="merge"]');
      merge.disabled = state.baseFonts.length === 0;
      if (state.baseFonts.some(bf => bf.filename === opts.base_font)) sel.value = opts.base_font;
      if (!merge.disabled && opts.mode === "merge") {
        merge.checked = true;
        merge.dispatchEvent(new Event("change"));
      }
      if (opts.latin_scale) {
        $("optLatinScale").value = opts.latin_scale;
        $("valLatinScale").textContent = Number(opts.latin_scale).toFixed(2);
      }
      if (opts.cjk_scale) {
        $("optCjkScale").value = opts.cjk_scale;
        $("valCjkScale").textContent = Number(opts.cjk_scale).toFixed(2);
      }

      // Sync custom pack chars silently
      const customRaw = $("customTextInput").value.replace(/[\s\r\n]/g, "");
      if (customRaw) {
        PACKS.find((p) => p.id === "custom").chars = dedupe(customRaw);
      }

      renderPackTabs();
      renderCharGrid();
      await loadCurrentGlyphFromMac();
      renderLivePreview();
      setSyncState("ok", "已实时同步到 Mac");
    } catch (err) {
      setSyncState("offline", "无法连接本地服务");
    }
  }

  window.addEventListener("resize", () => {
    setupCanvasDPI();
    drawGuideLayer();
    redrawInkLayer();
  });

  init();
})();
