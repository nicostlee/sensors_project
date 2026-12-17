// 輕量 Canvas 時間序列圖（不需外部函式庫，可離線使用）
// series: [{key, label, color, visible}]，資料以 {t: 秒, key: 值} 陣列提供
class TimeChart {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.series = opts.series || [];
    this.yLabel = opts.yLabel || 'V';
    this.hlines = [];          // [{y, label, color}]
    this.vlines = [];          // [{t, label, color}]
    this.span = [];            // [{t0, t1, color}] 標示區間
    this.fixedY = null;        // [min, max] 或 null = 自動
    this.xRange = null;        // [t0, t1] 或 null = 全部
    this.data = [];
    this.onClick = null;
    this.pad = { l: 58, r: 16, t: 14, b: 30 };
    new ResizeObserver(() => this.draw()).observe(canvas);
    canvas.addEventListener('click', (e) => {
      if (!this.onClick || !this._view) return;
      const r = canvas.getBoundingClientRect();
      const x = e.clientX - r.left;
      const { t0, t1, w } = this._view;
      const t = t0 + (x - this.pad.l) / w * (t1 - t0);
      if (t >= t0 && t <= t1) this.onClick(t);
    });
  }

  setData(data) { this.data = data; this.draw(); }

  _niceStep(range, n) {
    const raw = range / n;
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const m = raw / p;
    return (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * p;
  }

  draw() {
    const c = this.canvas, ctx = this.ctx;
    const dpr = window.devicePixelRatio || 1;
    const W = c.clientWidth, H = c.clientHeight;
    if (!W || !H) return;
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) {
      c.width = Math.round(W * dpr); c.height = Math.round(H * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const P = this.pad, w = W - P.l - P.r, h = H - P.t - P.b;
    const css = getComputedStyle(document.documentElement);
    const grid = css.getPropertyValue('--grid').trim() || '#233';
    const text = css.getPropertyValue('--muted').trim() || '#89a';

    const d = this.data;
    let t0, t1;
    if (this.xRange) [t0, t1] = this.xRange;
    else if (d.length) { t0 = d[0].t; t1 = d[d.length - 1].t; }
    else { t0 = 0; t1 = 10; }
    if (t1 - t0 < 1e-6) t1 = t0 + 1;

    // 找出可見範圍內的資料
    let i0 = 0, i1 = d.length;
    if (this.xRange && d.length) {
      i0 = this._bisect(t0); i1 = Math.min(d.length, this._bisect(t1) + 1);
      if (i0 > 0) i0--;
    }
    const vis = this.series.filter(s => s.visible !== false);

    let ymin, ymax;
    if (this.fixedY) [ymin, ymax] = this.fixedY;
    else {
      ymin = Infinity; ymax = -Infinity;
      for (let i = i0; i < i1; i++) for (const s of vis) {
        const v = d[i][s.key];
        if (v == null) continue;
        if (v < ymin) ymin = v; if (v > ymax) ymax = v;
      }
      for (const l of this.hlines) {
        if (isFinite(ymin)) { // 閾值線只在靠近資料時納入
          if (l.y < ymin) ymin = Math.max(l.y, ymin - (ymax - ymin) * 2 - 0.05);
          if (l.y > ymax) ymax = Math.min(l.y, ymax + (ymax - ymin) * 2 + 0.05);
        }
      }
      if (!isFinite(ymin)) { ymin = 0; ymax = 1; }
      const span = Math.max(ymax - ymin, 0.02);
      ymin -= span * 0.08; ymax += span * 0.08;
    }
    const X = t => P.l + (t - t0) / (t1 - t0) * w;
    const Y = v => P.t + (1 - (v - ymin) / (ymax - ymin)) * h;
    this._view = { t0, t1, w };

    // 格線與刻度
    ctx.font = '12px "Segoe UI", "Microsoft JhengHei", sans-serif';
    ctx.fillStyle = text; ctx.strokeStyle = grid; ctx.lineWidth = 1;
    const ys = this._niceStep(ymax - ymin, 6);
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    for (let v = Math.ceil(ymin / ys) * ys; v <= ymax + 1e-9; v += ys) {
      const y = Math.round(Y(v)) + 0.5;
      ctx.beginPath(); ctx.moveTo(P.l, y); ctx.lineTo(P.l + w, y); ctx.stroke();
      ctx.fillText(v.toFixed(ys < 0.01 ? 3 : ys < 0.1 ? 2 : 1), P.l - 6, y);
    }
    const xs = this._niceStep(t1 - t0, Math.max(3, Math.floor(w / 90)));
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    for (let t = Math.ceil(t0 / xs) * xs; t <= t1 + 1e-9; t += xs) {
      const x = Math.round(X(t)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, P.t); ctx.lineTo(x, P.t + h); ctx.stroke();
      ctx.fillText(this.xFormat ? this.xFormat(t) : t.toFixed(xs < 1 ? 1 : 0), x, P.t + h + 6);
    }
    ctx.save(); ctx.translate(14, P.t + h / 2); ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center'; ctx.fillText(this.yLabel, 0, 0); ctx.restore();

    ctx.save();
    ctx.beginPath(); ctx.rect(P.l, P.t, w, h); ctx.clip();

    for (const s of this.span) {
      ctx.fillStyle = s.color;
      ctx.fillRect(X(s.t0), P.t, X(s.t1) - X(s.t0), h);
    }

    // 曲線（點數過多時依像素分組取最小 / 最大值）
    const n = i1 - i0;
    const bucket = n > w * 2 ? (t1 - t0) / w : 0;
    for (const s of vis) {
      ctx.strokeStyle = s.color; ctx.lineWidth = s.width || 1.8; ctx.beginPath();
      let pen = false;
      if (!bucket) {
        for (let i = i0; i < i1; i++) {
          const v = d[i][s.key];
          if (v == null) { pen = false; continue; }
          const x = X(d[i].t), y = Y(v);
          pen ? ctx.lineTo(x, y) : ctx.moveTo(x, y); pen = true;
        }
      } else {
        let b = -1, mn = 0, mx = 0;
        const flush = () => { if (b < 0) return; const x = P.l + b + 0.5;
          pen ? ctx.lineTo(x, Y(mx)) : ctx.moveTo(x, Y(mx)); ctx.lineTo(x, Y(mn)); pen = true; };
        for (let i = i0; i < i1; i++) {
          const v = d[i][s.key];
          if (v == null) { flush(); b = -1; pen = false; continue; }
          const bi = Math.floor((d[i].t - t0) / bucket);
          if (bi !== b) { flush(); b = bi; mn = mx = v; }
          else { if (v < mn) mn = v; if (v > mx) mx = v; }
        }
        flush();
      }
      ctx.stroke();
    }

    // 水平閾值線
    ctx.setLineDash([6, 5]); ctx.lineWidth = 1.2;
    ctx.textAlign = 'right'; ctx.textBaseline = 'bottom';
    for (const l of this.hlines) {
      if (l.y < ymin || l.y > ymax) continue;
      const y = Y(l.y);
      ctx.strokeStyle = l.color; ctx.beginPath(); ctx.moveTo(P.l, y); ctx.lineTo(P.l + w, y); ctx.stroke();
      ctx.fillStyle = l.color; ctx.fillText(l.label, P.l + w - 4, y - 2);
    }
    // 垂直事件線
    ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    for (const l of this.vlines) {
      if (l.t < t0 || l.t > t1) continue;
      const x = X(l.t);
      ctx.strokeStyle = l.color; ctx.beginPath(); ctx.moveTo(x, P.t); ctx.lineTo(x, P.t + h); ctx.stroke();
      ctx.fillStyle = l.color; if (l.label) ctx.fillText(l.label, x + 4, P.t + 2);
    }
    ctx.setLineDash([]);
    ctx.restore();

    ctx.strokeStyle = grid; ctx.strokeRect(P.l + 0.5, P.t + 0.5, w, h);
    if (!d.length) {
      ctx.fillStyle = text; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(this.emptyText || '尚無資料', P.l + w / 2, P.t + h / 2);
    }
  }

  _bisect(t) {
    let lo = 0, hi = this.data.length;
    while (lo < hi) { const m = (lo + hi) >> 1; this.data[m].t < t ? lo = m + 1 : hi = m; }
    return lo;
  }
}
