# firmware الأردوينو — Gemini Live Translator (ESP32)

جهاز ترجمة فورية مستقل: تتحدث بالمايك → تسمع الترجمة من السماعة فوراً.
يعمل بموديل `gemini-3.5-live-translate-preview` عبر اتصال WebSocket مشفر مباشر
من ESP32 إلى Google Live API — بدون حاسوب.

## التوصيل

| المكوّن | الطرف | ESP32 GPIO |
|---|---|---|
| مايك INMP441 | VCC | 3V3 |
| | GND | GND |
| | L/R | GND |
| | SCK | GPIO14 |
| | WS | GPIO15 |
| | SD | GPIO32 |
| مضخم MAX98357A | VIN | 5V (أو 3V3) |
| | GND | GND |
| | BCLK | GPIO27 |
| | LRC | GPIO26 |
| | DIN | GPIO25 |
| زر التحدث | — | GPIO4 ↔ GND |
| زر إعادة الصوت | — | GPIO2 ↔ GND |

ملاحظات:
- طرف SD في MAX98357A: اتركه معلقاً = (L+R)/2. إذا كان الصوت صامتاً غيّر
  `I2S_CHANNEL_FMT_ONLY_LEFT` إلى `ONLY_RIGHT` في الملف.
- الأزرار بلا مقاومة خارجية (INPUT_PULLUP داخلي).

## التعديل المطلوب قبل التثبيت

افتح `gemini_live_translate/gemini_live_translate.ino` وعدّل:
```cpp
const char* WIFI_SSID  = "اسم_الواي_فاي";
const char* WIFI_PASS  = "كلمة_السر";
const char* API_KEY    = "مفتاح_Gemini_API";
const char* TARGET_LANG = "ar"; // لغة الترجمة
```
⚠️ لا ترفع الملف بعد وضع مفتاحك الحقيقي إلى GitHub — المفاتيح مستثناة
من المستودع عبر .gitignore، لكن هذا المجلد داخل المستودع؛ ضع المفتاح عند
التثبيت فقط ثم أعد الملف (أو احتفظ بنسخة محلية).

## التثبيت (Flashing)

### الطريقة الأولى — Arduino IDE
1. أضف عنوان ESP32: File → Preferences → Additional Board URLs:
   `https://espressif.github.io/arduino-esp32/package_esp32_index.json`
2. Boards Manager → ثبّت "esp32 by Espressif" (الإصدار 2.0.17).
3. Libraries Manager → ثبّت `WebSockets` (by Markus Sattler) و`ArduinoJson` (6.x).
4. Board: "ESP32 Dev Module" → Upload.

### الطريقة الثانية — arduino-cli
```bash
arduino-cli core install esp32:esp32@2.0.17
arduino-cli lib install "WebSockets" "ArduinoJson@6.21.5"
arduino-cli compile --fqbn esp32:esp32:esp32 esp32/gemini_live_translate
arduino-cli upload -p COM5 --fqbn esp32:esp32:esp32 esp32/gemini_live_translate
```
(استبدل COM5 بمنفذ جهازك — على اللوحات S3 استخدم fqbn `esp32:esp32:esp32s3`)

### الطريقة الثالثة — esptool مباشرة (بعد التجميع)
```bash
esptool --port COM5 --baud 921600 write_flash 0x1000 bootloader.bin 0x8000 partitions.bin 0x10000 firmware.bin
```

## الاستخدام
1. بعد الإقلاع يتصل بالواي فاي ثم بالـ Live API تلقائياً (انظر Serial Monitor 115200).
2. **زر التحدث**: اضغط باستمرار وتكلم — سيبدأ البث فوراً.
3. **زر إعادة الصوت**: يعيد نطق آخر جملة مترجمة (حتى 60 ثانية).
4. يُعاد الاتصال تلقائياً عند الانقطاع أو انتهاء عمر الجلسة.

## استكشاف الأخطاء
| المشكلة | الحل |
|---|---|
| لا صوت من السماعة | غيّر ONLY_LEFT→ONLY_RIGHT، وتأكد من Gain في MAX98357A |
| صوت المايك مشوش | تأكد أن L/R في INMP441 موصول بـ GND |
| فشل اتصال WebSocket | تحقق من المفتاح والواي فاي (شبكة 2.4GHz فقط) |
| إعادة الصوت معطلة | اللوحة بدون PSRAM — سيعمل التخزين في الفلاش تلقائياً |

حقوق المطور: © 2026 Abdalla Abbadi — a.abbadi@edcad.ae
