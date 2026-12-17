// ============ 實驗數據分析頁 ============
const Analysis = (() => {
  const CH = [
    { key: 'va', label: 'MQ-3 原始 Va (A1)', color: '#b18cff' },
    { key: 'vb', label: '參考 Vb (A3)', color: '#8ca1b7', visible: false },
    { key: 'vd', label: '差動 Va−Vb', color: '#ff9f43' },
    { key: 'vamp', label: '放大後 (A2)', color: '#2dd4bf' },
    { key: 'vf', label: '濾波後 (A0)', color: '#3fa2ff', width: 2.2 },
  ];
  const chart = new TimeChart($('#anChart'), { series: CH.map(s => ({ ...s })), yLabel: '電壓 (V)' });
  chart.xFormat = t => t.toFixed(0) + ' s';
  chart.emptyText = '尚未載入資料';
  let rows = [], events = [], src = null, clickNext = 0, histFiles = [];

  const num = (id) => { const v = parseFloat($(id).value); return isNaN(v) ? null : v; };
  const vref = () => (App.cfg && App.cfg.vref) || 5;
  const margin = () => App.settings.sat_margin || 0.03;
  const f = (v, d = 4) => v == null || !isFinite(v) ? '—' : v.toFixed(d);

  function load(data, name) {
    const c = data.cols;
    rows = c.t.map((t, i) => ({ t, va: c.va[i], vb: c.vb[i], vd: c.vd[i], vamp: c.vamp[i], vf: c.vf[i], base: c.base[i],
      conc: c.conc ? c.conc[i] : null }));
    events = data.events || [];
    src = data.src;
    const has = k => rows.some(r => r[k] != null);
    chart.series.forEach(s => { s.avail = has(s.key); });
    const dur = rows.length ? rows[rows.length - 1].t - rows[0].t : 0;
    $('#anInfo').innerHTML = rows.length
      ? `<b>${name || '目前記錄'}</b>　${rows.length} 筆，長度 ${dur.toFixed(1)} 秒，事件 ${events.length} 個　` +
        (src === '模擬' ? '<b style="color:#ffd58a">［模擬資料，非實際量測］</b>' : '<b style="color:#7ee2a8">［實測資料］</b>')
      : '這份記錄沒有資料';
    $('#rtEvents').innerHTML = '<option value="">—</option>' +
      events.map((e, i) => `<option value="${i}">${e.t.toFixed(1)} s　${e.text}</option>`).join('');
    chart.vlines = events.map(e => ({ t: e.t, label: e.text, color: '#facc15' }));
    setRange(rows.length ? rows[0].t : 0, rows.length ? rows[rows.length - 1].t : 0);
    chart.xRange = null;
    buildLegend();
    chart.setData(rows);
    computeStats();
    $('#gainResult').innerHTML = '以「訊號變化量」做線性回歸：ΔV<sub>out</sub> = G × Δ(Va−Vb)，自動排除飽和點與過小的差動輸入。';
    $('#rtResult').innerHTML = '';
  }

  function buildLegend() {
    const box = $('#anLegend'); box.innerHTML = '';
    chart.series.forEach(s => {
      const b = document.createElement('button');
      b.innerHTML = `<i style="background:${s.color}"></i>${s.label}${s.avail === false ? '（無資料）' : ''}`;
      b.disabled = s.avail === false;
      b.classList.toggle('off', s.visible === false);
      b.onclick = () => { s.visible = s.visible === false; buildLegend(); chart.draw(); };
      box.appendChild(b);
    });
  }

  function range() {
    let t0 = num('#anT0'), t1 = num('#anT1');
    if (t0 == null) t0 = -Infinity; if (t1 == null) t1 = Infinity;
    return t0 <= t1 ? [t0, t1] : [t1, t0];
  }
  function setRange(t0, t1) {
    $('#anT0').value = t0.toFixed(1); $('#anT1').value = t1.toFixed(1);
    updateMarks();
  }
  function updateMarks() {
    const [t0, t1] = range();
    chart.span = isFinite(t0) && isFinite(t1) ? [{ t0, t1, color: 'rgba(63,162,255,0.08)' }] : [];
    const extra = [];
    const a = num('#rtT0'), b = num('#rcT1');
    if (a != null) extra.push({ t: a, label: 't₀', color: '#22c55e' });
    if (b != null) extra.push({ t: b, label: 't₁', color: '#ef4444' });
    chart.vlines = events.map(e => ({ t: e.t, label: e.text, color: '#facc15' })).concat(extra);
    chart.draw();
  }
  const inRange = () => { const [a, b] = range(); return rows.filter(r => r.t >= a && r.t <= b); };

  chart.onClick = (t) => {
    if (clickNext === 0) { $('#anT0').value = t.toFixed(1); clickNext = 1; }
    else { $('#anT1').value = t.toFixed(1); clickNext = 0; }
    updateMarks(); computeStats();
  };
  ['#anT0', '#anT1'].forEach(id => $(id).onchange = () => { updateMarks(); computeStats(); });
  ['#rtT0', '#rcT1'].forEach(id => $(id).onchange = updateMarks);
  $('#anAll').onclick = () => { if (rows.length) setRange(rows[0].t, rows[rows.length - 1].t); chart.xRange = null; chart.draw(); computeStats(); };
  $('#anZoom').onclick = () => { const r = range(); if (isFinite(r[0]) && isFinite(r[1])) { chart.xRange = r; chart.draw(); } };
  $('#anUnzoom').onclick = () => { chart.xRange = null; chart.draw(); };

  // ---------- 統計 ----------
  function stats(vals) {
    const v = vals.filter(x => x != null);
    const n = v.length;
    if (!n) return null;
    let s = 0, mn = Infinity, mx = -Infinity;
    for (const x of v) { s += x; if (x < mn) mn = x; if (x > mx) mx = x; }
    const mean = s / n;
    let ss = 0; for (const x of v) ss += (x - mean) ** 2;
    const sd = n > 1 ? Math.sqrt(ss / (n - 1)) : 0;
    // 高頻雜訊估計：相鄰點差值的標準差 / √2，可排除緩慢趨勢
    let ds = 0, dn = 0;
    for (let i = 1; i < n; i++) { ds += (v[i] - v[i - 1]) ** 2; dn++; }
    const hf = dn ? Math.sqrt(ds / dn / 2) : 0;
    return { n, mean, max: mx, min: mn, sd, pp: mx - mn, hf };
  }
  function computeStats() {
    const r = inRange();
    const tb = $('#anStats tbody'); tb.innerHTML = '';
    const res = {};
    for (const c of CH) {
      const s = stats(r.map(x => x[c.key]));
      res[c.key] = s;
      const tr = document.createElement('tr');
      tr.innerHTML = s ? `<td><i style="display:inline-block;width:10px;height:3px;background:${c.color};margin-right:6px;vertical-align:middle"></i>${c.label}</td><td>${s.n}</td><td>${f(s.mean)}</td><td>${f(s.max)}</td><td>${f(s.min)}</td><td>${f(s.sd)}</td><td>${f(s.pp)}</td>`
        : `<td>${c.label}</td><td colspan="6" class="muted">無資料（未接入）</td>`;
      tb.appendChild(tr);
    }
    const sc = stats(r.map(x => x.conc));
    if (sc) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>酒精濃度估計 (mg/L)</td><td>${sc.n}</td><td>${f(sc.mean)}</td><td>${f(sc.max)}</td><td>${f(sc.min)}</td><td>${f(sc.sd)}</td><td>${f(sc.pp)}</td>`;
      tb.appendChild(tr);
    }
    const a = res.vamp, b = res.vf, nb = $('#anNoise');
    if (a && b && a.n > 5) {
      const ratio = a.hf / Math.max(b.hf, 1e-6);
      nb.innerHTML = `<b>濾波前後雜訊比較</b>（高頻雜訊 = 相鄰點差值標準差 / √2，排除緩慢趨勢）<br>
        濾波前 A2：${f(a.hf * 1000, 2)} mV　→　濾波後 A0：${f(b.hf * 1000, 2)} mV<br>
        雜訊降低 <span class="big">${f(ratio, 1)} 倍</span>（${f(20 * Math.log10(ratio), 1)} dB）
        <div class="muted small">提醒：UNO 的 ADC 解析度約 ${(vref() / 1023 * 1000).toFixed(1)} mV，低於這個量級的雜訊無法分辨。</div>`;
    } else {
      nb.innerHTML = '濾波前後雜訊比較需要 A2（放大後）與 A0（濾波後）兩個通道的資料。';
    }
  }

  // ---------- 增益 ----------
  $('#btnGain').onclick = () => {
    const outKey = $('#gainOut').value, minVd = num('#gainMinVd') ?? 0.02;
    const r = inRange();
    if (!r.some(x => x.vd != null)) return $('#gainResult').innerHTML = '<span class="bad">缺少差動電壓：需要同時接入 A1（Va）與 A3（Vb）才能計算實際增益。</span>';
    if (!r.some(x => x[outKey] != null)) return $('#gainResult').innerHTML = `<span class="bad">所選輸出通道沒有資料。</span>`;
    let nSat = 0, nLow = 0, nSmall = 0;
    const pts = [];
    for (const x of r) {
      const vd = x.vd, vo = x[outKey];
      if (vd == null || vo == null) continue;
      if (vo >= vref() - margin()) { nSat++; continue; }
      if (vo <= 0.02) { nLow++; continue; }
      if (Math.abs(vd) < minVd) { nSmall++; continue; }
      pts.push([vd, vo]);
    }
    if (pts.length < 10) return $('#gainResult').innerHTML = `<span class="bad">有效點數不足（${pts.length} 點）。</span>排除：飽和 ${nSat}、輸出接近 0 V ${nLow}、差動過小 ${nSmall}。請選擇包含氣體反應上升段的區間。`;
    const n = pts.length;
    let sx = 0, sy = 0; for (const [x, y] of pts) { sx += x; sy += y; }
    const mx = sx / n, my = sy / n;
    let sxx = 0, sxy = 0, syy = 0;
    for (const [x, y] of pts) { sxx += (x - mx) ** 2; sxy += (x - mx) * (y - my); syy += (y - my) ** 2; }
    const xs = pts.map(p => p[0]), span = Math.max(...xs) - Math.min(...xs);
    if (span < 0.03) return $('#gainResult').innerHTML = `<span class="bad">差動電壓變化只有 ${f(span * 1000, 1)} mV，太小無法可靠計算增益。</span>增益應使用訊號「變化量」計算，請選擇從背景到氣體反應的區間。`;
    const g = sxy / sxx, b0 = my - g * mx, r2 = sxy * sxy / (sxx * syy);
    const th = +App.settings.gain, err = (g - th) / th * 100;
    $('#gainResult').innerHTML = `實際增益 G = <span class="big">${f(g, 3)}</span> 倍　（理論 ${th} 倍，誤差 <span class="${Math.abs(err) > 10 ? 'bad' : 'good'}">${err > 0 ? '+' : ''}${f(err, 1)}%</span>）<br>
      截距 ${f(b0, 4)} V，R² = ${f(r2, 4)}，有效點數 ${n}，差動電壓變化範圍 ${f(span, 3)} V<br>
      <span class="muted small">已排除：飽和 ${nSat} 點、輸出接近 0 V ${nLow} 點、|Va−Vb| &lt; ${minVd} V 共 ${nSmall} 點。${outKey === 'vf' ? '使用濾波後訊號時，快速變化段會因 RC 延遲略有偏差。' : ''}${src === '模擬' ? ' ［模擬資料］' : ''}</span>`;
  };

  // ---------- 反應 / 恢復時間 ----------
  $('#rtEvents').onchange = () => {
    const e = events[+$('#rtEvents').value];
    if (!e) return;
    if (/移除|通風|停止/.test(e.text)) $('#rcT1').value = e.t.toFixed(1);
    else $('#rtT0').value = e.t.toFixed(1);
    updateMarks();
  };
  const meanIn = (key, a, b) => { const s = stats(rows.filter(r => r.t >= a && r.t < b).map(r => r[key])); return s ? s.mean : null; };
  const firstCross = (key, from, level, up) => {
    for (const r of rows) {
      if (r.t < from || r[key] == null) continue;
      if (up ? r[key] >= level : r[key] <= level) return r.t;
    }
    return null;
  };
  let lastV0 = null;

  $('#btnResp').onclick = () => {
    const key = $('#rtCh').value, t0 = num('#rtT0');
    if (!rows.some(r => r[key] != null)) return $('#rtResult').innerHTML = '<span class="bad">所選通道沒有資料。</span>';
    if (t0 == null) return $('#rtResult').innerHTML = '<span class="bad">請輸入實驗起點 t₀（可用事件標記帶入）。</span>';
    let V0 = num('#rtV0'); const autoV0 = V0 == null;
    if (autoV0) V0 = meanIn(key, t0 - 5, t0);
    if (V0 == null) return $('#rtResult').innerHTML = '<span class="bad">t₀ 前 5 秒沒有資料，請手動輸入背景值 V₀。</span>';
    const [, rEnd] = range();
    const end = isFinite(rEnd) && rEnd > t0 ? rEnd : rows[rows.length - 1].t;
    let Vss = num('#rtVss'); const autoVss = Vss == null;
    const seg = rows.filter(r => r.t >= t0 && r.t <= end && r[key] != null);
    if (autoVss) Vss = Math.max(...seg.map(r => r[key]));
    const dV = Vss - V0;
    if (!(dV > 0.01)) return $('#rtResult').innerHTML = `<span class="bad">訊號變化太小（${f(dV * 1000, 1)} mV），無法計算反應時間。</span>`;
    lastV0 = V0;
    const T = p => { const tc = firstCross(key, t0, V0 + p * dV, true); return tc == null ? null : tc - t0; };
    const t10 = T(0.1), t50 = T(0.5), t90 = T(0.9);
    const sat = key !== 'conc' && seg.some(r => r[key] >= vref() - margin());
    $('#rtResult').innerHTML = `<b>反應時間</b>（${$('#rtCh').selectedOptions[0].text}）<br>
      V₀ = ${f(V0)} V${autoV0 ? '（t₀ 前 5 秒平均）' : ''}，V<sub>ss</sub> = ${f(Vss)} V${autoVss ? `（${t0.toFixed(1)}～${end.toFixed(1)} s 最大值）` : ''}，變化量 ${f(dV)} V<br>
      T10 = ${f(t10, 2)} s　T50 = ${f(t50, 2)} s　<span class="big">T90 = ${f(t90, 2)} s</span>　上升時間 (T10→T90) = ${t10 != null && t90 != null ? f(t90 - t10, 2) : '—'} s
      ${sat ? '<br><span class="bad">⚠ 區間內訊號已飽和，穩態值被低估，T90 會偏短，結果僅供參考。</span>' : ''}
      ${src === '模擬' ? '<br><span class="muted small">［模擬資料］</span>' : ''}`;
  };

  $('#btnRec').onclick = () => {
    const key = $('#rtCh').value, t1 = num('#rcT1');
    if (t1 == null) return $('#rtResult').innerHTML = '<span class="bad">請輸入移除時間 t₁。</span>';
    let Vp = num('#rcVp'); const autoVp = Vp == null;
    if (autoVp) Vp = meanIn(key, t1 - 2, t1);
    let V0 = num('#rcV0'); let v0src = '手動輸入';
    if (V0 == null && lastV0 != null) { V0 = lastV0; v0src = '反應計算的 V₀'; }
    if (V0 == null && rows.length) { V0 = meanIn(key, rows[0].t, rows[0].t + 5); v0src = '記錄開頭 5 秒平均'; }
    if (Vp == null || V0 == null) return $('#rtResult').innerHTML = '<span class="bad">無法取得峰值或背景值，請手動輸入。</span>';
    const dV = Vp - V0;
    if (!(dV > 0.01)) return $('#rtResult').innerHTML = `<span class="bad">峰值與背景差異太小（${f(dV * 1000, 1)} mV）。</span>`;
    const tc = p => { const x = firstCross(key, t1, Vp - p * dV, false); return x == null ? null : x - t1; };
    const r50 = tc(0.5), r90 = tc(0.9);
    $('#rtResult').innerHTML = `<b>恢復時間</b>（${$('#rtCh').selectedOptions[0].text}）<br>
      V<sub>p</sub> = ${f(Vp)} V${autoVp ? '（t₁ 前 2 秒平均）' : ''}，V₀ = ${f(V0)} V（${v0src}）<br>
      回落 50% = ${f(r50, 2)} s　<span class="big">恢復時間（回落 90%）= ${r90 == null ? '未恢復' : f(r90, 2) + ' s'}</span>
      ${r90 == null ? '<br><span class="bad">在資料範圍內訊號未回落 90%，請延長記錄時間。</span>' : ''}
      ${src === '模擬' ? '<br><span class="muted small">［模擬資料］</span>' : ''}`;
  };

  // ---------- 載入 ----------
  $('#anLoadCurrent').onclick = () => act(async () => {
    const r = await api('/api/record/current');
    if (!r.n) throw new Error('目前沒有記錄：請先在即時監控頁按「開始記錄」');
    load(r, r.name); return r;
  });
  $('#anLoadHist').onclick = () => { const n = $('#anHistSel').value; if (n) loadHistory(n); else toast('請選擇檔案', true); };
  $('#anUpload').onchange = () => {
    const file = $('#anUpload').files[0]; if (!file) return;
    const fd = new FormData(); fd.append('file', file);
    act(async () => { const r = await api('/api/upload', { body: fd }); load(r, r.name); return r; }, '已載入');
    $('#anUpload').value = '';
  };
  async function loadHistory(name) {
    const r = await act(() => api('/api/history/' + encodeURIComponent(name)));
    if (r) { load(r, name); $('#anHistSel').value = name; }
  }
  function fillHistory(files) {
    histFiles = files;
    const sel = $('#anHistSel'), cur = sel.value;
    sel.innerHTML = '<option value="">— 選擇歷史紀錄 —</option>' + files.map(f => `<option>${f.name}</option>`).join('');
    if (files.some(f => f.name === cur)) sel.value = cur;
  }
  function onShow() {
    chart.draw();
    api('/api/history').then(r => fillHistory(r.files)).catch(() => {});
  }
  return { loadHistory, fillHistory, onShow };
})();
