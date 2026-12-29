// WeatherPlot — dual-axis canvas chart with multi-select locations and scroll-wheel zoom.
// Talks to the ASP.NET Core backend (/api/settings, /api/connect, /api/forecast).

const PALETTE = [
  '#ff6384', '#36a2eb', '#ffce56', '#4bc0c0',
  '#b482ff', '#ff9f40', '#78dc8c', '#e664e6',
];
const PAD_LEFT = 60;      // room for temperature axis labels
const PAD_RIGHT = 60;     // room for wind axis labels (when wind is on)
const PAD_TOP = 40;       // room for title + subtitle
const PAD_BOTTOM = 50;    // room for time axis labels
const LEGEND_W_DESKTOP = 210;    // legend panel, right side, inside the chart canvas
const LEGEND_W_MOBILE = 0;       // no in-canvas legend below this width
const MOBILE_WIDTH_PX = 560;     // canvas-width breakpoint for shrinking/hiding the legend

const el = (id) => document.getElementById(id);

// ----- Module state -----
let settingsDto = null;   // { baseUrl, username, hasPassword }
let forecasts = [];       // [{ name, points: [{time, temperature, windSpeed, windDirection, forecast}] }]
let visibility = {};      // locationName -> bool
let colorOf = {};         // locationName -> '#rrggbb'
let showTemp = true, showWind = true;
let zoom = null;          // null = full range, else { t0: ms, t1: ms }
let hover = null;         // { name, i, kind: 'temp'|'wind', px, py } or null
let plotRect = null;      // last-drawn plot area (for mouse hit tests)
let liveStream = null;    // EventSource open to /api/forecast/stream, or null
let panState = null;      // { startX, startXr: [t0, t1] } while the user is dragging the plot

// ----- Startup -----
window.addEventListener('DOMContentLoaded', init);

async function init() {
  el('connect').addEventListener('click', onConnect);
  el('refresh').addEventListener('click', onRefresh);
  el('showTemp').addEventListener('change', (e) => { showTemp = e.target.checked; draw(); });
  el('showWind').addEventListener('change', (e) => { showWind = e.target.checked; draw(); });
  el('locButton').addEventListener('click', toggleLocPopup);
  el('selectAll').addEventListener('click', () => setAllLocations(true));
  el('unselectAll').addEventListener('click', () => setAllLocations(false));
  el('resetZoom').addEventListener('click', () => {
    zoom = null;
    el('resetZoom').disabled = true;
    const wrap = el('chart').parentElement;
    if (wrap) wrap.classList.remove('zoomed');
    draw();
  });
  el('exportPdf').addEventListener('click', () => window.print());
  el('live').addEventListener('change', (e) => e.target.checked ? startLiveStream() : stopLiveStream());

  // Panel collapse: click or Enter/Space on the h2 toggles the panel; redraw so the chart
  // claims the newly-freed height (or gives it back on expand).
  document.querySelectorAll('.panel-head').forEach((head) => {
    head.addEventListener('click', () => togglePanel(head));
    head.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); togglePanel(head); }
    });
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#locPopup') && !e.target.closest('#locButton')) closeLocPopup();
  });

  const canvas = el('chart');
  canvas.addEventListener('mousedown', onCanvasMouseDown);
  canvas.addEventListener('mousemove', onCanvasMouseMove);
  canvas.addEventListener('mouseleave', () => { hover = null; hideTooltip(); if (!panState) draw(); });
  // Drag may end outside the canvas, so listen for mouseup on the window.
  window.addEventListener('mouseup', onCanvasMouseUp);
  canvas.addEventListener('wheel', onCanvasWheel, { passive: false });
  canvas.addEventListener('touchstart', onCanvasTouchStart, { passive: false });
  canvas.addEventListener('touchmove',  onCanvasTouchMove,  { passive: false });
  canvas.addEventListener('touchend',   onCanvasTouchEnd,   { passive: false });
  canvas.addEventListener('touchcancel', onCanvasTouchEnd,  { passive: false });
  window.addEventListener('resize', draw);
  // Dismiss the sticky tap-tooltip when the user taps anywhere outside the chart.
  document.addEventListener('touchstart', (e) => {
    if (!canvas.contains(e.target) && hover) { hover = null; hideTooltip(); draw(); }
  }, { passive: true });

  await loadSettings();
  // Try an opportunistic refresh if a password is already saved — gets the user to the chart in one click.
  if (settingsDto?.hasPassword) {
    try { await onConnect(/*quiet*/ true); } catch { /* user will see the empty state and can Connect manually */ }
  }
}

// ----- Settings -----

async function loadSettings() {
  try {
    const r = await fetch('/api/settings');
    settingsDto = await r.json();
    el('baseUrl').value = settingsDto.baseUrl;
    el('username').value = settingsDto.username;
    el('password').placeholder = settingsDto.hasPassword ? '(saved)' : '';
    el('dataSource').textContent = `Source: ${settingsDto.baseUrl} /i3x/v1`;
  } catch (e) {
    setStatus(`Settings could not be loaded: ${e.message}`, 'error');
  }
}

async function onConnect(quiet) {
  const baseUrl = el('baseUrl').value.trim();
  const username = el('username').value.trim();
  const password = el('password').value; // may be blank → keep saved password
  if (!baseUrl) return setStatus('Enter a Base URL.', 'error');

  setStatus('Saving connection…');
  try {
    const put = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl, username, password }),
    });
    if (!put.ok) throw new Error((await put.json())?.error ?? put.statusText);
    settingsDto = await put.json();
    el('password').value = '';
    el('password').placeholder = settingsDto.hasPassword ? '(saved)' : '';
    el('dataSource').textContent = `Source: ${settingsDto.baseUrl} /i3x/v1`;

    setStatus('Connecting…');
    const conn = await fetch('/api/connect', { method: 'POST' });
    if (!conn.ok) throw new Error((await conn.json())?.error ?? conn.statusText);
    const info = await conn.json();
    setStatus(`Connected to ${info.serverName ?? 'Intelligence Hub'} (i3x ${info.specVersion ?? '?'}).`, 'ok');

    // The user doesn't need the Base URL/Password fields once we're in; collapse the panel
    // so the chart gets the full viewport. Click the header again to re-open it.
    collapsePanel(el('connectionPanel'), true);

    await onRefresh();
  } catch (e) {
    const msg = typeof e === 'string' ? e : e.message;
    setStatus(`Connect failed: ${msg}`, 'error');
    if (!quiet) throw e;
  }
}

// ----- Refresh -----

async function onRefresh() {
  setStatus('Fetching locations + forecasts from i3x…');
  try {
    const r = await fetch('/api/forecast');   // no names → server returns all
    if (!r.ok) throw new Error((await r.json())?.error ?? r.statusText);
    const data = await r.json();
    // Preserve visibility by name across refreshes; new locations default to visible.
    const prevVis = { ...visibility };
    forecasts = data;
    visibility = {};
    colorOf = {};
    forecasts.forEach((f, i) => {
      visibility[f.name] = prevVis[f.name] ?? true;
      colorOf[f.name] = PALETTE[i % PALETTE.length];
    });
    zoom = null;                     // fresh data → fresh view
    el('resetZoom').disabled = true;
    rebuildLocationPopup();
    updateLocButtonLabel();
    el('refresh').disabled = false;
    el('exportPdf').disabled = forecasts.length === 0;
    el('locButton').disabled = forecasts.length === 0;
    setStatus(`Loaded ${forecasts.length} location${forecasts.length === 1 ? '' : 's'} from i3x.`, 'ok');
    draw();

    // The chart is live from here on: open the SSE stream so updates arrive without a Refresh.
    el('live').disabled = false;
    if (el('live').checked) startLiveStream();
  } catch (e) {
    setStatus(`Refresh failed: ${e.message}`, 'error');
  }
}

// ----- Multi-select dropdown -----

function toggleLocPopup() {
  const popup = el('locPopup');
  if (!popup.hidden) return closeLocPopup();
  const btn = el('locButton');
  const rect = btn.getBoundingClientRect();
  popup.style.left = `${rect.left + window.scrollX}px`;
  popup.style.top  = `${rect.bottom + window.scrollY + 4}px`;
  popup.hidden = false;
}
function closeLocPopup() { el('locPopup').hidden = true; }

function rebuildLocationPopup() {
  const ul = el('locList');
  ul.innerHTML = '';
  for (const f of forecasts) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !!visibility[f.name];
    cb.addEventListener('change', () => {
      visibility[f.name] = cb.checked;
      updateLocButtonLabel();
      draw();
    });
    const swatch = document.createElement('span');
    swatch.style.cssText = `display:inline-block;width:10px;height:10px;border-radius:50%;background:${colorOf[f.name]};margin:0 4px;`;
    const name = document.createElement('span');
    name.textContent = f.name;
    label.append(cb, swatch, name);
    li.append(label);
    ul.append(li);
  }
}

function setAllLocations(checked) {
  for (const f of forecasts) visibility[f.name] = checked;
  rebuildLocationPopup();
  updateLocButtonLabel();
  draw();
}

function updateLocButtonLabel() {
  const btn = el('locButton');
  const total = forecasts.length;
  const sel = forecasts.filter(f => visibility[f.name]);
  const n = sel.length;
  let text;
  if (total === 0) text = 'All locations';
  else if (n === 0) text = '(none selected)';
  else if (n === total) text = 'All locations';
  else if (n === 1) text = sel[0].name;
  else if (n === 2) text = `${sel[0].name}, ${sel[1].name}`;
  else text = `${n} locations selected`;
  btn.textContent = `${text} ▼`;
}

// ----- Chart -----

function visibleSeries() {
  return forecasts.filter(f => visibility[f.name] && f.points.length >= 2);
}

function dataTimeExtent() {
  let lo = Infinity, hi = -Infinity;
  for (const f of visibleSeries()) {
    for (const p of f.points) {
      const t = Date.parse(p.time);
      if (!Number.isFinite(t)) continue;
      if (t < lo) lo = t; if (t > hi) hi = t;
    }
  }
  return lo <= hi ? [lo, hi] : null;
}

function currentXRange() {
  const data = dataTimeExtent();
  if (!data) return null;
  if (!zoom) return data;
  // Clamp zoom window to current data.
  const t0 = Math.max(zoom.t0, data[0]);
  const t1 = Math.min(zoom.t1, data[1]);
  return t0 < t1 ? [t0, t1] : data;
}

function yExtent(getter, xr) {
  let lo = Infinity, hi = -Infinity;
  for (const f of visibleSeries()) {
    for (const p of f.points) {
      const t = Date.parse(p.time);
      if (!Number.isFinite(t) || t < xr[0] || t > xr[1]) continue;
      const v = getter(p); if (!Number.isFinite(v)) continue;
      if (v < lo) lo = v; if (v > hi) hi = v;
    }
  }
  return lo <= hi ? [lo, hi] : null;
}

function parseWindMph(s) {
  if (!s) return 0;
  const m = String(s).match(/-?\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) : 0;
}

function niceStep(approx) {
  const steps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 500];
  for (const s of steps) if (s >= approx) return s;
  return steps[steps.length - 1];
}

function draw() {
  const canvas = el('chart');
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth, cssH = canvas.clientHeight;
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  // Title + subtitle
  ctx.fillStyle = '#e6e9f0';
  ctx.font = '600 15px Segoe UI, system-ui, sans-serif';
  const titleBits = [];
  if (showTemp) titleBits.push('Temperature');
  if (showWind) titleBits.push('Wind');
  const titleText = titleBits.length
    ? `Weather Forecast — ${titleBits.join(' & ')} by Location`
    : 'Weather Forecast — (no series selected)';
  ctx.fillText(titleText, 10, 18);

  const vis = visibleSeries();
  const xr = currentXRange();
  const yr = showTemp && xr ? yExtent(p => p.temperature, xr) : null;
  const wr = showWind && xr ? yExtent(p => parseWindMph(p.windSpeed), xr) : null;

  ctx.fillStyle = '#9aa0ac';
  ctx.font = '12px Segoe UI, system-ui, sans-serif';
  if (!xr) {
    ctx.fillText(forecasts.length === 0 ? 'No data. Press Refresh.' : 'No locations visible — open the Location dropdown.', 10, 36);
    plotRect = null;
    return;
  }
  const hours = Math.max(1, Math.round((xr[1] - xr[0]) / 3_600_000));
  const sub = `${fmtDate(xr[0])}  →  ${fmtDate(xr[1])}   (${hours} h, ${vis.length} location${vis.length === 1 ? '' : 's'})` +
              (zoom ? '   [zoomed]' : '');
  ctx.fillText(sub, 10, 36);

  // Plot rectangle. The in-canvas legend shrinks and ultimately disappears on narrow screens
  // so the plot itself gets enough width to be useful on a phone.
  const legendW = cssW < MOBILE_WIDTH_PX ? LEGEND_W_MOBILE : LEGEND_W_DESKTOP;
  const rightPad = legendW + (showWind ? PAD_RIGHT : 10);
  const plotLeft = PAD_LEFT;
  const plotRight = cssW - rightPad;
  const plotTop = PAD_TOP;
  const plotBottom = cssH - PAD_BOTTOM;
  plotRect = { left: plotLeft, top: plotTop, right: plotRight, bottom: plotBottom, xr, yr, wr };

  ctx.fillStyle = '#181a21';
  ctx.fillRect(plotLeft, plotTop, plotRight - plotLeft, plotBottom - plotTop);

  // Temperature Y-axis (left)
  if (showTemp && yr) drawTempAxis(ctx, yr);
  // Wind axis (right)
  if (showWind && wr) drawWindAxis(ctx, wr);
  // X-axis (time)
  drawXAxis(ctx, xr);

  // Series
  const timeToX = t => plotLeft + ((t - xr[0]) / (xr[1] - xr[0])) * (plotRight - plotLeft);
  const tempToY = v => yr ? plotBottom - ((v - yr[0]) / (yr[1] - yr[0])) * (plotBottom - plotTop) : null;
  const windToY = v => wr ? plotBottom - ((v - wr[0]) / (wr[1] - wr[0])) * (plotBottom - plotTop) : null;

  ctx.save();
  ctx.beginPath();
  ctx.rect(plotLeft, plotTop, plotRight - plotLeft, plotBottom - plotTop);
  ctx.clip();

  for (const f of vis) {
    const c = colorOf[f.name];
    if (showTemp && yr) {
      ctx.strokeStyle = c; ctx.lineWidth = 2; ctx.setLineDash([]);
      ctx.beginPath();
      let first = true;
      for (const p of f.points) {
        const t = Date.parse(p.time); if (!Number.isFinite(t)) continue;
        const x = timeToX(t); const y = tempToY(p.temperature);
        if (x < plotLeft - 2 || x > plotRight + 2) continue;
        if (first) { ctx.moveTo(x, y); first = false; } else { ctx.lineTo(x, y); }
      }
      ctx.stroke();
    }
    if (showWind && wr) {
      ctx.strokeStyle = c; ctx.lineWidth = 1.5; ctx.setLineDash([5, 4]);
      ctx.beginPath();
      let first = true;
      for (const p of f.points) {
        const t = Date.parse(p.time); if (!Number.isFinite(t)) continue;
        const x = timeToX(t); const y = windToY(parseWindMph(p.windSpeed));
        if (first) { ctx.moveTo(x, y); first = false; } else { ctx.lineTo(x, y); }
      }
      ctx.stroke();
    }
  }
  ctx.restore();
  ctx.setLineDash([]);

  // Legend panel (right of plot, inside the canvas). Skipped entirely on narrow screens —
  // the Location dropdown button in the top toolbar is the primary picker there.
  if (legendW > 0) {
    drawLegend(ctx, plotRight + (showWind ? PAD_RIGHT : 10), plotTop, legendW - 10, plotBottom - plotTop);
  }

  // Hover highlight + tooltip
  if (hover) drawHover(ctx);
}

function drawTempAxis(ctx, yr) {
  const { left, top, right, bottom } = plotRect;
  ctx.strokeStyle = '#2b2f3a'; ctx.lineWidth = 1;
  ctx.fillStyle = '#9aa0ac'; ctx.font = '11px Segoe UI, system-ui, sans-serif';
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  const step = niceStep((yr[1] - yr[0]) / 8);
  const start = Math.ceil(yr[0] / step) * step;
  for (let v = start; v <= yr[1]; v += step) {
    const y = bottom - ((v - yr[0]) / (yr[1] - yr[0])) * (bottom - top);
    ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
    ctx.fillText(`${Math.round(v)}°`, left - 4, y);
  }
  ctx.save();
  ctx.translate(14, (top + bottom) / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = '#c0c6d2';
  ctx.fillText('Temperature (°F)', 0, 0);
  ctx.restore();
}

function drawWindAxis(ctx, wr) {
  const { right, top, bottom } = plotRect;
  ctx.strokeStyle = '#2b2f3a'; ctx.lineWidth = 1;
  ctx.fillStyle = '#9aa0ac'; ctx.font = '11px Segoe UI, system-ui, sans-serif';
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  const step = niceStep((wr[1] - wr[0]) / 8);
  const start = Math.ceil(wr[0] / step) * step;
  for (let v = start; v <= wr[1]; v += step) {
    const y = bottom - ((v - wr[0]) / (wr[1] - wr[0])) * (bottom - top);
    ctx.fillText(`${Math.round(v)}`, right + 4, y);
  }
  ctx.save();
  ctx.translate(right + PAD_RIGHT - 8, (top + bottom) / 2);
  ctx.rotate(Math.PI / 2);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = '#c0c6d2';
  ctx.fillText('Wind Speed (mph)', 0, 0);
  ctx.restore();
}

function drawXAxis(ctx, xr) {
  const { left, top, right, bottom } = plotRect;
  ctx.strokeStyle = '#2b2f3a'; ctx.fillStyle = '#9aa0ac';
  ctx.font = '11px Segoe UI, system-ui, sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  const hours = (xr[1] - xr[0]) / 3_600_000;
  const stepH = hours <= 24 ? 2 : hours <= 72 ? 6 : 12;
  const stepMs = stepH * 3_600_000;
  const start = Math.ceil(xr[0] / stepMs) * stepMs;
  for (let t = start; t <= xr[1]; t += stepMs) {
    const x = left + ((t - xr[0]) / (xr[1] - xr[0])) * (right - left);
    ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, bottom); ctx.stroke();
    const d = new Date(t);
    const label = d.getHours() === 0 ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
                                      : d.toLocaleTimeString(undefined, { hour: 'numeric' });
    ctx.fillText(label, x, bottom + 4);
  }
  ctx.strokeStyle = '#30343f';
  ctx.strokeRect(left, top, right - left, bottom - top);
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#c0c6d2';
  // When zoomed, hint that the chart can be dragged — otherwise just the axis name.
  ctx.fillText(zoom ? 'Time — drag to scroll, scroll-wheel to zoom' : 'Time', left, bottom + 24);
}

function drawLegend(ctx, x, y, w, h) {
  ctx.fillStyle = '#1c1e26';
  ctx.strokeStyle = '#30343f';
  ctx.fillRect(x, y, w, h);
  ctx.strokeRect(x, y, w, h);
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  ctx.font = '600 12px Segoe UI, system-ui, sans-serif'; ctx.fillStyle = '#e6e9f0';
  ctx.fillText('Locations', x + 8, y + 16);
  ctx.font = '11px Segoe UI, system-ui, sans-serif'; ctx.fillStyle = '#9aa0ac';
  ctx.fillText('— temp    - - wind', x + 8, y + 30);
  const rowH = 42;
  let yy = y + 42;
  for (const f of forecasts) {
    const visible = !!visibility[f.name];
    const c = visible ? colorOf[f.name] : '#5a5f6b';
    // temp swatch (solid)
    ctx.strokeStyle = c; ctx.lineWidth = 2.5; ctx.setLineDash([]);
    ctx.beginPath(); ctx.moveTo(x + 8, yy + 6); ctx.lineTo(x + 28, yy + 6); ctx.stroke();
    // wind swatch (dashed)
    ctx.lineWidth = 1.5; ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(x + 32, yy + 6); ctx.lineTo(x + 52, yy + 6); ctx.stroke();
    ctx.setLineDash([]);
    // name + current
    ctx.fillStyle = visible ? '#e6e9f0' : '#747a86';
    ctx.font = '600 12px Segoe UI, system-ui, sans-serif';
    ctx.fillText(f.name, x + 60, yy + 10);
    ctx.font = '11px Segoe UI, system-ui, sans-serif';
    ctx.fillStyle = visible ? '#9aa0ac' : '#5a5f6b';
    const p0 = f.points[0];
    if (p0) {
      const line = `${Math.round(p0.temperature)}°F  ${p0.windDirection || ''} ${p0.windSpeed || ''}`.trim();
      ctx.fillText(line, x + 8, yy + 24);
      let fc = p0.forecast || '';
      if (fc.length > 28) fc = fc.slice(0, 26) + '…';
      ctx.fillText(fc, x + 8, yy + 36);
    }
    yy += rowH;
    if (yy > y + h - rowH) break;
  }
}

function drawHover(ctx) {
  const { name, i, kind, px, py } = hover;
  const f = forecasts.find(x => x.name === name);
  if (!f) return;
  const p = f.points[i];
  const c = colorOf[name];

  ctx.strokeStyle = c; ctx.lineWidth = 2; ctx.setLineDash([]);
  ctx.beginPath(); ctx.arc(px, py, 5, 0, Math.PI * 2); ctx.stroke();

  showTooltip(px, py, [
    { text: `${name}  (${kind})`, color: c, bold: true },
    { text: new Date(p.time).toLocaleString(), color: '#9aa0ac' },
    { text: `${Math.round(p.temperature)}°F   Wind ${p.windDirection || ''} ${p.windSpeed || ''}`.trim(), color: '#e6e9f0' },
    { text: p.forecast || '', color: '#9aa0ac' },
  ]);
}

function showTooltip(px, py, lines) {
  const tip = el('tooltip');
  const canvas = el('chart');
  const parent = canvas.parentElement;
  const left = Math.min(Math.max(px + 12, 4), parent.clientWidth - 220);
  const top  = Math.max(py - 70, 4);
  tip.style.left = `${left}px`; tip.style.top = `${top}px`;
  tip.innerHTML = lines.map(l => `<div style="color:${l.color}${l.bold ? ';font-weight:600' : ''}">${escapeHtml(l.text)}</div>`).join('');
  tip.hidden = false;
}
function hideTooltip() { el('tooltip').hidden = true; }

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// ----- Mouse: hover + scroll zoom -----

function canvasPoint(e) {
  const r = el('chart').getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

function onCanvasMouseDown(e) {
  if (!plotRect || !zoom) return;        // Nothing to pan when the whole data range is already shown
  if (e.button !== 0) return;            // Left button only
  const { x, y } = canvasPoint(e);
  if (x < plotRect.left || x > plotRect.right || y < plotRect.top || y > plotRect.bottom) return;
  panState = { startX: x, startXr: [plotRect.xr[0], plotRect.xr[1]] };
  el('chart').style.cursor = 'grabbing';
  hover = null; hideTooltip();
  e.preventDefault();
}

function onCanvasMouseUp() {
  if (!panState) return;
  panState = null;
  el('chart').style.cursor = '';         // back to crosshair (set in CSS)
}

function onCanvasMouseMove(e) {
  if (!plotRect) return;
  const { x, y } = canvasPoint(e);
  if (panState) {
    panByPixels(panState.startX - x, panState.startXr);
    return;
  }
  if (x < plotRect.left || x > plotRect.right || y < plotRect.top || y > plotRect.bottom) {
    if (hover) { hover = null; hideTooltip(); draw(); }
    return;
  }
  const { left, right, top, bottom, xr, yr, wr } = plotRect;
  let best = null;
  for (const f of visibleSeries()) {
    for (let i = 0; i < f.points.length; i++) {
      const p = f.points[i];
      const t = Date.parse(p.time); if (!Number.isFinite(t) || t < xr[0] || t > xr[1]) continue;
      const px = left + ((t - xr[0]) / (xr[1] - xr[0])) * (right - left);
      if (showTemp && yr) {
        const py = bottom - ((p.temperature - yr[0]) / (yr[1] - yr[0])) * (bottom - top);
        const d = (px - x) ** 2 + (py - y) ** 2;
        if (!best || d < best.d) best = { name: f.name, i, kind: 'temp', px, py, d };
      }
      if (showWind && wr) {
        const v = parseWindMph(p.windSpeed);
        const py = bottom - ((v - wr[0]) / (wr[1] - wr[0])) * (bottom - top);
        const d = (px - x) ** 2 + (py - y) ** 2;
        if (!best || d < best.d) best = { name: f.name, i, kind: 'wind', px, py, d };
      }
    }
  }
  if (best && best.d <= 25 * 25) {
    hover = best; draw();
  } else if (hover) {
    hover = null; hideTooltip(); draw();
  }
}

function onCanvasWheel(e) {
  if (!plotRect) return;
  const { x } = canvasPoint(e);
  const { left, right, xr } = plotRect;
  if (x < left || x > right) return;
  e.preventDefault();

  // Horizontal wheel/trackpad gesture OR Shift+wheel = pan the time axis.
  // Plain vertical wheel still zooms, centered at the cursor.
  const dx = e.deltaX, dy = e.deltaY;
  if (e.shiftKey || Math.abs(dx) > Math.abs(dy)) {
    const pixels = (e.shiftKey && dx === 0) ? dy : dx;
    panByPixels(pixels * 0.6, [xr[0], xr[1]]);
  } else {
    zoomAtX(x, dy < 0 ? 1 / 1.25 : 1.25);
  }
}

/** Shifts the visible time range by `dxPx` canvas pixels relative to `baseXr`, clamped to the full
 *  data extent. A positive dxPx means dragging the view to the LEFT (showing LATER times). */
function panByPixels(dxPx, baseXr) {
  if (!plotRect) return;
  const { left, right } = plotRect;
  const data = dataTimeExtent();
  if (!data) return;
  const rangeMs = baseXr[1] - baseXr[0];
  const dt = dxPx * rangeMs / (right - left);
  let t0 = baseXr[0] + dt;
  let t1 = baseXr[1] + dt;
  if (t0 < data[0]) { t0 = data[0]; t1 = t0 + rangeMs; }
  if (t1 > data[1]) { t1 = data[1]; t0 = t1 - rangeMs; }
  zoom = (t1 - t0 >= data[1] - data[0] - 1) ? null : { t0, t1 };
  el('resetZoom').disabled = !zoom;
  const wrap = el('chart').parentElement;
  if (wrap) wrap.classList.toggle('zoomed', !!zoom);
  draw();
}

/** Zooms the time axis by `factor` while keeping the moment under `x` (canvas px) fixed. */
function zoomAtX(x, factor) {
  if (!plotRect) return;
  const { left, right, xr } = plotRect;
  const data = dataTimeExtent();
  if (!data) return;

  const rangeMs = xr[1] - xr[0];
  let newRange = rangeMs * factor;
  const minMs = 3_600_000;
  if (newRange < minMs) newRange = minMs;
  if (newRange > data[1] - data[0]) newRange = data[1] - data[0];

  const frac = Math.max(0, Math.min(1, (x - left) / (right - left)));
  const anchorT = xr[0] + frac * rangeMs;
  let t0 = anchorT - frac * newRange;
  let t1 = t0 + newRange;
  if (t0 < data[0]) { t0 = data[0]; t1 = t0 + newRange; }
  if (t1 > data[1]) { t1 = data[1]; t0 = t1 - newRange; }
  zoom = (t1 - t0 >= data[1] - data[0] - 1) ? null : { t0, t1 };
  el('resetZoom').disabled = !zoom;
  const wrap = el('chart').parentElement;
  if (wrap) wrap.classList.toggle('zoomed', !!zoom);
  draw();
}

// ----- Touch: tap-to-show-tooltip + pinch-to-zoom -----

let pinchState = null; // { startDist, startRange: ms, anchorX } while a pinch is active

function touchPoint(t) {
  const r = el('chart').getBoundingClientRect();
  return { x: t.clientX - r.left, y: t.clientY - r.top };
}

function onCanvasTouchStart(e) {
  if (!plotRect) return;
  if (e.touches.length === 2) {
    e.preventDefault();
    const a = touchPoint(e.touches[0]);
    const b = touchPoint(e.touches[1]);
    const dx = a.x - b.x, dy = a.y - b.y;
    pinchState = {
      startDist: Math.hypot(dx, dy),
      startRange: plotRect.xr[1] - plotRect.xr[0],
      anchorX: (a.x + b.x) / 2,
    };
    hover = null; hideTooltip();
  } else if (e.touches.length === 1) {
    // Treat a single-touch as a tap-near-point: run the same nearest-point hit test as hover.
    // If the plot is already zoomed, record the start position so a subsequent drag can pan.
    e.preventDefault();
    pinchState = null;
    const { x } = touchPoint(e.touches[0]);
    if (zoom && plotRect && x >= plotRect.left && x <= plotRect.right) {
      panState = { startX: x, startXr: [plotRect.xr[0], plotRect.xr[1]] };
    }
    showTooltipForTouch(e.touches[0]);
  }
}

function onCanvasTouchMove(e) {
  if (!plotRect) return;
  if (pinchState && e.touches.length === 2) {
    e.preventDefault();
    const a = touchPoint(e.touches[0]);
    const b = touchPoint(e.touches[1]);
    const dist = Math.hypot(a.x - b.x, a.y - b.y);
    if (dist < 10 || pinchState.startDist < 10) return;
    // Pinch out (dist grows) zooms in; pinch in zooms out. New time range is startRange scaled by
    // the inverse distance ratio.
    const factor = pinchState.startDist / dist;
    // Re-anchor at the current pinch midpoint (lets the user walk the view by moving fingers).
    const anchorX = (a.x + b.x) / 2;
    const data = dataTimeExtent();
    if (!data) return;
    let newRange = pinchState.startRange * factor;
    const minMs = 3_600_000;
    if (newRange < minMs) newRange = minMs;
    if (newRange > data[1] - data[0]) newRange = data[1] - data[0];
    const { left, right, xr } = plotRect;
    const frac = Math.max(0, Math.min(1, (anchorX - left) / (right - left)));
    const anchorT = xr[0] + frac * (xr[1] - xr[0]);
    let t0 = anchorT - frac * newRange;
    let t1 = t0 + newRange;
    if (t0 < data[0]) { t0 = data[0]; t1 = t0 + newRange; }
    if (t1 > data[1]) { t1 = data[1]; t0 = t1 - newRange; }
    zoom = (t1 - t0 >= data[1] - data[0] - 1) ? null : { t0, t1 };
    el('resetZoom').disabled = !zoom;
    draw();
  } else if (!pinchState && e.touches.length === 1) {
    e.preventDefault();
    if (panState) {
      // Horizontal finger drag pans the time axis once the user has moved past a small threshold.
      const { x } = touchPoint(e.touches[0]);
      const dxPx = panState.startX - x;
      if (Math.abs(dxPx) > 4) {
        hover = null; hideTooltip();
        panByPixels(dxPx, panState.startXr);
        return;
      }
    }
    showTooltipForTouch(e.touches[0]);
  }
}

function onCanvasTouchEnd(e) {
  // Any touch end resets pinch and pan; leave the sticky tap tooltip visible until dismissed
  // by a tap outside the chart (wired up in init()).
  if (e.touches.length < 2) pinchState = null;
  if (e.touches.length === 0) panState = null;
}

function showTooltipForTouch(touch) {
  const { x, y } = touchPoint(touch);
  // Reuse the mouse hit-test logic by faking a MouseEvent-like object.
  onCanvasMouseMove({ clientX: touch.clientX, clientY: touch.clientY });
  // onCanvasMouseMove calls canvasPoint(e), which reads the bounding rect too — that's fine.
}

// ----- Helpers -----

// ----- Live streaming (i3X subscriptions via server-side SSE relay) -----

function startLiveStream() {
  stopLiveStream();
  const es = new EventSource('/api/forecast/stream');
  liveStream = es;

  es.addEventListener('update', (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (!Array.isArray(data)) return;
      // Preserve visibility/colour across pushes; add new locations as visible.
      const prevVis = { ...visibility };
      const prevColor = { ...colorOf };
      forecasts = data;
      visibility = {};
      colorOf = {};
      forecasts.forEach((f, i) => {
        visibility[f.name] = prevVis[f.name] ?? true;
        colorOf[f.name] = prevColor[f.name] ?? PALETTE[i % PALETTE.length];
      });
      rebuildLocationPopup();
      updateLocButtonLabel();
      el('exportPdf').disabled = forecasts.length === 0;
      el('locButton').disabled = forecasts.length === 0;
      draw();
    } catch { /* malformed push — ignore this one */ }
  });

  es.addEventListener('error', (ev) => {
    // Server-initiated error event with a message body.
    try {
      const data = JSON.parse(ev.data);
      if (data?.error) setStatus(`Live: ${data.error}`, 'error');
    } catch { /* EventSource's generic onerror fires too, but ev.data is undefined there */ }
  });

  es.onerror = () => {
    // Network/transport failure. EventSource auto-reconnects (readyState goes CONNECTING→OPEN
    // again), so leave the live dot visible unless it closes permanently.
    if (es.readyState === EventSource.CLOSED) {
      el('liveDot').hidden = true;
      setStatus('Live stream closed; press Refresh to reconnect.', 'error');
      liveStream = null;
    }
  };

  es.addEventListener('open', () => { el('liveDot').hidden = false; });
  // Browsers fire 'open' a tick after readyState flips, so show the dot optimistically too.
  el('liveDot').hidden = false;
}

function stopLiveStream() {
  if (liveStream) { liveStream.close(); liveStream = null; }
  el('liveDot').hidden = true;
}

function togglePanel(head) {
  const panel = head.closest('.panel');
  if (!panel) return;
  collapsePanel(panel, !panel.classList.contains('collapsed'));
}

function collapsePanel(panel, collapsed) {
  panel.classList.toggle('collapsed', collapsed);
  const head = panel.querySelector('.panel-head');
  if (head) head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  // Let layout settle, then redraw so the canvas picks up its new bounding rect.
  requestAnimationFrame(draw);
}

function setStatus(text, cls) {
  const s = el('status');
  s.textContent = text;
  s.classList.remove('error', 'ok');
  if (cls) s.classList.add(cls);
}

function fmtDate(ms) {
  const d = new Date(ms);
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
