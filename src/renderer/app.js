'use strict';
/* global Icons, Color, Preview, SoftFx */
(function () {
  const api = window.keyglow;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pct = (v, cap) => Math.round(((v - (cap ? cap.min : 0)) / ((cap ? cap.max : 255) - (cap ? cap.min : 0) || 1)) * 100);

  const S = {
    devices: [],
    selectedId: null,
    settings: null,
    profiles: [],
    activeProfileId: null,
    lightsOff: null,
    info: null,
    page: 'devices',
    fxLabel: 'Idle',
  };

  const FX_NAMES = { audio: 'Music Visualizer', screen: 'Screen Colour Sync', cpu: 'CPU Load Meter', focus: 'Focus Timer' };

  const PRESETS = [
    { name: 'Night City', desc: 'Magenta wave', fx: [/wave|rainbow|flow|swirl|cycle|spectrum/i], hue: 228, sat: 255, speed: 90, bri: 230 },
    { name: 'Neon Rain', desc: 'Cyan raindrops', fx: [/\brain\b|raindrop|digital|star|twinkle|random|pixel/i, /reactive/i], hue: 128, sat: 255, speed: 150, bri: 230 },
    { name: 'Matrix', desc: 'Green code rain', fx: [/\brain\b|raindrop|digital|star|twinkle|random|pixel/i, /breath/i], hue: 85, sat: 255, speed: 140, bri: 220 },
    { name: 'Ice', desc: 'Pale blue breathing', fx: [/breath|pulse/i, /solid|static/i], hue: 140, sat: 110, speed: 60, bri: 210 },
    { name: 'Ember', desc: 'Glowing orange', fx: [/breath|pulse/i, /solid|static/i], hue: 12, sat: 255, speed: 70, bri: 220 },
    { name: 'Acid', desc: 'Solid yellow', fx: [/solid|static|single/i], hue: 40, sat: 255, speed: 128, bri: 255 },
    { name: 'Synthwave', desc: 'Purple gradient', fx: [/gradient/i, /wave|swirl|cycle/i], hue: 200, sat: 230, speed: 80, bri: 230 },
    { name: 'Reactor', desc: 'Cyan ripples on keys', fx: [/ripple|splash|nexus/i, /reactive/i], hue: 128, sat: 255, speed: 180, bri: 240 },
    { name: 'Stealth', desc: 'Dim red, low glare', fx: [/solid|static|single/i], hue: 0, sat: 255, speed: 128, bri: 35 },
    { name: 'Pure White', desc: 'Clean white light', fx: [/solid|static|single/i], hue: 0, sat: 0, speed: 128, bri: 200 },
    { name: 'Rainbow Flow', desc: 'Full spectrum', fx: [/rainbow|wave|spectrum|cycle|flow/i], hue: 0, sat: 255, speed: 128, bri: 255 },
  ];
  const SWATCHES = ['ff003c', 'ff6a00', 'fcee0a', '3dff9a', '00ff66', '00f0ff', '0066ff', '7a00ff', 'ff00c8', 'ffffff'];

  // ---------------- utilities ----------------
  function toast(type, msg, ms = 3800) {
    const el = document.createElement('div');
    el.className = `toast ${type || 'info'}`;
    const ic = { success: 'check', error: 'alert', warn: 'alert', info: 'info' }[type] || 'info';
    el.innerHTML = Icons.icon(ic) + `<div>${esc(msg)}</div>`;
    $('#toasts').appendChild(el);
    setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 250); }, ms);
    while ($('#toasts').children.length > 5) $('#toasts').firstChild.remove();
  }

  async function guard(fn, okMsg) {
    try {
      const r = await fn();
      if (okMsg) toast('success', typeof okMsg === 'function' ? okMsg(r) : okMsg);
      return r;
    } catch (e) {
      toast('error', e.message || String(e));
      return undefined;
    }
  }

  function modal({ title, text, input, okText = 'OK', danger = false }) {
    return new Promise((resolve) => {
      const back = $('#modalBack'), m = $('#modal');
      m.innerHTML = `<div class="mono-label">// CONFIRM</div><h2>${esc(title)}</h2>${text ? `<p>${esc(text)}</p>` : ''}
        ${input != null ? `<input class="input" id="modalInput" maxlength="60" value="${esc(input)}" />` : ''}
        <div class="modal-actions"><button class="hud-btn ghost" id="mCancel">Cancel</button><button class="hud-btn ${danger ? 'danger' : 'primary'}" id="mOk">${esc(okText)}</button></div>`;
      back.classList.remove('hidden');
      const inp = $('#modalInput');
      if (inp) { inp.focus(); inp.select(); } else $('#mOk').focus();
      const done = (v) => { back.classList.add('hidden'); document.removeEventListener('keydown', onKey, true); resolve(v); };
      const onKey = (e) => {
        if (e.key === 'Escape') { e.stopPropagation(); done(null); }
        if (e.key === 'Enter') { e.stopPropagation(); done(inp ? inp.value.trim() : true); }
      };
      document.addEventListener('keydown', onKey, true);
      $('#mCancel').onclick = () => done(null);
      $('#mOk').onclick = () => done(inp ? inp.value.trim() : true);
    });
  }

  function sel() { return S.devices.find((d) => d.id === S.selectedId) || null; }
  function caps(d) { return (d && d.capabilities) || {}; }
  function targets() {
    if (S.settings && S.settings.syncAll) return S.devices;
    const d = sel();
    return d ? [d] : [];
  }
  function effectName(d, id) {
    const e = (caps(d).effects || []).find((x) => x.id === id);
    return e ? e.name : '';
  }
  function isReactive(d, id) { return (caps(d).reactiveEffects || []).includes(id); }

  // translate an effect id from one keyboard to the closest effect on another
  function mapEffectTo(dst, src, id) {
    if (dst.id === src.id) return id;
    const name = effectName(src, id);
    const list = caps(dst).effects || [];
    let e = list.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!e) {
      const mode = Preview.modeFor(name, isReactive(src, id));
      e = list.find((x) => Preview.modeFor(x.name, isReactive(dst, x.id)) === mode);
    }
    return e ? e.id : undefined;
  }
  function pickEffect(d, regexes) {
    const list = caps(d).effects || [];
    for (const re of regexes) {
      const e = list.find((x) => re.test(x.name));
      if (e) return e.id;
    }
    const solid = SoftFx.solidEffect(caps(d));
    return solid != null ? solid : undefined;
  }

  // ---------------- navigation ----------------
  function go(page) {
    S.page = page;
    $$('.nav-item').forEach((n) => n.classList.toggle('active', n.dataset.page === page));
    $$('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${page}`));
    if (page === 'profiles') refreshRecentApps();
    if (page === 'lighting') Preview.wake();
  }

  // ---------------- devices ----------------
  const KB_ART = `<svg class="big" viewBox="0 0 160 70" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M8 6h136l8 8v48H16l-8-8z"/>${[0, 1, 2, 3].map((r) => [...Array(12)].map((_, c) => `<rect x="${18 + c * 10.5}" y="${14 + r * 10}" width="8" height="7"/>`).join('')).join('')}<rect x="44" y="54" width="60" height="6"/></svg>`;

  function renderDevices() {
    const grid = $('#deviceGrid');
    if (!S.devices.length) {
      grid.innerHTML = `<div class="panel empty-state">${KB_ART}<h2>Plug in your keyboard</h2>
        <p>Connect a supported keyboard with its USB cable (or 2.4 GHz dongle). It will show up here within a couple of seconds.</p>
        <button class="hud-btn primary" id="emptyRescan" title="Look for keyboards again">${Icons.icon('refresh')}Scan again</button></div>`;
      $('#emptyRescan').onclick = rescan;
    } else {
      grid.innerHTML = S.devices.map((d) => {
        const c = caps(d);
        const vidpid = `${(d.vendorId || 0).toString(16).padStart(4, '0')}:${(d.productId || 0).toString(16).padStart(4, '0')}`.toUpperCase();
        return `<div class="panel device-card ${d.id === S.selectedId ? 'selected' : ''}" data-id="${esc(d.id)}">
          <div class="dc-head"><div class="kb-ico">${Icons.icon('keyboard')}</div>
            <div><div class="dc-name">${esc(d.name)}</div>
            <div class="dc-status ${d.status === 'error' ? 'err' : ''}"><span class="dot ${d.status === 'error' ? 'err' : 'on'}"></span>${d.status === 'error' ? 'Problem: ' + esc(d.lastError) : 'Connected'}</div></div></div>
          <div class="kv"><span>Protocol</span><span>${esc(d.protocol || '—')}</span><span>Firmware</span><span>${esc(d.firmware || '—')}</span>
            <span>USB ID</span><span>${vidpid}</span><span>Driver</span><span>${esc(d.driverId)}</span></div>
          <div class="caps"><span class="tag tag-cyan">${(c.effects || []).length} effects</span>
            ${c.color ? '<span class="tag tag-cyan">Colour</span>' : ''}${c.speed ? '<span class="tag tag-cyan">Speed</span>' : ''}
            ${c.perKey ? '<span class="tag tag-yellow">Per-key RGB</span>' : ''}${c.save ? '<span class="tag tag-cyan">Onboard memory</span>' : ''}</div>
          <div class="dc-actions">
            <button class="hud-btn primary small" data-act="edit" title="Open the lighting editor for this keyboard">${Icons.icon('sun')}Edit lighting</button>
            ${c.save ? `<button class="hud-btn small" data-act="save" title="Store current lighting in keyboard memory">${Icons.icon('save')}Save to keyboard</button>` : ''}
            <button class="hud-btn small" data-act="reset" title="Go back to the lighting it had when connected">${Icons.icon('undo')}Undo changes</button>
          </div></div>`;
      }).join('');
      $$('.device-card').forEach((card) => {
        const id = card.dataset.id;
        card.querySelectorAll('[data-act]').forEach((b) => {
          b.onclick = () => {
            selectDevice(id);
            if (b.dataset.act === 'edit') go('lighting');
            if (b.dataset.act === 'save') saveToKeyboard();
            if (b.dataset.act === 'reset') resetDevice();
          };
        });
      });
    }
    $('#sbDevices').textContent = S.devices.length;
    renderDeviceSelect();
    $$('.needs-device').forEach((n) => n.classList.toggle('no-device', !S.devices.length));
  }

  function renderDeviceSelect() {
    const d = sel();
    $('#deviceSelectLabel').textContent = d ? d.name : 'No keyboard';
    $('#deviceSelectDot').className = `dot ${d ? (d.status === 'error' ? 'err' : 'on') : ''}`;
    $('#deviceMenu').innerHTML = S.devices.length
      ? S.devices.map((x) => `<button data-id="${esc(x.id)}" class="${x.id === S.selectedId ? 'sel' : ''}"><span class="dot ${x.status === 'error' ? 'err' : 'on'}"></span>${esc(x.name)}</button>`).join('')
      : '<div class="empty">Plug in your keyboard</div>';
    $$('#deviceMenu button').forEach((b) => { b.onclick = () => { selectDevice(b.dataset.id); $('#deviceMenu').classList.add('hidden'); }; });
  }

  function renderDrivers() {
    const list = (S.info && S.info.drivers) || [];
    $('#driverList').innerHTML = list.length
      ? list.map((d) => `<div class="diag-row"><code>${esc(d.file)}</code>${d.ok ? `<span class="ok">Loaded (${esc(d.id)})</span>` : `<span class="bad">Failed: ${esc(d.error)}</span>`}</div>`).join('')
      : '<div class="hint">No drivers found in src/main/drivers.</div>';
  }

  function selectDevice(id) {
    if (S.selectedId === id) return;
    S.userPicked = true;
    S.selectedId = id;
    api.setSettings({ selectedDevice: id }).catch(() => {});
    renderDevices();
    renderLighting();
  }

  function setDevices(list) {
    S.devices = list || [];
    const _usable = (d) => { const c = (d.info && d.info.capabilities) || d.capabilities || {}; return c.effects && c.effects.length > 0; };
    const _cur = S.devices.find((d) => d.id === S.selectedId);
    if (_cur && !_usable(_cur) && !S.userPicked && S.devices.some(_usable)) S.selectedId = null;
    if (!S.devices.find((d) => d.id === S.selectedId)) {
      const pref = S.settings && S.devices.find((d) => d.id === S.settings.selectedDevice);
      const usable = (d) => { const c = (d.info && d.info.capabilities) || d.capabilities || {}; return c.effects && c.effects.length > 0; };
      const best = S.devices.find(usable) || S.devices[0];
      S.selectedId = pref && (usable(pref) || !best || !usable(best)) ? pref.id : (best ? best.id : null);
    }
    renderDevices();
    renderLighting();
    renderFxAvailability();
  }

  async function rescan() {
    const list = await guard(() => api.rescan());
    if (list) { setDevices(list); toast('info', list.length ? `Found ${list.length} keyboard${list.length > 1 ? 's' : ''}` : 'No supported keyboard found. Check the cable and try again.'); }
  }

  // ---------------- lighting ----------------
  let pending = {}, rafQueued = false, lastSend = 0, commitTimer = null, dragging = false;

  function queueApply(partial) {
    const d = sel();
    if (!d) return;
    if (engine.running) engine.stop({ restore: false });
    Object.assign(d.state, partial);
    Object.assign(pending, partial);
    updatePreview();
    if (!rafQueued) { rafQueued = true; requestAnimationFrame(flush); }
  }

  function flush() {
    rafQueued = false;
    const now = performance.now();
    if (now - lastSend < 33) { rafQueued = true; requestAnimationFrame(flush); return; }
    lastSend = now;
    const p = pending; pending = {};
    const src = sel();
    if (!src || !Object.keys(p).length) return;
    for (const t of targets()) {
      const q = { ...p };
      if (t.id !== src.id) {
        if (q.effect !== undefined) { const m = mapEffectTo(t, src, q.effect); if (m === undefined) delete q.effect; else q.effect = m; }
        Object.assign(t.state, q);
      }
      api.setStateFast(t.id, q);
    }
    clearTimeout(commitTimer);
    commitTimer = setTimeout(commit, 350);
  }

  async function commit() {
    const src = sel();
    if (!src) return;
    let ok = true;
    for (const t of targets()) {
      try { await api.setState(t.id, t.state); } catch (e) { ok = false; toast('error', `${t.name}: ${e.message}`); }
    }
    if (ok) flashApplied('Applied');
  }

  function flashApplied(text) {
    const f = $('#appliedFlag');
    f.textContent = text;
    f.classList.add('show');
    clearTimeout(f._t);
    f._t = setTimeout(() => f.classList.remove('show'), 1600);
  }

  function updatePreview() {
    const d = sel();
    if (!d) return;
    const st = d.state;
    const mode = Preview.setLook({ effectName: effectName(d, st.effect), reactive: isReactive(d, st.effect), brightness: st.brightness, speed: st.speed, hue: st.hue, sat: st.sat });
    $('#previewMeta').textContent = `${effectName(d, st.effect) || 'Unknown effect'} · preview: ${mode}${engine.running ? ' · LIVE EFFECT RUNNING' : ''}`;
  }

  function setSlider(el, v) {
    el.value = v;
    el.style.setProperty('--p', `${((v - el.min) / (el.max - el.min || 1)) * 100}%`);
  }

  let effectListKey = '';
  $('#effectList').addEventListener('click', (e) => {
    const b = e.target.closest('.effect');
    if (!b) return;
    $$('#effectList .effect').forEach((x) => x.classList.remove('sel'));
    b.classList.add('sel');
    queueApply({ effect: Number(b.dataset.id) });
  });

  function renderLighting() {
    const d = sel();
    if (!d) return;
    const c = caps(d), st = d.state;
    const listKey = `${d.id}|${(c.effects || []).map((e) => e.id + e.name).join(',')}|${(c.reactiveEffects || []).join(',')}`;
    if (listKey !== effectListKey) {
      effectListKey = listKey;
      $('#effectList').innerHTML = (c.effects || []).map((e) => `<button class="effect" data-id="${e.id}" title="Switch to ${esc(e.name)}">
        <span>${esc(e.name)}</span>${(c.reactiveEffects || []).includes(e.id) ? '<span class="tag tag-cyan">Reacts to keys</span>' : ''}</button>`).join('') || '<p class="hint">This keyboard reports no effects.</p>';
    }
    $$('#effectList .effect').forEach((b) => b.classList.toggle('sel', Number(b.dataset.id) === st.effect));
    const bc = c.brightness || { min: 0, max: 255 };
    const bs = $('#brightSlider'); bs.min = bc.min; bs.max = bc.max;
    setSlider(bs, st.brightness != null ? st.brightness : bc.max);
    $('#brightVal').textContent = `${pct(bs.value, bc)}%`;
    const sc = c.speed;
    $('#speedCtl').classList.toggle('hidden', !sc);
    if (sc) {
      const ss = $('#speedSlider'); ss.min = sc.min; ss.max = sc.max;
      setSlider(ss, st.speed != null ? st.speed : sc.min);
      $('#speedVal').textContent = `${pct(ss.value, sc)}%`;
    }
    $('#colorCtl').classList.toggle('hidden', c.color === false);
    $('#saveBtn').disabled = !c.save;
    $('#saveBtn').title = c.save ? "Store the current lighting in the keyboard's memory" : 'This keyboard cannot store lighting';
    renderColor();
    updatePreview();
  }

  // colour wheel
  const wheel = $('#wheel');
  const wctx = wheel.getContext('2d');
  let wheelImg = null;
  function drawWheelBase() {
    const W = wheel.width, R = W / 2;
    const img = wctx.createImageData(W, W);
    for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
      const dx = x - R + 0.5, dy = y - R + 0.5, r = Math.hypot(dx, dy) / R;
      const i = (y * W + x) * 4;
      if (r > 1) { img.data[i + 3] = 0; continue; }
      const h = (Math.atan2(dy, dx) / (2 * Math.PI) + 1) % 1;
      const [cr, cg, cb] = Color.hsvToRgb(h, r, 1);
      img.data[i] = cr; img.data[i + 1] = cg; img.data[i + 2] = cb;
      img.data[i + 3] = r > 0.985 ? Math.round((1 - r) / 0.015 * 255) : 255;
    }
    wheelImg = document.createElement('canvas');
    wheelImg.width = W; wheelImg.height = W;
    wheelImg.getContext('2d').putImageData(img, 0, 0);
  }
  function renderColor() {
    const d = sel();
    if (!d) return;
    const st = d.state, hue = st.hue || 0, sat = st.sat == null ? 255 : st.sat;
    if (!wheelImg) drawWheelBase();
    wctx.clearRect(0, 0, wheel.width, wheel.height);
    wctx.drawImage(wheelImg, 0, 0);
    const R = wheel.width / 2, a = (hue / 255) * 2 * Math.PI, r = (sat / 255) * (R - 6);
    const x = R + Math.cos(a) * r, y = R + Math.sin(a) * r;
    wctx.lineWidth = 3; wctx.strokeStyle = '#000'; wctx.beginPath(); wctx.arc(x, y, 9, 0, 7); wctx.stroke();
    wctx.lineWidth = 2; wctx.strokeStyle = '#fff'; wctx.beginPath(); wctx.arc(x, y, 9, 0, 7); wctx.stroke();
    const rgb = Color.devToRgb(hue, sat, 255);
    $('#colorPreview').style.background = `rgb(${rgb.join(',')})`;
    if (document.activeElement !== $('#hexInput')) $('#hexInput').value = Color.toHex(...rgb).toUpperCase();
    $('#hueSatVal').textContent = `H ${hue} · S ${sat}`;
  }
  function wheelPick(e) {
    const rect = wheel.getBoundingClientRect();
    const dx = (e.clientX - rect.left) / rect.width * 2 - 1, dy = (e.clientY - rect.top) / rect.height * 2 - 1;
    const hue = Math.round(((Math.atan2(dy, dx) / (2 * Math.PI) + 1) % 1) * 255);
    const sat = Math.round(Math.min(1, Math.hypot(dx, dy)) * 255);
    queueApply({ hue, sat });
    renderColor();
  }
  wheel.addEventListener('pointerdown', (e) => { dragging = true; wheel.setPointerCapture(e.pointerId); wheelPick(e); });
  wheel.addEventListener('pointermove', (e) => { if (dragging) wheelPick(e); });
  wheel.addEventListener('pointerup', () => { dragging = false; });

  $('#hexInput').addEventListener('input', (e) => {
    const rgb = Color.fromHex(e.target.value);
    if (!rgb) return;
    const { hue, sat } = Color.rgbToDev(...rgb);
    queueApply({ hue, sat });
    renderColor();
  });
  $('#swatches').innerHTML = SWATCHES.map((h) => `<button class="swatch" style="background:#${h}" data-hex="${h}" title="#${h.toUpperCase()}"></button>`).join('');
  $$('#swatches .swatch').forEach((b) => {
    b.onclick = () => { const { hue, sat } = Color.rgbToDev(...Color.fromHex(b.dataset.hex)); queueApply({ hue, sat }); renderColor(); };
  });

  $('#brightSlider').addEventListener('input', (e) => {
    setSlider(e.target, e.target.value);
    $('#brightVal').textContent = `${pct(e.target.value, caps(sel()).brightness)}%`;
    queueApply({ brightness: Number(e.target.value) });
  });
  $('#speedSlider').addEventListener('input', (e) => {
    setSlider(e.target, e.target.value);
    $('#speedVal').textContent = `${pct(e.target.value, caps(sel()).speed)}%`;
    queueApply({ speed: Number(e.target.value) });
  });

  async function saveToKeyboard() {
    const ts = targets().filter((t) => caps(t).save);
    if (!ts.length) return toast('warn', 'This keyboard cannot store lighting in its memory.');
    clearTimeout(commitTimer);
    await commit();
    let ok = 0;
    for (const t of ts) { try { await api.save(t.id); ok++; } catch (e) { toast('error', `${t.name}: ${e.message}`); } }
    if (ok) { toast('success', `Saved to keyboard${ok > 1 ? 's' : ''} — your lighting stays after unplugging.`); flashApplied('Saved to keyboard'); }
  }

  async function resetDevice() {
    if (engine.running) await engine.stop({ restore: false });
    for (const t of targets()) {
      const st = await guard(() => api.reset(t.id));
      if (st) t.state = st;
    }
    renderLighting();
    flashApplied('Restored');
    toast('info', 'Lighting restored to how it was when the keyboard connected.');
  }
  $('#saveBtn').onclick = saveToKeyboard;
  $('#resetBtn').onclick = resetDevice;

  function applyPreset(p) {
    const src = sel();
    if (!src) return toast('warn', 'Plug in your keyboard first.');
    if (engine.running) engine.stop({ restore: false });
    for (const t of targets()) {
      const st = { hue: p.hue, sat: p.sat, brightness: Math.round(p.bri / 255 * ((caps(t).brightness || {}).max || 255)) };
      if (caps(t).speed) st.speed = p.speed;
      const eff = pickEffect(t, p.fx);
      if (eff !== undefined) st.effect = eff;
      Object.assign(t.state, st);
      api.setStateFast(t.id, st);
    }
    renderLighting();
    clearTimeout(commitTimer);
    commitTimer = setTimeout(commit, 200);
    toast('success', `Look applied: ${p.name}`, 2200);
  }
  $('#presetGrid').innerHTML = PRESETS.map((p, i) => {
    const rgb = Color.devToRgb(p.hue, p.sat, 255);
    const bar = /rainbow/i.test(p.name) ? 'linear-gradient(90deg,#f00,#ff0,#0f0,#0ff,#00f,#f0f)' : `rgb(${rgb.join(',')})`;
    return `<button class="preset" data-i="${i}" title="Apply the ${esc(p.name)} look (${esc(p.desc)})"><b>${esc(p.name)}</b><small>${esc(p.desc)}</small><span class="sw" style="background:${bar}"></span></button>`;
  }).join('');
  $$('#presetGrid .preset').forEach((b) => { b.onclick = () => applyPreset(PRESETS[Number(b.dataset.i)]); });

  // ---------------- software effects ----------------
  const fxOpt = (id) => Number($(id).value);
  const engine = new SoftFx.Engine({
    targets: () => targets().map((t) => ({ id: t.id, caps: caps(t), state: { ...t.state } })),
    setFast: (id, p) => api.setStateFast(id, p),
    setPerKey: (id, colors) => api.setPerKeyFast(id, colors),
    restore: async (id, st) => {
      const d = S.devices.find((x) => x.id === id);
      if (!d) return;
      try { await api.setState(id, st); d.state = { ...st }; } catch (e) { /* unplugged */ }
    },
    rate: () => (S.settings ? S.settings.softFxRate : 25),
    opts: (kind) => ({
      audio: { sens: fxOpt('#audioSens'), hueShift: fxOpt('#audioHue'), perKey: $('#audioPerKey').checked },
      screen: { satBoost: fxOpt('#screenSat'), smooth: fxOpt('#screenSmooth') },
      cpu: { smooth: fxOpt('#cpuSmooth') },
      focus: { minutes: fxOpt('#focusMin') },
    }[kind]),
    cpu: () => api.cpu(),
    onFrame: onFxFrame,
    onEnd: (kind, reason) => {
      Preview.setOverride(null);
      setFxUi(null);
      if (reason === 'done') toast('success', 'Focus session complete. Time for a break!', 6000);
      renderLighting();
    },
  });

  const vctx = $('#audioViz').getContext('2d');
  function onFxFrame(info) {
    const o = info.out;
    if (o.perKey) Preview.setOverride({ perKey: o.perKey.map((c) => [c.r, c.g, c.b]) });
    else {
      const d = sel();
      const base = d ? (d.state.brightness > 10 ? d.state.brightness : 255) : 255;
      Preview.setOverride({ rgb: Color.devToRgb(o.hue, o.sat, Math.min(255, (o.bri == null ? 1 : o.bri) * base)) });
    }
    if (document.hidden || S.page !== 'effects') return;
    if (info.kind === 'audio' && info.bins) {
      const W = 480, H = 90, n = 48;
      vctx.clearRect(0, 0, W, H);
      for (let i = 0; i < n; i++) {
        const v = info.bins[1 + Math.floor(Math.pow(i / n, 1.7) * 200)] / 255;
        vctx.fillStyle = i % 2 ? '#00f0ff' : '#fcee0a';
        vctx.fillRect(i * (W / n) + 1, H - v * H, W / n - 2, v * H);
      }
    }
    if (info.kind === 'screen' && info.rgb) $('#screenSwatch').style.background = `rgb(${info.rgb.map(Math.round).join(',')})`;
    if (info.kind === 'cpu') {
      $('#cpuBar').style.transform = `scaleX(${info.cpu.toFixed(3)})`;
      $('#cpuVal').textContent = `${Math.round(info.cpu * 100)}%`;
    }
    if (info.kind === 'focus') {
      const r = Math.ceil(info.remaining);
      $('#focusClock').textContent = info.flashing ? 'DONE' : `${String(Math.floor(r / 60)).padStart(2, '0')}:${String(r % 60).padStart(2, '0')}`;
    }
  }

  function setFxUi(kind) {
    $$('.fx-card').forEach((c) => c.classList.toggle('running', c.dataset.fx === kind));
    $$('.fx-toggle').forEach((b) => {
      const on = b.dataset.fx === kind;
      b.classList.toggle('active', on);
      b.innerHTML = Icons.icon(on ? 'stop' : 'play') + (on ? 'Stop' : 'Start');
    });
    $('#sbFx').textContent = kind ? FX_NAMES[kind] : 'Idle';
    api.fxState(kind); // main never auto-saves while a software effect is driving the keyboard
    if (!kind) $('#focusClock').textContent = `${String(fxOpt('#focusMin')).padStart(2, '0')}:00`;
    updatePreview();
  }

  async function toggleFx(kind) {
    if (engine.running === kind) { await engine.stop({ restore: true }); toast('info', 'Live effect stopped — previous lighting restored.'); return; }
    if (!targets().length) return toast('warn', 'Plug in your keyboard first.');
    try {
      setFxUi(kind);
      await engine.start(kind);
      toast('success', `${FX_NAMES[kind]} running`, 2200);
    } catch (e) {
      setFxUi(null);
      toast('error', e.message);
    }
  }
  $$('.fx-toggle').forEach((b) => { b.onclick = () => toggleFx(b.dataset.fx); });

  function bindValue(id, out, fmt) {
    const el = $(id);
    const upd = () => { setSlider(el, el.value); $(out).textContent = fmt(Number(el.value)); };
    el.addEventListener('input', upd);
    upd();
  }
  bindValue('#audioSens', '#audioSensVal', (v) => `${v}%`);
  bindValue('#audioHue', '#audioHueVal', (v) => `${Math.round(v / 255 * 360)}°`);
  bindValue('#screenSat', '#screenSatVal', (v) => `${v}%`);
  bindValue('#screenSmooth', '#screenSmoothVal', (v) => `${v}%`);
  bindValue('#cpuSmooth', '#cpuSmoothVal', (v) => `${v}%`);
  bindValue('#focusMin', '#focusMinVal', (v) => `${v} min`);
  $('#focusMin').addEventListener('input', () => { if (engine.running !== 'focus') $('#focusClock').textContent = `${String(fxOpt('#focusMin')).padStart(2, '0')}:00`; });
  $('#fxRate').addEventListener('input', (e) => {
    setSlider(e.target, e.target.value);
    $('#fxRateVal').textContent = `${e.target.value} per second`;
    saveSetting({ softFxRate: Number(e.target.value) });
  });

  function renderFxAvailability() {
    const anyPerKey = targets().some((t) => caps(t).perKey);
    $$('.perkey-only').forEach((el) => el.classList.toggle('hidden', !anyPerKey));
  }

  // ---------------- profiles ----------------
  function profileColor(p) {
    const st = Object.values(p.lighting || {})[0] || {};
    return Color.devToRgb(st.hue || 0, st.sat == null ? 255 : st.sat, 255);
  }

  function renderProfiles() {
    const list = $('#profileList');
    list.innerHTML = S.profiles.length ? S.profiles.map((p) => {
      const rgb = profileColor(p);
      const n = Object.keys(p.lighting || {}).length;
      return `<div class="profile ${p.id === S.activeProfileId ? 'active' : ''}" data-id="${esc(p.id)}">
        <div class="p-sw" style="background:rgb(${rgb.join(',')})"></div>
        <div class="p-main"><div class="p-name">${esc(p.name)} ${p.id === S.activeProfileId ? '<span class="tag tag-yellow">Active</span>' : ''}</div>
        <div class="p-sub">${n} keyboard${n === 1 ? '' : 's'} · ${new Date(p.updatedAt || p.createdAt || Date.now()).toLocaleDateString()}</div></div>
        <div class="p-actions">
          <button class="hud-btn primary small" data-act="apply" title="Apply this profile now">${Icons.icon('check')}Apply</button>
          <button class="icon-btn" data-act="overwrite" title="Replace this profile with the current lighting">${Icons.icon('save')}</button>
          <button class="icon-btn" data-act="rename" title="Rename">${Icons.icon('edit')}</button>
          <button class="icon-btn" data-act="export" title="Export to a file">${Icons.icon('download')}</button>
          <button class="icon-btn danger" data-act="delete" title="Delete">${Icons.icon('trash')}</button>
        </div></div>`;
    }).join('') : '<div class="panel"><p>No profiles yet. Set up a look you like, give it a name above and press <b>Save current lighting as profile</b>.</p></div>';
    $$('#profileList .profile').forEach((row) => {
      const id = row.dataset.id;
      const p = S.profiles.find((x) => x.id === id);
      row.querySelectorAll('[data-act]').forEach((b) => {
        b.onclick = async () => {
          const act = b.dataset.act;
          if (act === 'apply') await guard(() => api.applyProfile(id), `Profile "${p.name}" applied`);
          if (act === 'overwrite') {
            if (await modal({ title: 'Update profile?', text: `Replace "${p.name}" with the lighting you have right now?`, okText: 'Update' })) await guard(() => api.overwriteProfile(id), 'Profile updated');
          }
          if (act === 'rename') {
            const name = await modal({ title: 'Rename profile', input: p.name, okText: 'Rename' });
            if (name) await guard(() => api.renameProfile(id, name), 'Renamed');
          }
          if (act === 'export') await guard(() => api.exportProfiles(id), (f) => (f ? `Exported to ${f}` : 'Export cancelled'));
          if (act === 'delete') {
            if (await modal({ title: 'Delete profile?', text: `"${p.name}" will be removed. This cannot be undone.`, okText: 'Delete', danger: true })) await guard(() => api.deleteProfile(id), 'Profile deleted');
          }
        };
      });
    });
    const opts = '<option value="">None</option>' + S.profiles.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    $('#defaultProfile').innerHTML = opts;
    $('#ruleProfile').innerHTML = S.profiles.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    $$('.profile-select').forEach((s) => { s.innerHTML = opts; });
    $('#sbProfile').textContent = (S.profiles.find((p) => p.id === S.activeProfileId) || {}).name || 'None';
    renderRules();
    renderSettingsValues();
  }

  function renderRules() {
    if (!S.settings) return;
    $('#autoSwitch').checked = !!S.settings.autoSwitch;
    syncSwitchLabels();
    $('#defaultProfile').value = S.settings.defaultProfileId || '';
    const rules = S.settings.appRules || [];
    $('#rulesList').innerHTML = rules.map((r, i) => {
      const p = S.profiles.find((x) => x.id === r.profileId);
      return `<div class="rule"><code>${esc(r.process)}</code><span class="arrow">uses</span><span class="grow">${esc(p ? p.name : '(missing profile)')}</span>
        <button class="icon-btn danger" data-i="${i}" title="Remove rule">${Icons.icon('x')}</button></div>`;
    }).join('') || '<p class="hint">No rules yet. Add a program below.</p>';
    $$('#rulesList [data-i]').forEach((b) => {
      b.onclick = () => saveSetting({ appRules: rules.filter((_, i) => i !== Number(b.dataset.i)) });
    });
  }

  async function refreshRecentApps() {
    const r = await api.recentApps().catch(() => null);
    const box = $('#recentApps');
    if (!r || !r.recent.length) {
      box.innerHTML = `<span class="hint">${S.settings && S.settings.autoSwitch ? 'Switch to another program and come back.' : 'Turn on auto switch to see programs here.'}</span>`;
      return;
    }
    box.innerHTML = r.recent.map((n) => `<button class="chip" title="Use ${esc(n)}">${esc(n)}</button>`).join('');
    $$('#recentApps .chip').forEach((c) => { c.onclick = () => { $('#ruleProcess').value = c.textContent; }; });
  }

  $('#newProfileBtn').onclick = async () => {
    const name = $('#newProfileName').value.trim() || `Profile ${S.profiles.length + 1}`;
    if (engine.running) return toast('warn', 'Stop the live effect first — profiles save normal lighting.');
    const p = await guard(() => api.createProfile(name), `Profile "${name}" saved`);
    if (p) $('#newProfileName').value = '';
  };
  $('#newProfileName').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#newProfileBtn').click(); });
  $('#importBtn').onclick = () => guard(() => api.importProfiles(), (n) => (n ? `Imported ${n} profile${n > 1 ? 's' : ''}` : 'Import cancelled'));
  $('#exportAllBtn').onclick = () => guard(() => api.exportProfiles(null), (f) => (f ? `Exported to ${f}` : 'Export cancelled'));
  $('#autoSwitch').onchange = (e) => { saveSetting({ autoSwitch: e.target.checked }); setTimeout(refreshRecentApps, 2500); };
  $('#defaultProfile').onchange = (e) => saveSetting({ defaultProfileId: e.target.value || null });
  $('#addRuleBtn').onclick = () => {
    const proc = $('#ruleProcess').value.trim().replace(/\.exe$/i, '');
    const pid = $('#ruleProfile').value;
    if (!proc) return toast('warn', 'Type a program name first, e.g. chrome');
    if (!pid) return toast('warn', 'Create a profile first.');
    const rules = (S.settings.appRules || []).filter((r) => r.process.toLowerCase() !== proc.toLowerCase());
    rules.push({ process: proc, profileId: pid });
    saveSetting({ appRules: rules });
    $('#ruleProcess').value = '';
    toast('success', `Rule added for ${proc}`);
  };

  // ---------------- settings ----------------
  async function saveSetting(patch) {
    try {
      const r = await api.setSettings(patch);
      S.settings = r.settings;
      renderSettingsValues();
      renderRules();
      return r;
    } catch (e) {
      toast('error', e.message);
      return null;
    }
  }
  const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
  const makePatch = (p, v) => p.split('.').reverse().reduce((acc, k) => ({ [k]: acc }), v);

  // "On"/"Off" text next to a switch always mirrors the switch itself
  function syncSwitchLabels() {
    $$('.switch-label').forEach((l) => {
      const t = l.querySelector('.sw-text'), i = l.querySelector('input');
      if (t && i) t.textContent = i.checked ? 'On' : 'Off';
    });
  }
  document.addEventListener('change', (e) => { if (e.target.matches && e.target.matches('.switch-label input')) syncSwitchLabels(); });

  function renderSettingsValues() {
    const s = S.settings;
    if (!s) return;
    $$('[data-setting]').forEach((el) => {
      if (document.activeElement === el) return;
      const v = getPath(s, el.dataset.setting);
      if (el.type === 'checkbox') el.checked = !!v;
      else el.value = v == null ? '' : v;
    });
    $('#syncAll').checked = !!s.syncAll;
    $('#autoSwitch').checked = !!s.autoSwitch;
    syncSwitchLabels();
    document.body.classList.toggle('reduce', !!s.reduceEffects);
    setSlider($('#fxRate'), s.softFxRate || 25);
    $('#fxRateVal').textContent = `${s.softFxRate || 25} per second`;
    renderHotkeys();
  }
  $$('[data-setting]').forEach((el) => {
    el.addEventListener('change', () => {
      let v = el.type === 'checkbox' ? el.checked : el.value;
      if (el.type === 'number') v = Math.max(Number(el.min || 0), Math.min(Number(el.max || 9999), Number(v) || 0));
      if (el.tagName === 'SELECT' && v === '') v = null;
      saveSetting(makePatch(el.dataset.setting, v));
    });
  });
  $('#syncAll').onchange = (e) => {
    saveSetting({ syncAll: e.target.checked }).then(renderFxAvailability);
    toast('info', e.target.checked ? 'Sync on: changes go to every connected keyboard.' : 'Sync off: changes go to the selected keyboard only.', 2600);
  };

  const HOTKEY_LABELS = { brightnessUp: 'Brightness up', brightnessDown: 'Brightness down', nextEffect: 'Next effect', toggleLights: 'Lights on / off' };
  let recording = null;
  function renderHotkeys() {
    const hk = (S.settings && S.settings.hotkeys) || {};
    $('#hotkeyList').innerHTML = Object.keys(HOTKEY_LABELS).map((k) => `<div class="hotkey"><span>${HOTKEY_LABELS[k]}</span>
      <button data-hk="${k}" class="${recording === k ? 'rec' : ''}" title="Click, then press a new shortcut">${recording === k ? 'Press keys...' : esc(hk[k] || 'Not set')}</button></div>`).join('');
    $$('#hotkeyList [data-hk]').forEach((b) => {
      b.onclick = () => {
        recording = b.dataset.hk;
        api.suspendHotkeys(true).catch(() => {});
        renderHotkeys();
      };
    });
  }
  function accelFromEvent(e) {
    const mods = [];
    if (e.ctrlKey) mods.push('Ctrl');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push('Super');
    const map = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', ' ': 'Space', Enter: 'Enter', Tab: 'Tab', Delete: 'Delete', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'Insert' };
    let key = null;
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return null;
    if (map[e.key]) key = map[e.key];
    else if (/^F\d{1,2}$/.test(e.key)) key = e.key;
    else if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
    else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
    else if (e.key.length === 1) key = e.key.toUpperCase();
    if (!key || !mods.length) return null;
    return [...mods, key].join('+');
  }
  document.addEventListener('keydown', async (e) => {
    if (!recording) return;
    e.preventDefault(); e.stopPropagation();
    const which = recording;
    if (e.key === 'Escape') { recording = null; await api.suspendHotkeys(false).catch(() => {}); renderHotkeys(); return; }
    let accel;
    if (e.key === 'Backspace') accel = '';
    else { accel = accelFromEvent(e); if (accel === null) return; }
    recording = null;
    await api.suspendHotkeys(false).catch(() => {});
    const r = await saveSetting({ hotkeys: { [which]: accel } });
    if (r && !(r.failedHotkeys || []).includes(accel) && accel) toast('success', `${HOTKEY_LABELS[which]}: ${accel}`);
  }, true);

  function renderAbout() {
    const i = S.info || {};
    $('#aboutBox').innerHTML = `<span>Version</span><span>${esc(i.version)}</span><span>Mode</span><span>${i.mock ? 'Simulated keyboard (dev)' : 'Normal'}</span>
      <span>Data folder</span><span>${esc(i.userData)}</span><span>Drivers</span><span>${(i.drivers || []).map((d) => `${esc(d.file)}: ${d.ok ? 'ok' : 'failed'}`).join(', ') || 'none'}</span>`;
  }

  // ---------------- lights ----------------
  function renderLights() {
    $('#lightsLabel').textContent = S.lightsOff ? 'Lights off' : 'Lights on';
    $('#lightsBtn').classList.toggle('active', !!S.lightsOff);
  }
  $('#lightsBtn').onclick = () => guard(() => api.toggleLights());

  // ---------------- command palette ----------------
  let palItems = [], palSel = 0;
  function paletteSource() {
    const items = [
      ...['devices', 'lighting', 'effects', 'profiles', 'settings'].map((p) => ({ label: `Go to ${{ devices: 'Devices', lighting: 'Lighting', effects: 'Effects Studio', profiles: 'Profiles', settings: 'Settings' }[p]}`, kind: 'page', run: () => go(p) })),
      { label: 'Turn lights on / off', kind: 'action', run: () => api.toggleLights() },
      { label: 'Save to keyboard', kind: 'action', run: saveToKeyboard },
      { label: 'Undo changes (restore lighting)', kind: 'action', run: resetDevice },
      { label: 'Scan for keyboards', kind: 'action', run: rescan },
      { label: 'Show tour', kind: 'action', run: () => startTour() },
      { label: S.settings && S.settings.syncAll ? 'Sync all keyboards: turn off' : 'Sync all keyboards: turn on', kind: 'action', run: () => { $('#syncAll').checked = !$('#syncAll').checked; $('#syncAll').onchange({ target: $('#syncAll') }); } },
    ];
    if (engine.running) items.push({ label: `Stop ${FX_NAMES[engine.running]}`, kind: 'live', run: () => toggleFx(engine.running) });
    Object.keys(FX_NAMES).forEach((k) => { if (engine.running !== k) items.push({ label: `Start ${FX_NAMES[k]}`, kind: 'live', run: () => { go('effects'); toggleFx(k); } }); });
    S.profiles.forEach((p) => items.push({ label: `Apply profile: ${p.name}`, kind: 'profile', run: () => guard(() => api.applyProfile(p.id), `Profile "${p.name}" applied`) }));
    PRESETS.forEach((p) => items.push({ label: `Look: ${p.name}`, kind: 'look', run: () => applyPreset(p) }));
    const d = sel();
    if (d) (caps(d).effects || []).forEach((e) => items.push({ label: `Effect: ${e.name}`, kind: 'effect', run: () => { queueApply({ effect: e.id }); renderLighting(); } }));
    return items;
  }
  function openPalette() {
    $('#paletteBack').classList.remove('hidden');
    $('#paletteInput').value = '';
    renderPalette();
    $('#paletteInput').focus();
  }
  function closePalette() { $('#paletteBack').classList.add('hidden'); }
  function renderPalette() {
    const q = $('#paletteInput').value.trim().toLowerCase();
    const words = q.split(/\s+/).filter(Boolean);
    palItems = paletteSource().filter((i) => words.every((w) => i.label.toLowerCase().includes(w) || i.kind.includes(w))).slice(0, 40);
    palSel = Math.min(palSel, Math.max(0, palItems.length - 1));
    $('#paletteList').innerHTML = palItems.map((i, n) => `<div class="palette-item ${n === palSel ? 'sel' : ''}" data-n="${n}"><span>${esc(i.label)}</span><small>${esc(i.kind)}</small></div>`).join('') || '<div class="hint" style="padding:10px">Nothing matches.</div>';
    $$('#paletteList .palette-item').forEach((el) => { el.onclick = () => runPalette(Number(el.dataset.n)); });
    const s = $('#paletteList .sel');
    if (s) s.scrollIntoView({ block: 'nearest' });
  }
  function runPalette(n) {
    const it = palItems[n];
    closePalette();
    if (it) Promise.resolve(it.run()).catch((e) => toast('error', e.message));
  }
  $('#paletteInput').addEventListener('input', () => { palSel = 0; renderPalette(); });
  $('#paletteInput').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { palSel = Math.min(palItems.length - 1, palSel + 1); renderPalette(); e.preventDefault(); }
    if (e.key === 'ArrowUp') { palSel = Math.max(0, palSel - 1); renderPalette(); e.preventDefault(); }
    if (e.key === 'Enter') runPalette(palSel);
    if (e.key === 'Escape') closePalette();
  });
  $('#paletteBack').addEventListener('mousedown', (e) => { if (e.target.id === 'paletteBack') closePalette(); });
  $('#paletteBtn').onclick = openPalette;
  document.addEventListener('keydown', (e) => {
    if (recording) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
  });

  // ---------------- tour ----------------
  const TOUR = [
    { page: 'devices', nav: 'devices', title: 'Your keyboards', text: 'Plug in your keyboard and it appears on the Devices page. If you have more than one, pick which one to edit with the selector at the top.' },
    { page: 'lighting', nav: 'lighting', title: 'Change the lighting', text: 'Choose an effect, brightness, speed and colour, or press one of the Quick Looks. Changes show instantly. They are kept on the keyboard automatically; "Save to keyboard" (yellow button) saves right away.' },
    { page: 'effects', nav: 'effects', title: 'Live effects', text: 'Make your keyboard react to music, match your screen, show CPU load or run a focus timer. Press Stop and your previous lighting comes back.' },
    { page: 'profiles', nav: 'profiles', title: 'Profiles and shortcuts', text: 'Save looks as profiles and let them switch automatically per program. Press Ctrl+K anywhere to search every action. You can reopen this tour from Settings.' },
  ];
  let tourIdx = 0;
  function startTour() { tourIdx = 0; $('#tour').classList.remove('hidden'); showTourStep(); }
  function showTourStep() {
    const s = TOUR[tourIdx];
    go(s.page);
    $$('.tour-focus').forEach((x) => x.classList.remove('tour-focus'));
    const nav = $(`.nav-item[data-page="${s.nav}"]`);
    if (nav) nav.classList.add('tour-focus');
    $('#tourStep').textContent = `STEP ${tourIdx + 1} / ${TOUR.length}`;
    $('#tourTitle').textContent = s.title;
    $('#tourText').textContent = s.text;
    $('#tourNext').textContent = tourIdx === TOUR.length - 1 ? 'Finish' : 'Next';
  }
  function endTour() {
    $('#tour').classList.add('hidden');
    $$('.tour-focus').forEach((x) => x.classList.remove('tour-focus'));
    go('devices');
    if (S.settings && !S.settings.tourDone) saveSetting({ tourDone: true });
  }
  $('#tourNext').onclick = () => { if (tourIdx < TOUR.length - 1) { tourIdx++; showTourStep(); } else endTour(); };
  $('#tourSkip').onclick = endTour;
  $('#tourBtn').onclick = startTour;

  // ---------------- events from main ----------------
  let devSig = '';
  api.on('devices:changed', (list) => {
    const sig = JSON.stringify(list.map((d) => [d.id, d.name, d.status, d.lastError, d.capabilities]));
    if (sig === devSig && list.length === S.devices.length) return;
    devSig = sig;
    // keep local state for the selected device while the user is dragging
    const cur = sel();
    if (cur && (dragging || rafQueued)) {
      const fresh = list.find((d) => d.id === cur.id);
      if (fresh) fresh.state = cur.state;
    }
    setDevices(list);
    if (engine.running && !engine.targets.some((t) => list.find((d) => d.id === t.id))) engine.stop({ restore: false });
  });
  api.on('device:state', ({ id, state }) => {
    const d = S.devices.find((x) => x.id === id);
    if (!d) return;
    d.state = state;
    if (id === S.selectedId && !dragging) renderLighting();
  });
  api.on('toast', (t) => toast(t.type, t.msg));
  api.on('saved', () => { flashApplied('Saved to keyboard'); toast('success', 'Saved to keyboard', 1800); });
  api.on('lights:changed', ({ off, reason }) => {
    S.lightsOff = off ? reason : null;
    engine.paused = !!off;
    renderLights();
  });
  api.on('profiles:changed', (list) => { S.profiles = list; renderProfiles(); });
  api.on('profile:active', ({ id }) => { S.activeProfileId = id; renderProfiles(); api.listDevices().then(setDevices).catch(() => {}); });
  api.on('nav', (p) => go(p));
  api.on('fx:stop', ({ restore }) => { if (engine.running) engine.stop({ restore }); });
  api.on('foreground', () => { if (S.page === 'profiles') refreshRecentApps(); });

  // ---------------- boot ----------------
  $$('.nav-item').forEach((n) => { n.onclick = () => go(n.dataset.page); });
  $('#rescanBtn').onclick = rescan;
  $('#deviceSelectBtn').onclick = (e) => { e.stopPropagation(); $('#deviceMenu').classList.toggle('hidden'); };
  document.addEventListener('click', (e) => { if (!e.target.closest('#deviceSelect')) $('#deviceMenu').classList.add('hidden'); });

  async function boot() {
    Icons.hydrate();
    Preview.init($('#kbCanvas'));
    try {
      [S.info, S.settings, S.profiles] = await Promise.all([api.appInfo(), api.getSettings(), api.listProfiles()]);
    } catch (e) {
      toast('error', `Startup problem: ${e.message}`);
      S.settings = S.settings || {};
    }
    S.activeProfileId = S.info && S.info.activeProfileId;
    S.lightsOff = S.info && S.info.lightsOff;
    $('#mockBadge').classList.toggle('hidden', !(S.info && S.info.mock));
    renderDrivers();
    renderAbout();
    renderProfiles();
    renderSettingsValues();
    renderLights();
    setFxUi(null);
    const first = await api.listDevices().catch(() => []);
    devSig = JSON.stringify(first.map((d) => [d.id, d.name, d.status, d.lastError, d.capabilities]));
    setDevices(first);
    if (!S.settings.tourDone) setTimeout(startTour, 400);
  }
  boot();
})();
