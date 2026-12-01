/* sysperf web UI: renders the widget list produced by spa/engine.py. No dependencies. */
(function () {
  "use strict";
  const DATA = JSON.parse(document.getElementById("sysperf-data").textContent);
  const root = document.getElementById("app");

  // ---------- helpers ----------
  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    if (attrs) for (const k in attrs) {
      const v = attrs[k];
      if (v == null) continue;
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = v;
      else if (k === "style") e.style.cssText = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    for (const c of kids) if (c != null) e.append(c);
    return e;
  }
  const SVGNS = "http://www.w3.org/2000/svg";
  function sv(tag, attrs) {
    const e = document.createElementNS(SVGNS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }
  function cssv(name) {
    return getComputedStyle(root).getPropertyValue(name).trim();
  }
  function seriesColor(i) { return cssv("--series-" + ((i % 8) + 1)); }
  const SEQ = ["--seq-100", "--seq-200", "--seq-300", "--seq-400", "--seq-500", "--seq-600", "--seq-700"];

  function fmt(v, f) {
    if (v === null || v === undefined || v === "") return "";
    if (f === "str" || typeof v === "string") return String(v);
    if (f === "id") return String(v);
    if (f === "int") return Math.round(v).toLocaleString("en-US");
    if (f === "pct") return (Math.abs(v) < 1 ? v.toFixed(2) : v.toFixed(1)) + "%";
    if (f === "us") return v.toFixed(1) + " us";
    if (f === "ms") return v.toFixed(2) + " ms";
    if (f === "s") return v.toFixed(3) + " s";
    if (f && f[0] === "f") return v.toLocaleString("en-US", {
      minimumFractionDigits: +f.slice(1), maximumFractionDigits: +f.slice(1) });
    return String(v);
  }
  function fmtTime(s) {
    const a = Math.abs(s);
    if (a < 5e-10) return "0";
    if (a >= 1) return s.toFixed(3) + " s";
    if (a >= 1e-3) return (s * 1e3).toFixed(3) + " ms";
    return (s * 1e6).toFixed(1) + " us";
  }
  function tickStep(lo, hi, n) {
    const t = niceTicks(lo, hi, n);
    return t.length > 1 ? t[1] - t[0] : (hi - lo) || 1;
  }
  function fmtTick(v, step) {
    if (Math.abs(v) < step * 1e-6) return "0";
    const dec = Math.max(0, Math.ceil(-Math.log10(step) - 1e-9));
    return v.toFixed(dec) + " s";
  }
  // draw a time label on a canvas without running past either end of [xmin, xmax]
  function axisLabel(g, text, x, y, xmin, xmax) {
    const w = g.measureText(text).width;
    g.textAlign = "left";
    g.fillText(text, Math.min(Math.max(x - w / 2, xmin), xmax - w), y);
  }
  function niceTicks(lo, hi, n) {
    if (!(hi > lo)) { hi = lo + 1; }
    const span = hi - lo;
    const step0 = Math.pow(10, Math.floor(Math.log10(span / n)));
    const err = span / n / step0;
    const step = step0 * (err >= 7.5 ? 10 : err >= 3.5 ? 5 : err >= 1.5 ? 2 : 1);
    const out = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(+v.toFixed(12));
    return out;
  }
  function yTickFmt(ticks) {
    const step = ticks.length > 1 ? ticks[1] - ticks[0] : 1;
    const top = Math.max(...ticks.map(Math.abs));
    let div = 1, suf = "";
    if (top >= 1e9) { div = 1e9; suf = "G"; } else if (top >= 1e6) { div = 1e6; suf = "M"; } else if (top >= 1e4) { div = 1e3; suf = "k"; }
    const dec = Math.max(0, Math.ceil(-Math.log10(step / div) - 1e-9));
    return (v) => (v / div).toFixed(dec) + (v ? suf : "");
  }
  function shortNum(v) {
    const a = Math.abs(v);
    if (a >= 1e9) return (v / 1e9).toFixed(1) + "G";
    if (a >= 1e6) return (v / 1e6).toFixed(1) + "M";
    if (a >= 1e4) return (v / 1e3).toFixed(0) + "k";
    if (a >= 100) return v.toFixed(0);
    if (a >= 1) return v.toFixed(1).replace(/\.0$/, "");
    return v.toPrecision(2);
  }

  // one shared tooltip
  const tip = el("div", { class: "tip" });
  document.body.append(tip);
  function showTip(ev, head, rows) {
    tip.replaceChildren();
    if (head) tip.append(el("div", { class: "h", text: head }));
    for (const r of rows) {
      const row = el("div", { class: "row" });
      if (r.color) row.append(el("i", { style: "background:" + r.color }));
      row.append(el("b", { text: r.value }));
      if (r.label) row.append(el("span", { class: "k", text: r.label }));
      tip.append(row);
    }
    tip.style.display = "block";
    const w = tip.offsetWidth, h = tip.offsetHeight;
    let x = ev.clientX + 14, y = ev.clientY + 14;
    if (x + w > innerWidth - 8) x = ev.clientX - w - 14;
    if (y + h > innerHeight - 8) y = ev.clientY - h - 14;
    tip.style.left = x + "px";
    tip.style.top = y + "px";
  }
  function hideTip() { tip.style.display = "none"; }

  function card(wd, body) {
    const c = el("div", { class: "card" });
    if (wd.title) c.append(el("h3", { text: wd.title }));
    if (wd.note) c.append(el("p", { class: "note", text: wd.note }));
    if (body) c.append(body);
    return c;
  }

  // charts redraw on resize / theme change
  const redraws = new Set();
  let resizeTimer = 0;
  addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => redraws.forEach((f) => f()), 120);
  });

  // ---------- jump-to-timeline ----------
  const HAS_TIMELINE = DATA.modules.some((m) => m.widgets.some((w) => w.type === "timeline"));
  function jumpTo(t0, t1, mark) {
    const mod = DATA.modules.find((m) => m.widgets.some((w) => w.type === "timeline"));
    if (!mod) return;
    pendingZoom = [t0, t1, mark || null];
    if (location.hash !== "#/" + mod.name) location.hash = "#/" + mod.name;
    else applyPendingZoom();
  }
  let pendingZoom = null;
  function applyPendingZoom() {
    if (!pendingZoom) return;
    const z = pendingZoom;
    pendingZoom = null;
    dispatchEvent(new CustomEvent("sysperf-zoom", { detail: { t0: z[0], t1: z[1], mark: z[2] } }));
  }

  // ---------- widgets ----------
  function renderTiles(wd, linkModule) {
    const g = el("div", { class: "tiles" });
    for (const t of wd.items) {
      const tl = el("div", { class: "tile" + (linkModule && t.module ? " link" : "") },
        t.module && linkModule ? el("span", { class: "mod", text: titleOf(t.module) }) : null,
        el("div", { class: "label", text: t.label }),
        el("div", { class: "value", text: fmt(t.value, t.fmt) }),
        t.note ? el("div", { class: "tnote", text: t.note }) : null);
      if (linkModule && t.module) tl.addEventListener("click", () => { location.hash = "#/" + t.module; });
      g.append(tl);
    }
    return g;
  }

  // a column holds a trace time (seconds) when its label ends in " s"
  const isTimeCol = (c) => / s$/.test(c.label) && c.fmt !== "str";
  function renderTable(wd) {
    const cols = wd.cols;
    let rows = wd.rows.slice();
    let sortKey = wd.sort, desc = wd.desc !== false, filter = "", showAll = false;
    const limit = wd.limit || 50;
    const box = el("div", { class: "tscroll" });
    const count = el("span", { class: "muted" });
    const more = el("button", { text: "显示全部", onclick: () => { showAll = !showAll; draw(); } });
    const search = el("input", { type: "search", placeholder: "过滤…", oninput: (e) => { filter = e.target.value.toLowerCase(); draw(); } });
    const csv = el("button", { text: "CSV", onclick: () => {
      const lines = [cols.map((c) => c.label).join(",")].concat(view().map((r) => r.map((v) => {
        const s = v == null ? "" : String(v);
        return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      }).join(",")));
      const a = el("a", { href: URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" })),
                          download: (wd.title || "table") + ".csv" });
      a.click();
    } });
    function view() {
      let r = rows;
      if (filter) r = r.filter((row) => row.some((v) => v != null && String(v).toLowerCase().includes(filter)));
      if (sortKey) {
        const i = cols.findIndex((c) => c.key === sortKey);
        const num = cols[i].fmt !== "str";
        r = r.slice().sort((a, b) => {
          let x = a[i], y = b[i];
          if (num) { x = x == null ? -Infinity : +x; y = y == null ? -Infinity : +y; return desc ? y - x : x - y; }
          return desc ? String(y).localeCompare(String(x)) : String(x).localeCompare(String(y));
        });
      }
      return r;
    }
    function draw() {
      const v = view();
      const shown = showAll ? v : v.slice(0, limit);
      const t = el("table", { class: "data" });
      const hr = el("tr");
      cols.forEach((c) => {
        const th = el("th", { class: (c.fmt !== "str" ? "num " : "") + (sortKey === c.key ? "sorted" + (desc ? "" : " asc") : ""),
                              text: c.label });
        th.addEventListener("click", () => {
          if (sortKey === c.key) desc = !desc; else { sortKey = c.key; desc = c.fmt !== "str"; }
          draw();
        });
        hr.append(th);
      });
      t.append(el("thead", null, hr));
      const tb = el("tbody");
      for (const r of shown) {
        const tr = el("tr");
        r.forEach((v, i) => {
          const c = cols[i];
          const td = el("td", { class: c.fmt !== "str" ? "num" : (String(v).length > 60 ? "wrap" : null) });
          if (HAS_TIMELINE && isTimeCol(c) && typeof v === "number") {
            const durIdx = cols.findIndex((x) => /^(d|lat)$/.test(x.key));
            const a = el("a", { class: "jump", text: fmt(v, c.fmt), title: "在时间线中查看" });
            a.addEventListener("click", () => {
              let dur = 0;
              if (durIdx >= 0) {
                const unit = cols[durIdx].label;
                dur = +r[durIdx] * (/ms/.test(unit) ? 1e-3 : /us/.test(unit) ? 1e-6 : 0);
              }
              const pad = Math.max(dur * 0.5, 0.002);
              jumpTo(v - pad, v + dur + pad, [v, v + dur]);
            });
            td.append(a);
          } else td.textContent = fmt(v, c.fmt);
          tr.append(td);
        });
        tb.append(tr);
      }
      t.append(tb);
      box.replaceChildren(t);
      count.textContent = v.length === rows.length ? rows.length + " 行" : v.length + " / " + rows.length + " 行";
      more.style.display = v.length > limit ? "" : "none";
      more.textContent = showAll ? "只显示前 " + limit + " 行" : "显示全部 " + v.length + " 行";
    }
    draw();
    const c = card(wd);
    c.append(el("div", { class: "tbar" }, search, count, more, csv), box);
    return c;
  }

  function legend(names, kind, colors) {
    const lg = el("div", { class: "legend" });
    names.forEach((n, i) => lg.append(el("span", null,
      el("i", { class: kind, style: "background:" + (colors ? colors[i] : seriesColor(i)) }), n)));
    return lg;
  }

  function dataTable(head, rows) {
    const d = el("details", { class: "dt" }, el("summary", { text: "数据表" }));
    d.addEventListener("toggle", () => {
      if (!d.open || d.dataset.done) return;
      d.dataset.done = 1;
      const t = el("table", { class: "data" });
      t.append(el("thead", null, el("tr", null, ...head.map((h) => el("th", { text: h })))));
      const tb = el("tbody");
      rows.slice(0, 2000).forEach((r) => tb.append(el("tr", null, ...r.map((v) => el("td", { class: typeof v === "number" ? "num" : null, text: typeof v === "number" ? shortNum(v) : v })))));
      t.append(tb);
      d.append(el("div", { class: "tscroll" }, t));
      if (rows.length > 2000) d.append(el("div", { class: "muted", text: "只显示前 2000 行；完整数据见 report.json" }));
    });
    return d;
  }

  function renderLine(wd) {
    const series = wd.series.filter((s) => s.points.length);
    const c = card(wd);
    if (!series.length) { c.append(el("div", { class: "muted", text: "无数据" })); return c; }
    if (series.length > 1) c.append(legend(series.map((s) => s.name), "line"));
    const box = el("div", { class: "chart" });
    c.append(box);
    c.append(dataTable(["series", "t (s)", wd.unit],
      [].concat(...series.map((s) => s.points.map((p) => [s.name, +p[0].toFixed(6), p[1]])))));
    let xmin = Infinity, xmax = -Infinity;
    for (const s of series) { xmin = Math.min(xmin, s.points[0][0]); xmax = Math.max(xmax, s.points[s.points.length - 1][0]); }
    const full = [xmin, xmax];
    let dom = full.slice();
    const H = 240, M = { l: 58, r: 14, t: 20, b: 26 };

    function bisect(pts, x) {
      let lo = 0, hi = pts.length - 1;
      while (lo < hi) { const m = (lo + hi + 1) >> 1; if (pts[m][0] <= x) lo = m; else hi = m - 1; }
      return lo;
    }
    function draw() {
      const W = Math.max(box.clientWidth, 300);
      const iw = W - M.l - M.r, ih = H - M.t - M.b;
      let ymin = Infinity, ymax = -Infinity;
      for (const s of series) for (const p of s.points) {
        if (p[0] < dom[0] || p[0] > dom[1]) continue;
        if (p[1] < ymin) ymin = p[1];
        if (p[1] > ymax) ymax = p[1];
      }
      if (ymin === Infinity) { ymin = 0; ymax = 1; }
      if (ymin >= 0 && ymin < 0.3 * ymax) ymin = 0;
      if (ymax === ymin) { ymax += Math.abs(ymax) * 0.1 || 1; ymin = ymin > 0 ? ymin * 0.9 : ymin; }
      const yt = niceTicks(ymin, ymax, 4);
      const y0 = Math.min(ymin, yt[0]), y1 = Math.max(ymax, yt[yt.length - 1]);
      const X = (x) => M.l + (x - dom[0]) / (dom[1] - dom[0] || 1) * iw;
      const Y = (y) => M.t + ih - (y - y0) / (y1 - y0 || 1) * ih;
      const svg = sv("svg", { width: W, height: H });
      const yf = yTickFmt(yt);
      for (const v of yt) {
        svg.append(sv("line", { x1: M.l, x2: W - M.r, y1: Y(v), y2: Y(v), stroke: cssv("--grid"), "stroke-width": 1 }));
        const t = sv("text", { x: M.l - 6, y: Y(v) + 4, "text-anchor": "end" });
        t.textContent = yf(v);
        svg.append(t);
      }
      svg.append(sv("line", { x1: M.l, x2: W - M.r, y1: M.t + ih, y2: M.t + ih, stroke: cssv("--axis") }));
      const xn = Math.max(2, Math.floor(iw / 110)), xs = tickStep(dom[0], dom[1], xn);
      for (const v of niceTicks(dom[0], dom[1], xn)) {
        if (v < dom[0] || v > dom[1]) continue;
        const anchor = X(v) < M.l + 20 ? "start" : X(v) > W - M.r - 20 ? "end" : "middle";
        const t = sv("text", { x: X(v), y: H - 8, "text-anchor": anchor });
        t.textContent = fmtTick(v, xs);
        svg.append(t);
      }
      const ut = sv("text", { x: 4, y: 10 });
      ut.textContent = wd.unit || "";
      svg.append(ut);
      const clip = "c" + Math.random().toString(36).slice(2);
      const cp = sv("clipPath", { id: clip });
      cp.append(sv("rect", { x: M.l, y: M.t - 2, width: iw, height: ih + 4 }));
      svg.append(cp);
      series.forEach((s, si) => {
        let d = "";
        const pts = s.points;
        const a = Math.max(bisect(pts, dom[0]) - 1, 0), b = Math.min(bisect(pts, dom[1]) + 1, pts.length - 1);
        for (let i = a; i <= b; i++) {
          const x = X(pts[i][0]).toFixed(1), y = Y(pts[i][1]).toFixed(1);
          if (i === a) d += "M" + x + " " + y;
          else if (wd.step) d += "H" + x + "V" + y;
          else d += "L" + x + " " + y;
        }
        svg.append(sv("path", { d, fill: "none", stroke: seriesColor(si), "stroke-width": 2,
                                "stroke-linejoin": "round", "clip-path": "url(#" + clip + ")" }));
      });
      const cross = sv("line", { y1: M.t, y2: M.t + ih, stroke: cssv("--axis"), "stroke-width": 1, visibility: "hidden" });
      const sel = sv("rect", { y: M.t, height: ih, fill: cssv("--hover"), stroke: cssv("--axis"), visibility: "hidden" });
      const dots = series.map((s, si) => sv("circle", { r: 4, fill: seriesColor(si), stroke: cssv("--surface-1"), "stroke-width": 2, visibility: "hidden" }));
      svg.append(sel, cross, ...dots);
      const hit = sv("rect", { x: M.l, y: M.t, width: iw, height: ih, fill: "transparent", style: "cursor:crosshair" });
      svg.append(hit);
      const inv = (px) => dom[0] + (px - M.l) / iw * (dom[1] - dom[0]);
      let drag = null;
      hit.addEventListener("pointermove", (e) => {
        const r = svg.getBoundingClientRect();
        const px = Math.min(Math.max(e.clientX - r.left, M.l), M.l + iw);
        const x = inv(px);
        cross.setAttribute("x1", px); cross.setAttribute("x2", px); cross.setAttribute("visibility", "visible");
        const rows = [];
        series.forEach((s, si) => {
          let i = bisect(s.points, x);
          if (!wd.step && i + 1 < s.points.length && Math.abs(s.points[i + 1][0] - x) < Math.abs(s.points[i][0] - x)) i++;
          const p = s.points[i];
          if (!p || p[0] > x + (dom[1] - dom[0]) && !wd.step) { dots[si].setAttribute("visibility", "hidden"); return; }
          dots[si].setAttribute("cx", wd.step ? px : X(p[0]));
          dots[si].setAttribute("cy", Y(p[1]));
          dots[si].setAttribute("visibility", "visible");
          rows.push({ color: seriesColor(si), value: fmt(p[1], wd.fmt || "f2") + " " + (wd.unit || ""), label: s.name });
        });
        if (drag) {
          sel.setAttribute("x", Math.min(drag, px)); sel.setAttribute("width", Math.abs(px - drag));
          sel.setAttribute("visibility", "visible");
        }
        showTip(e, fmtTime(x), rows);
      });
      hit.addEventListener("pointerleave", () => {
        cross.setAttribute("visibility", "hidden"); dots.forEach((d) => d.setAttribute("visibility", "hidden")); hideTip();
      });
      hit.addEventListener("pointerdown", (e) => {
        const r = svg.getBoundingClientRect(); drag = e.clientX - r.left; hit.setPointerCapture(e.pointerId);
      });
      hit.addEventListener("pointerup", (e) => {
        if (drag === null) return;
        const r = svg.getBoundingClientRect();
        const px = Math.min(Math.max(e.clientX - r.left, M.l), M.l + iw);
        if (Math.abs(px - drag) > 6) { dom = [inv(Math.min(px, drag)), inv(Math.max(px, drag))]; drag = null; draw(); }
        drag = null; sel.setAttribute("visibility", "hidden");
      });
      hit.addEventListener("dblclick", () => { dom = full.slice(); draw(); });
      box.replaceChildren(svg);
    }
    redraws.add(draw);
    requestAnimationFrame(draw);
    c.append(el("div", { class: "note", style: "margin-top:4px", text: "拖选放大，双击复位" }));
    return c;
  }

  function renderBars(wd) {
    const c = card(wd);
    const vmax = wd.max || Math.max(...wd.items.map((i) => i.value), 1e-9);
    const g = el("div", { class: "hbars" });
    for (const it of wd.items) {
      const bar = el("div", { class: "bar", style: "width:" + Math.max(it.value / vmax * 100, 0) + "%;background:var(--series-1)" });
      const track = el("div", { class: "track" }, bar);
      const hov = (e) => showTip(e, it.label, [{ value: fmt(it.value, wd.fmt) + " " + (wd.unit || ""), label: it.detail || "" }]);
      track.addEventListener("pointermove", hov);
      track.addEventListener("pointerleave", hideTip);
      g.append(el("div", { class: "lab", text: it.label }), track, el("div", { class: "val", text: fmt(it.value, wd.fmt) + (wd.unit === "%" ? "%" : "") }));
    }
    c.append(g);
    return c;
  }

  function renderHist(wd) {
    const c = card(wd);
    const bins = wd.bins;
    const cmax = Math.max(...bins.map((b) => b.count), 1);
    const imax = bins.findIndex((b) => b.count === cmax);
    const h = el("div", { class: "vhist" });
    bins.forEach((b, i) => {
      const col = el("div", { class: "col" },
        i === imax ? el("div", { class: "top", text: fmt(b.count, "int") }) : null,
        el("div", { class: "bar", style: "height:" + (b.count ? Math.max(b.count / cmax * 100, 1.5) : 0) + "%" }));
      col.addEventListener("pointermove", (e) => showTip(e, b.label, [{ value: fmt(b.count, "int"), label: wd.unit }]));
      col.addEventListener("pointerleave", hideTip);
      h.append(col);
    });
    c.append(h, el("div", { class: "vlabels" }, ...bins.map((b) => el("span", { text: b.label, title: b.label }))));
    c.append(dataTable(["区间", wd.unit], bins.map((b) => [b.label, b.count])));
    return c;
  }

  function renderStack(wd) {
    const c = card(wd);
    c.append(legend(wd.series.map((s) => s.name), "rect"));
    const g = el("div", { class: "stack" });
    wd.categories.forEach((cat, ci) => {
      const segs = el("div", { class: "segs" });
      wd.series.forEach((s, si) => {
        const v = s.values[ci];
        if (!(v > 0)) return;
        const seg = el("div", { class: "seg", style: "flex:" + v + " 0 0;background:" + seriesColor(si) });
        seg.addEventListener("pointermove", (e) => showTip(e, cat, [{ color: seriesColor(si), value: fmt(v, wd.fmt), label: s.name }]));
        seg.addEventListener("pointerleave", hideTip);
        segs.append(seg);
      });
      g.append(el("div", { class: "lab", text: cat }), segs);
    });
    c.append(g);
    c.append(dataTable(["", ...wd.series.map((s) => s.name)],
      wd.categories.map((cat, ci) => [cat, ...wd.series.map((s) => +(+s.values[ci]).toFixed(2))])));
    return c;
  }

  function seqColor(f) {
    const steps = SEQ.map(cssv);
    const i = Math.min(Math.floor(f * (steps.length - 1)), steps.length - 2);
    const t = f * (steps.length - 1) - i;
    const a = parseInt(steps[i].slice(1), 16), b = parseInt(steps[i + 1].slice(1), 16);
    const mix = (sh) => Math.round(((a >> sh) & 255) * (1 - t) + ((b >> sh) & 255) * t);
    return "rgb(" + mix(16) + "," + mix(8) + "," + mix(0) + ")";
  }

  function renderHeatmap(wd) {
    const c = card(wd);
    const box = el("div", { class: "chart" });
    c.append(box);
    const ny = wd.ylabels.length, nx = ny ? wd.values[0].length : 0;
    const vmax = wd.vmax || Math.max(1e-9, ...wd.values.map((r) => Math.max(...r)));
    const LW = 92, RH = 16, AX = 22;
    function draw() {
      const W = Math.max(box.clientWidth, 300);
      const H = ny * RH + AX;
      const cv = el("canvas");
      const dpr = devicePixelRatio || 1;
      cv.width = W * dpr; cv.height = H * dpr; cv.style.width = W + "px"; cv.style.height = H + "px";
      const g = cv.getContext("2d");
      g.scale(dpr, dpr);
      const cw = (W - LW) / nx;
      g.font = "11px system-ui, sans-serif";
      g.textBaseline = "middle";
      for (let y = 0; y < ny; y++) {
        g.fillStyle = cssv("--text-secondary");
        g.fillText(wd.ylabels[y], 0, y * RH + RH / 2);
        for (let x = 0; x < nx; x++) {
          const v = wd.values[y][x];
          g.fillStyle = v > 0 ? seqColor(Math.min(v / vmax, 1)) : cssv("--grid");
          g.fillRect(LW + x * cw, y * RH + 1, Math.max(cw - (cw > 4 ? 1 : 0), 0.6), RH - 2);
        }
      }
      g.fillStyle = cssv("--text-muted");
      const end = wd.x0 + nx * wd.dx;
      const hn = Math.max(2, Math.floor((W - LW) / 110)), hs = tickStep(wd.x0, end, hn);
      for (const t of niceTicks(wd.x0, end, hn)) {
        if (t > end) continue;
        axisLabel(g, fmtTick(t, hs), LW + (t - wd.x0) / (end - wd.x0) * (W - LW), ny * RH + AX / 2 + 2, LW, W);
      }
      const pick = (e) => {
        const r = cv.getBoundingClientRect();
        const x = Math.floor((e.clientX - r.left - LW) / cw), y = Math.floor((e.clientY - r.top) / RH);
        return x >= 0 && x < nx && y >= 0 && y < ny ? [x, y] : null;
      };
      cv.addEventListener("pointermove", (e) => {
        const p = pick(e);
        if (!p) return hideTip();
        const t0 = wd.x0 + p[0] * wd.dx;
        showTip(e, wd.ylabels[p[1]] + "  " + fmtTime(t0) + " – " + fmtTime(t0 + wd.dx),
          [{ value: fmt(wd.values[p[1]][p[0]], wd.fmt), label: HAS_TIMELINE ? "点击在时间线中查看" : "" }]);
      });
      cv.addEventListener("pointerleave", hideTip);
      cv.addEventListener("click", (e) => {
        const p = pick(e);
        if (p) jumpTo(wd.x0 + p[0] * wd.dx, wd.x0 + (p[0] + 1) * wd.dx, null);
      });
      cv.style.cursor = HAS_TIMELINE ? "pointer" : "default";
      box.replaceChildren(cv);
    }
    redraws.add(draw);
    requestAnimationFrame(draw);
    const grad = el("div", { class: "grad", style: "background:linear-gradient(90deg," + SEQ.map((s) => "var(" + s + ")").join(",") + ")" });
    c.append(el("div", { class: "heat-legend" }, el("span", { text: "0" }), grad, el("span", { text: fmt(vmax, wd.fmt) })));
    c.append(dataTable(["", "t (s)", wd.unit], [].concat(...wd.ylabels.map((l, y) =>
      wd.values[y].map((v, x) => [l, +(wd.x0 + x * wd.dx).toFixed(6), v])))));
    return c;
  }

  function renderTimeline(wd) {
    const c = card(wd);
    const tasks = wd.tasks;                       // idx -> [pid, comm]
    const topIdx = new Map(wd.top.map((n, i) => [n, i]));
    const taskColorIdx = tasks.map((t) => topIdx.has(t[1]) ? topIdx.get(t[1]) : -1);
    const overlays = wd.overlays || [];
    const markers = wd.markers || [];             // [us, text] user trace_marker lines
    const policyOf = (label) => { const m = /\(p(\d+)\)/.exec(label); return m ? m[1] : ""; };
    const lanes = [];
    for (const l of wd.lanes) {
      lanes.push({ kind: "cpu", label: l.label, cpu: l.cpu, s: l.slices, policy: policyOf(l.label) });
      for (const o of overlays) {
        const s = o.lanes[String(l.cpu)];
        if (s && s.length) lanes.push({ kind: "ov", label: o.name, cpu: l.cpu, s, labels: o.labels });
      }
    }
    const END = wd.end_us;
    let v0 = 0, v1 = END, mark = null;            // mark: [us, us] band from a jump or a picked event
    // what is highlighted: null | {kind: "pid", pid} | {kind: "comm", name} | {kind: "other"}
    //                      | {kind: "ov", name} | {kind: "text", q}
    let sel = null, hover = null;                 // hover: {lane, i} slice under the pointer
    let hoverTick = -1;                           // event index of the tick under the pointer
    let tickNote = "";                            // status note when the view has too many ticks
    const MAX_TICKS = 4000;
    const LW = 112, AX = 34, CH = 20, OH = 7, GROUP_GAP = 10, MM = 34;
    const shortName = (n) => n.split(/[\/ ]/)[0];      // "irq/softirq" -> "irq", "kms commit" -> "kms"
    const rangeTxt = el("span", { class: "range" });
    const selTxt = el("span", { class: "sel" });
    const search = el("input", { type: "search", placeholder: "高亮：名称或 PID", oninput: (e) => {
      const q = e.target.value.trim().toLowerCase();
      select(q ? { kind: "text", q } : null, true);
    } });
    const zoom = (f, at) => {
      const m = at == null ? (v0 + v1) / 2 : at;
      setView(m - (m - v0) * f, m + (v1 - m) * f);
    };
    const pan = (f) => { const d = (v1 - v0) * f; setView(v0 + d, v1 + d); };
    c.append(el("div", { class: "tl-bar" },
      el("button", { text: "+", title: "放大（W）", onclick: () => zoom(0.5) }),
      el("button", { text: "−", title: "缩小（S）", onclick: () => zoom(2) }),
      el("button", { text: "复位", title: "整个采集（0）", onclick: () => { mark = null; setView(0, END); } }),
      search, el("button", { text: "清除高亮", onclick: () => select(null) }), selTxt));

    // names outside the top get a colour of their own too: a hue from the name, lighter and
    // less saturated than the series colours so the top names still stand out
    const otherCache = new Map();
    let darkTheme = false;
    function otherHue(h) { return darkTheme ? "hsl(" + h + ",30%,40%)" : "hsl(" + h + ",40%,74%)"; }
    function themeChanged() {
      const d = getComputedStyle(root).colorScheme === "dark";
      if (d !== darkTheme) { darkTheme = d; otherCache.clear(); }
    }
    function otherColor(comm) {
      let v = otherCache.get(comm);
      if (v) return v;
      let h = 2166136261;
      for (let k = 0; k < comm.length; k++) h = Math.imul(h ^ comm.charCodeAt(k), 16777619);
      v = otherHue((h >>> 0) % 360);
      otherCache.set(comm, v);
      return v;
    }
    function commColor(comm) {
      const i = topIdx.get(comm);
      return i !== undefined ? seriesColor(i) : otherColor(comm);
    }
    themeChanged();
    // clickable legend: one button per top name, "其它" and every overlay row
    const legendItems = wd.top.map((n, i) => ({ label: n, color: () => seriesColor(i), sel: { kind: "comm", name: n } }))
      .concat([{ label: "其它", color: () => "linear-gradient(90deg," + [30, 150, 270].map((h) => otherHue(h)).join(",") + ")",
                 sel: { kind: "other" } }],
              overlays.map((o) => ({ label: o.name + "（细条）", color: () => cssv("--text-muted"), sel: { kind: "ov", name: o.name } })));
    const lg = el("div", { class: "legend tl-legend" });
    const legendBtns = legendItems.map((it) => {
      const b = el("button", { class: "lg-btn", type: "button", title: "点击高亮，再点取消" },
        el("i", { class: "rect", style: "background:" + it.color() }), it.label);
      b.addEventListener("click", () => select(sameSel(sel, it.sel) ? null : it.sel));
      lg.append(b);
      return b;
    });
    c.append(lg);
    // names with the most run time in the zone (or the view), with their colours: the top-7
    // legend above is for the whole capture and says nothing about the other names
    const vlg = el("div", { class: "legend tl-legend tl-vlegend" });
    c.append(vlg);

    // overview strip: CPU busy density over the whole capture + the current view as a box
    const ovBox = el("div", { class: "chart tl-overview" });
    const ovCv = el("canvas", { style: "touch-action:none", title: "整个采集：拖动框平移，点击跳转，在框外拖选放大" });
    ovBox.append(ovCv);
    c.append(ovBox);
    const box = el("div", { class: "chart" });
    const cv = el("canvas", { style: "touch-action:none", tabindex: "0" });
    box.append(cv);
    c.append(box);
    c.append(el("div", { class: "tl-status" }, rangeTxt,
      el("span", { class: "muted", text: "滚轮 / W S 缩放 · 拖动 / A D 平移 · 0 复位 · 单击切片高亮 PID · 双击切片放大到它，双击空白复位" })));

    // ---- event list (raw trace events of the current view) ----
    const EV = wd.events;
    let evList = null;
    if (EV && EV.ts.length) evList = eventList();
    else c.append(el("div", { class: "note", text: "没有保存原始事件（sysperf.py analyze --max-events 0）" }));

    function sameSel(a, b) {
      return !!a && !!b && a.kind === b.kind && a.pid === b.pid && a.name === b.name && a.q === b.q;
    }
    function select(s, fromSearch, noReveal) {
      sel = s;
      if (!fromSearch) search.value = "";
      pendingReveal = !!(evList && sel && !fromSearch && !noReveal);
      legendBtns.forEach((b, i) => {
        const on = sameSel(sel, legendItems[i].sel);
        b.classList.toggle("on", on);
        b.classList.toggle("dim", !!sel && !on);
        b.setAttribute("aria-pressed", on ? "true" : "false");
      });
      paintLegend();
      selTxt.textContent = !sel ? "" : sel.kind === "pid" ? "高亮 PID " + sel.pid + "（" + commOfPid(sel.pid) + "）"
        : sel.kind === "comm" ? "高亮 " + sel.name : sel.kind === "other" ? "高亮 其它"
        : sel.kind === "ov" ? "高亮 " + sel.name : "高亮 “" + sel.q + "”";
      draw();
      if (evList) {
        evList.refresh();
        // jump the list to the first related event of the view unless a caller reveals its own
        if (pendingReveal) { pendingReveal = false; evList.reveal(v0 * 1000, -1, true); }
      }
    }
    let pendingReveal = false;
    // legend state that depends on the event-type picker: hidden overlay rows, faded task slices
    function paintLegend() {
      legendItems.forEach((it, i) => {
        const b = legendBtns[i];
        let off = false;
        if (evList) off = it.sel.kind === "ov" ? !evList.ovOn(it.sel.name) : !evList.schedOn();
        b.classList.toggle("off", off);
        b.title = !off ? "点击高亮，再点取消"
          : it.sel.kind === "ov" ? "已隐藏：「事件类型」里没有勾选它的事件" : "已变淡：「事件类型」里没有勾选 sched_switch";
      });
    }
    const pidComm = new Map(tasks.map((t) => [t[0], t[1]]));
    // run time per name in [a, b] us over all CPUs, busiest first
    function runTimes(a, b) {
      const acc = new Map();
      for (const l of lanes) {
        if (l.kind !== "cpu") continue;
        const s = l.s;
        for (let i = first(s, a); i < s.length / 3; i++) {
          const st = s[i * 3];
          if (st > b) break;
          const d = Math.min(st + s[i * 3 + 1], b) - Math.max(st, a);
          if (d <= 0) continue;
          const n = tasks[s[i * 3 + 2]][1];
          acc.set(n, (acc.get(n) || 0) + d);
        }
      }
      return [...acc].sort((x, y) => y[1] - x[1]);
    }
    let vlgTimer = 0, vlgKey = "";
    function paintViewLegend() {
      clearTimeout(vlgTimer);
      vlgTimer = setTimeout(() => {
        // a zone / picked range inside the view wins over the view itself
        const zone = mark && mark[1] > mark[0] && mark[0] >= v0 && mark[1] <= v1;
        const a = zone ? mark[0] : v0, b = zone ? mark[1] : v1;
        const key = a + "|" + b + "|" + darkTheme + "|" + JSON.stringify(sel);
        if (key === vlgKey) return;
        vlgKey = key;
        const ncpu = lanes.filter((l) => l.kind === "cpu").length || 1;
        const rt = runTimes(a, b).slice(0, 12);
        vlg.replaceChildren(el("span", { class: "muted", text: (zone ? "区间内" : "当前视图") + " Top：" }));
        if (!rt.length) { vlg.append(el("span", { class: "muted", text: "没有任务在运行" })); return; }
        for (const [n, us] of rt) {
          const s = { kind: "comm", name: n };
          const on = sameSel(sel, s);
          const bt = el("button", { class: "lg-btn" + (on ? " on" : sel ? " dim" : ""), type: "button",
                                   title: "运行 " + fmtTime(us / 1e6) + "，占 " + ncpu + " 个 CPU 的 " +
                                          (us / ((b - a) * ncpu) * 100).toFixed(1) + "%；点击高亮，再点取消" },
            el("i", { class: "rect", style: "background:" + commColor(n) }), n,
            el("span", { class: "muted", text: fmtTime(us / 1e6) }));
          bt.addEventListener("click", () => select(on ? null : s));
          vlg.append(bt);
        }
      }, 80);
    }
    function commOfPid(pid) { return pidComm.get(pid) || (EV ? EV.comms[EV.comm[EV.pid.indexOf(pid)]] : "") || "?"; }
    function taskMatch(idx) {
      if (!sel) return true;
      const t = tasks[idx];
      switch (sel.kind) {
        case "pid": return t[0] === sel.pid;
        case "comm": return t[1] === sel.name;
        case "other": return taskColorIdx[idx] < 0;
        case "text": return String(t[0]) === sel.q || t[1].toLowerCase().includes(sel.q);
        default: return false;
      }
    }

    function setView(a, b) {
      const span = Math.min(Math.max(b - a, 20), END);
      a = Math.max(0, Math.min(a, END - span)); b = Math.min(END, a + span);
      v0 = a; v1 = b; draw();
      if (evList) evList.refresh();
    }
    // focus the view on [a, b] us with some context around it
    function focus(a, b, minSpan) {
      const span = Math.max((b - a) * 3, minSpan || 0, 20);
      const m = (a + b) / 2;
      setView(m - span / 2, m + span / 2);
    }
    function first(s, t) {           // first slice index whose end >= t
      let lo = 0, hi = s.length / 3;
      while (lo < hi) { const m = (lo + hi) >> 1; if (s[m * 3] + s[m * 3 + 1] < t) lo = m + 1; else hi = m; }
      return lo;
    }
    // black or white text on a fill, whichever reads better
    const inkCache = new Map();
    function inkOn(fill) {
      let v = inkCache.get(fill);
      if (v) return v;
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.fillStyle = fill; ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      const lum = (x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); };
      const L = 0.2126 * lum(r) + 0.7152 * lum(g) + 0.0722 * lum(b);
      v = (L + 0.05) / 0.05 >= 1.05 / (L + 0.05) ? "#0b0b0b" : "#ffffff";
      inkCache.set(fill, v);
      return v;
    }
    // a time (s) with enough decimals to tell apart points in a view of `span` seconds
    function fmtAt(t, span) {
      const dec = Math.min(Math.max(Math.ceil(-Math.log10(Math.max(span, 1e-9))) + 3, 3), 6);   // slices are us
      return t.toFixed(dec) + " s";
    }
    function fmtSpanPx(us) {
      return us >= 1e6 ? (us / 1e6).toFixed(2) + " s" : us >= 1e3 ? (us / 1e3).toFixed(2) + " ms" : us >= 1 ? us.toFixed(1) + " us" : (us * 1e3).toFixed(0) + " ns";
    }
    function layout() {
      ys = []; let y = AX, prevPolicy = null;
      lanes.forEach((l) => {
        if (l.kind === "ov" && evList && !evList.ovOn(l.label)) { ys.push(-1e6); return; }   // hidden row
        if (l.kind === "cpu") {
          if (prevPolicy !== null && l.policy !== prevPolicy) y += GROUP_GAP;
          prevPolicy = l.policy;
          ys.push(y); y += CH + 1;
        } else { ys.push(y); y += OH + 3; }
      });
      H = y + 6;
    }

    // ---- overview strip ----
    let density = null;               // busy fraction per bin over the whole capture
    function buildDensity(n) {
      const d = new Float64Array(n), w = END / n;
      let ncpu = 0;
      for (const l of lanes) {
        if (l.kind !== "cpu") continue;
        ncpu++;
        const s = l.s;
        for (let i = 0; i < s.length; i += 3) {
          let a = s[i], b = s[i] + s[i + 1];
          let k = Math.floor(a / w);
          while (a < b && k < n) {
            const e = Math.min(b, (k + 1) * w);
            d[k] += e - a; a = e; k++;
          }
        }
      }
      let mx = 0;
      for (let k = 0; k < n; k++) { d[k] /= w * Math.max(ncpu, 1); if (d[k] > mx) mx = d[k]; }
      // relative to the busiest moment: a mostly idle system would otherwise be a flat line
      for (let k = 0; k < n; k++) d[k] = mx > 0 ? d[k] / mx : 0;
      return d;
    }
    function drawOverview() {
      const OW = Math.max(ovBox.clientWidth, 400);
      const dpr = devicePixelRatio || 1;
      ovCv.width = OW * dpr; ovCv.height = MM * dpr; ovCv.style.width = OW + "px"; ovCv.style.height = MM + "px";
      const g = ovCv.getContext("2d");
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, OW, MM);
      const iw = OW - LW, n = Math.max(Math.floor(iw), 1);
      if (!density || density.length !== n) density = buildDensity(n);
      g.font = "11px system-ui, sans-serif"; g.textBaseline = "middle"; g.textAlign = "left";
      g.fillStyle = cssv("--text-muted");
      g.fillText("全局 CPU 忙碌", 0, MM / 2 - 6);
      g.font = "9px system-ui, sans-serif";
      g.fillText("（相对最高时刻）", 0, MM / 2 + 7);
      g.font = "11px system-ui, sans-serif";
      g.fillStyle = cssv("--grid");
      g.fillRect(LW, MM - 1, iw, 1);
      g.fillStyle = cssv("--seq-300");
      for (let k = 0; k < n; k++) {
        const h = Math.min(density[k], 1) * (MM - 6);
        if (h > 0.3) g.fillRect(LW + k, MM - 1 - h, 1, h);
      }
      g.fillStyle = cssv("--text-secondary");
      for (const m of markers) g.fillRect(Math.round(LW + m[0] / END * iw), 0, 1, 5);
      const tk = evList && evList.ticks();
      if (tk) {
        g.fillStyle = cssv("--text-primary");
        let lastPx = -1;
        for (let k = 0; k < tk.length; k++) {
          const px = Math.round(LW + evList.ts(tk[k]) / 1000 / END * iw);
          if (px === lastPx) continue;
          lastPx = px;
          g.fillRect(px, 6, 1, 8);
        }
      }
      const a = LW + v0 / END * iw, b = LW + v1 / END * iw;
      g.fillStyle = cssv("--hover");
      g.fillRect(a, 0, Math.max(b - a, 2), MM);
      g.strokeStyle = cssv("--text-secondary"); g.lineWidth = 1;
      g.strokeRect(Math.round(a) + 0.5, 0.5, Math.max(Math.round(b - a), 2) - 1, MM - 1);
    }
    let ovDrag = null;
    const ovT = (e) => { const r = ovCv.getBoundingClientRect(); return Math.min(Math.max((e.clientX - r.left - LW) / (r.width - LW), 0), 1) * END; };
    ovCv.addEventListener("pointerdown", (e) => {
      const t = ovT(e);
      ovCv.setPointerCapture(e.pointerId);
      ovDrag = t >= v0 && t <= v1 ? { mode: "move", t, a: v0, b: v1 } : { mode: "brush", t, x: e.clientX };
    });
    ovCv.addEventListener("pointermove", (e) => {
      if (!ovDrag) return;
      const t = ovT(e);
      if (ovDrag.mode === "move") setView(ovDrag.a + t - ovDrag.t, ovDrag.b + t - ovDrag.t);
      else if (Math.abs(e.clientX - ovDrag.x) > 3) setView(Math.min(t, ovDrag.t), Math.max(t, ovDrag.t));
    });
    ovCv.addEventListener("pointerup", (e) => {
      const d = ovDrag; ovDrag = null;
      if (d && d.mode === "brush" && Math.abs(e.clientX - d.x) <= 3) {     // click: centre the view there
        const h = (v1 - v0) / 2; setView(d.t - h, d.t + h);
      }
    });

    // ---- main canvas ----
    function draw() {
      W = Math.max(box.clientWidth, 400);
      layout();
      const dpr = devicePixelRatio || 1;
      cv.width = W * dpr; cv.height = H * dpr; cv.style.width = W + "px"; cv.style.height = H + "px";
      const g = cv.getContext("2d");
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      const iw = W - LW, sc = iw / (v1 - v0);
      g.font = "11px system-ui, sans-serif";
      g.textBaseline = "middle";
      themeChanged();

      // lane bands, cluster separators and labels
      const band = cssv("--hover"), grid = cssv("--grid");
      lanes.forEach((l, li) => {
        const y0 = ys[li];
        if (l.kind !== "cpu") return;
        if (l.cpu % 2 === 0) { g.fillStyle = band; g.fillRect(LW, y0 - 1, iw, CH + 2); }
        if (li > 0 && l.policy !== lanes.slice(0, li).reverse().find((x) => x.kind === "cpu").policy) {
          g.fillStyle = grid; g.fillRect(0, y0 - GROUP_GAP / 2 - 1, W, 1);
        }
      });

      // time axis: major ticks with labels, minor ticks between
      const tn = Math.max(2, Math.floor(iw / 130)), ts = tickStep(v0 / 1e6, v1 / 1e6, tn);
      g.fillStyle = grid;
      g.fillRect(LW, AX - 6, iw, 1);
      const minor = ts / 5;
      for (let t = Math.ceil(v0 / 1e6 / minor) * minor; t <= v1 / 1e6; t += minor) {
        const x = Math.round(LW + (t * 1e6 - v0) * sc);
        g.fillRect(x, AX - 9, 1, 3);
      }
      for (const t of niceTicks(v0 / 1e6, v1 / 1e6, tn)) {
        const x = LW + (t * 1e6 - v0) * sc;
        if (x < LW || x > W) continue;
        g.fillStyle = cssv("--text-muted");
        axisLabel(g, fmtTick(t, ts), x, AX - 18, LW, W);
        g.fillStyle = grid;
        g.fillRect(Math.round(x), AX - 12, 1, H - AX + 12);
      }

      if (mark) {
        const a = LW + (mark[0] - v0) * sc, b = LW + (mark[1] - v0) * sc;
        if (b >= LW && a <= W) {
          g.fillStyle = cssv("--hl");
          g.fillRect(Math.max(a, LW), AX - 6, Math.max(b - a, 2), H);
          g.fillStyle = cssv("--series-1");
          g.fillRect(Math.max(a, LW), AX - 6, 1.5, H);
          if (b - a > 2) g.fillRect(b, AX - 6, 1.5, H);
        }
      }

      const colors = wd.top.map((_, i) => seriesColor(i));
      const faded = cssv("--grid"), ovc = cssv("--text-muted"), ovOn = cssv("--text-primary");
      const slicesOn = !evList || evList.schedOn();
      lanes.forEach((l, li) => {
        const y0 = ys[li], h = l.kind === "cpu" ? CH : OH;
        if (y0 < 0) return;
        g.textAlign = "left";
        if (l.kind === "cpu") {
          const m = /^(cpu\d+)\s*(.*)$/.exec(l.label);
          g.fillStyle = cssv("--text-primary");
          g.fillText(m ? m[1] : l.label, 4, y0 + h / 2);
          if (m && m[2]) { g.fillStyle = cssv("--text-muted"); g.fillText(m[2], 48, y0 + h / 2); }
        } else {
          g.fillStyle = cssv("--text-muted");
          g.font = "9px system-ui, sans-serif";
          g.textAlign = "right";
          g.fillText(shortName(l.label), LW - 6, y0 + h / 2);
          g.font = "11px system-ui, sans-serif";
          g.textAlign = "left";
        }
        const ovState = l.kind === "ov" ? (!sel ? ovc : sel.kind === "ov" && sel.name === l.label ? ovOn : faded) : null;
        const s = l.s;
        let lastPx = -1, lastHit = false;
        // name labels: split the lane into LB px buckets, find the name running most in each,
        // and label stretches of buckets where one name dominates, so names show up even when
        // every single slice is too narrow for text or the name shares the CPU with others
        const nb = l.kind === "cpu" ? Math.ceil(iw / LB) : 0, upb = LB / sc;
        const acc = new Array(nb);
        for (let i = first(s, v0); i < s.length / 3; i++) {
          const st = s[i * 3], du = s[i * 3 + 1], idx = s[i * 3 + 2];
          if (st > v1) break;
          const x = LW + Math.max(st - v0, 0) * sc;
          const w = (Math.min(st + du, v1) - Math.max(st, v0)) * sc;
          let hit = true, fill;
          if (l.kind === "cpu") {
            hit = slicesOn && taskMatch(idx);
            const ci = taskColorIdx[idx], t = tasks[idx];
            fill = !hit ? faded : ci >= 0 ? colors[ci] : otherColor(t[1]);
            if (hit) {
              let a = Math.max(st, v0) - v0;
              const b = Math.min(st + du, v1) - v0;
              for (let k = Math.floor(a / upb); a < b && k < nb; k++) {
                const e = Math.min(b, (k + 1) * upb);
                // string keys: run time per name; number keys: the task indices seen
                const m = acc[k] || (acc[k] = new Map());
                m.set(t[1], (m.get(t[1]) || 0) + e - a);
                m.set(idx, 1);
                a = e;
              }
            }
            // several slices in one pixel column: draw once, but let a highlighted one win
            if (w < 1 && Math.floor(x) === lastPx && (lastHit || !hit)) continue;
          } else {
            if (w < 1 && Math.floor(x) === lastPx) continue;
            fill = ovState;
          }
          lastPx = Math.floor(x);
          lastHit = hit;
          g.fillStyle = fill;
          // highlighted slices stay visible (2 px) even when zoomed far out
          const ww = Math.max(w, sel && hit && l.kind === "cpu" ? 2 : 1);
          g.fillRect(x, y0, ww, h);
        }
        if (nb) labelRuns(g, acc, nb, y0, h);
      });

      // events matching the event-list filter, as ticks on their CPU lane
      const tk = evList && evList.ticks();
      tickNote = "";
      if (tk) {
        const laneY = new Map();
        lanes.forEach((l, li) => { if (l.kind === "cpu") laneY.set(l.cpu, ys[li]); });
        const ink = cssv("--text-primary");
        let lo = 0, hi = tk.length;
        while (lo < hi) { const m = (lo + hi) >> 1; if (evList.ts(tk[m]) < v0 * 1000) lo = m + 1; else hi = m; }
        let lo2 = lo, hi2 = tk.length;
        while (lo2 < hi2) { const m = (lo2 + hi2) >> 1; if (evList.ts(tk[m]) <= v1 * 1000) lo2 = m + 1; else hi2 = m; }
        tickNote = lo2 - lo > MAX_TICKS
          ? "；视图内匹配 " + (lo2 - lo).toLocaleString("en-US") + " 个事件，太多不逐个标出，放大后显示刻度" : "";
        if (tickNote) lo = tk.length;      // skip drawing
        // collect the tick pixels per lane; a tick closer than 6 px to a neighbour is drawn as a
        // short mark on top of the lane so dense bursts do not paint the slices underneath black,
        // isolated ones as full-height lines with a cap
        const pxs = new Map();
        for (let k = lo; k < tk.length; k++) {
          const us = evList.ts(tk[k]) / 1000;
          if (us > v1) break;
          const cpu = evList.cpu(tk[k]);
          if (!laneY.has(cpu)) continue;
          const px = Math.round(LW + (us - v0) * sc);
          let arr = pxs.get(cpu);
          if (!arr) pxs.set(cpu, arr = []);
          if (!arr.length || arr[arr.length - 1][0] !== px) arr.push([px, tk[k]]);
        }
        g.fillStyle = ink;
        for (const [cpu, arr] of pxs) {
          const y = laneY.get(cpu);
          for (let k = 0; k < arr.length; k++) {
            const px = arr[k][0];
            const dense = (k > 0 && px - arr[k - 1][0] < 6) || (k + 1 < arr.length && arr[k + 1][0] - px < 6);
            if (dense) g.fillRect(px, y - 5, 1, 5);
            else {
              g.fillRect(px - 1, y - 3, 2, CH + 6);
              tickCap(g, evList.shapeOf(arr[k][1]), px, y - 5);
            }
          }
        }
        if (hoverTick >= 0) {
          const y = laneY.get(evList.cpu(hoverTick)), px = Math.round(LW + (evList.ts(hoverTick) / 1000 - v0) * sc);
          if (y !== undefined) { g.strokeStyle = cssv("--series-1"); g.lineWidth = 2; g.strokeRect(px - 4, y - 7, 8, CH + 10); }
        }
      }

      // hovered slice outline
      if (hover) {
        const li = lanes.indexOf(hover.lane);
        const s = hover.lane.s, st = s[hover.i * 3], du = s[hover.i * 3 + 1];
        const x = LW + Math.max(st - v0, 0) * sc, w = Math.max((Math.min(st + du, v1) - Math.max(st, v0)) * sc, 2);
        g.strokeStyle = cssv("--text-primary"); g.lineWidth = 1.5;
        g.strokeRect(x - 0.75, ys[li] - 0.75, w + 1.5, (hover.lane.kind === "cpu" ? CH : OH) + 1.5);
      }

      // user trace_marker flags: a line through the lanes, the text where it fits
      if (markers.length) {
        const mk = cssv("--text-secondary");
        let lastEnd = -1;
        g.font = "10px system-ui, sans-serif";
        for (const m of markers) {
          if (m[0] < v0 || m[0] > v1) continue;
          const x = Math.round(LW + (m[0] - v0) * sc);
          g.fillStyle = mk;
          g.globalAlpha = 0.3;
          g.fillRect(x, AX - 6, 1, H - AX + 6);
          g.globalAlpha = 1;
          g.beginPath(); g.moveTo(x, AX - 6); g.lineTo(x + 5, AX - 9); g.lineTo(x, AX - 12); g.fill();
          const tw = g.measureText(m[1]).width;
          if (x > lastEnd + 4 && x + 8 + Math.min(tw, 200) < W) {
            g.fillStyle = cssv("--text-primary");
            g.save(); g.beginPath(); g.rect(x + 7, AX - 17, 200, 15); g.clip();
            g.fillText(m[1], x + 7, AX - 9);
            g.restore();
            lastEnd = x + 7 + Math.min(tw, 200);
          }
        }
        g.font = "11px system-ui, sans-serif";
      }

      const sp = (v1 - v0) / 1e6;
      rangeTxt.textContent = fmtAt(v0 / 1e6, sp) + " – " + fmtAt(v1 / 1e6, sp) + "，跨度 " +
        fmtTime((v1 - v0) / 1e6) + "，1 px ≈ " + fmtSpanPx((v1 - v0) / iw) + tickNote;
      drawOverview();
      paintViewLegend();
    }
    // label the stretches of buckets (see draw) where one name has most of the run time, however
    // little that is (zoomed out, a "busy" looking lane is often only a few % busy); up to 2
    // buckets in a row may be idle or another name's. Stretches under 8 buckets get no label.
    const LB = 3;
    function labelRuns(g, acc, nb, y0, h) {
      const dom = (m) => {
        let best = null, bv = 0, tot = 0;
        for (const [k, v] of m) if (typeof k === "string") { tot += v; if (v > bv) { bv = v; best = k; } }
        return bv * 2 >= tot ? best : null;
      };
      const runs = [];
      let run = null, miss = 0;
      for (let k = 0; k <= nb; k++) {
        const n = k < nb && acc[k] ? dom(acc[k]) : null;
        if (run && n === run.comm) { run.k1 = k; miss = 0; mergePid(run, acc[k]); continue; }
        if (run && n === null && k < nb && ++miss <= 2) continue;
        if (run && run.k1 - run.k0 >= 7) runs.push(run);
        run = n === null ? null : { comm: n, k0: k, k1: k, pid: undefined };
        if (run) mergePid(run, acc[k]);
        miss = 0;
      }
      g.font = "10px system-ui, sans-serif";
      for (const r of runs) {
        const x0 = LW + r.k0 * LB, rw = (r.k1 - r.k0 + 1) * LB;
        const full = r.pid >= 0 ? r.comm + " " + r.pid : r.comm;
        const label = r.pid >= 0 && g.measureText(full).width + 8 < rw ? full : r.comm;
        const tw = Math.min(g.measureText(label).width + 6, rw - 2);
        if (tw < 18) continue;
        const fill = commColor(r.comm);
        // a backing chip, so the text reads on idle gaps and other names' slices alike
        g.fillStyle = fill;
        g.fillRect(x0 + 1, y0 + 3, tw, h - 6);
        g.fillStyle = inkOn(fill);
        g.save(); g.beginPath(); g.rect(x0 + 1, y0, tw, h); g.clip();
        g.fillText(label, x0 + 4, y0 + h / 2 + 0.5);
        g.restore();
      }
      g.font = "11px system-ui, sans-serif";
    }
    function mergePid(run, m) {      // one pid across the run, or -1
      let pid;
      for (const k of m.keys()) {
        if (typeof k === "number" && tasks[k][1] === run.comm) pid = pid === undefined || pid === tasks[k][0] ? tasks[k][0] : -1;
      }
      if (pid === undefined) return;
      run.pid = run.pid === undefined || run.pid === pid ? pid : -1;
    }
    function pick(e) {
      const r = cv.getBoundingClientRect();
      const px = e.clientX - r.left, py = e.clientY - r.top;
      if (px < LW) return null;
      const t = v0 + (px - LW) / (W - LW) * (v1 - v0);
      const li = ys.findIndex((y, i) => py >= y - 1 && py < y + (lanes[i].kind === "cpu" ? CH : OH) + 1);
      if (li < 0) return { t };
      const s = lanes[li].s, tol = 3 / ((W - LW) / (v1 - v0));
      let best = null, bestD = Infinity;
      for (let i = first(s, t - tol); i < s.length / 3; i++) {
        const st = s[i * 3], du = s[i * 3 + 1];
        if (st > t + tol) break;
        const d = t < st ? st - t : t > st + du ? t - st - du : 0;
        if (d < bestD) { bestD = d; best = i; }
        if (d === 0) break;
      }
      return best == null ? { t, lane: lanes[li] } : { t, lane: lanes[li], i: best };
    }
    // the cap on top of an event tick, one shape per picked event type (see SHAPES)
    function tickCap(g, shape, x, y) {
      g.beginPath();
      if (shape === 0) { g.moveTo(x - 4, y - 2); g.lineTo(x + 4, y - 2); g.lineTo(x, y + 4); }
      else if (shape === 1) { g.rect(x - 3.5, y - 3, 7, 7); }
      else if (shape === 2) { g.arc(x, y + 0.5, 3.8, 0, Math.PI * 2); }
      else if (shape === 3) { g.moveTo(x, y - 4); g.lineTo(x + 4.5, y + 0.5); g.lineTo(x, y + 5); g.lineTo(x - 4.5, y + 0.5); }
      else { g.moveTo(x - 4, y + 4); g.lineTo(x + 4, y + 4); g.lineTo(x, y - 3); }
      g.fill();
    }
    // event tick under the pointer (within 4 px), -1 if none
    function tickUnder(e) {
      if (!evList || !evList.ticks() || tickNote) return -1;
      const r = cv.getBoundingClientRect();
      const px = e.clientX - r.left, py = e.clientY - r.top;
      if (px < LW) return -1;
      const li = ys.findIndex((y, i) => lanes[i].kind === "cpu" && py >= y - 7 && py < y + CH + 4);
      if (li < 0) return -1;
      const usPerPx = (v1 - v0) / (W - LW), t = v0 + (px - LW) * usPerPx;
      return evList.tickAt(lanes[li].cpu, t, 4 * usPerPx);
    }
    let drag = null;
    cv.addEventListener("pointerdown", (e) => { drag = { x: e.clientX, v0, v1, moved: false }; cv.setPointerCapture(e.pointerId); cv.focus({ preventScroll: true }); });
    cv.addEventListener("pointerup", (e) => {
      const d = drag;
      drag = null;
      if (!d || d.moved) return;
      // a click (no drag) on an event tick picks that event in the list
      const ti = tickUnder(e);
      if (ti >= 0) { evList.pickAndShow(ti); return; }
      // otherwise select the task of the slice, or the overlay row
      const p = pick(e);
      if (!p || p.i == null) return;
      const s = p.lane.s, st = s[p.i * 3], idx = s[p.i * 3 + 2];
      const ns = p.lane.kind === "cpu" ? { kind: "pid", pid: tasks[idx][0] } : { kind: "ov", name: p.lane.label };
      select(sameSel(sel, ns) ? null : ns, false, true);
      if (sel && evList) evList.reveal(st * 1000, p.lane.cpu);
    });
    cv.addEventListener("dblclick", (e) => {
      hideTip();
      const p = pick(e);
      if (p && p.i != null) {
        const s = p.lane.s, st = s[p.i * 3], du = s[p.i * 3 + 1], idx = s[p.i * 3 + 2];
        mark = [st, st + du];
        // the two clicks before the dblclick toggled the highlight on and off: set it for good
        const ns = p.lane.kind === "cpu" ? { kind: "pid", pid: tasks[idx][0] } : { kind: "ov", name: p.lane.label };
        if (!sameSel(sel, ns)) select(ns, false, true);
        focus(st, st + du);
        if (evList) evList.reveal(st * 1000, p.lane.cpu);
      } else { mark = null; setView(0, END); }
    });
    cv.addEventListener("pointermove", (e) => {
      if (drag) {
        if (Math.abs(e.clientX - drag.x) > 3) drag.moved = true;
        if (!drag.moved) return;
        const dt = (e.clientX - drag.x) / (W - LW) * (drag.v1 - drag.v0);
        setView(drag.v0 - dt, drag.v1 - dt);
        hideTip();
        return;
      }
      const ti = tickUnder(e);
      if (ti !== hoverTick) { hoverTick = ti; draw(); }
      if (ti >= 0) {
        const d = evList.describe(ti);
        cv.style.cursor = "pointer";
        if (hover) { hover = null; draw(); }
        showTip(e, d.name, [{ value: fmtAt(d.t, (v1 - v0) / 1e6), label: "cpu" + d.cpu + " · " + d.who },
          { value: "", label: d.text.length > 110 ? d.text.slice(0, 110) + "…" : d.text },
          { value: "", label: "单击在列表中定位" }]);
        return;
      }
      const p = pick(e);
      const nh = p && p.i != null ? { lane: p.lane, i: p.i } : null;
      if ((nh && hover && nh.lane === hover.lane && nh.i === hover.i) || (!nh && !hover)) { /* unchanged */ }
      else { hover = nh; draw(); }
      if (!nh) { cv.style.cursor = "grab"; return hideTip(); }
      cv.style.cursor = "pointer";
      const s = p.lane.s, st = s[p.i * 3] / 1e6, du = s[p.i * 3 + 1] / 1e6, idx = s[p.i * 3 + 2];
      if (p.lane.kind === "cpu") {
        const t = tasks[idx];
        showTip(e, p.lane.label, [{ value: t[1] + "-" + t[0], label: "" },
          { value: fmtTime(du), label: "运行时长" },
          { value: fmtAt(st, Math.max(du, 1e-6)) + " – " + fmtAt(st + du, Math.max(du, 1e-6)), label: "" },
          { value: "", label: "单击高亮 PID · 双击放大" }]);
      } else {
        showTip(e, p.lane.label + " · " + (wd.lanes.find((x) => x.cpu === p.lane.cpu) || {}).label,
          [{ color: cssv("--text-muted"), value: p.lane.labels[idx], label: "" },
           { value: fmtTime(du), label: "时长" }, { value: fmtAt(st, Math.max(du, 1e-6)), label: "开始" }]);
      }
    });
    cv.addEventListener("pointerleave", () => {
      hideTip();
      if (hover || hoverTick >= 0) { hover = null; hoverTick = -1; draw(); }
    });
    cv.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = cv.getBoundingClientRect();
      const f = Math.min(Math.max((e.clientX - r.left - LW) / (W - LW), 0), 1);
      const t = v0 + f * (v1 - v0);
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) { pan((e.deltaX || e.deltaY) / 800); return; }
      zoom(Math.pow(1.0015, e.deltaY), t);
    }, { passive: false });
    cv.addEventListener("keydown", (e) => {
      const k = e.key.toLowerCase();
      if (k === "w" || k === "=" || k === "+") zoom(0.7);
      else if (k === "s" || k === "-") zoom(1 / 0.7);
      else if (k === "a" || k === "arrowleft") pan(-0.2);
      else if (k === "d" || k === "arrowright") pan(0.2);
      else if (k === "0") { mark = null; setView(0, END); }
      else if (k === "escape") select(null);
      else return;
      e.preventDefault();
    });
    const onZoom = (e) => {
      if (!cv.isConnected) return;
      const m = e.detail.mark;
      mark = m ? [m[0] * 1e6, m[1] * 1e6] : null;
      setView(e.detail.t0 * 1e6, e.detail.t1 * 1e6);
    };
    addEventListener("sysperf-zoom", onZoom);
    let W = 0, H = 0, ys = [];

    // Virtual-scrolled list of the raw events inside [v0, v1]. Rows related to the highlight
    // are tinted; "只显示高亮相关" filters to them over the whole capture (the highlight's
    // life cycle, summed up in the 生命周期 bar). Click a row: highlight its PID;
    // double-click: also focus the timeline around the event.
    function eventList() {
      const N = EV.ts.length, RH = 20, VIEW_H = 320;
      const ovRe = new Map(overlays.map((o) => [o.name, o.events ? new RegExp(o.events) : null]));
      const topSet = new Set(wd.top);
      let rows = new Int32Array(0), cur = -1, filter = "", onlySel = false, keepCur = false;
      let showOnTl = true;
      // picked event types (indices into EV.names), in the order they were picked; all by default
      const picked = new Set();
      // events passing the filters over the whole capture (null: no filter is set)
      let matches = null, matchSig = "";
      const count = el("span", { class: "muted" });
      const only = el("input", { type: "checkbox", onchange: (e) => {
        onlySel = e.target.checked;
        refresh();
        if (lifeMode()) { scroller.scrollTop = 0; paint(); }
      } });
      // with 只显示高亮相关 and a highlight the list is its whole life, not only the view
      const lifeMode = () => onlySel && !!sel;
      let ftimer = 0;
      const ftxt = el("input", { type: "search", placeholder: "过滤事件名 / 字段…", oninput: (e) => {
        clearTimeout(ftimer);
        ftimer = setTimeout(() => { filter = e.target.value.trim().toLowerCase(); refresh(); }, 150);
      } });
      const nameCount = new Array(EV.names.length).fill(0);
      for (let i = 0; i < N; i++) nameCount[EV.name[i]]++;
      EV.names.map((_, i) => i).sort((a, b) => nameCount[b] - nameCount[a]).forEach((i) => picked.add(i));
      const isAll = () => picked.size === EV.names.length;
      // which timeline content still has its source events picked
      const schedIdx = EV.names.indexOf("sched_switch");
      function schedOn() { return schedIdx < 0 || picked.has(schedIdx); }
      function ovOn(name) {
        const re = ovRe.get(name);
        if (!re) return true;
        for (const i of picked) if (re.test(EV.names[i])) return true;
        return false;
      }
      const typePicker = buildTypePicker();
      const shapeLegend = el("div", { class: "ev-shapes" });
      const tlOn = el("input", { type: "checkbox", checked: "", onchange: (e) => { showOnTl = e.target.checked; draw(); } });
      const head = el("div", { class: "ev-row ev-head" }, ...["区间", "时间 s", "CPU", "任务", "事件", "字段"].map((t) => el("span", { text: t })));
      // time zone between a start and an end event: [event index, event index], -1 = unset
      let zoneA = -1, zoneB = -1, exportFiltered = false;
      const zoneTxt = el("span", { class: "ev-zone-txt" });
      const zoneFocus = el("button", { type: "button", text: "聚焦时间线", title: "把时间线缩放到起点 – 终点", onclick: () => focusZone() });
      const zoneSwap = el("button", { type: "button", text: "交换", onclick: () => { [zoneA, zoneB] = [zoneB, zoneA]; paintZone(); paint(); } });
      const zoneClear = el("button", { type: "button", text: "清除", onclick: () => { zoneA = zoneB = -1; mark = null; paintZone(); paint(); draw(); } });
      const expFilt = el("input", { type: "checkbox", onchange: (e) => { exportFiltered = e.target.checked; paintZone(); } });
      const expCsv = el("button", { type: "button", onclick: () => exportZone("csv") });
      const expTxt = el("button", { type: "button", title: "trace-cmd report 风格的文本", onclick: () => exportZone("txt") });
      const zoneBar = el("div", { class: "ev-zone" },
        el("b", { text: "区间" }), zoneTxt, zoneFocus, zoneSwap, zoneClear,
        el("span", { class: "ev-zone-sep" }),
        expCsv, expTxt,
        el("label", { class: "ev-only", title: "按当前的事件类型 / 文本 / 只显示高亮相关 过滤后再导出" }, expFilt, "只导出过滤后的"));
      const lifeTxt = el("span", { class: "ev-zone-txt" });
      const lifeBar = el("div", { class: "ev-zone ev-life" }, el("b", { text: "生命周期" }), lifeTxt,
        el("button", { type: "button", text: "聚焦整个生命周期", title: "把时间线缩放到第一次到最后一次出现", onclick: () => focusLife() }));
      lifeBar.hidden = true;
      const title = el("h3", { text: "记录的事件（当前视图）" });
      const inner = el("div", { class: "ev-inner" });
      const scroller = el("div", { class: "ev-scroll", style: "height:" + VIEW_H + "px" }, inner);
      c.append(el("div", { class: "ev-bar" }, title, typePicker.root, ftxt,
        el("label", { class: "ev-only", title: "只列出和高亮对象相关的事件，范围是整个采集（它的整个生命周期），不只是当前视图" }, only, "只显示高亮相关"),
        el("label", { class: "ev-only", title: "设了过滤条件时，把匹配的事件画成时间线上的刻度" }, tlOn, "在时间线上标出"), count,
        el("span", { class: "muted", text: "单击：高亮 PID · 双击：时间线聚焦到这个事件" })),
        shapeLegend,
        lifeBar,
        zoneBar,
        el("div", { class: "ev-table" }, head, scroller));

      // Multi-select of event types grouped by trace system (sched, irq, kprobes, ...): a whole
      // group, some events of a group, or events from several groups.
      function buildTypePicker() {
        const systems = EV.systems || EV.names.map(() => "other");
        const groups = new Map();
        EV.names.forEach((n, i) => {
          const g = systems[i] || "other";
          if (!groups.has(g)) groups.set(g, []);
          groups.get(g).push(i);
        });
        const glist = [...groups.entries()].map(([g, ids]) => ({
          name: g, ids: ids.sort((a, b) => nameCount[b] - nameCount[a]),
          total: ids.reduce((t, i) => t + nameCount[i], 0), open: false }))
          .sort((a, b) => b.total - a.total);
        const btn = el("button", { class: "ev-type-btn", type: "button" });
        const pop = el("div", { class: "ev-pop" });
        pop.hidden = true;
        const q = el("input", { type: "search", placeholder: "搜索事件类型…", oninput: () => paintTree() });
        const tree = el("div", { class: "ev-tree" });
        pop.append(el("div", { class: "ev-pop-bar" }, q,
          el("button", { type: "button", text: "全选", onclick: () => {
            picked.clear();
            EV.names.map((_, i) => i).sort((a, b) => nameCount[b] - nameCount[a]).forEach((i) => picked.add(i));
            changed();
          } }),
          el("button", { type: "button", text: "清空", onclick: () => { picked.clear(); changed(); } }),
          el("button", { type: "button", text: "完成", onclick: () => close() })), tree);
        const root = el("div", { class: "ev-type" }, btn, pop);
        btn.addEventListener("click", () => { pop.hidden ? open() : close(); });
        function open() { pop.hidden = false; paintTree(); q.focus(); setTimeout(() => document.addEventListener("pointerdown", outside), 0); }
        function close() { pop.hidden = true; document.removeEventListener("pointerdown", outside); }
        function outside(e) { if (!root.contains(e.target)) close(); }
        pop.addEventListener("keydown", (e) => { if (e.key === "Escape") { close(); btn.focus(); } });
        function changed() { paintTree(); paintBtn(); paintShapes(); refresh(); draw(); paintLegend(); }
        function paintBtn() {
          const total = EV.names.length;
          if (isAll()) { btn.textContent = "事件类型：全部（" + total + " 种） ▾"; return; }
          if (!picked.size) { btn.textContent = "事件类型：未选择 ▾"; return; }
          // mostly picked: name what was taken out, a whole group counting as one item
          if (picked.size * 2 >= total) {
            const offParts = [];
            for (const g of glist) {
              const off = g.ids.filter((i) => !picked.has(i));
              if (!off.length) continue;
              if (off.length === g.ids.length && g.ids.length > 1) offParts.push(g.name + "（整组）");
              else off.forEach((i) => offParts.push(EV.names[i]));
            }
            if (offParts.length <= 3) {
              btn.textContent = "事件类型：除 " + offParts.join("、") + " 外全部 ▾";
              return;
            }
          }
          const parts = [];
          for (const g of glist) {
            const n = g.ids.filter((i) => picked.has(i)).length;
            if (!n) continue;
            parts.push(n === g.ids.length ? g.name + "（全部）" : g.ids.length === 1 ? g.name
              : n === 1 ? EV.names[g.ids.find((i) => picked.has(i))] : g.name + "（" + n + "）");
          }
          btn.textContent = "事件类型：" + (parts.length > 3 ? parts.slice(0, 3).join("，") + " 等 " + parts.length + " 组" : parts.join("，")) + " ▾";
        }
        function paintTree() {
          const f = q.value.trim().toLowerCase();
          const frag = document.createDocumentFragment();
          for (const g of glist) {
            const ids = f ? g.ids.filter((i) => EV.names[i].toLowerCase().includes(f) || g.name.toLowerCase().includes(f)) : g.ids;
            if (!ids.length) continue;
            const n = g.ids.filter((i) => picked.has(i)).length;
            const gcb = el("input", { type: "checkbox" });
            gcb.checked = n === g.ids.length;
            gcb.indeterminate = n > 0 && n < g.ids.length;
            gcb.addEventListener("change", () => {
              if (gcb.checked) g.ids.forEach((i) => picked.add(i)); else g.ids.forEach((i) => picked.delete(i));
              changed();
            });
            const open_ = g.open || !!f;
            const caret = el("button", { type: "button", class: "ev-caret", text: open_ ? "▾" : "▸",
              title: open_ ? "收起" : "展开", onclick: () => { g.open = !g.open; paintTree(); } });
            frag.append(el("div", { class: "ev-grp" }, caret, el("label", null, gcb,
              el("b", { text: g.name }), el("span", { class: "muted", text: " " + g.ids.length + " 种 · " + g.total.toLocaleString("en-US") + " 条" + (n ? " · 已选 " + n : "") }))));
            if (!open_) continue;
            for (const i of ids) {
              const cb = el("input", { type: "checkbox" });
              cb.checked = picked.has(i);
              cb.addEventListener("change", () => { cb.checked ? picked.add(i) : picked.delete(i); changed(); });
              frag.append(el("label", { class: "ev-item" }, cb, el("span", { text: EV.names[i] }),
                el("span", { class: "muted", text: nameCount[i].toLocaleString("en-US") })));
            }
          }
          tree.replaceChildren(frag);
        }
        paintBtn();
        return { root };
      }
      // tick cap shape per picked type (pick order), shown in the legend above the list
      const SHAPES = ["▼", "■", "●", "◆", "▲"];
      function shapeOf(i) {
        if (isAll()) return 0;
        let k = 0;
        for (const n of picked) { if (n === EV.name[i]) return k % SHAPES.length; k++; }
        return 0;
      }
      function paintShapes() {
        shapeLegend.replaceChildren();
        if (isAll() || picked.size < 2 || picked.size > 12) return;
        let k = 0;
        for (const n of picked) {
          if (k === 12) { shapeLegend.append(el("span", { class: "muted", text: "… 共 " + picked.size + " 种" })); break; }
          shapeLegend.append(el("span", null, el("b", { text: SHAPES[k % SHAPES.length] }), " " + EV.names[n]));
          k++;
        }
        if (picked.size > SHAPES.length) shapeLegend.append(el("span", { class: "muted", text: "（超过 " + SHAPES.length + " 种时形状循环使用，悬停刻度看事件名）" }));
      }
      if (EV.dropped) c.append(el("div", { class: "note", text: "只保存了前 " + N + " 条事件，后面 " + EV.dropped + " 条没有保存（--max-events 可调；或用 --start/--end 缩小分析窗口）" }));

      const lowerText = EV.text.map((t) => t.toLowerCase());
      function lowerBound(t) { let lo = 0, hi = N; while (lo < hi) { const m = (lo + hi) >> 1; if (EV.ts[m] < t) lo = m + 1; else hi = m; } return lo; }
      function related(i) {
        if (!sel) return false;
        const name = EV.names[EV.name[i]], comm = EV.comms[EV.comm[i]];
        switch (sel.kind) {
          case "pid": return EV.pid[i] === sel.pid || pidRe.test(EV.text[i]);
          case "comm": return comm === sel.name || commRe.test(EV.text[i]);
          case "other": return EV.pid[i] !== 0 && !topSet.has(comm);
          case "ov": { const re = ovRe.get(sel.name); return !!re && re.test(name); }
          case "text": return String(EV.pid[i]) === sel.q || comm.toLowerCase().includes(sel.q);
        }
        return false;
      }
      let pidRe = /$^/, commRe = /$^/;
      function passes(i) {
        if (!picked.has(EV.name[i])) return false;
        if (filter && !lowerText[i].includes(filter) && !EV.names[EV.name[i]].includes(filter)) return false;
        if (onlySel && sel && !related(i)) return false;
        return true;
      }
      const selKey = () => sel ? [sel.kind, sel.pid, sel.name, sel.q].join("|") : "";
      // recompute the whole-capture match set when a filter or (with 只显示高亮相关) the highlight changes
      function updateMatches() {
        const active = !isAll() || !!filter || (onlySel && !!sel);
        const sig = active ? [[...picked].join(","), filter, onlySel, onlySel ? selKey() : ""].join("\u0001") : "";
        if (sig === matchSig) return false;
        matchSig = sig;
        if (!active) { matches = null; return true; }
        const out = [];
        for (let i = 0; i < N; i++) if (passes(i)) out.push(i);
        matches = Int32Array.from(out);
        return true;
      }
      function mLower(t) {       // first index into matches with ts >= t (ns)
        let lo = 0, hi = matches.length;
        while (lo < hi) { const m = (lo + hi) >> 1; if (EV.ts[matches[m]] < t) lo = m + 1; else hi = m; }
        return lo;
      }
      function refresh() {
        if (sel && sel.kind === "pid") pidRe = new RegExp("(^|\\s)\\w*pid=" + sel.pid + "(\\s|$)");
        if (sel && sel.kind === "comm") commRe = new RegExp("(^|\\s)\\w*comm=" + sel.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(\\s|$)");
        const changed = updateMatches();
        const a = lowerBound(v0 * 1000), b = lowerBound(v1 * 1000 + 1);
        const life = lifeMode();
        if (matches) {
          const ma = life ? 0 : mLower(v0 * 1000), mb = life ? matches.length : mLower(v1 * 1000 + 1);
          rows = matches.subarray(ma, mb);
          // keep the picked row visible even when the filter would drop it
          if ((life ? cur >= 0 : cur >= a && cur < b) && !passes(cur)) {
            const out = Array.from(rows);
            let k = 0; while (k < out.length && out[k] < cur) k++;
            out.splice(k, 0, cur);
            rows = Int32Array.from(out);
          }
        } else {
          rows = new Int32Array(b - a);
          for (let i = a; i < b; i++) rows[i - a] = i;
        }
        inner.style.height = rows.length * RH + "px";
        title.textContent = life ? "记录的事件（高亮对象的整个生命周期）" : "记录的事件（当前视图）";
        count.textContent = life
          ? rows.length.toLocaleString("en-US") + " 条（整个采集，共 " + N.toLocaleString("en-US") + "）"
          : rows.length.toLocaleString("en-US") + " 条（视图内 " + (b - a).toLocaleString("en-US") + " / 共 " + N.toLocaleString("en-US") +
            (matches ? "，全部匹配 " + matches.length.toLocaleString("en-US") : "") + "）";
        paintLife();
        if (changed) draw();
        if (keepCur) {
          keepCur = false;
          const k = rows.indexOf(cur);
          if (k >= 0) scroller.scrollTop = Math.max(0, k * RH - VIEW_H / 2 + RH / 2);
        }
        paint();
      }
      function paint() {
        const top = scroller.scrollTop;
        const i0 = Math.max(0, Math.floor(top / RH) - 5), i1 = Math.min(rows.length, Math.ceil((top + VIEW_H) / RH) + 5);
        const frag = document.createDocumentFragment();
        for (let k = i0; k < i1; k++) {
          const i = rows[k];
          const z = zoneOf(i);
          const bA = el("button", { type: "button", class: "ev-z" + (i === zoneA ? " on" : ""), text: "起", title: "设为区间起点" });
          const bB = el("button", { type: "button", class: "ev-z" + (i === zoneB ? " on" : ""), text: "止", title: "设为区间终点" });
          bA.addEventListener("click", (e) => { e.stopPropagation(); setZone(i, true); });
          bB.addEventListener("click", (e) => { e.stopPropagation(); setZone(i, false); });
          bA.addEventListener("dblclick", (e) => e.stopPropagation());
          bB.addEventListener("dblclick", (e) => e.stopPropagation());
          const r = el("div", { class: "ev-row" + (related(i) ? " rel" : "") + (i === cur ? " cur" : "") + (z ? " zone" : "") +
                                (i === zoneA || i === zoneB ? " zone-end" : ""), style: "top:" + k * RH + "px",
                                title: "单击高亮 PID，双击聚焦时间线；「起 / 止」选区间" },
            el("span", { class: "ev-zbtn" }, bA, bB),
            el("span", { class: "num", text: (EV.ts[i] / 1e9).toFixed(6) }),
            el("span", { class: "num", text: String(EV.cpu[i]) }),
            el("span", { text: EV.comms[EV.comm[i]] + "-" + EV.pid[i] }),
            el("span", { text: EV.names[EV.name[i]] }),
            el("span", { class: "txt", text: EV.text[i], title: EV.text[i] }));
          r.addEventListener("click", () => pickRow(i));
          r.addEventListener("dblclick", () => focusRow(i));
          frag.append(r);
        }
        inner.replaceChildren(frag);
      }
      // ---- life cycle of the highlight ----
      // first / last appearance (events and run slices), and for a PID: fork, exec, rename,
      // exit, wakeups; run time, schedules and CPUs from the timeline slices
      let lifeKey = "", lifeInfo = null;
      function lifeOf() {
        const key = selKey();
        if (key === lifeKey) return lifeInfo;
        lifeKey = key;
        const L = { n: 0, t0: Infinity, t1: -Infinity, fork: -1, exec: [], rename: [], exit: -1, wake: 0,
                    run: 0, runs: 0, cpus: new Set(), pids: new Set() };
        const pid = sel.kind === "pid" ? sel.pid : -1;
        const own = new RegExp("(^|\\s)pid=" + pid + "(\\s|$)"), child = new RegExp("(^|\\s)child_pid=" + pid + "(\\s|$)");
        for (let i = 0; i < N; i++) {
          if (!related(i)) continue;
          L.n++;
          if (EV.ts[i] < L.t0) L.t0 = EV.ts[i];
          if (EV.ts[i] > L.t1) L.t1 = EV.ts[i];
          if (pid < 0) continue;
          const nm = EV.names[EV.name[i]], tx = EV.text[i];
          if (nm === "sched_process_fork") { if (child.test(tx)) L.fork = i; }
          else if (nm === "sched_process_exec") { if (own.test(tx)) L.exec.push(i); }
          else if (nm === "task_rename") { if (own.test(tx)) L.rename.push(i); }
          else if (nm === "sched_process_exit") { if (own.test(tx)) L.exit = i; }
          else if (nm.startsWith("sched_wakeup") && own.test(tx)) L.wake++;
        }
        if (sel.kind !== "ov") {
          for (const l of lanes) {
            if (l.kind !== "cpu") continue;
            const s = l.s;
            for (let i = 0; i < s.length; i += 3) {
              if (!taskMatch(s[i + 2])) continue;
              L.run += s[i + 1]; L.runs++; L.cpus.add(l.cpu); L.pids.add(tasks[s[i + 2]][0]);
              if (s[i] * 1000 < L.t0) L.t0 = s[i] * 1000;
              if ((s[i] + s[i + 1]) * 1000 > L.t1) L.t1 = (s[i] + s[i + 1]) * 1000;
            }
          }
        }
        return lifeInfo = L;
      }
      function paintLife() {
        lifeBar.hidden = !lifeMode();
        if (lifeBar.hidden) return;
        const L = lifeOf();
        const at = (i) => { const a = el("a", { class: "jump", text: (EV.ts[i] / 1e9).toFixed(6) + " s", title: "在列表中定位" });
                            a.addEventListener("click", () => pickAndShow(i)); return a; };
        const parts = [];
        const add = (...k) => { if (parts.length) parts.push(" · "); parts.push(...k); };
        if (!L.n && !L.runs) { lifeTxt.replaceChildren("整个采集里没有相关的事件"); return; }
        add("出现 " + (L.t0 / 1e9).toFixed(6) + " – " + (L.t1 / 1e9).toFixed(6) + " s（" + fmtTime((L.t1 - L.t0) / 1e9) + "）");
        if (sel.kind === "pid") {
          // the steps in time order: fork, renames and execs, exit
          const steps = [];
          const f = L.fork >= 0 && /parent_comm=(\S+) parent_pid=(\d+)/.exec(EV.text[L.fork]);
          if (f) steps.push([L.fork, "由 " + f[1] + "-" + f[2] + " fork"]);
          for (const i of L.exec.slice(0, 3)) steps.push([i, "exec " + ((/filename=(\S+)/.exec(EV.text[i]) || [])[1] || "?")]);
          for (const i of L.rename.slice(0, 3)) {
            const m = /oldcomm=(\S+) newcomm=(\S+)/.exec(EV.text[i]);
            if (m) steps.push([i, "改名 " + m[1] + " → " + m[2]]);
          }
          if (L.exit >= 0) steps.push([L.exit, "退出"]);
          steps.sort((x, y) => EV.ts[x[0]] - EV.ts[y[0]]);
          if (!f) add("采集开始前已存在");
          for (const [i, t] of steps) add(t + " @ ", at(i));
          if (L.exit < 0) add("采集结束时仍存在");
          add("被唤醒 " + L.wake + " 次");
        } else if (L.pids.size) {
          const ps = [...L.pids].sort((x, y) => x - y);
          add(ps.length + " 个 PID：" + ps.slice(0, 8).join(", ") + (ps.length > 8 ? " …" : ""));
        }
        if (L.runs) add("运行 " + fmtTime(L.run / 1e6) + "，调度 " + L.runs.toLocaleString("en-US") + " 次，CPU " +
                        [...L.cpus].sort((x, y) => x - y).join(","));
        add("相关事件 " + L.n.toLocaleString("en-US") + " 条");
        lifeTxt.replaceChildren(...parts);
      }
      function focusLife() {
        const L = lifeOf();
        if (!L || !(L.t1 >= L.t0)) return;
        const a = L.t0 / 1000, b = L.t1 / 1000, pad = Math.max((b - a) * 0.03, 5);
        mark = [a, b];
        setView(a - pad, b + pad);
        cv.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
      // ---- time zone ----
      function zoneRange() {          // [start ns, end ns] in time order, or null
        if (zoneA < 0 || zoneB < 0) return null;
        const a = EV.ts[zoneA], b = EV.ts[zoneB];
        return a <= b ? [a, b] : [b, a];
      }
      function zoneOf(i) {
        const r = zoneRange();
        return !!r && EV.ts[i] >= r[0] && EV.ts[i] <= r[1];
      }
      function setZone(i, start) {
        if (start) zoneA = zoneA === i ? -1 : i; else zoneB = zoneB === i ? -1 : i;
        // keep start before end
        if (zoneA >= 0 && zoneB >= 0 && EV.ts[zoneA] > EV.ts[zoneB]) [zoneA, zoneB] = [zoneB, zoneA];
        paintZone(); paint();
        const r = zoneRange();
        if (r) { mark = [r[0] / 1000, r[1] / 1000]; draw(); }
      }
      const evLabel = (i) => (EV.ts[i] / 1e9).toFixed(6) + " s " + EV.names[EV.name[i]] + "（cpu" + EV.cpu[i] + " " + EV.comms[EV.comm[i]] + "-" + EV.pid[i] + "）";
      // export needs a complete zone (start and end) or no zone at all (= the whole capture)
      const zoneHalf = () => (zoneA >= 0) !== (zoneB >= 0);
      function exportIdx() {          // event indices to export: the zone, else every saved event
        const r = zoneRange();
        const a = r ? lowerBound(r[0]) : 0;
        const b = r ? lowerBound(r[1] + 1) : N;
        const out = [];
        for (let i = a; i < b; i++) if (!exportFiltered || passes(i)) out.push(i);
        return out;
      }
      function paintZone() {
        const r = zoneRange();
        zoneFocus.disabled = !r;
        zoneSwap.disabled = zoneA < 0 || zoneB < 0;
        const parts = [];
        parts.push("起点：" + (zoneA >= 0 ? evLabel(zoneA) : "未选"));
        parts.push("终点：" + (zoneB >= 0 ? evLabel(zoneB) : "未选"));
        if (r) {
          const n = lowerBound(r[1] + 1) - lowerBound(r[0]);
          parts.push("跨度 " + fmtTime((r[1] - r[0]) / 1e9) + "，" + n.toLocaleString("en-US") + " 条事件");
        } else if (zoneHalf()) parts.push("还要选" + (zoneA < 0 ? "起点" : "终点") + "才能导出区间；或「清除」后导出全部");
        else parts.push("在行首点「起」「止」选择；不选区间时导出全部事件");
        zoneTxt.textContent = parts.join(" · ");
        const what = r || zoneHalf() ? "区间" : "全部";
        expCsv.textContent = "导出" + what + " CSV";
        expTxt.textContent = "导出" + what + " TXT";
        expCsv.disabled = expTxt.disabled = zoneHalf();
      }
      function focusZone() {
        const r = zoneRange();
        if (!r) return;
        const a = r[0] / 1000, b = r[1] / 1000, pad = Math.max((b - a) * 0.03, 5);
        mark = [a, b];
        keepCur = false;
        setView(a - pad, b + pad);
        // show the start event at the top of the list
        const k = rows.indexOf(r[0] === EV.ts[zoneA] ? zoneA : zoneB);
        if (k >= 0) { scroller.scrollTop = Math.max(0, k * RH - RH); paint(); }
        cv.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
      function exportZone(kind) {
        if (zoneHalf()) return;
        const idx = exportIdx();
        const sysOf = (i) => (EV.systems ? EV.systems[EV.name[i]] : "");
        let body;
        if (kind === "csv") {
          const q = (v) => { const t = String(v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
          body = ["time_s,cpu,comm,pid,system,event,fields"].concat(idx.map((i) => [
            (EV.ts[i] / 1e9).toFixed(9), EV.cpu[i], q(EV.comms[EV.comm[i]]), EV.pid[i], sysOf(i),
            EV.names[EV.name[i]], q(EV.text[i])].join(","))).join("\n") + "\n";
        } else {
          const pad = (t, n) => (t.length >= n ? t : " ".repeat(n - t.length) + t);
          body = idx.map((i) => pad(EV.comms[EV.comm[i]] + "-" + EV.pid[i], 22) + " [" +
            String(EV.cpu[i]).padStart(3, "0") + "] " + (EV.ts[i] / 1e9).toFixed(9) + ": " +
            EV.names[EV.name[i]] + ": " + EV.text[i]).join("\n") + "\n";
        }
        const r = zoneRange();
        const name = "sysperf_events_" + (r ? (r[0] / 1e9).toFixed(6) + "-" + (r[1] / 1e9).toFixed(6) : "all") +
          (exportFiltered ? "_filtered" : "") + "." + kind;
        const a = el("a", { href: URL.createObjectURL(new Blob([body], { type: kind === "csv" ? "text/csv" : "text/plain" })), download: name });
        document.body.append(a); a.click(); a.remove();
        zoneTxt.textContent = "已导出 " + idx.length.toLocaleString("en-US") + " 条到 " + name +
          (EV.dropped ? "（注意：只保存了前 " + N.toLocaleString("en-US") + " 条事件）" : "");
        setTimeout(paintZone, 4000);
      }
      function rowPid(i) {
        // idle (pid 0) is not drawn: use the task the event is about (wakeup / switch-in target)
        let pid = EV.pid[i];
        if (!pid) {
          const m = /(?:^|\s)(?:next_pid|pid|child_pid)=(\d+)/.exec(EV.text[i]);
          pid = m ? +m[1] : 0;
        }
        return pid;
      }
      function pickRow(i) {
        cur = i;
        const us = EV.ts[i] / 1000;
        mark = [us, us];
        const pid = rowPid(i);
        if (pid && !(sel && sel.kind === "pid" && sel.pid === pid)) select({ kind: "pid", pid }, false, true);
        else { draw(); paint(); }
      }
      // double-click: zoom the timeline around the event (±1 ms, or keep a narrower view)
      function focusRow(i) {
        pickRow(i);
        const us = EV.ts[i] / 1000;
        const span = Math.min(v1 - v0, 2000);
        keepCur = true;
        setView(us - span / 2, us + span / 2);
        cv.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
      // scroll to the first related event at/after t (ns), preferring one on the given cpu
      function reveal(tns, cpu, soft) {
        let k = 0;
        while (k < rows.length && EV.ts[rows[k]] < tns) k++;
        let best = -1;
        for (let j = k, lim = soft ? rows.length : k + 5000; j < rows.length && j < lim; j++) {
          if (related(rows[j])) { if (best < 0) best = j; if (EV.cpu[rows[j]] === cpu) { best = j; break; } }
        }
        if (best < 0) {
          if (soft) return;
          best = Math.min(k, rows.length - 1);
        }
        if (best < 0) return;
        if (!soft) cur = rows[best];
        scroller.scrollTop = Math.max(0, best * RH - VIEW_H / 3);
        paint();
      }
      // matching events to draw on the timeline (null when no filter is set or the toggle is off)
      function ticks() { return showOnTl && matches && matches.length ? matches : null; }
      // nearest tick on `cpu` within tol us of t us
      function tickAt(cpu, t, tol) {
        const tk = ticks();
        if (!tk) return -1;
        let best = -1, bd = Infinity;
        for (let k = mLower((t - tol) * 1000); k < tk.length && EV.ts[tk[k]] <= (t + tol) * 1000; k++) {
          const i = tk[k];
          if (EV.cpu[i] !== cpu) continue;
          const d = Math.abs(EV.ts[i] / 1000 - t);
          if (d < bd) { bd = d; best = i; }
        }
        return best;
      }
      function pickAndShow(i) {
        pickRow(i);
        const k = rows.indexOf(i);
        if (k >= 0) { scroller.scrollTop = Math.max(0, k * RH - VIEW_H / 2 + RH / 2); paint(); }
      }
      function describe(i) {
        return { name: EV.names[EV.name[i]], t: EV.ts[i] / 1e9, cpu: EV.cpu[i],
                 who: EV.comms[EV.comm[i]] + "-" + EV.pid[i], text: EV.text[i] };
      }
      paintZone();
      scroller.addEventListener("scroll", () => requestAnimationFrame(paint));
      return { refresh, reveal, ticks, tickAt, pickAndShow, describe, shapeOf, schedOn, ovOn,
               ts: (i) => EV.ts[i], cpu: (i) => EV.cpu[i] };
    }

    redraws.add(() => { density = null; draw(); });
    requestAnimationFrame(() => { draw(); if (evList) evList.refresh(); applyPendingZoom(); });
    c.dataset.timeline = 1;
    return c;
  }

  const RENDER = { tiles: (w) => renderTiles(w), table: renderTable, line: renderLine, bars: renderBars,
                   hist: renderHist, stack: renderStack, heatmap: renderHeatmap, timeline: renderTimeline,
                   text: (w) => card(w, el("pre", { text: w.body })) };

  // ---------- pages ----------
  function titleOf(name) { const m = DATA.modules.find((x) => x.name === name); return m ? m.title : name; }

  function overview() {
    const out = [el("header", { class: "page" },
      el("h1", { text: "概览" }),
      el("div", { class: "sub", text: DATA.trace }))];
    out.push(renderTiles({ items: [
      { label: "采集时长", value: DATA.duration, fmt: "s" },
      { label: "CPU", value: DATA.ncpu, fmt: "int" }].concat(DATA.headline) }, true));
    const kv = el("div", { class: "kv" });
    const keys = ["date", "uname", "modules", "command", "duration", "trace_cmd", "events", "missing_events", "cmdline"];
    for (const k of keys) if (DATA.meta[k]) kv.append(el("div", { class: "k", text: k }), el("div", { class: "v", text: DATA.meta[k] }));
    if (kv.children.length) out.push(card({ title: "采集信息（meta.txt）" }, kv));
    if (DATA.warnings && DATA.warnings.length)
      out.push(card({ title: "解析警告", note: "这些事件的字段和分析器预期的不一致（内核版本差异），已跳过" },
        el("pre", { text: DATA.warnings.join("\n") })));
    return out;
  }

  function page(name) {
    const m = DATA.modules.find((x) => x.name === name);
    if (!m) return overview();
    return [el("header", { class: "page" }, el("h1", { text: m.title }))].concat(
      m.widgets.map((w) => (RENDER[w.type] || ((x) => card(x, el("pre", { text: JSON.stringify(x).slice(0, 400) }))))(w)));
  }

  const nav = el("nav");
  const main = el("main");
  root.append(nav, main);
  function buildNav(active) {
    nav.replaceChildren(el("div", { class: "brand", text: "sysperf" }));
    const add = (name, title) => nav.append(el("a", { href: "#/" + name, class: name === active ? "active" : null, text: title }));
    add("", "概览");
    for (const m of DATA.modules) add(m.name, m.title);
    const sel = el("select", { class: "theme", onchange: (e) => setTheme(e.target.value) },
      ...[["auto", "主题：跟随系统"], ["light", "主题：浅色"], ["dark", "主题：深色"]].map(([v, t]) => {
        const o = el("option", { value: v, text: t });
        if ((localStorage.getItem("sysperf-theme") || "auto") === v) o.selected = true;
        return o;
      }));
    nav.append(sel);
  }
  function setTheme(v) {
    localStorage.setItem("sysperf-theme", v);
    if (v === "auto") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", v);
    route();
  }
  function route() {
    hideTip();
    redraws.clear();
    const name = location.hash.replace(/^#\/?/, "");
    buildNav(name);
    main.replaceChildren(...page(name));
    const tl = main.querySelector("[data-timeline]");
    if (pendingZoom && tl) tl.scrollIntoView({ block: "start" });
    else scrollTo(0, 0);
  }
  const saved = localStorage.getItem("sysperf-theme");
  if (saved && saved !== "auto") document.documentElement.setAttribute("data-theme", saved);
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", route);
  addEventListener("hashchange", route);
  route();
})();
