#include <WiFi.h>
#include <WebServer.h>
#include <ESPmDNS.h>
#include <LittleFS.h>
#include <Preferences.h>
#include <Adafruit_NeoPixel.h>
#include <esp_sleep.h>

#define LED_PIN             16
// One continuous matrix. Confirm the physical origin and data direction from
// the matrix manufacturer's datasheet before installation.
#define MATRIX_W            32
#define MATRIX_H            32
#define NUM_LEDS            (MATRIX_W * MATRIX_H)
#define SERPENTINE_LAYOUT   true  // Provisional inherited default; verify against the matrix datasheet.
#define MAX_FRAMES          65535
#define BYTES_PER_FRAME     (NUM_LEDS * 3)
#define LEGACY_MATRIX_W     16
#define LEGACY_MATRIX_H     16
#define LEGACY_BYTES_PER_FRAME (LEGACY_MATRIX_W * LEGACY_MATRIX_H * 3)
#define MAX_PXF_BYTES       (8UL + (MAX_FRAMES * BYTES_PER_FRAME))
#define SOFTWARE_LIMIT_MA   7500
#define BASE_CURRENT_MA     180
#define PSU_MAX_MA          6000
#define MIN_BRIGHTNESS      5
#define PWM_CHANNELS        8
#define TEMP_WARN_C         80

Adafruit_NeoPixel strip(NUM_LEDS, LED_PIN, NEO_GRB + NEO_KHZ800);
WebServer server(80);
Preferences prefs;

uint8_t* animBuffer = nullptr;
uint16_t totalFrames = 1;
uint16_t currentFrame = 0;
uint16_t frameDelayMs = 200;
uint8_t userBrightness = 140;
uint8_t safeBrightness = 140;
uint8_t displayMode = 0;
bool limiterActive = false;
uint32_t lastPeakMa = BASE_CURRENT_MA;
uint32_t peakFrame = 1;
uint32_t totalUploads = 0;
bool loadedAnimation = false;
bool provisioningMode = false;
unsigned long lastFrameTime = 0;
unsigned long bootTime = 0;

enum SleepMode { SLEEP_NONE, SLEEP_LIGHT, SLEEP_DEEP };
SleepMode sleepMode = SLEEP_NONE;
uint64_t sleepUntilMs = 0;
float temperatureC = 25.0f;
uint32_t coreLoad0 = 4;
uint32_t coreLoad1 = 4;
uint32_t freqMHz = 240;
bool throttleActive = false;

struct PwmChannel {
  bool enabled;
  int pin;
  uint32_t freq;
  uint8_t duty;
};
PwmChannel pwmChannels[PWM_CHANNELS];
const int pwmPins[PWM_CHANNELS] = {2, 4, 5, 12, 13, 14, 15, 17};

const char SETUP_HTML[] PROGMEM = R"rawliteral(
<!DOCTYPE html><html lang="de"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PIXEL FRAME Setup</title><style>body{background:#0d0f14;color:#fff;font-family:sans-serif;padding:24px;text-align:center}
input,select,button{width:100%;max-width:360px;padding:12px;margin:8px 0;border-radius:10px;border:none;font-size:1rem}
button{background:#3b82f6;color:#fff;font-weight:bold;cursor:pointer}
#message{max-width:360px;margin:12px auto;color:#fbbf24;white-space:pre-wrap}</style></head><body>
<h2>PIXEL FRAME V2.0</h2><p>Mit einem 2,4-GHz-WLAN verbinden:</p>
<button id="scan" type="button">WLAN-Netze suchen</button><br>
<select id="networks"><option value="">Netz auswählen …</option></select>
<form id="wifiForm" action="/savewifi" method="POST">
<input id="ssid" name="ssid" placeholder="WLAN-Name (SSID) manuell eingeben" required autocomplete="username"><br>
<input name="pass" type="password" placeholder="WLAN-Passwort (bei offenem WLAN leer)" autocomplete="current-password"><br>
<button id="connect" type="submit">Verbinden und speichern</button></form>
<p id="message">Falls dein WLAN nicht angezeigt wird: Der ESP32 unterstützt nur 2,4-GHz-WLAN. SSID kann auch manuell eingegeben werden.</p>
<script>
const list=document.getElementById('networks'),ssid=document.getElementById('ssid'),msg=document.getElementById('message');
async function scan(){msg.textContent='Suche nach WLAN-Netzen …';try{const r=await fetch('/wifi-scan');const d=await r.json();list.innerHTML='<option value="">Netz auswählen …</option>';for(const n of d.networks){const o=document.createElement('option');o.value=n.ssid;o.textContent=n.ssid+' ('+n.rssi+' dBm)'+(n.open?' – offen':'');list.appendChild(o)}msg.textContent=d.networks.length?'Netze gefunden. WLAN auswählen und Passwort eingeben.':'Keine Netze gefunden. Prüfe 2,4 GHz oder gib die SSID manuell ein.'}catch(e){msg.textContent='Suche fehlgeschlagen. SSID bitte manuell eingeben.'}}
document.getElementById('scan').onclick=scan;list.onchange=()=>{if(list.value)ssid.value=list.value};
document.getElementById('wifiForm').onsubmit=async e=>{e.preventDefault();const button=document.getElementById('connect');button.disabled=true;msg.textContent='Verbindung wird geprüft …';try{const r=await fetch('/savewifi',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(new FormData(e.target))});const d=await r.json();msg.textContent=d.message;if(d.ok){setTimeout(()=>location.reload(),3500)}}catch(err){msg.textContent='Verbindung fehlgeschlagen. Prüfe Passwort und 2,4-GHz-WLAN.'}finally{button.disabled=false}};
scan();
</script></body></html>
)rawliteral";

uint16_t getPixelIndex(uint8_t x, uint8_t y) {
  uint16_t rowOffset = (uint16_t)y * MATRIX_W;
  if (SERPENTINE_LAYOUT && (y & 1)) return rowOffset + (MATRIX_W - 1 - x);
  return rowOffset + x;
}

uint32_t measurePeakCurrent(uint8_t brightness) {
  uint32_t peak = BASE_CURRENT_MA;
  if (!animBuffer) return peak;

  peakFrame = 1;
  for (uint16_t frame = 0; frame < totalFrames; frame++) {
    uint64_t scaledChannels = 0;
    uint32_t offset = frame * BYTES_PER_FRAME;
    for (uint32_t channel = 0; channel < BYTES_PER_FRAME; channel++) {
      scaledChannels += (uint64_t)animBuffer[offset + channel] * brightness * 20UL;
    }
    uint32_t frameMa = BASE_CURRENT_MA + scaledChannels / (255UL * 255UL);
    if (frameMa > peak) {
      peak = frameMa;
      peakFrame = frame + 1;
    }
  }
  return peak;
}

void applyPowerLimit() {
  uint32_t rawPeak = measurePeakCurrent(userBrightness);
  safeBrightness = userBrightness;
  limiterActive = rawPeak > SOFTWARE_LIMIT_MA;

  if (limiterActive) {
    uint32_t available = SOFTWARE_LIMIT_MA - BASE_CURRENT_MA;
    uint32_t requested = rawPeak - BASE_CURRENT_MA;
    if (requested > 0) {
      safeBrightness = (uint8_t)max((int)MIN_BRIGHTNESS,
        (int)((uint32_t)userBrightness * available / requested));
    } else {
      safeBrightness = MIN_BRIGHTNESS;
    }
  }

  lastPeakMa = measurePeakCurrent(safeBrightness);
  strip.setBrightness(safeBrightness);
  strip.show();
}

void renderCurrentFrame() {
  if (!animBuffer || totalFrames == 0) return;
  uint32_t offset = (uint32_t)currentFrame * BYTES_PER_FRAME;

  for (uint8_t y = 0; y < MATRIX_H; y++) {
    for (uint8_t x = 0; x < MATRIX_W; x++) {
      uint32_t src = offset + (y * MATRIX_W + x) * 3UL;
      strip.setPixelColor(getPixelIndex(x, y),
        strip.Color(animBuffer[src], animBuffer[src + 1], animBuffer[src + 2]));
    }
  }
  applyPowerLimit();
}

bool parsePxf(const uint8_t* data, size_t len) {
  if (!data || len < 8 + BYTES_PER_FRAME) return false;
  if (data[0] != 'P' || data[1] != 'X' || data[2] != 'F' || data[3] != '2') return false;

  uint16_t frames = data[4] | ((uint16_t)data[5] << 8);
  uint16_t delay = data[6] | ((uint16_t)data[7] << 8);
  if (frames == 0 || frames > MAX_FRAMES) return false;
  if (len != (size_t)8 + (size_t)frames * BYTES_PER_FRAME) return false;
  size_t frameBytes = (size_t)frames * BYTES_PER_FRAME;
  if (frameBytes > heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM)) return false;

  if (animBuffer) heap_caps_free(animBuffer);
  animBuffer = (uint8_t*)heap_caps_malloc(frameBytes, MALLOC_CAP_SPIRAM);
  if (!animBuffer) return false;

  memcpy(animBuffer, data + 8, frameBytes);
  totalFrames = frames;
  frameDelayMs = constrain(delay, 30, 2000);
  currentFrame = 0;
  displayMode = 0;
  return true;
}

bool loadLegacyPxf1(const uint8_t* data, size_t len) {
  if (!data || len < 8 + LEGACY_BYTES_PER_FRAME) return false;
  if (data[0] != 'P' || data[1] != 'X' || data[2] != 'F' || data[3] != '1') return false;

  uint16_t frames = data[4] | ((uint16_t)data[5] << 8);
  uint16_t delay = data[6] | ((uint16_t)data[7] << 8);
  if (frames == 0) return false;
  if (len != (size_t)8 + (size_t)frames * LEGACY_BYTES_PER_FRAME) return false;

  size_t frameBytes = (size_t)frames * BYTES_PER_FRAME;
  if (frameBytes > heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM)) return false;
  uint8_t* expanded = (uint8_t*)heap_caps_malloc(frameBytes, MALLOC_CAP_SPIRAM);
  if (!expanded) return false;
  memset(expanded, 0, frameBytes);

  const uint8_t xOffset = (MATRIX_W - LEGACY_MATRIX_W) / 2;
  const uint8_t yOffset = (MATRIX_H - LEGACY_MATRIX_H) / 2;
  for (uint16_t frame = 0; frame < frames; frame++) {
    size_t sourceFrame = 8 + (size_t)frame * LEGACY_BYTES_PER_FRAME;
    size_t targetFrame = (size_t)frame * BYTES_PER_FRAME;
    for (uint8_t y = 0; y < LEGACY_MATRIX_H; y++) {
      for (uint8_t x = 0; x < LEGACY_MATRIX_W; x++) {
        size_t source = sourceFrame + ((size_t)y * LEGACY_MATRIX_W + x) * 3;
        size_t target = targetFrame + ((size_t)(y + yOffset) * MATRIX_W + x + xOffset) * 3;
        memcpy(expanded + target, data + source, 3);
      }
    }
  }

  if (animBuffer) heap_caps_free(animBuffer);
  animBuffer = expanded;
  totalFrames = frames;
  frameDelayMs = constrain(delay, 30, 2000);
  currentFrame = 0;
  displayMode = 0;
  return true;
}

bool savePxf(const uint8_t* data, size_t len) {
  if (!parsePxf(data, len)) return false;
  File temp = LittleFS.open("/temp.pxf", "w");
  if (!temp) return false;
  size_t written = temp.write(data, len);
  temp.close();
  if (written != len) {
    LittleFS.remove("/temp.pxf");
    return false;
  }
  LittleFS.remove("/current.pxf.bak");
  if (LittleFS.exists("/current.pxf")) LittleFS.rename("/current.pxf", "/current.pxf.bak");
  if (!LittleFS.rename("/temp.pxf", "/current.pxf")) {
    if (LittleFS.exists("/current.pxf.bak")) LittleFS.rename("/current.pxf.bak", "/current.pxf");
    return false;
  }
  LittleFS.remove("/current.pxf.bak");
  return true;
}

void loadSavedAnimation() {
  if (LittleFS.exists("/current.pxf")) {
    File f = LittleFS.open("/current.pxf", "r");
    size_t len = f ? f.size() : 0;
    if (f && len >= 8 + LEGACY_BYTES_PER_FRAME && len <= MAX_PXF_BYTES) {
      uint8_t* data = (uint8_t*)heap_caps_malloc(len, MALLOC_CAP_SPIRAM);
      if (data) {
        if (f.read(data, len) == len) {
          if (parsePxf(data, len)) {
            loadedAnimation = true;
            Serial.printf("[STORAGE] PXF2 geladen: %u Frames\n", totalFrames);
          } else if (loadLegacyPxf1(data, len)) {
            loadedAnimation = true;
            Serial.printf("[STORAGE] Legacy-PXF1 (16x16) mittig in 32x32 geladen: %u Frames; Datei bleibt unveraendert\n", totalFrames);
          } else {
            Serial.println("[STORAGE] PXF-Datei ungueltig oder nicht genug PSRAM; Datei bleibt unveraendert");
          }
        }
        heap_caps_free(data);
      }
    }
    f.close();
  }

  if (!loadedAnimation) {
    if (animBuffer) heap_caps_free(animBuffer);
    animBuffer = (uint8_t*)heap_caps_malloc(BYTES_PER_FRAME, MALLOC_CAP_SPIRAM);
    totalFrames = 1;
    currentFrame = 0;
    if (!animBuffer) return;
    memset(animBuffer, 0, BYTES_PER_FRAME);
    for (int i = 0; i < MATRIX_W; i++) {
      animBuffer[i * 3 + 2] = 180;
      animBuffer[((MATRIX_H - 1) * MATRIX_W + i) * 3 + 2] = 180;
    }
  }
}

void setCorsHeaders() {
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.sendHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  server.sendHeader("Access-Control-Allow-Headers", "Content-Type");
}

String modeName() {
  if (sleepMode == SLEEP_LIGHT) return "LIGHT_SLEEP";
  if (sleepMode == SLEEP_DEEP) return "DEEP_SLEEP";
  if (displayMode == 1) return "LED_TEST";
  return "ANIMATION";
}

String sleepModeName() {
  if (sleepMode == SLEEP_LIGHT) return "LIGHT";
  if (sleepMode == SLEEP_DEEP) return "DEEP";
  return "NONE";
}

String statusJson() {
  uint32_t uptimeSec = (millis() - bootTime) / 1000;
  uint32_t psramUsed = (uint32_t)totalFrames * BYTES_PER_FRAME;
  String json = "{";
  json += "\"status\":\"online\",";
  json += "\"board\":\"Waveshare ESP32-S3-RS485-WLED (N16R8)\",";
  json += "\"uptimeSec\":" + String(uptimeSec) + ",";
  json += "\"brightness\":" + String(userBrightness) + ",";
  json += "\"safeBrightness\":" + String(safeBrightness) + ",";
  json += "\"frameDelayMs\":" + String(frameDelayMs) + ",";
  json += "\"currentMa\":" + String(lastPeakMa) + ",";
  json += "\"currentIsEstimate\":true,";
  json += "\"matrix\":{\"width\":" + String(MATRIX_W) + ",\"height\":" + String(MATRIX_H) +
    ",\"leds\":" + String(NUM_LEDS) + ",\"serpentine\":" +
    String(SERPENTINE_LAYOUT ? "true" : "false") + "},";
  json += "\"limiterActive\":" + String(limiterActive ? "true" : "false") + ",";
  json += "\"totalUploads\":" + String(totalUploads) + ",";
  json += "\"flashUsedBytes\":" + String((uint32_t)LittleFS.usedBytes()) + ",";
  json += "\"psramUsedBytes\":" + String(psramUsed) + ",";
  json += "\"freeHeap\":" + String(ESP.getFreeHeap()) + ",";
  json += "\"hardware\":{\"sleepMode\":\"" + sleepModeName() + "\",";
  json += "\"temperatureC\":" + String(temperatureC, 1) + ",";
  json += "\"tempWarning\":" + String(temperatureC > TEMP_WARN_C ? "true" : "false") + ",";
  json += "\"coreLoad\":[" + String(coreLoad0) + "," + String(coreLoad1) + "],";
  json += "\"freqMHz\":" + String(freqMHz) + ",";
  json += "\"throttleActive\":" + String(throttleActive ? "true" : "false") + ",";
  json += "\"sram\":{\"usedKb\":" + String((ESP.getHeapSize() - ESP.getFreeHeap()) / 1024) +
    ",\"totalKb\":" + String(ESP.getHeapSize() / 1024) + "},";
  json += "\"psram\":{\"usedKb\":" + String(psramUsed / 1024) + ",\"totalKb\":" + String(ESP.getPsramSize() / 1024) + "},";
  json += "\"flash\":{\"usedKb\":" + String(LittleFS.usedBytes() / 1024) + ",\"totalKb\":" + String(ESP.getFlashChipSize() / 1024) + "},";
  json += "\"pwm\":[";
  for (int i = 0; i < PWM_CHANNELS; i++) {
    if (i) json += ",";
    json += "{\"channel\":" + String(i) + ",\"pin\":" + String(pwmChannels[i].pin) +
      ",\"freqHz\":" + String(pwmChannels[i].freq) + ",\"duty8\":" +
      String(pwmChannels[i].duty) + ",\"enabled\":" +
      String(pwmChannels[i].enabled ? "true" : "false") + "}";
  }
  json += "],";
  json += "\"activeMode\":\"" + modeName() + "\"}";
  json += "}";
  return json;
}

void persistSettings() {
  prefs.begin("pixel", false);
  prefs.putUChar("brightness", userBrightness);
  prefs.putUShort("delay", frameDelayMs);
  prefs.end();
}

void handleSettings() {
  if (server.method() != HTTP_GET && server.method() != HTTP_POST) {
    server.sendHeader("Allow", "GET, POST, OPTIONS");
    server.send(405, "text/plain", "Methode nicht erlaubt.");
    return;
  }

  if (server.method() == HTTP_POST) {
    String body = server.arg("plain");
    int bPos = body.indexOf("\"brightness\"");
    int sPos = body.indexOf("\"delay\"");
    int speedPos = body.indexOf("\"speed\"");
    if (bPos >= 0) {
      int colon = body.indexOf(':', bPos);
      int comma = body.indexOf(',', colon);
      userBrightness = constrain(body.substring(colon + 1, comma > 0 ? comma : body.length()).toInt(), MIN_BRIGHTNESS, 255);
    }
    int pos = sPos >= 0 ? sPos : speedPos;
    if (pos >= 0) {
      int colon = body.indexOf(':', pos);
      int comma = body.indexOf(',', colon);
      frameDelayMs = constrain(body.substring(colon + 1, comma > 0 ? comma : body.length()).toInt(), 30, 2000);
    }
  }

  if (server.hasArg("b")) userBrightness = constrain(server.arg("b").toInt(), MIN_BRIGHTNESS, 255);
  if (server.hasArg("s")) frameDelayMs = constrain(server.arg("s").toInt(), 30, 2000);
  displayMode = 0;
  persistSettings();
  renderCurrentFrame();
  server.send(200, "application/json", statusJson());
}

void handleTest() {
  displayMode = 1;
  for (uint16_t i = 0; i < NUM_LEDS; i++) {
    uint32_t color = (i % 3 == 0) ? 0xFF0000 : ((i % 3 == 1) ? 0x00FF00 : 0x0000FF);
    strip.setPixelColor(i, color);
  }
  applyPowerLimit();
  Serial.printf("[HARDWARE-TEST] RGB-Test fuer %u LEDs | GPIO %u\n", NUM_LEDS, LED_PIN);
  server.send(200, "text/plain", "TEST OK");
}

void handleUpload() {
  if (server.method() != HTTP_POST) {
    server.sendHeader("Allow", "POST, OPTIONS");
    server.send(405, "text/plain", "PXF-Upload erfordert POST.");
    return;
  }

  String body = server.arg("plain");
  size_t bodyLength = body.length();
  Serial.printf("[UPLOAD] Empfangene Bytes: %u\n", (unsigned int)bodyLength);
  if (bodyLength < 8 + BYTES_PER_FRAME) {
    server.send(400, "text/plain", "Upload unvollstaendig: PXF2 braucht mindestens 3080 Bytes.");
    return;
  }
  if (bodyLength > MAX_PXF_BYTES) {
    server.send(413, "text/plain", "PXF2-Datei ueberschreitet die maximale Groesse.");
    return;
  }

  if (!savePxf((const uint8_t*)body.c_str(), bodyLength)) {
    server.send(400, "text/plain", "PXF2 ungueltig, PSRAM nicht ausreichend oder Datei konnte nicht gespeichert werden.");
    return;
  }
  totalUploads++;
  if (sleepMode != SLEEP_NONE) {
    sleepMode = SLEEP_NONE;
    sleepUntilMs = 0;
  }
  displayMode = 0;
  renderCurrentFrame();
  server.send(200, "text/plain", "GESPEICHERT");
}

void handleWake() {
  sleepMode = SLEEP_NONE;
  sleepUntilMs = 0;
  displayMode = 0;
  WiFi.mode(WIFI_STA);
  server.send(200, "application/json", "{\"awake\":true}");
}

void handleSleep() {
  String mode = server.hasArg("mode") ? server.arg("mode") : "DEEP";
  mode.toUpperCase();
  uint32_t duration = server.hasArg("duration") ? server.arg("duration").toInt() : 0;

  if (mode != "LIGHT" && mode != "DEEP") {
    server.send(400, "text/plain", "Modus muss LIGHT oder DEEP sein.");
    return;
  }

  sleepMode = mode == "LIGHT" ? SLEEP_LIGHT : SLEEP_DEEP;
  sleepUntilMs = duration > 0 ? millis() + (uint64_t)duration : 0;
  String json = "{\"sleepMode\":\"" + mode + "\",\"sleepUntil\":" +
    String((uint64_t)sleepUntilMs) + "}";

  if (mode == "LIGHT") {
    server.send(200, "application/json", json);
    delay(20);
    if (duration > 0) esp_sleep_enable_timer_wakeup((uint64_t)duration * 1000ULL);
    esp_sleep_enable_ext0_wakeup(GPIO_NUM_0, 0);
    strip.clear();
    strip.show();
    esp_light_sleep_start();
  } else {
    server.send(200, "application/json", json);
    delay(20);
    if (duration > 0) esp_sleep_enable_timer_wakeup((uint64_t)duration * 1000ULL);
    esp_sleep_enable_ext0_wakeup(GPIO_NUM_0, 0);
    strip.clear();
    strip.show();
    WiFi.disconnect(true);
    WiFi.mode(WIFI_OFF);
    esp_deep_sleep_start();
  }
}

void handlePwm() {
  int channel = server.hasArg("channel") ? server.arg("channel").toInt() :
                (server.hasArg("ch") ? server.arg("ch").toInt() : 0);
  if (channel < 0 || channel >= PWM_CHANNELS) {
    server.send(400, "text/plain", "Ungueltiger LEDC-Kanal.");
    return;
  }
  int pin = server.hasArg("pin") ? server.arg("pin").toInt() : pwmPins[channel];
  bool validPin = false;
  for (int i = 0; i < PWM_CHANNELS; i++) if (pwmPins[i] == pin) validPin = true;
  if (!validPin) {
    server.send(400, "text/plain", "GPIO ist kein PWM-faehiger Pin.");
    return;
  }
  for (int i = 0; i < PWM_CHANNELS; i++) {
    if (i != channel && pwmChannels[i].enabled && pwmChannels[i].pin == pin) {
      server.send(400, "text/plain", "GPIO wird bereits von einem LEDC-Kanal verwendet.");
      return;
    }
  }
  int freq = server.hasArg("freq") ? server.arg("freq").toInt() : 1000;
  int duty = server.hasArg("duty") ? server.arg("duty").toInt() : 128;
  if (freq < 1 || freq > 10000 || duty < 0 || duty > 255) {
    server.send(400, "text/plain", "PWM-Frequenz oder Duty-Cycle ausserhalb des Bereichs.");
    return;
  }

  if (!ledcAttachChannel(pin, freq, 8, channel)) {
    server.send(500, "text/plain", "LEDC-Kanal konnte nicht eingerichtet werden.");
    return;
  }
  if (!ledcWrite(pin, duty)) {
    server.send(500, "text/plain", "PWM-Duty-Cycle konnte nicht gesetzt werden.");
    return;
  }
  pwmChannels[channel] = {duty > 0, pin, (uint32_t)freq, (uint8_t)duty};

  String json = "{\"ok\":true,\"channel\":" + String(channel) + ",\"pin\":" + String(pin) +
    ",\"freqHz\":" + String(freq) + ",\"duty8\":" + String(duty) +
    ",\"enabled\":" + String(duty > 0 ? "true" : "false") + "}";
  server.send(200, "application/json", json);
}

void handleNvs() {
  if (server.method() == HTTP_GET) {
    prefs.begin("pixel", true);
    String json = "{\"entries\":{";
    bool first = true;
    String registry = prefs.getString("nvs_registry", "");
    int start = 0;
    while (start < registry.length()) {
      int end = registry.indexOf(',', start);
      if (end < 0) end = registry.length();
      String key = registry.substring(start, end);
      key.trim();
      if (key.length() > 0 && prefs.isKey(key.c_str())) {
        if (!first) json += ",";
        first = false;
        String value = prefs.getString(key.c_str(), "");
        value.replace("\\", "\\\\");
        value.replace("\"", "\\\"");
        json += "\"" + key + "\":\"" + value + "\"";
      }
      start = end + 1;
    }
    prefs.end();
    json += "}}";
    server.send(200, "application/json", json);
    return;
  }

  if (server.method() == HTTP_DELETE) {
    String key = server.arg("key");
    if (key.length() == 0 || key.length() > 32) {
      server.send(400, "text/plain", "Parameter key fehlt oder ist zu lang.");
      return;
    }
    prefs.begin("pixel", false);
    bool removed = prefs.remove(key.c_str());
    if (removed) {
      String registry = prefs.getString("nvs_registry", "");
      String token = key + ",";
      registry.replace(token, "");
      if (registry.startsWith(key)) {
        if (registry.length() == key.length()) registry = "";
        else registry = registry.substring(key.length() + 1);
      }
      prefs.putString("nvs_registry", registry);
    }
    prefs.end();
    if (!removed) {
      server.send(404, "text/plain", "Schluessel nicht gefunden.");
      return;
    }
    server.send(200, "application/json", "{\"ok\":true}");
    return;
  }

  if (server.method() == HTTP_POST) {
    String body = server.arg("plain");
    int kPos = body.indexOf("\"key\"");
    int vPos = body.indexOf("\"value\"");
    if (kPos < 0 || vPos < 0) {
      server.send(400, "text/plain", "NVS-Anfrage muss key und value enthalten.");
      return;
    }
    int kColon = body.indexOf(':', kPos);
    int kQuote1 = body.indexOf('"', kColon);
    int kQuote2 = body.indexOf('"', kQuote1 + 1);
    String key = body.substring(kQuote1 + 1, kQuote2);
    int vColon = body.indexOf(':', vPos);
    int vQuote1 = body.indexOf('"', vColon);
    int vQuote2 = body.indexOf('"', vQuote1 + 1);
    String value = body.substring(vQuote1 + 1, vQuote2);
    if (key.length() == 0 || key.length() > 32) {
      server.send(400, "text/plain", "Schluessel muss ein String mit max. 32 Zeichen sein.");
      return;
    }
    prefs.begin("pixel", false);
    prefs.putString(key.c_str(), value);
    String registry = prefs.getString("nvs_registry", "");
    if (registry.indexOf(key) < 0) {
      if (registry.length() > 0) registry += ",";
      registry += key;
      prefs.putString("nvs_registry", registry);
    }
    prefs.end();
    server.send(200, "application/json", "{\"ok\":true}");
    return;
  }

  server.sendHeader("Allow", "GET, POST, DELETE, OPTIONS");
  server.send(405, "text/plain", "Methode nicht erlaubt.");
}

void handleEvents() {
  WiFiClient& client = server.client();
  client.println("HTTP/1.1 200 OK");
  client.println("Content-Type: text/event-stream; charset=utf-8");
  client.println("Cache-Control: no-cache");
  client.println("Connection: keep-alive");
  client.println("Access-Control-Allow-Origin: *");
  client.println();
  client.println("event: telemetry");
  client.print("data: ");
  client.print(statusJson());
  client.println();
  client.println();
  client.println("event: status");
  client.print("data: ");
  client.print(statusJson());
  client.println();
  client.println();
  client.flush();
  client.stop();
}

String jsonEscape(const String& value) {
  String escaped;
  escaped.reserve(value.length() + 8);
  for (size_t i = 0; i < value.length(); i++) {
    char c = value[i];
    if (c == '"' || c == '\\') escaped += '\\';
    if ((uint8_t)c >= 0x20) escaped += c;
  }
  return escaped;
}

void handleWifiScan() {
  int count = WiFi.scanNetworks(false, true);
  if (count < 0) {
    server.send(500, "application/json", "{\"networks\":[],\"error\":\"WLAN-Suche fehlgeschlagen.\"}");
    return;
  }

  String json = "{\"networks\":[";
  bool first = true;
  for (int i = 0; i < count; i++) {
    String ssid = WiFi.SSID(i);
    if (ssid.length() == 0) continue;
    if (!first) json += ",";
    first = false;
    json += "{\"ssid\":\"" + jsonEscape(ssid) + "\",\"rssi\":" +
      String(WiFi.RSSI(i)) + ",\"open\":" +
      String(WiFi.encryptionType(i) == WIFI_AUTH_OPEN ? "true" : "false") + "}";
  }
  json += "]}";
  WiFi.scanDelete();
  server.send(200, "application/json", json);
}

void setupWebRoutes(bool isAPMode) {
  if (isAPMode) {
    server.on("/", HTTP_GET, []() { server.send_P(200, "text/html", SETUP_HTML); });
    server.on("/wifi-scan", HTTP_GET, handleWifiScan);
    server.on("/savewifi", HTTP_POST, []() {
      String ssid = server.arg("ssid");
      String pass = server.arg("pass");
      ssid.trim();
      if (ssid.length() == 0) {
        server.send(400, "application/json", "{\"ok\":false,\"message\":\"Bitte eine WLAN-SSID auswählen oder eingeben.\"}");
        return;
      }

      WiFi.mode(WIFI_AP_STA);
      WiFi.setAutoReconnect(true);
      WiFi.begin(ssid.c_str(), pass.c_str());
      unsigned long started = millis();
      while (WiFi.status() != WL_CONNECTED && millis() - started < 15000) {
        delay(250);
      }

      if (WiFi.status() != WL_CONNECTED) {
        WiFi.disconnect(false);
        server.send(400, "application/json", "{\"ok\":false,\"message\":\"Verbindung fehlgeschlagen. Prüfe Passwort und stelle sicher, dass das WLAN 2,4 GHz nutzt. Zugangsdaten wurden nicht gespeichert.\"}");
        return;
      }

      prefs.begin("wifi", false);
      prefs.putString("ssid", ssid);
      prefs.putString("pass", pass);
      prefs.end();
      server.send(200, "application/json", "{\"ok\":true,\"message\":\"Verbunden! Das Gerät startet neu und verbindet sich künftig automatisch.\"}");
      delay(1200);
      ESP.restart();
    });
    server.onNotFound([]() { server.send_P(200, "text/html", SETUP_HTML); });
  } else {
    server.serveStatic("/", LittleFS, "/index.html");
    server.serveStatic("/index.html", LittleFS, "/index.html");
    server.serveStatic("/style.css", LittleFS, "/style.css");
    server.serveStatic("/app.js", LittleFS, "/app.js");

    server.on("/api/status", HTTP_ANY, []() { setCorsHeaders(); handleSettings(); });
    server.on("/api/settings", HTTP_ANY, []() { setCorsHeaders(); handleSettings(); });
    server.on("/api/test", HTTP_ANY, []() { setCorsHeaders(); handleTest(); });
    server.on("/api/upload", HTTP_POST, []() { setCorsHeaders(); handleUpload(); });
    server.on("/api/events", HTTP_GET, []() { setCorsHeaders(); handleEvents(); });
    server.on("/api/sleep", HTTP_GET, []() { setCorsHeaders(); handleSleep(); });
    server.on("/api/wake", HTTP_GET, []() { setCorsHeaders(); handleWake(); });
    server.on("/api/pwm", HTTP_GET, []() { setCorsHeaders(); handlePwm(); });
    server.on("/api/nvs", HTTP_ANY, []() { setCorsHeaders(); handleNvs(); });
  }

  server.onNotFound([]() {
    setCorsHeaders();
    if (server.method() == HTTP_OPTIONS) { server.send(204); return; }
    if (LittleFS.exists(server.uri())) {
      File f = LittleFS.open(server.uri(), "r");
      server.streamFile(f, "text/plain");
      f.close();
    } else {
      server.send(404, "text/plain", "Datei nicht gefunden.");
    }
  });
  server.begin();
}

void setup() {
  Serial.begin(115200);
  bootTime = millis();

  for (int i = 0; i < PWM_CHANNELS; i++) pwmChannels[i] = {false, pwmPins[i], 0, 0};

  strip.begin();
  strip.clear();
  strip.show();

  if (!LittleFS.begin(true)) Serial.println("[FEHLER] LittleFS konnte nicht gestartet werden!");
  loadSavedAnimation();

  prefs.begin("pixel", true);
  userBrightness = prefs.getUChar("brightness", 140);
  frameDelayMs = constrain(prefs.getUShort("delay", 200), 30, 2000);
  prefs.end();

  prefs.begin("pixel", false);
  uint32_t boots = prefs.getUInt("bootCount", 0) + 1;
  prefs.putUInt("bootCount", boots);
  prefs.end();

  renderCurrentFrame();

  prefs.begin("wifi", true);
  String ssid = prefs.getString("ssid", "");
  String pass = prefs.getString("pass", "");
  prefs.end();

  bool connected = false;
  WiFi.persistent(false);
  if (ssid.length() > 0) {
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    WiFi.begin(ssid.c_str(), pass.c_str());
    Serial.print("[WIFI] Verbinde mit Heimnetz");
    for (int i = 0; i < 20 && WiFi.status() != WL_CONNECTED; i++) {
      delay(500);
      Serial.print(".");
    }
    connected = WiFi.status() == WL_CONNECTED;
  }

  if (connected) {
    Serial.printf("\n[WIFI] Verbunden! IP: %s\n", WiFi.localIP().toString().c_str());
    MDNS.begin("pixel-frame");
    setupWebRoutes(false);
  } else {
    Serial.println("\n[WIFI] Starte Setup-Hotspot: PIXEL-FRAME-SETUP");
    WiFi.mode(WIFI_AP_STA);
    WiFi.setAutoReconnect(true);
    WiFi.softAP("PIXEL-FRAME-SETUP");
    if (ssid.length() > 0) WiFi.begin(ssid.c_str(), pass.c_str());
    provisioningMode = true;
    setupWebRoutes(true);
  }
}

void loop() {
  server.handleClient();

  if (provisioningMode && WiFi.status() == WL_CONNECTED) {
    Serial.printf("[WIFI] Heimnetz nachtraeglich verbunden: %s\n", WiFi.localIP().toString().c_str());
    delay(500);
    ESP.restart();
  }

  if (sleepUntilMs > 0 && millis() >= sleepUntilMs && sleepMode != SLEEP_NONE) {
    sleepMode = SLEEP_NONE;
    sleepUntilMs = 0;
  }

  if (displayMode == 0 && totalFrames > 1) {
    if (millis() - lastFrameTime >= frameDelayMs) {
      lastFrameTime = millis();
      currentFrame = (currentFrame + 1) % totalFrames;
      renderCurrentFrame();
    }
  }

  float targetTemp = 25.0f + (freqMHz / 240.0f) * 12.0f;
  temperatureC += (targetTemp - temperatureC) * 0.02f;
  if (temperatureC > TEMP_WARN_C) {
    freqMHz = 80;
    throttleActive = true;
  } else if (temperatureC < 60) {
    freqMHz = coreLoad1 > 65 ? 240 : (coreLoad1 > 30 ? 160 : 80);
    throttleActive = false;
  }
}
