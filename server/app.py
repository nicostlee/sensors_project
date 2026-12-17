"""
潔淨室 IPA 氣體洩漏偵測與智慧排風監控系統 — 本地網頁後端

    python app.py            然後開啟 http://127.0.0.1:5000

功能：USB Serial 連線 Arduino UNO（或模擬模式）、SSE 即時推送、
      參數設定、背景校正、CSV 記錄 / 匯出、歷史紀錄。
"""

import csv
import io
import json
import math
import os
import queue
import random
import re
import threading
import time
from collections import deque
from datetime import datetime

from flask import Flask, Response, jsonify, request, send_file, send_from_directory

try:
    import serial
    import serial.tools.list_ports
except ImportError:  # 沒裝 pyserial 也能跑模擬模式
    serial = None

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
STATIC_DIR = os.path.join(BASE_DIR, "static")
SETTINGS_FILE = os.path.join(BASE_DIR, "settings.json")
os.makedirs(DATA_DIR, exist_ok=True)

DEFAULT_DEVICE_CFG = {
    "fw": None, "vref": 5.0, "base": 0.0, "th1": 0.30, "th2": 0.80, "thr": 0.15,
    "hold": 1000, "rel": 5000, "int": 100, "mask": 3, "rlow": 1, "lm393": 0,
    # 酒精濃度參數（存在 Arduino EEPROM，濃度由 Arduino 計算，LCD 與網頁顯示同一個值）
    "rl": 1.94, "vc": 5.0, "r0": 0.0, "air": 60.0, "ca": 0.4, "cb": -1.43, "cmin": 0.05, "lcd": None,
}
CFG_KEYS = ["vref", "base", "th1", "th2", "thr", "hold", "rel", "int", "mask", "rlow", "lm393",
            "rl", "vc", "r0", "air", "ca", "cb", "cmin"]
CS_NAMES = ["ok", "below", "above", "no_r0", "no_va", "sat"]   # 對應韌體的 concState


# ============================================================
#  伺服器端設定（不在 Arduino 上的參數）
# ============================================================
class ServerSettings:
    DEFAULTS = {"gain": 3.0, "decimals": 3, "sat_margin": 0.03}

    def __init__(self):
        self.data = dict(self.DEFAULTS)
        try:
            with open(SETTINGS_FILE, encoding="utf-8") as f:
                saved = json.load(f)
            self.data.update({k: v for k, v in saved.items() if k in self.DEFAULTS})
        except (OSError, ValueError):
            pass

    def update(self, d):
        if "gain" in d:
            g = float(d["gain"])
            if not 0.1 <= g <= 1000:
                raise ValueError("增益需介於 0.1 到 1000")
            self.data["gain"] = g
        if "decimals" in d:
            self.data["decimals"] = max(1, min(5, int(d["decimals"])))
        if "sat_margin" in d:
            self.data["sat_margin"] = max(0.0, min(0.5, float(d["sat_margin"])))
        self.save()

    def save(self):
        with open(SETTINGS_FILE, "w", encoding="utf-8") as f:
            json.dump(self.data, f, ensure_ascii=False, indent=2)

    def __getitem__(self, k):
        return self.data[k]


settings = ServerSettings()

CONC_MAX = 10.0   # MQ-3 datasheet 量程上限（mg/L 酒精）；下限為可調參數 cmin（預設 0.05）
CSTATE_TEXT = {"ok": "量程內", "below": "低於量程(僅供參考)", "above": "高於量程(僅供參考)",
               "no_r0": "未校正R0", "no_va": "未接A1", "sat": "A1飽和", "no_fw": "韌體不支援"}


# 以下兩個函式只給模擬器使用，與韌體的 calcRs() / updateConc() 相同
def calc_rs(va, cfg):
    if va is None or va <= 0.005:
        return None
    if va >= cfg["vc"]:
        return 0.0
    return cfg["rl"] * (cfg["vc"] - va) / va


def calc_conc(va, cfg):
    """回傳 (Rs kΩ, 濃度 mg/L, 狀態碼 0~5)，狀態碼同韌體 concState。"""
    if va is None:
        return None, None, 4
    rs = calc_rs(va, cfg)
    if rs is None:
        return None, None, 4
    if va >= min(cfg["vref"], cfg["vc"]) - 0.03 or rs <= 0:
        return round(rs, 4), None, 5
    if not cfg["r0"] or cfg["r0"] <= 0:
        return round(rs, 4), None, 3
    c = cfg["ca"] * (rs / cfg["r0"]) ** cfg["cb"]
    return round(rs, 4), round(c, 4), (1 if c < cfg["cmin"] else 2 if c > CONC_MAX else 0)


# ============================================================
#  SSE 廣播
# ============================================================
class Broadcaster:
    def __init__(self):
        self.clients = set()
        self.lock = threading.Lock()

    def subscribe(self):
        q = queue.Queue(maxsize=2000)
        with self.lock:
            self.clients.add(q)
        return q

    def unsubscribe(self, q):
        with self.lock:
            self.clients.discard(q)

    def publish(self, msg):
        data = json.dumps(msg, ensure_ascii=False)
        with self.lock:
            for q in list(self.clients):
                try:
                    q.put_nowait(data)
                except queue.Full:
                    pass


bus = Broadcaster()


# ============================================================
#  裝置：真實 Arduino（Serial）
# ============================================================
class SerialDevice:
    source = "real"

    def __init__(self, port, baud, on_message, on_error):
        if serial is None:
            raise RuntimeError("尚未安裝 pyserial（pip install pyserial）")
        self.port = port
        self.on_message = on_message
        self.on_error = on_error
        self.ser = serial.Serial(port, baud, timeout=0.2)
        self.running = True
        self.next_id = 1
        self.pending = {}
        self.write_lock = threading.Lock()
        self.parse_errors = 0
        self.got_hello = threading.Event()
        self.thread = threading.Thread(target=self._reader, daemon=True)
        self.thread.start()
        # UNO 在開啟序列埠時會重新開機，約需 2 秒
        self.got_hello.wait(3.5)

    def _reader(self):
        buf = b""
        while self.running:
            try:
                chunk = self.ser.read(256)
            except Exception as e:  # 拔線、COM 消失
                if self.running:
                    self.running = False
                    self.on_error(f"序列埠讀取失敗：{e}")
                return
            if not chunk:
                continue
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                self._handle_line(line.decode("utf-8", "replace").strip())
            if len(buf) > 4096:
                buf = b""
                self.parse_errors += 1

    def _handle_line(self, line):
        if not line:
            return
        if not line.startswith("{"):
            self.parse_errors += 1
            return
        try:
            msg = json.loads(line)
        except ValueError:
            self.parse_errors += 1
            return
        t = msg.get("t")
        if t == "hello":
            self.got_hello.set()
        if t == "ack":
            ev = self.pending.get(msg.get("id"))
            if ev:
                ev["resp"] = msg
                ev["event"].set()
        self.on_message(msg)

    def command(self, cmd, timeout=2.0):
        with self.write_lock:
            cid = self.next_id
            self.next_id += 1
            payload = dict(cmd)
            payload["id"] = cid
            line = json.dumps(payload, separators=(",", ":"))
            if len(line) > 60:
                raise ValueError("單一指令過長（UNO 接收緩衝只有 64 bytes）")
            slot = {"event": threading.Event(), "resp": None}
            self.pending[cid] = slot
            try:
                self.ser.write((line + "\n").encode())
                self.ser.flush()
            except Exception as e:
                self.pending.pop(cid, None)
                raise RuntimeError(f"寫入序列埠失敗：{e}")
        ok = slot["event"].wait(timeout)
        self.pending.pop(cid, None)
        if not ok:
            raise TimeoutError(f"Arduino 未在 {timeout:.1f} 秒內回應「{cmd.get('cmd')}」")
        return slot["resp"]

    def close(self):
        self.running = False
        try:
            self.ser.close()
        except Exception:
            pass


# ============================================================
#  裝置：模擬器（模仿韌體行為與通訊協定）
# ============================================================
class SimDevice:
    source = "sim"
    port = "模擬"

    def __init__(self, on_message):
        self.on_message = on_message
        self.cfg = dict(DEFAULT_DEVICE_CFG)
        self.cfg.update({"fw": "sim-1.2.3", "mask": 0x0F, "base": 0.150, "lcd": 0})
        self.pend = None
        # 物理模型參數（可由網頁調整）
        self.phys = {"va0": 0.450, "vb": 0.400, "gas": 0.0, "gain": 3.0,
                     "noise": 0.004, "ripple": 0.020, "tau_rise": 6.0, "tau_fall": 25.0}
        self.va = self.phys["va0"]
        self.vf = self.phys["gain"] * (self.va - self.phys["vb"])
        # 與韌體相同的狀態機
        self.level = 0
        self.manual = 0
        self.manual_out = [0, 0, 0, 0]
        self.out = [0, 0, 0, 0]
        self.manual_last = 0
        self.t_above1 = self.t_above2 = self.t_below = None
        self.seq = 0
        self.t0 = time.monotonic()
        self.lock = threading.Lock()
        self.running = True
        self.parse_errors = 0
        threading.Thread(target=self._loop, daemon=True).start()
        self.on_message({"t": "hello", "fw": self.cfg["fw"]})
        self.on_message(self._cfg_msg())

    def _ms(self):
        return int((time.monotonic() - self.t0) * 1000)

    def _cfg_msg(self):
        m = {"t": "cfg"}
        m.update(self.cfg)
        return m

    def _adc(self, v):
        vref = self.cfg["vref"]
        raw = int(round(max(0.0, min(vref, v)) / vref * 1023))
        return raw, raw * vref / 1023

    def _loop(self):
        last = time.monotonic()
        while self.running:
            interval = self.cfg["int"] / 1000.0
            time.sleep(max(0.005, interval - (time.monotonic() - last)))
            now = time.monotonic()
            dt = now - last
            last = now
            with self.lock:
                msg = self._step(dt)
            self.on_message(msg)

    def _step(self, dt):
        p = self.phys
        target = p["va0"] + p["gas"]
        tau = p["tau_rise"] if target > self.va else p["tau_fall"]
        self.va += (target - self.va) * (1 - math.exp(-dt / max(0.1, tau)))
        va = self.va + random.gauss(0, p["noise"])
        vb = p["vb"] + random.gauss(0, p["noise"] * 0.3)
        vamp_ideal = p["gain"] * (va - vb) + random.gauss(0, p["ripple"])
        vamp = max(0.0, min(self.cfg["vref"] - 0.02, vamp_ideal))  # 運放輸出被電源軌限制
        self.vf += (vamp - self.vf) * (1 - math.exp(-dt / 0.1))      # RC = 10k × 10µ = 0.1 s
        chans = [self.vf, va, vamp, vb]
        raw, volt = [], []
        for i, v in enumerate(chans):
            if self.cfg["mask"] & (1 << i):
                r, vv = self._adc(v)
                raw.append(r)
                volt.append(round(vv, 4))
            else:
                raw.append(None)
                volt.append(None)
        now_ms = self._ms()
        self._alarm(volt[0], now_ms)
        self._outputs(now_ms)
        rs, c, cs = calc_conc(volt[1], self.cfg) if self.cfg["mask"] & 2 else (None, None, 4)
        self.seq += 1
        return {"t": "d", "seq": self.seq, "ms": now_ms, "raw": raw, "v": volt,
                "lvl": self.level, "out": list(self.out), "mode": self.manual,
                "base": self.cfg["base"], "hw": None, "rs": rs, "c": c, "cs": cs}

    def _alarm(self, vf, now):
        c = self.cfg
        dv = vf - c["base"]
        a1, a2, br = dv >= c["th1"], dv >= c["th2"], dv < c["thr"]
        self.t_above1 = (self.t_above1 if self.t_above1 is not None else now) if a1 else None
        self.t_above2 = (self.t_above2 if self.t_above2 is not None else now) if a2 else None
        self.t_below = (self.t_below if self.t_below is not None else now) if br else None
        hold2 = a2 and now - self.t_above2 >= c["hold"]
        hold1 = a1 and now - self.t_above1 >= c["hold"]
        rel = br and now - self.t_below >= c["rel"]
        if hold2:
            self.level = 2
        elif self.level == 0 and hold1:
            self.level = 1
        elif self.level > 0 and rel:
            self.level = 0

    def _outputs(self, now):
        if self.manual and now - self.manual_last > 120000:
            self.manual = 0
        if self.manual:
            o = list(self.manual_out)
            if self.level == 2:
                o[1] = o[2] = o[3] = 1
        else:
            o = [int(self.level == 1), int(self.level == 2), int(self.level == 2), int(self.level == 2)]
        o[1] = o[3]  # 紅燈與風扇共用 D5 繼電器
        self.out = o

    def _ack(self, cmd, cid, ok, msg):
        return {"t": "ack", "cmd": cmd, "id": cid, "ok": int(ok), "msg": msg}

    def command(self, cmd, timeout=2.0):
        name = cmd.get("cmd")
        cid = cmd.get("id", -1)
        extra = []
        with self.lock:
            if name == "ping":
                ack = self._ack(name, cid, True, "pong")
            elif name == "get":
                extra.append(self._cfg_msg())
                ack = self._ack(name, cid, True, "ok")
            elif name == "set":
                if self.pend is None:
                    self.pend = dict(self.cfg)
                for k in CFG_KEYS:
                    if k in cmd:
                        self.pend[k] = cmd[k]
                ack = self._ack(name, cid, True, "staged")
            elif name == "apply":
                if self.pend is None:
                    ack = self._ack(name, cid, True, "nothing staged")
                else:
                    p, self.pend = self.pend, None
                    if valid_device_cfg(p):
                        self.cfg = p
                        ack = self._ack(name, cid, True, "applied (not saved)")
                    else:
                        ack = self._ack(name, cid, False, "invalid: need th2>th1>thr>=0, 20<=int<=5000, A0 on")
                extra.append(self._cfg_msg())
            elif name == "save":
                ack = self._ack(name, cid, True, "saved to EEPROM (sim)")
            elif name == "defaults":
                fw = self.cfg["fw"]
                self.cfg = dict(DEFAULT_DEVICE_CFG, fw=fw, mask=0x0F, lcd=0)
                ack = self._ack(name, cid, True, "defaults loaded (not saved)")
                extra.append(self._cfg_msg())
            elif name == "cal":
                self.cfg["base"] = round(self.vf, 4)
                ack = self._ack(name, cid, True, "baseline updated and saved")
                extra.append(self._cfg_msg())
            elif name == "cal0":
                rs = calc_rs(self.va, self.cfg)
                if not self.cfg["mask"] & 2:
                    ack = self._ack(name, cid, False, "A1 not enabled")
                elif not rs:
                    ack = self._ack(name, cid, False, "A1 out of range")
                else:
                    self.cfg["r0"] = round(rs / self.cfg["air"], 5)
                    ack = self._ack(name, cid, True, "R0 updated and saved")
                    extra.append(self._cfg_msg())
            elif name == "mode":
                self.manual = 1 if cmd.get("v") else 0
                self.manual_out = [0, 0, 0, 0]
                self.manual_last = self._ms()
                ack = self._ack(name, cid, True, "manual" if self.manual else "auto")
            elif name == "out":
                d, v = cmd.get("dev"), cmd.get("v")
                if not self.manual:
                    ack = self._ack(name, cid, False, "not in manual mode")
                elif d not in (0, 1, 2, 3):
                    ack = self._ack(name, cid, False, "bad dev/v")
                else:
                    self.manual_out[d] = 1 if v else 0
                    if d in (1, 3):  # 共用繼電器，一起切換
                        self.manual_out[1] = self.manual_out[3] = 1 if v else 0
                    self.manual_last = self._ms()
                    msg = "level 2 active: output stays ON" if self.level == 2 and not v and d >= 1 else "ok"
                    ack = self._ack(name, cid, True, msg)
            else:
                ack = self._ack(name or "?", cid, False, "unknown cmd")
        self.on_message(ack)
        for m in extra:
            self.on_message(m)
        return ack

    def set_phys(self, d):
        with self.lock:
            for k in self.phys:
                if k in d:
                    self.phys[k] = float(d[k])

    def close(self):
        self.running = False


def valid_device_cfg(c):
    try:
        return (1.0 < float(c["vref"]) < 5.6 and float(c["th2"]) > float(c["th1"]) > float(c["thr"]) >= 0
                and 20 <= int(c["int"]) <= 5000 and int(c["mask"]) & 1
                and float(c["rl"]) > 0 and 1.0 < float(c["vc"]) < 6.0 and float(c["r0"]) >= 0
                and float(c["air"]) > 0 and float(c["ca"]) > 0 and float(c["cb"]) < 0
                and 0.0005 < float(c["cmin"]) < CONC_MAX)
    except (KeyError, TypeError, ValueError):
        return False


# ============================================================
#  記錄器（CSV）
# ============================================================
CSV_HEADER = ["時間戳記", "經過時間(s)", "MQ-3原始電壓Va(V)", "參考電壓Vb(V)", "差動電壓Va-Vb(V)",
              "放大後電壓(V)", "濾波後電壓(V)", "背景電壓(V)", "警報等級", "黃燈", "紅燈", "蜂鳴器",
              "風扇控制", "模式", "資料來源", "事件標記", "Rs(kΩ)", "酒精濃度估計(mg/L)", "濃度狀態"]
COL_KEYS = ["ts", "t", "va", "vb", "vd", "vamp", "vf", "base", "lvl", "y", "r", "bz", "fan", "mode", "src", "event",
            "rs", "conc", "cstate"]


def fmt(v, n=4):
    return "" if v is None else f"{v:.{n}f}"


class Recorder:
    def __init__(self):
        self.lock = threading.Lock()
        self.active = False
        self.file = None
        self.writer = None
        self.filename = None
        self.t_start = None
        self.rows = []          # 目前這次記錄（供分析頁使用）
        self.pending_events = []

    def start(self):
        with self.lock:
            if self.active:
                return self.filename
            name = datetime.now().strftime("record_%Y%m%d_%H%M%S.csv")
            self.file = open(os.path.join(DATA_DIR, name), "w", newline="", encoding="utf-8-sig")
            self.writer = csv.writer(self.file)
            self.writer.writerow(CSV_HEADER)
            self.filename = name
            self.t_start = None
            self.rows = []
            self.pending_events = []
            self.active = True
            return name

    def stop(self):
        with self.lock:
            self.active = False
            if self.file:
                self.file.close()
                self.file = None

    def clear(self):
        self.stop()
        with self.lock:
            self.rows = []
            self.filename = None

    def mark(self, text):
        with self.lock:
            if not self.active:
                return False
            self.pending_events.append(text)
            return True

    def add(self, s):
        with self.lock:
            if not self.active:
                return
            if self.t_start is None:
                self.t_start = s["ts"]
            t = s["ts"] - self.t_start
            ev = " / ".join(self.pending_events)
            self.pending_events = []
            c = s["ch"]
            row = {"ts": s["ts"], "t": round(t, 3), "va": c["va"], "vb": c["vb"], "vd": c["vd"],
                   "vamp": c["vamp"], "vf": c["vf"], "base": s["base"], "lvl": s["lvl"],
                   "y": s["out"][0], "r": s["out"][1], "bz": s["out"][2], "fan": s["out"][3],
                   "mode": "手動測試" if s["mode"] else "自動", "src": "模擬" if s["src"] == "sim" else "實測",
                   "event": ev, "rs": s.get("rs"), "conc": s.get("conc"),
                   "cstate": CSTATE_TEXT.get(s.get("cstate"), "")}
            self.rows.append(row)
            stamp = datetime.fromtimestamp(s["ts"]).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
            cs = s.get("cstate")
            conc_txt = fmt(s.get("conc")) if cs in ("ok", "below", "above") else ""
            self.writer.writerow([stamp, f"{t:.3f}", fmt(c["va"]), fmt(c["vb"]), fmt(c["vd"]),
                                  fmt(c["vamp"]), fmt(c["vf"]), fmt(s["base"]), s["lvl"],
                                  *s["out"], row["mode"], row["src"], ev, fmt(s.get("rs")), conc_txt,
                                  row["cstate"]])
            if len(self.rows) % 20 == 0:
                self.file.flush()

    def status(self):
        with self.lock:
            return {"active": self.active, "file": self.filename, "rows": len(self.rows),
                    "elapsed": self.rows[-1]["t"] if self.rows else 0}


recorder = Recorder()


def rows_to_columns(rows, events_from_rows=True):
    cols = {k: [] for k in ["t", "va", "vb", "vd", "vamp", "vf", "base", "lvl", "fan", "rs", "conc"]}
    events = []
    for r in rows:
        for k in cols:
            cols[k].append(r.get(k))
        if events_from_rows and r.get("event"):
            events.append({"t": r["t"], "text": r["event"]})
    src = rows[0].get("src") if rows else None
    return {"cols": cols, "events": events, "n": len(rows), "src": src}


def parse_csv_file(path):
    with open(path, encoding="utf-8-sig", newline="") as f:
        return parse_csv_stream(f)


def parse_csv_stream(f):
    rows = []
    reader = csv.reader(f)
    header = next(reader, None)
    if not header:
        return rows
    for line in reader:
        if len(line) < len(COL_KEYS):
            line = line + [""] * (len(COL_KEYS) - len(line))
        r = {}
        for k, v in zip(COL_KEYS, line):
            if k in ("ts", "mode", "src", "event", "cstate"):
                r[k] = v
            elif k in ("lvl", "y", "r", "bz", "fan"):
                r[k] = int(v) if v.strip() else None
            else:
                r[k] = float(v) if v.strip() else None
        rows.append(r)
    return rows


# ============================================================
#  中樞：管理連線、處理資料、狀態監控
# ============================================================
class Hub:
    def __init__(self):
        self.lock = threading.Lock()
        self.device = None
        self.state = "disconnected"   # disconnected / connecting / connected / timeout / error
        self.message = "尚未連線"
        self.last_rx = None
        self.device_cfg = dict(DEFAULT_DEVICE_CFG)
        self.buffer = deque(maxlen=36000)   # 100 ms 一筆約 1 小時
        self.log = deque(maxlen=50)
        threading.Thread(target=self._watchdog, daemon=True).start()

    # ---------- 連線 ----------
    def connect_serial(self, port, baud):
        self.disconnect()
        self._set_state("connecting", f"正在連線 {port} …")
        try:
            dev = SerialDevice(port, baud, self._on_message, self._on_error)
        except Exception as e:
            self._set_state("error", f"無法開啟 {port}：{e}")
            raise
        with self.lock:
            self.device = dev
            self.buffer.clear()
        if not dev.got_hello.is_set():
            self._log("未收到 Arduino 開機訊息，若持續沒有資料，請確認韌體已燒錄且鮑率正確")
        try:
            dev.command({"cmd": "get"})
        except Exception as e:
            self._log(f"讀取設定失敗：{e}")
        self._set_state("connected" if self.last_rx else "connecting",
                        f"已開啟 {port}" + ("" if self.last_rx else "，等待資料…"))

    def start_sim(self):
        self.disconnect()
        self.buffer.clear()
        dev = SimDevice(self._on_message)   # 建構時會回呼 _on_message，不能在持有 lock 時建立
        with self.lock:
            self.device = dev
        self._set_state("connected", "模擬模式運作中（非實際量測資料）")

    def disconnect(self):
        with self.lock:
            dev, self.device = self.device, None
        if dev:
            dev.close()
            if recorder.active:
                recorder.stop()
                self._log("連線中斷，已自動停止記錄")
        self.last_rx = None
        self._set_state("disconnected", "已斷線")

    def _on_error(self, text):
        with self.lock:
            dev, self.device = self.device, None
        if dev:
            dev.close()
        if recorder.active:
            recorder.stop()
        self.last_rx = None
        self._set_state("error", text)
        self._log(text)

    # ---------- 資料 ----------
    def _on_message(self, msg):
        t = msg.get("t")
        if t == "d":
            self.last_rx = time.time()
            if self.state != "connected":
                self._set_state("connected", "資料接收中" if self.source != "sim" else "模擬模式運作中（非實際量測資料）")
            s = self._enrich(msg)
            self.buffer.append(s)
            recorder.add(s)
            bus.publish({"type": "sample", **s})
        elif t == "cfg":
            with self.lock:
                for k in DEFAULT_DEVICE_CFG:
                    if k in msg:
                        self.device_cfg[k] = msg[k]
            bus.publish({"type": "cfg", "cfg": self.device_cfg})
        elif t == "ack":
            self._log(f"Arduino 回覆 {msg.get('cmd')}：{'成功' if msg.get('ok') else '失敗'} — {msg.get('msg')}")
        elif t == "hello":
            self._log(f"裝置開機，韌體版本 {msg.get('fw')}")

    def _enrich(self, m):
        v = m.get("v") or [None] * 4
        raw = m.get("raw") or [None] * 4
        vf, va, vamp, vb = (v + [None] * 4)[:4]
        vd = round(va - vb, 4) if va is not None and vb is not None else None
        base = m.get("base", 0.0)
        cfg = self.device_cfg
        vref = float(cfg.get("vref") or 5.0)
        margin = settings["sat_margin"]
        gain = settings["gain"]
        warn = []

        def near_top(val, r):
            return (val is not None and val >= vref - margin) or (r is not None and r >= 1020)

        sat = "ok"
        if near_top(vf, raw[0]):
            sat = "sat"
            warn.append("濾波後電壓已接近 ADC 上限（飽和），實際氣體反應可能更高，不能視為濃度停止上升")
        if vamp is not None and near_top(vamp, raw[2]):
            sat = "sat"
            warn.append("放大器輸出已接近電源軌（飽和），請降低增益或重新調整電橋")
        if vd is not None and vd < -0.005 and (vamp is None or vamp < 0.05):
            sat = "sat"
            warn.append("差動電壓為負，單電源放大器輸出卡在 0 V，請調整電橋讓 Vb 略低於 Va")
        if vd is not None and vamp is not None and sat == "ok" and vd > 0.02:
            expect = gain * vd
            if abs(vamp - expect) > max(0.10, 0.25 * expect):
                warn.append(f"放大後電壓與理論值不符：實測約 {vamp / vd:.2f} 倍，理論 {gain:g} 倍")
        if vamp is None and (va is None or vb is None):
            if sat == "ok":
                sat = "unknown"
            warn.append("未接入 A1/A2/A3，只能判斷 A0 是否到達 ADC 上限，無法判斷放大器是否飽和")

        # 濃度由 Arduino 計算（LCD 與網頁同一個值）；舊版韌體沒有這些欄位
        if "cs" in m:
            rs, conc = m.get("rs"), m.get("c")
            cs = m.get("cs")
            cstate = CS_NAMES[cs] if isinstance(cs, int) and 0 <= cs < len(CS_NAMES) else "no_va"
        else:
            rs, conc, cstate = None, None, "no_fw"
        if cstate == "sat":
            warn.append("A1（MQ-3 原始電壓）已接近上限，濃度超出可計算範圍")

        return {
            "rs": rs, "conc": conc, "cstate": cstate,
            "ts": time.time(), "seq": m.get("seq"), "ms": m.get("ms"),
            "src": self.source,
            "ch": {"va": va, "vb": vb, "vd": vd, "vamp": vamp, "vf": vf},
            "raw": raw, "lvl": m.get("lvl", 0), "out": m.get("out") or [0, 0, 0, 0],
            "mode": m.get("mode", 0), "base": base,
            "dv": round(vf - base, 4) if vf is not None else None,
            "hw": m.get("hw"), "sat": sat, "warn": warn,
        }

    @property
    def source(self):
        d = self.device
        return d.source if d else None

    # ---------- 指令 ----------
    def command(self, cmd, timeout=2.0):
        dev = self.device
        if not dev:
            raise RuntimeError("尚未連線 Arduino 或模擬模式")
        return dev.command(cmd, timeout)

    def apply_config(self, new):
        """把設定拆成小指令（UNO 接收緩衝 64 bytes），最後 apply。"""
        merged = dict(self.device_cfg)
        for k in CFG_KEYS:
            if k in new:
                merged[k] = new[k]
        for k in ("hold", "rel", "int", "mask", "rlow", "lm393"):
            merged[k] = int(merged[k])
        for k in ("vref", "base", "th1", "th2", "thr", "rl", "vc", "air", "ca", "cb", "cmin"):
            merged[k] = round(float(merged[k]), 4)
        merged["r0"] = round(float(merged["r0"]), 5)
        if not valid_device_cfg(merged):
            raise ValueError("設定不合理：需 二級閾值 > 一級閾值 > 解除閾值 ≥ 0，採樣間隔 20～5000 ms，A0 必須啟用；"
                             "RL > 0、1 < Vc < 6、R0 ≥ 0、Rs/R0 > 0、A > 0、B < 0、0.0005 < 量程下限 < 10")
        keys = [k for k in CFG_KEYS if k in new]
        for i in range(0, len(keys), 2):
            chunk = {"cmd": "set"}
            for k in keys[i:i + 2]:
                chunk[k] = merged[k]
            self.command(chunk)
        return self.command({"cmd": "apply"})

    # ---------- 狀態 ----------
    def _set_state(self, state, message):
        self.state = state
        self.message = message
        bus.publish({"type": "status", **self.status()})

    def _log(self, text):
        entry = {"ts": time.time(), "text": text}
        self.log.append(entry)
        bus.publish({"type": "log", **entry})

    def status(self):
        dev = self.device
        return {
            "state": self.state, "message": self.message,
            "source": dev.source if dev else None,
            "port": getattr(dev, "port", None) if dev else None,
            "last_rx": self.last_rx,
            "parse_errors": getattr(dev, "parse_errors", 0) if dev else 0,
            "cfg": self.device_cfg, "settings": settings.data,
            "record": recorder.status(),
        }

    def _watchdog(self):
        while True:
            time.sleep(0.5)
            if not self.device or not self.last_rx:
                continue
            interval = float(self.device_cfg.get("int") or 100) / 1000
            limit = max(1.5, interval * 5)
            age = time.time() - self.last_rx
            if age > limit and self.state == "connected":
                self._set_state("timeout", f"通訊逾時：已 {age:.1f} 秒沒有收到資料，畫面數值已失效")


hub = Hub()

# ============================================================
#  Flask 路由
# ============================================================
app = Flask(__name__, static_folder=STATIC_DIR, static_url_path="/static")


def ok(**kw):
    return jsonify({"ok": True, **kw})


def fail(msg, code=400):
    return jsonify({"ok": False, "error": str(msg)}), code


@app.route("/")
def index():
    return send_from_directory(STATIC_DIR, "index.html")


@app.route("/api/stream")
def stream():
    q = bus.subscribe()

    def gen():
        try:
            yield f"data: {json.dumps({'type': 'status', **hub.status()}, ensure_ascii=False)}\n\n"
            while True:
                try:
                    data = q.get(timeout=1.0)
                    yield f"data: {data}\n\n"
                except queue.Empty:
                    yield ": keepalive\n\n"
        finally:
            bus.unsubscribe(q)

    return Response(gen(), mimetype="text/event-stream",
                    headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.route("/api/status")
def api_status():
    return ok(**hub.status(), log=list(hub.log))


@app.route("/api/buffer")
def api_buffer():
    sec = float(request.args.get("sec", 300))
    cutoff = time.time() - sec
    return ok(samples=[s for s in list(hub.buffer) if s["ts"] >= cutoff])


@app.route("/api/ports")
def api_ports():
    if serial is None:
        return ok(ports=[], note="未安裝 pyserial")
    ports = []
    for p in serial.tools.list_ports.comports():
        vid = p.vid or 0
        likely = vid in (0x2341, 0x2A03, 0x1A86, 0x0403, 0x10C4)  # Arduino / CH340 / FTDI / CP210x
        ports.append({"device": p.device, "desc": p.description, "likely": likely})
    ports.sort(key=lambda x: (not x["likely"], x["device"]))
    return ok(ports=ports)


@app.route("/api/connect", methods=["POST"])
def api_connect():
    d = request.get_json(force=True)
    try:
        hub.connect_serial(d["port"], int(d.get("baud", 115200)))
    except Exception as e:
        return fail(e)
    return ok(**hub.status())


@app.route("/api/sim/start", methods=["POST"])
def api_sim_start():
    hub.start_sim()
    return ok(**hub.status())


@app.route("/api/sim/phys", methods=["GET", "POST"])
def api_sim_phys():
    dev = hub.device
    if not isinstance(dev, SimDevice):
        return fail("目前不是模擬模式")
    if request.method == "POST":
        dev.set_phys(request.get_json(force=True))
    return ok(phys=dev.phys)


@app.route("/api/disconnect", methods=["POST"])
def api_disconnect():
    hub.disconnect()
    return ok(**hub.status())


@app.route("/api/cmd", methods=["POST"])
def api_cmd():
    d = request.get_json(force=True)
    if d.get("cmd") not in ("ping", "get", "save", "defaults", "cal", "cal0", "mode", "out"):
        return fail("不支援的指令")
    try:
        timeout = 8.0 if d["cmd"] in ("cal", "cal0") else 2.0
        ack = hub.command(d, timeout)
    except Exception as e:
        return fail(e)
    return ok(ack=ack, cfg=hub.device_cfg)


@app.route("/api/config", methods=["POST"])
def api_config():
    try:
        ack = hub.apply_config(request.get_json(force=True))
    except Exception as e:
        return fail(e)
    if not ack.get("ok"):
        return fail(f"Arduino 拒絕設定：{ack.get('msg')}")
    return ok(ack=ack, cfg=hub.device_cfg)


@app.route("/api/settings", methods=["POST"])
def api_settings():
    try:
        settings.update(request.get_json(force=True))
    except Exception as e:
        return fail(e)
    bus.publish({"type": "status", **hub.status()})
    return ok(settings=settings.data)


# ---------- 記錄 ----------
@app.route("/api/record/<action>", methods=["POST"])
def api_record(action):
    if action == "start":
        if not hub.device:
            return fail("尚未連線，無法開始記錄")
        recorder.start()
    elif action == "stop":
        recorder.stop()
    elif action == "clear":
        recorder.clear()
    elif action == "mark":
        text = (request.get_json(force=True).get("text") or "").strip()
        text = re.sub(r"[\r\n,]", " ", text)[:60] or "事件"
        if not recorder.mark(text):
            return fail("尚未開始記錄")
    else:
        return fail("未知動作", 404)
    st = recorder.status()
    bus.publish({"type": "record", **st})
    return ok(record=st)


@app.route("/api/record/current")
def api_record_current():
    with recorder.lock:
        rows = list(recorder.rows)
    return ok(name=recorder.filename, **rows_to_columns(rows))


@app.route("/api/export.csv")
def api_export():
    name = recorder.filename
    if not name:
        return fail("目前沒有記錄可匯出", 404)
    if recorder.file:
        recorder.file.flush()
    return send_file(os.path.join(DATA_DIR, name), as_attachment=True, download_name=name, mimetype="text/csv")


# ---------- 歷史 ----------
SAFE_NAME = re.compile(r"^[\w\-.]+\.csv$")


def safe_path(name):
    if not SAFE_NAME.match(name):
        raise ValueError("檔名不合法")
    p = os.path.join(DATA_DIR, name)
    if not os.path.isfile(p):
        raise FileNotFoundError("找不到檔案")
    return p


@app.route("/api/history")
def api_history():
    files = []
    for n in sorted(os.listdir(DATA_DIR), reverse=True):
        if SAFE_NAME.match(n):
            p = os.path.join(DATA_DIR, n)
            files.append({"name": n, "size": os.path.getsize(p),
                          "mtime": os.path.getmtime(p), "recording": n == recorder.filename and recorder.active})
    return ok(files=files)


@app.route("/api/history/<name>", methods=["GET", "DELETE"])
def api_history_file(name):
    try:
        p = safe_path(name)
    except Exception as e:
        return fail(e, 404)
    if request.method == "DELETE":
        if name == recorder.filename and recorder.active:
            return fail("這個檔案正在記錄中，請先停止記錄")
        os.remove(p)
        if name == recorder.filename:
            recorder.clear()
        return ok()
    if request.args.get("download"):
        return send_file(p, as_attachment=True, download_name=name, mimetype="text/csv")
    if name == recorder.filename and recorder.file:
        recorder.file.flush()
    return ok(name=name, **rows_to_columns(parse_csv_file(p)))


@app.route("/api/upload", methods=["POST"])
def api_upload():
    """分析頁可直接上傳之前匯出的 CSV（不存檔，只解析）。"""
    f = request.files.get("file")
    if not f:
        return fail("沒有檔案")
    try:
        rows = parse_csv_stream(io.StringIO(f.read().decode("utf-8-sig", "replace"), newline=""))
    except Exception as e:
        return fail(f"CSV 格式不符：{e}")
    return ok(name=f.filename, **rows_to_columns(rows))


if __name__ == "__main__":
    print("=" * 56)
    print(" 潔淨室 IPA 洩漏監控系統")
    print(" 請在瀏覽器開啟  http://127.0.0.1:5000")
    print(" 關閉此視窗即停止伺服器（Arduino 的自動警報不受影響）")
    print("=" * 56)
    app.run(host="127.0.0.1", port=int(os.environ.get("PORT", 5000)), threaded=True, debug=False)
