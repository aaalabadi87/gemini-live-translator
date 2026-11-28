/* ============================================================================
 * Gemini Live Translator — ESP32 Firmware
 * ترجمة فورية (صوت ← صوت) عبر Gemini Live API مباشرة من الجهاز
 *
 * المعدات:
 *  - ESP32 DevKit (كلاسيك أو S3)
 *  - مايك رقمي INMP441 (I2S)
 *  - مضخم صوت MAX98357A (I2S) + سماعة
 *  - زر التحدث (TALK): اضغط باستمرار وتتكلم
 *  - زر إعادة الصوت (REPLAY): يعيد تشغيل آخر جملة مترجمة
 *
 * التوصيل (ESP32 كلاسيك):
 *  INMP441:  VCC→3V3  GND→GND  L/R→GND  SCK→GPIO14  WS→GPIO15  SD→GPIO32
 *  MAX98357A: VIN→5V  GND→GND  BCLK→GPIO27  LRC→GPIO26  DIN→GPIO25
 *  الأزرار: بين GPIO4 وGND (تحدث)، بين GPIO2 وGND (إعادة) — INPUT_PULLUP
 *
 * Copyright (c) 2026 Abdalla Abbadi <a.abbadi@edcad.ae>
 * Licensed under the MIT License — see LICENSE in the repository root.
 * ==========================================================================*/

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <WebSocketsClient.h>
#include <ArduinoJson.h>
#include <driver/i2s.h>
#include <mbedtls/base64.h>
#include <FS.h>
#include <LittleFS.h>

/* ------------------------- إعدادات المستخدم ------------------------------ */
const char *WIFI_SSID = "YOUR_WIFI_NAME";
const char *WIFI_PASS = "YOUR_WIFI_PASSWORD";
const char *API_KEY = "PASTE_GEMINI_API_KEY_HERE"; // من aistudio.google.com/api-keys
const char *TARGET_LANG = "ar";                    // لغة الترجمة: ar, en, fr...

/* ------------------------------ الأطراف ---------------------------------- */
#define TALK_BTN 4    // زر التحدث (للـ GND)
#define REPLAY_BTN 2  // زر إعادة الصوت (للـ GND)
#define MIC_SCK 14    // INMP441 SCK
#define MIC_WS 15     // INMP441 WS
#define MIC_SD 32     // INMP441 SD
#define SPK_BCLK 27   // MAX98357A BCLK
#define SPK_LRC 26    // MAX98357A LRC
#define SPK_DIN 25    // MAX98357A DIN

/* ------------------------------ الثوابت ---------------------------------- */
const char *WS_HOST = "generativelanguage.googleapis.com";
const uint16_t WS_PORT = 443;
const char *MODEL_NAME = "models/gemini-3.5-live-translate-preview";
const int IN_RATE = 16000;              // مايك: PCM 16k mono int16
const int OUT_RATE = 24000;             // سماعة: PCM 24k mono int16
const size_t MIC_CHUNK = 960;           // 60ms @ 16k لكل إرسال
const size_t MAX_REPLAY_SAMPLES = 60 * OUT_RATE; // سعة إعادة حتى 60 ثانية

/* ------------------------------ الحالة ----------------------------------- */
WebSocketsClient ws;
bool wsConnected = false;
bool sessionReady = false;
bool talking = false;
bool replaying = false;

int16_t *replayBuf = nullptr; // مخزن إعادة الصوت (PSRAM إن وجد)
size_t replayCap = 0;
size_t replayLen = 0;
size_t replayPos = 0;
bool fileReplay = false;      // بديل: تخزين آخر جملة في LittleFS
File replayFile;
bool fileOpenNew = true;

uint32_t btnTalkState = 0, btnReplayState = 0;
uint32_t lastReconnect = 0;
uint32_t sessionStart = 0;

/* ------------------------------ Base64 ----------------------------------- */
String b64Encode(const uint8_t *data, size_t len) {
  size_t olen = 0;
  mbedtls_base64_encode(NULL, 0, &olen, data, len);
  if (olen == 0) return "";
  String out;
  out.reserve(olen);
  std::unique_ptr<uint8_t[]> buf(new uint8_t[olen]);
  if (mbedtls_base64_encode(buf.get(), olen, &olen, data, len) != 0) return "";
  return String((const char *)buf.get());
}

/* ------------------------------- I2S ------------------------------------- */
void i2sMicInit() {
  i2s_config_t cfg = {};
  cfg.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_RX);
  cfg.sample_rate = IN_RATE;
  cfg.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
  cfg.channel_format = I2S_CHANNEL_FMT_ONLY_LEFT;
  cfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
  cfg.intr_alloc_flags = ESP_INTR_FLAG_LEVEL1;
  cfg.dma_buf_count = 8;
  cfg.dma_buf_len = 256;
  i2s_pin_config_t pins = {};
  pins.bck_io_num = MIC_SCK;
  pins.ws_io_num = MIC_WS;
  pins.data_out_num = I2S_PIN_NO_CHANGE;
  pins.data_in_num = MIC_SD;
  if (i2s_driver_install(I2S_NUM_0, &cfg, 0, NULL) != ESP_OK) {
    Serial.println("[ERR] mic i2s install failed");
    return;
  }
  i2s_set_pin(I2S_NUM_0, &pins);
  i2s_zero_dma_buffer(I2S_NUM_0);
  Serial.println("[OK] mic (INMP441) ready");
}

void i2sSpkInit() {
  i2s_config_t cfg = {};
  cfg.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_TX);
  cfg.sample_rate = OUT_RATE;
  cfg.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
  cfg.channel_format = I2S_CHANNEL_FMT_ONLY_LEFT; // لو الصوت صامت: جرّب ONLY_RIGHT
  cfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
  cfg.intr_alloc_flags = ESP_INTR_FLAG_LEVEL1;
  cfg.dma_buf_count = 8;
  cfg.dma_buf_len = 256;
  cfg.tx_desc_auto_clear = true;
  i2s_pin_config_t pins = {};
  pins.bck_io_num = SPK_BCLK;
  pins.ws_io_num = SPK_LRC;
  pins.data_out_num = SPK_DIN;
  pins.data_in_num = I2S_PIN_NO_CHANGE;
  if (i2s_driver_install(I2S_NUM_1, &cfg, 0, NULL) != ESP_OK) {
    Serial.println("[ERR] spk i2s install failed");
    return;
  }
  i2s_set_pin(I2S_NUM_1, &pins);
  i2s_zero_dma_buffer(I2S_NUM_1);
  Serial.println("[OK] speaker (MAX98357A) ready");
}

/* ------------------------- إرسال الإعداد الأولي --------------------------- */
void sendSetup() {
  DynamicJsonDocument doc(1024);
  JsonObject setup = doc.createNestedObject("setup");
  setup["model"] = MODEL_NAME;
  JsonObject gc = setup.createNestedObject("generationConfig");
  JsonArray mods = gc.createNestedArray("responseModalities");
  mods.add("AUDIO");
  JsonObject tc = gc.createNestedObject("translationConfig");
  tc["targetLanguageCode"] = TARGET_LANG;
  tc["echoTargetLanguage"] = false;
  setup.createNestedObject("inputAudioTranscription");
  setup.createNestedObject("outputAudioTranscription");
  String out;
  serializeJson(doc, out);
  ws.sendTXT(out);
  Serial.println("[OK] setup sent (target=" + String(TARGET_LANG) + ")");
}

/* --------------------- تشغيل الصوت المترجم + التخزين ---------------------- */
void playTranslatedAudio(const uint8_t *pcm, size_t bytes) {
  if (bytes < 2) return;
  size_t written = 0;
  i2s_write(I2S_NUM_1, pcm, bytes, &written, pdMS_TO_TICKS(500));

  /* تخزين في مخزن إعادة الصوت */
  size_t samples = bytes / 2;
  if (replayBuf != nullptr) {
    for (size_t i = 0; i < samples && replayLen < replayCap; i++) {
      replayBuf[replayLen++] = ((const int16_t *)pcm)[i];
    }
  } else if (fileReplay) {
    if (fileOpenNew) {
      if (replayFile) replayFile.close();
      replayFile = LittleFS.open("/last.pcm", "w");
      fileOpenNew = false;
    }
    if (replayFile) replayFile.write(pcm, bytes);
  }
}

/* --------------------------- معالجة رسائل JSON ---------------------------- */
void handleJson(uint8_t *payload, size_t len) {
  DynamicJsonDocument doc(len + 2048);
  DeserializationError err = deserializeJson(doc, payload, len);
  if (err) {
    Serial.println("[ERR] json: " + String(err.c_str()));
    return;
  }
  if (!doc["setupComplete"].isNull()) {
    sessionReady = true;
    sessionStart = millis();
    Serial.println("[OK] session ready — اضغط زر التحدث");
    return;
  }
  JsonObject sc = doc["serverContent"];
  if (!sc.isNull()) {
    const char *src = sc["inputTranscription"]["text"] | (const char *)nullptr;
    if (src) Serial.println("[SRC] " + String(src));
    const char *trn = sc["outputTranscription"]["text"] | (const char *)nullptr;
    if (trn) Serial.println("[TRN] " + String(trn));

    JsonArray parts = sc["modelTurn"]["parts"];
    if (!parts.isNull()) {
      for (JsonObject part : parts) {
        const char *data = part["inlineData"]["data"] | (const char *)nullptr;
        if (!data) continue;
        size_t rawLen = strlen(data);
        size_t olen = 0;
        mbedtls_base64_decode(NULL, 0, &olen, (const uint8_t *)data, rawLen);
        if (olen == 0 || olen > 200000) continue;
        std::unique_ptr<uint8_t[]> buf(new uint8_t[olen]);
        if (mbedtls_base64_decode(buf.get(), olen, &olen,
                                  (const uint8_t *)data, rawLen) != 0) continue;
        playTranslatedAudio(buf.get(), olen);
      }
    }
    if (!sc["interrupted"].isNull()) {
      replaying = false;
      replayPos = replayLen; // إيقاف أي إعادة جارية
    }
  }
  if (!doc["goAway"].isNull()) {
    Serial.println("[INFO] server goAway — سيُعاد الاتصال قريباً");
  }
}

void webSocketEvent(WStype_t type, uint8_t *payload, size_t len) {
  switch (type) {
    case WStype_CONNECTED:
      wsConnected = true;
      sessionReady = false;
      Serial.println("[OK] websocket connected");
      sendSetup();
      break;
    case WStype_DISCONNECTED:
      wsConnected = false;
      sessionReady = false;
      Serial.println("[..] websocket disconnected");
      break;
    case WStype_TEXT:
      handleJson(payload, len);
      break;
    case WStype_ERROR:
      Serial.println("[ERR] websocket error");
      break;
    default:
      break;
  }
}

void wsConnect() {
  String path = "/ws/google.ai.generativelanguage.v1beta.GenerativeService."
                "BidiGenerateContent?key=";
  path += API_KEY;
  ws.beginSSL(WS_HOST, WS_PORT, path.c_str());
  ws.onEvent(webSocketEvent);
  ws.setReconnectInterval(3000);
  ws.enableHeartbeat(15000, 3000, 2);
}

/* -------------------------- إرسال صوت الميكروفون -------------------------- */
void sendMicChunk() {
  static int16_t samples[MIC_CHUNK];
  size_t bytesRead = 0;
  i2s_read(I2S_NUM_0, samples, MIC_CHUNK * sizeof(int16_t), &bytesRead,
           pdMS_TO_TICKS(200));
  if (bytesRead == 0) return;
  String b64 = b64Encode((const uint8_t *)samples, bytesRead);
  if (b64.length() == 0) return;

  DynamicJsonDocument doc(8192);
  JsonObject ri = doc.createNestedObject("realtimeInput");
  JsonArray chunks = ri.createNestedArray("mediaChunks");
  JsonObject mc = chunks.createNestedObject();
  mc["mimeType"] = "audio/pcm;rate=16000";
  mc["data"] = b64;
  String out;
  serializeJson(doc, out);
  ws.sendTXT(out);
}

/* ------------------------- إعادة تشغيل آخر ترجمة -------------------------- */
void startReplay() {
  if (replaying) return;
  if (replayBuf != nullptr && replayLen > 0) {
    replayPos = 0;
    replaying = true;
    Serial.println("[OK] replay from RAM (" + String(replayLen) + " samples)");
  } else if (fileReplay && LittleFS.exists("/last.pcm")) {
    if (replayFile) replayFile.close();
    replayFile = LittleFS.open("/last.pcm", "r");
    if (replayFile && replayFile.size() > 0) {
      replaying = true;
      Serial.println("[OK] replay from flash (" + String(replayFile.size()) + " bytes)");
    }
  } else {
    Serial.println("[..] nothing to replay yet");
  }
}

void replayStep() {
  if (!replaying) return;
  const size_t N = 960; // 20ms @ 24k
  static int16_t buf[N];
  size_t got = 0;
  if (replayBuf != nullptr) {
    size_t remain = replayLen - replayPos;
    size_t n = remain < N ? remain : N;
    if (n == 0) { replaying = false; return; }
    memcpy(buf, replayBuf + replayPos, n * sizeof(int16_t));
    replayPos += n;
    got = n;
  } else if (fileReplay && replayFile && replayFile.available()) {
    got = replayFile.read((uint8_t *)buf, N * sizeof(int16_t)) / 2;
  } else {
    replaying = false;
    if (replayFile) { replayFile.close(); fileOpenNew = true; }
    return;
  }
  if (got > 0) {
    size_t written = 0;
    i2s_write(I2S_NUM_1, buf, got * sizeof(int16_t), &written, pdMS_TO_TICKS(100));
  }
}

/* ------------------------------- الأزرار ---------------------------------- */
bool pressed(uint32_t pin, uint32_t &stateVar) {
  bool now = digitalRead(pin) == LOW;
  bool ret = false;
  if (now && millis() - stateVar > 30) ret = true;
  if (now) stateVar = millis();
  return ret;
}

/* ------------------------------- إعداد ------------------------------------ */
void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println("\n=================================");
  Serial.println("Gemini Live Translator (ESP32)");
  Serial.println("(c) 2026 Abdalla Abbadi <a.abbadi@edcad.ae>");
  Serial.println("=================================");

  pinMode(TALK_BTN, INPUT_PULLUP);
  pinMode(REPLAY_BTN, INPUT_PULLUP);

  if (WIFI_SSID == String("YOUR_WIFI_NAME") || API_KEY == String("PASTE_GEMINI_API_KEY_HERE")) {
    Serial.println("[WARN] عدّل WIFI_SSID/WIFI_PASS/API_KEY أعلى الملف ثم أعد التثبيت");
  }

  /* مخزن إعادة الصوت: PSRAM إن وجد وإلا LittleFS */
  if (psramFound()) {
    replayBuf = (int16_t *)heap_caps_malloc(
        MAX_REPLAY_SAMPLES * sizeof(int16_t), MALLOC_CAP_SPIRAM);
    if (replayBuf) replayCap = MAX_REPLAY_SAMPLES;
  }
  if (replayBuf == nullptr) {
    if (LittleFS.begin(true)) {
      fileReplay = true;
      Serial.println("[OK] replay storage: LittleFS (last utterance)");
    } else {
      Serial.println("[WARN] no PSRAM and no LittleFS — replay disabled");
    }
  } else {
    Serial.println("[OK] replay storage: PSRAM (" +
                   String(replayCap / OUT_RATE) + "s)");
  }

  i2sMicInit();
  i2sSpkInit();

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  Serial.print("[..] WiFi");
  uint32_t t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < 30000) {
    delay(250);
    Serial.print(".");
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("\n[OK] WiFi: " + WiFi.localIP().toString());
    wsConnect();
  } else {
    Serial.println("\n[ERR] WiFi failed — سيُعاد المحاولة");
  }
}

/* ------------------------------- الحلقة ----------------------------------- */
void loop() {
  ws.loop();

  /* إعادة الاتصال عند فقد الشبكة/الخادم */
  if (WiFi.status() != WL_CONNECTED) {
    if (millis() - lastReconnect > 5000) {
      lastReconnect = millis();
      WiFi.disconnect();
      WiFi.begin(WIFI_SSID, WIFI_PASS);
    }
  } else if (!wsConnected && millis() - lastReconnect > 5000) {
    lastReconnect = millis();
    Serial.println("[..] reconnecting websocket...");
    wsConnect();
  }

  /* زر التحدث */
  if (pressed(TALK_BTN, btnTalkState)) {
    if (!talking) {
      talking = true;
      replaying = false; // التحدث يوقف أي إعادة
      if (replayFile) { replayFile.close(); fileOpenNew = true; }
      Serial.println("[TALK] start");
    }
  } else if (talking && digitalRead(TALK_BTN) == HIGH) {
    talking = false;
    Serial.println("[TALK] stop");
  }
  if (talking && sessionReady) {
    sendMicChunk();
    return; // نعطي أولوية للبث
  }

  /* زر إعادة الصوت */
  if (pressed(REPLAY_BTN, btnReplayState)) {
    startReplay();
  }
  if (replaying) {
    replayStep();
    return;
  }

  /* إنتهت مدة الجلسة (نحو 10 دقائق) — إعادة اتصال نظيفة */
  if (sessionReady && millis() - sessionStart > 9 * 60 * 1000UL) {
    Serial.println("[..] session age limit — reconnect");
    sessionStart = millis();
    ws.disconnect();
    wsConnect();
  }

  delay(2);
}
