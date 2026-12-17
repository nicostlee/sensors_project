/*
 * 潔淨室 IPA 氣體洩漏偵測與智慧排風監控系統 — Arduino UNO 韌體
 *
 * Arduino 獨立執行：感測 → 分級警報判斷 → LED / 蜂鳴器 / 繼電器控制 → 酒精濃度計算 → LCD 顯示。
 * 網頁（PC）只負責監控、參數設定與記錄；拔掉 USB 只要 UNO 仍供電，警報與 LCD 照常運作。
 *
 * 腳位
 *   A0  RC 濾波後電壓（警報判斷用，必接）
 *   A1  MQ-3 AO 原始電壓 Va（酒精濃度計算用）
 *   A2  MCP6004 第 8 腳，放大後、濾波前電壓（選接）
 *   A3  電橋參考電壓 Vb（選接）
 *   A4  LCD I2C SDA     A5  LCD I2C SCL（I2C 款 LCD1602）
 *   D2  黃色 LED（高電位點亮）  D3  未使用       D4  蜂鳴器（有源）
 *   D5  繼電器 IN（觸發極性在網頁設定；紅燈與排風扇共用，接 COM／NO，吸合時兩者同時通電）
 *   D6  LM393 比較器輸出（預留，低電位 = 觸發）
 *   D7~D12          並列款 LCD1602（只有 LCD_MODE = 2 時使用）
 *
 * 酒精濃度（MQ-3 datasheet 曲線）
 *   Rs = RL × (Vc − Va) / Va
 *   C (mg/L) = A × (Rs / R0)^B          預設 A = 0.4、B = −1.43
 *   R0 = 乾淨空氣的 Rs ÷ (乾淨空氣 Rs/R0，datasheet 約 60)
 *
 * 序列埠 115200 bps，逐行 JSON。
 *   UNO → PC  {"t":"d",...} 資料   {"t":"ack",...} 指令結果   {"t":"cfg",...} 目前設定
 *   PC → UNO  {"cmd":"ping"} {"cmd":"get"} {"cmd":"set",...} {"cmd":"apply"} {"cmd":"save"}
 *             {"cmd":"cal","n":30}   背景校正（A0），完成後自動存 EEPROM
 *             {"cmd":"cal0","n":30}  乾淨空氣校正 R0（A1），完成後自動存 EEPROM
 *             {"cmd":"mode","v":1} {"cmd":"out","dev":3,"v":1} {"cmd":"defaults"}
 *             每個指令可帶 "id":數字，回覆時原樣帶回
 *
 * 函式庫：I2C 款 LCD 需要「LiquidCrystal I2C」（Frank de Brabander），
 *         在 Arduino IDE → 工具 → 管理程式庫 搜尋安裝。並列款使用內建的 LiquidCrystal。
 */

// ======== LCD 類型：1 = I2C 背板款（4 條線），2 = 並列款（16 支腳），0 = 不接 LCD ========
#define LCD_MODE 1

#include <EEPROM.h>
#include <math.h>
#if LCD_MODE == 1
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
LiquidCrystal_I2C *lcd = NULL;
#elif LCD_MODE == 2
#include <LiquidCrystal.h>
LiquidCrystal lcdPar(7, 8, 9, 10, 11, 12);   // RS, E, D4, D5, D6, D7
LiquidCrystal *lcd = &lcdPar;
#endif

// ---------------- 腳位 ----------------
const uint8_t PIN_YELLOW = 2;
const uint8_t PIN_BUZZER = 4;
const uint8_t PIN_RELAY  = 5;   // 紅燈 + 排風扇共用
const uint8_t PIN_LM393  = 6;
const bool    YELLOW_LOW = false;   // true = D2 低電位點亮黃燈，false = 高電位點亮
const uint8_t ADC_PINS[4] = {A0, A1, A2, A3};

const char FW_VERSION[] = "1.2.3";

// ---------------- 設定（存在 EEPROM） ----------------
struct Config {
  uint16_t magic;      // 判斷 EEPROM 內容是否有效
  float    vref;       // ADC 參考電壓（V），請用三用電表量 UNO 的 5V 腳
  float    baseline;   // 背景電壓（乾淨空氣下的 A0，V）
  float    th1;        // 一級警報：A0 - 背景 ≥ th1（V）
  float    th2;        // 二級警報：A0 - 背景 ≥ th2（V）
  float    thr;        // 解除：A0 - 背景 < thr（V），需小於 th1 形成遲滯
  uint16_t holdMs;     // 超過閾值需持續多久才升級
  uint16_t releaseMs;  // 低於解除閾值需持續多久才解除
  uint16_t intervalMs; // 資料回傳間隔
  uint8_t  chMask;     // bit0~3 = A0~A3 是否已接線
  uint8_t  relayLow;   // 1 = 繼電器低電位觸發
  uint8_t  lm393En;    // 1 = 啟用 D6 LM393 輸入
  // ---- 酒精濃度 ----
  float    rl;         // MQ-3 模組負載電阻 RL（kΩ）
  float    vc;         // MQ-3 供電電壓 Vc（V）
  float    r0;         // R0（kΩ），0 = 尚未校正
  float    airRatio;   // 乾淨空氣 Rs/R0（datasheet Air 線，約 60）
  float    ca;         // 係數 A（mg/L）
  float    cb;         // 指數 B
  float    concMin;    // 量程下限（mg/L），datasheet 為 0.05；低於此值 LCD 顯示「<下限」
};

const uint16_t CFG_MAGIC = 0x1A54;   // 結構改變時要換，避免讀到舊格式
Config cfg;
Config pend;            // "set" 指令先寫到這裡，"apply" 時才檢查並套用
bool pendActive = false;

void loadDefaults() {
  cfg.magic      = CFG_MAGIC;
  cfg.vref       = 5.000;
  cfg.baseline   = 0.000;
  cfg.th1        = 0.300;
  cfg.th2        = 0.800;
  cfg.thr        = 0.150;
  cfg.holdMs     = 1000;
  cfg.releaseMs  = 5000;
  cfg.intervalMs = 100;
  cfg.chMask     = 0x03;   // 預設 A0、A1 已接；其他在網頁設定頁勾選
  cfg.relayLow   = 1;      // 常見光耦繼電器模組多為低電位觸發
  cfg.lm393En    = 0;
  cfg.rl         = 1.94;
  cfg.vc         = 5.000;
  cfg.r0         = 0.0;
  cfg.airRatio   = 60.0;
  cfg.ca         = 0.4;
  cfg.cb         = -1.43;
  cfg.concMin    = 0.05;
}

bool concMinValid(float v) { return v > 0.0005 && v < 10.0; }   // NaN 也會回傳 false

bool configValid() {
  return cfg.vref > 1.0 && cfg.vref < 5.6 &&
         cfg.th2 > cfg.th1 && cfg.th1 > cfg.thr && cfg.thr >= 0.0 &&
         cfg.intervalMs >= 20 && cfg.intervalMs <= 5000 &&
         (cfg.chMask & 0x01) &&
         cfg.rl > 0.0 && cfg.vc > 1.0 && cfg.vc < 6.0 && cfg.r0 >= 0.0 &&
         cfg.airRatio > 0.0 && cfg.ca > 0.0 && cfg.cb < 0.0 && concMinValid(cfg.concMin);
}

// ---------------- 狀態 ----------------
uint8_t  level = 0;          // 0 正常 / 1 一級 / 2 二級
uint8_t  manualMode = 0;     // 0 自動 / 1 手動測試
uint8_t  manualOut[4] = {0, 0, 0, 0};  // 手動測試時的 黃/紅/蜂鳴/風扇
uint8_t  outState[4]  = {0, 0, 0, 0};  // 實際寫到腳位的控制狀態
unsigned long manualLastCmd = 0;
const unsigned long MANUAL_TIMEOUT_MS = 120000UL;  // 手動模式 2 分鐘沒有指令自動回到自動模式

unsigned long aboveTh1Since = 0, aboveTh2Since = 0, belowRelSince = 0;
bool aboveTh1 = false, aboveTh2 = false, belowRel = false;

unsigned long lastSend = 0, lastLcd = 0;
uint32_t seq = 0;

int   raw[4]  = {-1, -1, -1, -1};
float volt[4] = {0, 0, 0, 0};

// 濃度狀態：0 正常 / 1 低於 0.05 / 2 高於 10 / 3 未校正 R0 / 4 未接 A1 / 5 A1 飽和
enum { CS_OK = 0, CS_BELOW, CS_ABOVE, CS_NO_R0, CS_NO_VA, CS_SAT };
float   rsK = -1;     // Rs（kΩ），-1 = 無
float   conc = -1;    // mg/L，-1 = 無
uint8_t concState = CS_NO_VA;
const float CONC_MAX = 10.0;   // datasheet 量程上限（mg/L）

// ---------------- ADC ----------------
int readAdc(uint8_t pin) {
  analogRead(pin);                 // 切換多工器後的第一次讀值丟掉，降低高阻抗訊號源的誤差
  delayMicroseconds(50);
  long sum = 0;
  for (uint8_t i = 0; i < 8; i++) sum += analogRead(pin);
  return (int)(sum / 8);
}

void sampleAll() {
  for (uint8_t ch = 0; ch < 4; ch++) {
    if (cfg.chMask & (1 << ch)) {
      raw[ch]  = readAdc(ADC_PINS[ch]);
      volt[ch] = raw[ch] * cfg.vref / 1023.0;
    } else {
      raw[ch] = -1;
    }
  }
}

// ---------------- 酒精濃度 ----------------
float calcRs(float va) {
  if (va <= 0.005) return -1;
  if (va >= cfg.vc) return 0;
  return cfg.rl * (cfg.vc - va) / va;
}

void updateConc() {
  rsK = -1; conc = -1;
  if (!(cfg.chMask & 0x02)) { concState = CS_NO_VA; return; }
  float va = volt[1];
  rsK = calcRs(va);
  if (rsK < 0) { concState = CS_NO_VA; return; }
  if (va >= min(cfg.vref, cfg.vc) - 0.03 || rsK <= 0) { concState = CS_SAT; return; }
  if (cfg.r0 <= 0) { concState = CS_NO_R0; return; }
  conc = cfg.ca * pow(rsK / cfg.r0, cfg.cb);
  // 低於下限時仍回傳計算值（網頁標示「僅供參考」），LCD 則顯示「<下限」
  concState = conc < cfg.concMin ? CS_BELOW : conc > CONC_MAX ? CS_ABOVE : CS_OK;
}

// ---------------- 警報狀態機 ----------------
// 只用 A0（濾波後）判斷。升級需持續 holdMs，解除需持續 releaseMs 且低於解除閾值（遲滯）。
void updateAlarm(unsigned long now) {
  float dv = volt[0] - cfg.baseline;

  bool a1 = dv >= cfg.th1, a2 = dv >= cfg.th2, br = dv < cfg.thr;
  if (a1 && !aboveTh1) aboveTh1Since = now;
  if (a2 && !aboveTh2) aboveTh2Since = now;
  if (br && !belowRel) belowRelSince = now;
  aboveTh1 = a1; aboveTh2 = a2; belowRel = br;

  bool hold2 = aboveTh2 && (now - aboveTh2Since >= cfg.holdMs);
  bool hold1 = aboveTh1 && (now - aboveTh1Since >= cfg.holdMs);
  bool rel   = belowRel && (now - belowRelSince >= cfg.releaseMs);

  // LM393 硬體比較器觸發時直接視為二級
  bool hw = cfg.lm393En && digitalRead(PIN_LM393) == LOW;

  if (hw || hold2) level = 2;
  else if (level == 0 && hold1) level = 1;
  else if (level > 0 && rel) level = 0;
}

void writeOutputs() {
  uint8_t o[4];
  if (manualMode) {
    for (uint8_t i = 0; i < 4; i++) o[i] = manualOut[i];
    // 安全規則：二級警報時，手動操作不能關掉紅燈、蜂鳴器與排風
    if (level == 2) { o[1] = 1; o[2] = 1; o[3] = 1; }
  } else {
    o[0] = (level == 1);
    o[1] = (level == 2);
    o[2] = (level == 2);
    o[3] = (level == 2);
  }
  o[1] = o[3];   // 紅燈與風扇接在同一個繼電器，狀態一定相同
  for (uint8_t i = 0; i < 4; i++) outState[i] = o[i];
  digitalWrite(PIN_YELLOW, (o[0] ^ YELLOW_LOW) ? HIGH : LOW);
  digitalWrite(PIN_BUZZER, o[2] ? HIGH : LOW);
  digitalWrite(PIN_RELAY,  (o[3] ^ cfg.relayLow) ? HIGH : LOW);
}

// ---------------- LCD1602 ----------------
// 第 1 行：Alc:0.123 mg/L    第 2 行：A0:0.308V NORMAL
bool lcdOk = false;
uint8_t lcdAddr = 0;

void lcdInit() {
#if LCD_MODE == 1
  Wire.begin();
  const uint8_t addrs[2] = {0x27, 0x3F};   // 常見 PCF8574 / PCF8574A 背板位址
  for (uint8_t i = 0; i < 2 && !lcdOk; i++) {
    Wire.beginTransmission(addrs[i]);
    if (Wire.endTransmission() == 0) { lcdAddr = addrs[i]; lcdOk = true; }
  }
  if (!lcdOk) return;
  lcd = new LiquidCrystal_I2C(lcdAddr, 16, 2);
  lcd->init();
  lcd->backlight();
#elif LCD_MODE == 2
  lcd->begin(16, 2);
  lcdOk = true;
#endif
#if LCD_MODE != 0
  lcd->clear();
  lcd->setCursor(0, 0); lcd->print(F("Alcohol Monitor"));
  lcd->setCursor(0, 1); lcd->print(F("FW ")); lcd->print(FW_VERSION);
#endif
}

void lcdLine(uint8_t row, char *s) {
#if LCD_MODE != 0
  uint8_t n = strlen(s);
  while (n < 16) s[n++] = ' ';   // 補空白蓋掉舊字
  s[16] = 0;
  lcd->setCursor(0, row);
  lcd->print(s);
#endif
}

void lcdUpdate() {
  if (!lcdOk) return;
  char l1[18], l2[18], num[10];
  switch (concState) {
    case CS_OK:
      dtostrf(conc, 1, conc < 1 ? 3 : 2, num);
      snprintf(l1, sizeof(l1), "Alc:%s mg/L", num); break;
    case CS_BELOW:
      dtostrf(cfg.concMin, 1, cfg.concMin < 0.01 ? 3 : 2, num);
      snprintf(l1, sizeof(l1), "Alc:<%s mg/L", num); break;
    case CS_ABOVE: strcpy(l1, "Alc:>10 mg/L"); break;
    case CS_NO_R0: strcpy(l1, "Alc: need R0 cal"); break;
    case CS_SAT:   strcpy(l1, "Alc: A1 saturate"); break;
    default:       strcpy(l1, "Alc: A1 off"); break;
  }
  dtostrf(volt[0], 1, 3, num);
  const char *st = level == 2 ? "ALARM2" : level == 1 ? "WARN 1" : manualMode ? "MANUAL" : "NORMAL";
  snprintf(l2, sizeof(l2), "A0:%sV %s", num, st);
  lcdLine(0, l1);
  lcdLine(1, l2);
}

void lcdMessage(const __FlashStringHelper *a, const __FlashStringHelper *b) {
#if LCD_MODE != 0
  if (!lcdOk) return;
  lcd->clear();
  lcd->setCursor(0, 0); lcd->print(a);
  lcd->setCursor(0, 1); lcd->print(b);
  lastLcd = millis();   // 讓訊息停留一下再被刷新
#endif
}

// ---------------- 輸出 JSON ----------------
void printF(float v) { Serial.print(v, 4); }
void printF5(float v) { Serial.print(v, 5); }

void sendData(unsigned long now) {
  Serial.print(F("{\"t\":\"d\",\"seq\":")); Serial.print(seq++);
  Serial.print(F(",\"ms\":")); Serial.print(now);
  Serial.print(F(",\"raw\":["));
  for (uint8_t i = 0; i < 4; i++) {
    if (i) Serial.print(',');
    if (raw[i] < 0) Serial.print(F("null")); else Serial.print(raw[i]);
  }
  Serial.print(F("],\"v\":["));
  for (uint8_t i = 0; i < 4; i++) {
    if (i) Serial.print(',');
    if (raw[i] < 0) Serial.print(F("null")); else printF(volt[i]);
  }
  Serial.print(F("],\"lvl\":")); Serial.print(level);
  Serial.print(F(",\"out\":["));
  for (uint8_t i = 0; i < 4; i++) { if (i) Serial.print(','); Serial.print(outState[i]); }
  Serial.print(F("],\"mode\":")); Serial.print(manualMode);
  Serial.print(F(",\"base\":")); printF(cfg.baseline);
  Serial.print(F(",\"hw\":"));
  if (cfg.lm393En) Serial.print(digitalRead(PIN_LM393) == LOW ? 1 : 0); else Serial.print(F("null"));
  Serial.print(F(",\"rs\":")); if (rsK < 0) Serial.print(F("null")); else printF(rsK);
  Serial.print(F(",\"c\":")); if (conc < 0) Serial.print(F("null")); else printF(conc);
  Serial.print(F(",\"cs\":")); Serial.print(concState);
  Serial.println('}');
}

void sendConfig() {
  Serial.print(F("{\"t\":\"cfg\",\"fw\":\"")); Serial.print(FW_VERSION);
  Serial.print(F("\",\"vref\":")); printF(cfg.vref);
  Serial.print(F(",\"base\":")); printF(cfg.baseline);
  Serial.print(F(",\"th1\":")); printF(cfg.th1);
  Serial.print(F(",\"th2\":")); printF(cfg.th2);
  Serial.print(F(",\"thr\":")); printF(cfg.thr);
  Serial.print(F(",\"hold\":")); Serial.print(cfg.holdMs);
  Serial.print(F(",\"rel\":")); Serial.print(cfg.releaseMs);
  Serial.print(F(",\"int\":")); Serial.print(cfg.intervalMs);
  Serial.print(F(",\"mask\":")); Serial.print(cfg.chMask);
  Serial.print(F(",\"rlow\":")); Serial.print(cfg.relayLow);
  Serial.print(F(",\"lm393\":")); Serial.print(cfg.lm393En);
  Serial.print(F(",\"rl\":")); printF(cfg.rl);
  Serial.print(F(",\"vc\":")); printF(cfg.vc);
  Serial.print(F(",\"r0\":")); printF5(cfg.r0);
  Serial.print(F(",\"air\":")); printF(cfg.airRatio);
  Serial.print(F(",\"ca\":")); printF(cfg.ca);
  Serial.print(F(",\"cb\":")); printF(cfg.cb);
  Serial.print(F(",\"cmin\":")); printF(cfg.concMin);
  Serial.print(F(",\"lcd\":")); Serial.print(lcdOk ? (LCD_MODE == 1 ? lcdAddr : 1) : 0);
  Serial.println('}');
}

void sendAck(const char *cmd, long id, bool ok, const __FlashStringHelper *msg) {
  Serial.print(F("{\"t\":\"ack\",\"cmd\":\"")); Serial.print(cmd);
  Serial.print(F("\",\"id\":")); Serial.print(id);
  Serial.print(F(",\"ok\":")); Serial.print(ok ? 1 : 0);
  Serial.print(F(",\"msg\":\"")); Serial.print(msg);
  Serial.println(F("\"}"));
}

// ---------------- 簡易 JSON 解析（只處理平面的 "key":值） ----------------
char line[200];
uint8_t lineLen = 0;

const char *findKey(const char *key) {
  static char pat[16];
  snprintf(pat, sizeof(pat), "\"%s\"", key);
  const char *p = strstr(line, pat);
  if (!p) return NULL;
  p += strlen(pat);
  while (*p == ' ' || *p == ':') p++;
  return p;
}

bool getNum(const char *key, float &out) {
  const char *p = findKey(key);
  if (!p || !(*p == '-' || *p == '.' || (*p >= '0' && *p <= '9'))) return false;
  out = atof(p);
  return true;
}

bool getStr(const char *key, char *out, uint8_t n) {
  const char *p = findKey(key);
  if (!p || *p != '"') return false;
  p++;
  uint8_t i = 0;
  while (*p && *p != '"' && i < n - 1) out[i++] = *p++;
  out[i] = 0;
  return true;
}

float averageVolt(uint8_t pin, int n) {
  long sum = 0;
  for (int i = 0; i < n; i++) { sum += readAdc(pin); delay(20); }
  return (sum / (float)n) * cfg.vref / 1023.0;
}

void handleLine() {
  char cmd[12];
  if (!getStr("cmd", cmd, sizeof(cmd))) {
    sendAck("?", -1, false, F("bad json"));
    return;
  }
  float f;
  long id = getNum("id", f) ? (long)f : -1;

  if (!strcmp(cmd, "ping")) {
    sendAck(cmd, id, true, F("pong"));

  } else if (!strcmp(cmd, "get")) {
    sendConfig();
    sendAck(cmd, id, true, F("ok"));

  } else if (!strcmp(cmd, "set")) {
    // UNO 的序列接收緩衝只有 64 bytes，所以 PC 端會把設定拆成多個小指令送進暫存區，
    // 最後再用 {"cmd":"apply"} 一次檢查並套用。
    if (!pendActive) { pend = cfg; pendActive = true; }
    if (getNum("vref", f)) pend.vref = f;
    if (getNum("base", f)) pend.baseline = f;
    if (getNum("th1", f))  pend.th1 = f;
    if (getNum("th2", f))  pend.th2 = f;
    if (getNum("thr", f))  pend.thr = f;
    if (getNum("hold", f)) pend.holdMs = (uint16_t)constrain(f, 0, 60000);
    if (getNum("rel", f))  pend.releaseMs = (uint16_t)constrain(f, 0, 60000);
    if (getNum("int", f))  pend.intervalMs = (uint16_t)constrain(f, 0, 60000);
    if (getNum("mask", f)) pend.chMask = ((uint8_t)f) & 0x0F;
    if (getNum("rlow", f)) pend.relayLow = f ? 1 : 0;
    if (getNum("lm393", f)) pend.lm393En = f ? 1 : 0;
    if (getNum("rl", f))   pend.rl = f;
    if (getNum("vc", f))   pend.vc = f;
    if (getNum("r0", f))   pend.r0 = f;
    if (getNum("air", f))  pend.airRatio = f;
    if (getNum("ca", f))   pend.ca = f;
    if (getNum("cb", f))   pend.cb = f;
    if (getNum("cmin", f)) pend.concMin = f;
    sendAck(cmd, id, true, F("staged"));

  } else if (!strcmp(cmd, "apply")) {
    if (!pendActive) { sendConfig(); sendAck(cmd, id, true, F("nothing staged")); return; }
    // 先送 cfg 再送 ack：PC 收到 ack 時，設定一定已經更新
    Config old = cfg;
    cfg = pend;
    pendActive = false;
    if (!configValid()) {
      cfg = old;
      sendConfig();
      sendAck(cmd, id, false, F("invalid settings"));
    } else {
      sendConfig();
      sendAck(cmd, id, true, F("applied (not saved)"));
    }

  } else if (!strcmp(cmd, "save")) {
    EEPROM.put(0, cfg);
    sendAck(cmd, id, true, F("saved to EEPROM"));

  } else if (!strcmp(cmd, "defaults")) {
    loadDefaults();
    sendConfig();
    sendAck(cmd, id, true, F("defaults loaded (not saved)"));

  } else if (!strcmp(cmd, "cal")) {
    // 背景校正：在乾淨空氣、感測器已預熱的情況下平均 A0，完成後自動存 EEPROM
    int n = getNum("n", f) ? constrain((int)f, 5, 200) : 30;
    lcdMessage(F("Calibrating"), F("baseline (A0)"));
    cfg.baseline = averageVolt(A0, n);
    EEPROM.put(0, cfg);
    sendConfig();
    sendAck(cmd, id, true, F("baseline updated and saved"));

  } else if (!strcmp(cmd, "cal0")) {
    // 乾淨空氣校正 R0：平均 A1 → Rs_air → R0 = Rs_air / airRatio，完成後自動存 EEPROM
    if (!(cfg.chMask & 0x02)) { sendAck(cmd, id, false, F("A1 not enabled")); return; }
    int n = getNum("n", f) ? constrain((int)f, 5, 200) : 30;
    lcdMessage(F("Calibrating R0"), F("clean air (A1)"));
    float va = averageVolt(A1, n);
    float rs = calcRs(va);
    if (rs <= 0) { sendAck(cmd, id, false, F("A1 out of range")); return; }
    cfg.r0 = rs / cfg.airRatio;
    EEPROM.put(0, cfg);
    sendConfig();
    sendAck(cmd, id, true, F("R0 updated and saved"));

  } else if (!strcmp(cmd, "mode")) {
    if (getNum("v", f)) {
      manualMode = f ? 1 : 0;
      for (uint8_t i = 0; i < 4; i++) manualOut[i] = 0;
      manualLastCmd = millis();
      sendAck(cmd, id, true, manualMode ? F("manual") : F("auto"));
    } else sendAck(cmd, id, false, F("missing v"));

  } else if (!strcmp(cmd, "out")) {
    float d, v;
    if (!manualMode) sendAck(cmd, id, false, F("not in manual mode"));
    else if (!getNum("dev", d) || !getNum("v", v) || d < 0 || d > 3) sendAck(cmd, id, false, F("bad dev/v"));
    else {
      manualOut[(int)d] = v ? 1 : 0;
      if (d == 1 || d == 3) manualOut[1] = manualOut[3] = v ? 1 : 0;   // 共用繼電器，一起切換
      manualLastCmd = millis();
      if (level == 2 && !v && d >= 1) sendAck(cmd, id, true, F("level 2 active: output stays ON"));
      else sendAck(cmd, id, true, F("ok"));
    }

  } else {
    sendAck(cmd, id, false, F("unknown cmd"));
  }
}

void readSerial() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') {
      if (lineLen) { line[lineLen] = 0; handleLine(); lineLen = 0; }
    } else if (lineLen < sizeof(line) - 1) {
      line[lineLen++] = c;
    } else {
      lineLen = 0;  // 過長丟棄
    }
  }
}

// ---------------- 主程式 ----------------
void setup() {
  EEPROM.get(0, cfg);
  // 已燒過 1.1.0 的板子 EEPROM 裡沒有 concMin（讀到的是空白值），只補這一項，不清掉其他設定
  if (cfg.magic == CFG_MAGIC && !concMinValid(cfg.concMin)) cfg.concMin = 0.05;
  if (cfg.magic != CFG_MAGIC || !configValid()) loadDefaults();

  // 先寫好 OFF 的電位再切成輸出，避免低電位觸發的繼電器在開機瞬間誤動作
  writeOutputs();
  pinMode(PIN_YELLOW, OUTPUT);
  pinMode(PIN_BUZZER, OUTPUT);
  pinMode(PIN_RELAY, OUTPUT);
  pinMode(PIN_LM393, INPUT_PULLUP);
  Serial.begin(115200);
  lcdInit();
  Serial.print(F("{\"t\":\"hello\",\"fw\":\"")); Serial.print(FW_VERSION);
  Serial.print(F("\",\"lcd\":")); Serial.print(lcdOk ? 1 : 0);
  Serial.println('}');
  sendConfig();
  lastLcd = millis();
}

void loop() {
  readSerial();
  unsigned long now = millis();

  if (manualMode && now - manualLastCmd > MANUAL_TIMEOUT_MS) {
    manualMode = 0;  // 手動測試逾時，自動回到自動模式
  }

  if (now - lastSend >= cfg.intervalMs) {
    lastSend = now;
    sampleAll();
    updateConc();
    updateAlarm(now);
    writeOutputs();
    sendData(now);
  }

  // LCD 每 0.5 秒刷新一次（I2C 寫一整行約需數毫秒，不要太頻繁）
  if (now - lastLcd >= 500) {
    lastLcd = now;
    lcdUpdate();
  }
}
