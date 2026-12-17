// ============ 共用工具 ============
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

async function api(path, opts = {}) {
  const init = { method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'), headers: {} };
  if (opts.body !== undefined) {
    if (opts.body instanceof FormData) init.body = opts.body;
    else { init.body = JSON.stringify(opts.body); init.headers['Content-Type'] = 'application/json'; }
  }
  let res, data;
  try {
    res = await fetch(path, init);
    data = await res.json();
  } catch (e) {
    throw new Error('無法連到本地伺服器，請確認 app.py 仍在執行');
  }
  if (!data.ok) throw new Error(data.error || '操作失敗');
  return data;
}

let toastTimer;
function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg; t.className = 'toast' + (err ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), err ? 6000 : 3000);
}
async function act(fn, okMsg) {
  try { const r = await fn(); if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg); return r; }
  catch (e) { toast(e.message, true); }
}

const App = {
  status: null, cfg: null, settings: { gain: 3, decimals: 3, sat_margin: 0.03 },
  samples: [], last: null, paused: false, rangeSec: 60, cfgDirty: false,
};
const fmtV = (v, d = App.settings.decimals) => v == null ? '—' : v.toFixed(d);
const clock = (ts) => new Date(ts * 1000).toLocaleTimeString('zh-TW', { hour12: false });

// ============ 分頁 ============
$$('.tabs button').forEach(b => b.onclick = () => showPage(b.dataset.page));
function showPage(p) {
  $$('.tabs button').forEach(x => x.classList.toggle('active', x.dataset.page === p));
  $$('.page').forEach(x => x.classList.toggle('active', x.id === 'page-' + p));
  if (p === 'history') loadHistory();
  if (p === 'settings') { loadPorts(); fillCfgForm(true); }
  if (p === 'analysis') window.Analysis && Analysis.onShow();
  if (p === 'monitor') liveChart.draw();
}

// ============ 即時曲線 ============
const SERIES = [
  { key: 'va', label: 'MQ-3 原始 Va', color: '#b18cff', bit: 1 },
  { key: 'vb', label: '參考 Vb', color: '#8ca1b7', bit: 3, visible: false },
  { key: 'vd', label: '差動 Va−Vb', color: '#ff9f43', bit: -1 },
  { key: 'vamp', label: '放大後', color: '#2dd4bf', bit: 2 },
  { key: 'vf', label: '濾波後', color: '#3fa2ff', bit: 0, width: 2.4 },
];
const liveChart = new TimeChart($('#liveChart'), { series: SERIES.map(s => ({ ...s })), yLabel: '電壓 (V)' });
liveChart.xFormat = (t) => clock(t);
liveChart.emptyText = '尚無資料：請到「系統設定」連線 Arduino 或啟動模擬模式';

function chAvailable(bit) {
  const m = App.cfg ? App.cfg.mask : 1;
  if (bit === -1) return (m & 2) && (m & 8);
  return !!(m & (1 << bit));
}
function buildLegend() {
  const box = $('#legend'); box.innerHTML = '';
  liveChart.series.forEach(s => {
    const b = document.createElement('button');
    const avail = chAvailable(s.bit);
    b.innerHTML = `<i style="background:${s.color}"></i>${s.label}${avail ? '' : '（未接入）'}`;
    b.disabled = !avail;
    b.classList.toggle('off', s.visible === false);
    b.onclick = () => { s.visible = s.visible === false; buildLegend(); liveChart.draw(); };
    box.appendChild(b);
  });
}

$$('#rangeSeg button').forEach(b => b.onclick = () => {
  $$('#rangeSeg button').forEach(x => x.classList.toggle('active', x === b));
  App.rangeSec = +b.dataset.sec; redraw();
});
$('#btnPause').onclick = () => {
  App.paused = !App.paused;
  $('#btnPause').textContent = App.paused ? '繼續' : '暫停';
  $('#btnPause').classList.toggle('active', App.paused);
  redraw(true);
};
$('#chkAuto').onchange = redraw;
$('#chkTh').onchange = redraw;
$('#btnClear').onclick = () => { App.samples = []; redraw(true); };

let drawPending = false;
function redraw(force) {
  if (App.paused && force !== true) return;
  if (drawPending) return;
  drawPending = true;
  requestAnimationFrame(() => {
    drawPending = false;
    const d = App.samples;
    liveChart.data = d;
    if (App.rangeSec && d.length) {
      const end = d[d.length - 1].t;
      liveChart.xRange = [end - App.rangeSec, end];
    } else liveChart.xRange = null;
    liveChart.fixedY = $('#chkAuto').checked ? null : [0, (App.cfg && App.cfg.vref) || 5];
    const c = App.cfg;
    liveChart.hlines = ($('#chkTh').checked && c) ? [
      { y: c.base, label: '背景', color: '#6b7f94' },
      { y: c.base + c.thr, label: '解除', color: '#22c55e' },
      { y: c.base + c.th1, label: '一級', color: '#facc15' },
      { y: c.base + c.th2, label: '二級', color: '#ef4444' },
    ] : [];
    liveChart.draw();
  });
}

// ============ 資料與狀態 ============
function pushSample(s) {
  const row = { t: s.ts, ...s.ch };
  App.samples.push(row);
  if (App.samples.length > 40000) App.samples.splice(0, 4000);
  App.last = s;
  renderSample(s);
  redraw();
}

const LEVEL = [
  { t: '正常監控', s: '電壓低於一級警報閾值，警報與風扇關閉' },
  { t: '一級警報', s: '超過一級閾值：黃燈亮起' },
  { t: '二級警報', s: '超過二級閾值：紅燈、蜂鳴器、排風扇啟動' },
];
const NA_TEXT = { va: '未接入', vb: '未接入', vd: '未接入（需 A1 與 A3）', vamp: '未接入', vf: '未接入' };

function renderSample(s) {
  const d = App.settings.decimals;
  renderConc(s);
  for (const card of $$('#cards .card[data-ch]')) {
    const k = card.dataset.ch;
    const v = k === 'dv' ? s.dv : s.ch[k];
    const el = $('.card-val', card);
    if (v == null) { el.className = 'card-val na'; el.textContent = NA_TEXT[k] || '—'; }
    else { el.className = 'card-val'; el.innerHTML = `${(k === 'dv' && v > 0 ? '+' : '')}${v.toFixed(d)}<span class="unit">V</span>`; }
  }
  $('#baseFoot').textContent = `背景 ${fmtV(s.base)} V`;
  $('#a0Now').textContent = s.ch.vf == null ? '—' : fmtV(s.ch.vf) + ' V';

  const box = $('#alarmBox');
  box.className = 'alarm lvl-' + s.lvl;
  $('#alarmTitle').textContent = LEVEL[s.lvl].t;
  $('#alarmSub').textContent = LEVEL[s.lvl].s;
  $('#lastUpdate').textContent = clock(s.ts);
  $('#modeText').textContent = s.mode ? '手動測試' : '自動';
  $('#hwText').textContent = s.hw == null ? '未啟用' : (s.hw ? '觸發' : '未觸發');

  $$('#devs .dev').forEach((el, i) => {
    const on = !!s.out[i];
    el.classList.toggle('on', on);
    $('.dev-state', el).textContent = on ? 'ON' : 'OFF';
    $('button', el).disabled = !s.mode;
  });
  $('#btnMode').textContent = s.mode ? '回到自動模式' : '切換為手動測試';
  $('#btnMode').classList.toggle('warn', !!s.mode);
  $('#manualNote').classList.toggle('hidden', !s.mode);

  const wb = $('#warnBox');
  if (s.warn && s.warn.length) {
    const onlyInfo = s.sat === 'unknown' && s.warn.length === 1;
    wb.className = 'warn-box' + (onlyInfo ? ' info' : '');
    wb.innerHTML = s.warn.map(w => `<div>⚠ ${w}</div>`).join('');
  } else wb.className = 'warn-box hidden';
}

const CONC_TEXT = {
  no_va: '未接入 A1', no_r0: '尚未校正 R0', sat: 'A1 飽和，超出範圍', no_fw: '需更新韌體 1.1',
};
function fmtConc(c) { return c >= 1 ? c.toFixed(2) : c >= 0.1 ? c.toFixed(3) : c >= 0.001 ? c.toFixed(4) : c.toExponential(1); }
function renderConc(s) {
  const el = $('#concCard .card-val'), foot = $('#concFoot');
  const st = s.cstate;
  const cmin = (App.cfg && App.cfg.cmin) || 0.05;
  if ((st === 'ok' || st === 'above' || st === 'below') && s.conc != null) {
    // 低於量程也顯示實際計算值，但用淡色標示「僅供參考」（LCD 則顯示「<下限」）
    el.className = 'card-val' + (st === 'ok' ? '' : ' ref');
    el.innerHTML = `${fmtConc(s.conc)}<span class="unit">mg/L</span>`;
  } else {
    el.className = 'card-val na';
    el.textContent = CONC_TEXT[st] || '—';
  }
  const range = st === 'below' ? `低於量程 ${cmin} mg/L，僅供參考` : st === 'above' ? '高於量程 10 mg/L，僅供參考' : '估計值，未經標準氣體校正';
  foot.textContent = s.rs == null ? 'Rs — kΩ' : `Rs ${s.rs.toFixed(3)} kΩ・${range}`;
  $('#cNow').textContent = s.ch.va == null ? '未接入 A1' : `${fmtV(s.ch.va)} V / ${s.rs == null ? '—' : s.rs.toFixed(3) + ' kΩ'}`;
}

const STATE_TEXT = { disconnected: '未連線', connecting: '連線中…', connected: '已連線', timeout: '通訊逾時', error: '連線錯誤' };
function renderStatus(st) {
  App.status = st;
  if (st.settings) App.settings = st.settings;
  if (st.cfg) setCfg(st.cfg);
  const sim = st.source === 'sim';
  $('#connDot').className = 'dot ' + st.state;
  $('#connText').textContent = STATE_TEXT[st.state] + (st.state === 'connected' ? (sim ? '（模擬）' : `（${st.port}）`) : '');
  $('#connSub').textContent = st.message || '—';
  $('#simBanner').classList.toggle('hidden', !sim);
  $('#simPanel').classList.toggle('hidden', !sim);
  $('#fwText').textContent = (st.cfg && st.cfg.fw) || '—';
  $('#errText').textContent = st.parse_errors || 0;
  if (st.record) renderRecord(st.record);
  checkStale();
}

function checkStale() {
  const st = App.status;
  let stale = !st || st.state !== 'connected';
  let msg = '';
  if (st && st.state === 'timeout') msg = st.message;
  else if (st && st.state === 'error') msg = '連線錯誤：' + st.message + '（畫面數值已失效）';
  else if (st && st.state === 'disconnected' && App.last) msg = '已斷線：畫面上的數值為最後收到的資料，不是即時狀態';
  if (!stale && App.last) {
    const lim = Math.max(1.5, ((App.cfg && App.cfg.int) || 100) / 1000 * 5);
    const age = Date.now() / 1000 - App.last.ts;
    if (age > lim) { stale = true; msg = `已 ${age.toFixed(1)} 秒沒有收到資料，畫面數值已失效`; }
  }
  document.body.classList.toggle('stale', stale && !!App.last);
  $('#staleBanner').classList.toggle('hidden', !msg);
  $('#staleBanner').textContent = msg;
  if (stale && App.last) {
    $('#alarmBox').className = 'alarm lvl-x';
    $('#alarmTitle').textContent = '資料失效';
    $('#alarmSub').textContent = '目前未收到即時資料；Arduino 若仍供電，會自行執行警報';
  }
}
setInterval(checkStale, 1000);

function setCfg(cfg) {
  const maskChanged = !App.cfg || App.cfg.mask !== cfg.mask;
  App.cfg = cfg;
  $('#baseText').textContent = fmtV(cfg.base) + ' V';
  if (maskChanged) buildLegend();
  if (!App.cfgDirty) fillCfgForm();
  redraw();
}

// ============ SSE ============
function connectStream() {
  const es = new EventSource('/api/stream');
  es.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === 'sample') pushSample(m);
    else if (m.type === 'status') renderStatus(m);
    else if (m.type === 'cfg') setCfg(m.cfg);
    else if (m.type === 'log') addLog(m);
    else if (m.type === 'record') renderRecord(m);
  };
  es.onerror = () => {
    $('#connDot').className = 'dot error';
    $('#connText').textContent = '本地伺服器無回應';
    $('#connSub').textContent = '請確認 app.py 仍在執行（EventSource 會自動重試）';
    App.status = { state: 'error', message: '本地伺服器無回應' };
    checkStale();
  };
}

function addLog(m) {
  const box = $('#logBox');
  const div = document.createElement('div');
  div.textContent = `[${clock(m.ts)}] ${m.text}`;
  box.prepend(div);
  while (box.children.length > 200) box.lastChild.remove();
}

// ============ 設備控制 ============
$('#btnMode').onclick = () => act(async () => {
  const manual = App.last && App.last.mode;
  const r = await api('/api/cmd', { body: { cmd: 'mode', v: manual ? 0 : 1 } });
  return r;
}, r => r.ack.msg === 'manual' ? '已進入手動測試模式' : '已回到自動模式');

$$('#devs .dev').forEach(el => {
  $('button', el).onclick = () => act(async () => {
    const dev = +el.dataset.dev;
    const cur = App.last ? App.last.out[dev] : 0;
    return api('/api/cmd', { body: { cmd: 'out', dev, v: cur ? 0 : 1 } });
  }, r => r.ack.msg === 'ok' ? 'Arduino 已執行' : 'Arduino 回覆：' + r.ack.msg);
});

// ============ 記錄 ============
function renderRecord(r) {
  App.record = r;
  $('#recState').textContent = r.active ? `記錄中（${r.rows} 筆，${(+r.elapsed).toFixed(1)} s）` : (r.file ? `已停止（${r.rows} 筆）` : '未記錄');
  $('#recState').style.color = r.active ? '#ff8080' : '';
  $('#recFile').textContent = r.file || '—';
  $('#btnRecStart').disabled = r.active;
  $('#btnRecStop').disabled = !r.active;
  $('#btnMark').disabled = !r.active;
  $('#btnExport').classList.toggle('disabled', !r.file);
}
$('#btnRecStart').onclick = () => act(() => api('/api/record/start', { body: {} }), '開始記錄');
$('#btnRecStop').onclick = () => act(() => api('/api/record/stop', { body: {} }), '已停止記錄，CSV 已儲存');
$('#btnRecClear').onclick = () => {
  if (!confirm('清除目前畫面上的記錄？（已存檔的 CSV 會保留在歷史紀錄）')) return;
  act(() => api('/api/record/clear', { body: {} }), '已清除');
};
function mark(text) {
  act(() => api('/api/record/mark', { body: { text } }), `已標記：${text}`);
}
$('#btnMark').onclick = () => { mark($('#markText').value || '事件'); $('#markText').value = ''; };
$('#markText').onkeydown = (e) => { if (e.key === 'Enter') $('#btnMark').click(); };
$$('.quick-marks button').forEach(b => b.onclick = () => mark(b.dataset.mark));
$('#btnExport').onclick = (e) => { if (!App.record || !App.record.file) { e.preventDefault(); toast('目前沒有記錄可匯出', true); } };

// ============ 模擬 ============
let simTimer;
$('#simGas').oninput = () => {
  $('#simGasVal').textContent = (+$('#simGas').value).toFixed(3) + ' V';
  clearTimeout(simTimer);
  simTimer = setTimeout(() => act(() => api('/api/sim/phys', { body: { gas: +$('#simGas').value } })), 80);
};
$$('#simPanel [data-gas]').forEach(b => b.onclick = () => { $('#simGas').value = b.dataset.gas; $('#simGas').oninput(); });
$('#simGain').onchange = () => act(() => api('/api/sim/phys', { body: { gain: +$('#simGain').value } }), '模擬增益已更新');

// ============ 設定頁 ============
async function loadPorts() {
  const r = await act(() => api('/api/ports'));
  if (!r) return;
  const sel = $('#portSel'), cur = sel.value;
  sel.innerHTML = r.ports.length ? '' : '<option value="">找不到 COM Port</option>';
  r.ports.forEach(p => {
    const o = document.createElement('option');
    o.value = p.device; o.textContent = `${p.device} — ${p.desc}${p.likely ? '  ★' : ''}`;
    sel.appendChild(o);
  });
  if (cur && r.ports.some(p => p.device === cur)) sel.value = cur;
}
$('#btnPorts').onclick = loadPorts;
$('#btnConnect').onclick = () => {
  const port = $('#portSel').value;
  if (!port) return toast('請先選擇 COM Port', true);
  toast(`正在連線 ${port}（UNO 會重新開機，約 2 秒）…`);
  act(() => api('/api/connect', { body: { port, baud: +$('#baud').value } }), `已連線 ${port}`);
};
$('#btnDisconnect').onclick = () => act(() => api('/api/disconnect', { body: {} }), '已斷線');
$('#btnSim').onclick = () => act(async () => { const r = await api('/api/sim/start', { body: {} }); App.samples = []; return r; }, '模擬模式已啟動');

function fillCfgForm(force) {
  const c = App.cfg;
  if (!c || (App.cfgDirty && !force)) return;
  $('#cfgTh1').value = c.th1; $('#cfgTh2').value = c.th2; $('#cfgThr').value = c.thr;
  $('#cfgHold').value = c.hold; $('#cfgRel').value = c.rel; $('#cfgInt').value = c.int;
  $('#cfgVref').value = c.vref; $('#cfgRlow').checked = !!c.rlow; $('#cfgLm').checked = !!c.lm393;
  $('#chA1').checked = !!(c.mask & 2); $('#chA2').checked = !!(c.mask & 4); $('#chA3').checked = !!(c.mask & 8);
  const s = App.settings, g = +s.gain;
  $('#gainPreset').value = g === 2 || g === 3 ? String(g) : 'custom';
  $('#gainCustom').value = g; $('#gainCustom').disabled = $('#gainPreset').value !== 'custom';
  $('#satMargin').value = s.sat_margin; $('#decimals').value = s.decimals;
  fillConcForm();
  App.cfgDirty = false;
}
function fillConcForm() {
  const c = App.cfg;
  if (!c) return;
  $('#cRl').value = c.rl; $('#cVc').value = c.vc; $('#cAir').value = c.air;
  $('#cA').value = c.ca; $('#cB').value = c.cb; $('#cR0').value = c.r0 > 0 ? c.r0 : '';
  $('#cMin').value = c.cmin == null ? 0.05 : c.cmin;
  $('#cCalInfo').textContent = c.r0 > 0 ? `${(+c.r0).toFixed(5)} kΩ（對應乾淨空氣 Rs ≈ ${(c.r0 * c.air).toFixed(3)} kΩ）` : '尚未校正';
  $('#lcdText').textContent = c.lcd == null ? '—（舊版韌體）' : c.lcd === 0 ? '未偵測到（請檢查接線或位址）'
    : c.lcd === 1 ? '已啟用（並列款）' : `已啟用（I2C 位址 0x${(+c.lcd).toString(16).toUpperCase()}）`;
}
$$('#page-settings input, #page-settings select').forEach(el => el.addEventListener('input', () => {
  if (el.closest('.panel') && !['portSel', 'baud', 'calN', 'baseManual', 'cCalN'].includes(el.id)) App.cfgDirty = true;
}));
$('#gainPreset').onchange = () => {
  const p = $('#gainPreset').value;
  $('#gainCustom').disabled = p !== 'custom';
  if (p !== 'custom') $('#gainCustom').value = p;
};

// 讀取設定表單；不合理時回傳 null
function readCfgForm() {
  const mask = 1 | ($('#chA1').checked ? 2 : 0) | ($('#chA2').checked ? 4 : 0) | ($('#chA3').checked ? 8 : 0);
  const body = {
    th1: +$('#cfgTh1').value, th2: +$('#cfgTh2').value, thr: +$('#cfgThr').value,
    hold: +$('#cfgHold').value, rel: +$('#cfgRel').value, int: +$('#cfgInt').value,
    vref: +$('#cfgVref').value, rlow: $('#cfgRlow').checked ? 1 : 0, lm393: $('#cfgLm').checked ? 1 : 0, mask,
  };
  if (!(body.th2 > body.th1 && body.th1 > body.thr && body.thr >= 0)) {
    toast('需滿足：二級閾值 > 一級閾值 > 解除閾值 ≥ 0', true);
    return null;
  }
  return body;
}
$('#btnCfgApply').onclick = () => {
  const body = readCfgForm();
  if (!body) return;
  act(async () => { const r = await api('/api/config', { body }); App.cfgDirty = false; fillCfgForm(true); return r; },
    '已套用到 Arduino（尚未寫入 EEPROM，斷電會恢復舊設定）');
};
// 先套用畫面上的設定再存檔，避免只存到 Arduino 的舊設定
$('#btnCfgSave').onclick = () => {
  const body = readCfgForm();
  if (!body) return;
  act(async () => {
    const r = await api('/api/config', { body });
    await api('/api/cmd', { body: { cmd: 'save' } });
    App.cfgDirty = false; setCfg(r.cfg); fillCfgForm(true); return r;
  }, '已套用並寫入 EEPROM');
};
$('#btnCfgRead').onclick = () => act(async () => { const r = await api('/api/cmd', { body: { cmd: 'get' } }); App.cfgDirty = false; setCfg(r.cfg); fillCfgForm(true); return r; }, '已讀取 Arduino 目前設定');
$('#btnCfgDef').onclick = () => {
  if (!confirm('將 Arduino 設定回復為預設值？（尚未寫入 EEPROM 前，斷電會恢復）')) return;
  act(async () => { const r = await api('/api/cmd', { body: { cmd: 'defaults' } }); App.cfgDirty = false; setCfg(r.cfg); fillCfgForm(true); return r; }, '已回復預設值');
};
$('#btnCal').onclick = () => {
  if (!confirm('確定目前是乾淨空氣、MQ-3 已預熱且讀值穩定？')) return;
  toast('背景校正中…');
  act(async () => { const r = await api('/api/cmd', { body: { cmd: 'cal', n: +$('#calN').value } }); setCfg(r.cfg); return r; },
    r => `背景電壓 = ${fmtV(r.cfg.base)} V（已自動存入 EEPROM）`);
};
$('#btnBaseSet').onclick = () => {
  const v = parseFloat($('#baseManual').value);
  if (isNaN(v)) return toast('請輸入數值', true);
  act(() => api('/api/config', { body: { base: v } }), '背景電壓已更新');
};
$('#btnSrvSave').onclick = () => {
  const p = $('#gainPreset').value;
  const gain = p === 'custom' ? +$('#gainCustom').value : +p;
  act(async () => {
    const r = await api('/api/settings', { body: { gain, sat_margin: +$('#satMargin').value, decimals: +$('#decimals').value } });
    App.settings = r.settings; App.cfgDirty = false; return r;
  }, '已儲存網頁端參數');
};

$('#btnConcSave').onclick = () => act(async () => {
  const body = { rl: +$('#cRl').value, vc: +$('#cVc').value, air: +$('#cAir').value,
    ca: +$('#cA').value, cb: +$('#cB').value, r0: $('#cR0').value === '' ? 0 : +$('#cR0').value,
    cmin: +$('#cMin').value };
  const r = await api('/api/config', { body });
  await api('/api/cmd', { body: { cmd: 'save' } });   // 寫入 EEPROM，斷電後保留
  App.cfgDirty = false; setCfg(r.cfg); fillCfgForm(true); return r;
}, '已寫入 Arduino 並存入 EEPROM，LCD 會用新參數顯示');
$('#btnConcCal').onclick = () => {
  if (!confirm('確定 MQ-3 已充分預熱、周圍沒有酒精，且 A1 讀值穩定？')) return;
  toast('R0 校正中（Arduino 平均 A1）…');
  act(async () => {
    const r = await api('/api/cmd', { body: { cmd: 'cal0', n: +$('#cCalN').value } });
    if (!r.ack.ok) throw new Error('Arduino 回覆：' + r.ack.msg);
    App.cfgDirty = false; setCfg(r.cfg); fillCfgForm(true); return r;
  }, r => `R0 = ${(+r.cfg.r0).toFixed(5)} kΩ，已存入 Arduino EEPROM，LCD 立即更新`);
};

// ============ 歷史 ============
async function loadHistory() {
  const r = await act(() => api('/api/history'));
  if (!r) return;
  const tb = $('#histTbl tbody'); tb.innerHTML = '';
  if (!r.files.length) tb.innerHTML = '<tr><td colspan="4" class="muted">尚無紀錄</td></tr>';
  r.files.forEach(f => {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${f.name}${f.recording ? ' <b style="color:#ff8080">● 記錄中</b>' : ''}</td>
      <td>${new Date(f.mtime * 1000).toLocaleString('zh-TW', { hour12: false })}</td>
      <td>${(f.size / 1024).toFixed(1)} KB</td>
      <td><button class="btn tiny" data-a="an">分析</button><a class="btn tiny" href="/api/history/${encodeURIComponent(f.name)}?download=1">下載</a><button class="btn tiny danger" data-a="del">刪除</button></td>`;
    $('[data-a=an]', tr).onclick = () => { showPage('analysis'); Analysis.loadHistory(f.name); };
    $('[data-a=del]', tr).onclick = () => {
      if (!confirm(`永久刪除 ${f.name}？此動作無法復原。`)) return;
      act(async () => { await api('/api/history/' + encodeURIComponent(f.name), { method: 'DELETE' }); loadHistory(); }, '已刪除');
    };
    tb.appendChild(tr);
  });
  if (window.Analysis) Analysis.fillHistory(r.files);
}
$('#histRefresh').onclick = loadHistory;

// ============ 啟動 ============
(async function init() {
  buildLegend();
  try {
    const st = await api('/api/status');
    renderStatus(st);
    (st.log || []).forEach(addLog);
    const b = await api('/api/buffer?sec=3600');
    b.samples.forEach(s => App.samples.push({ t: s.ts, ...s.ch }));
    if (b.samples.length) { App.last = b.samples[b.samples.length - 1]; renderSample(App.last); }
    redraw();
  } catch (e) { toast(e.message, true); }
  connectStream();
})();
