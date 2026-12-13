'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

/* ============================================================
 * 1. Hardware-Konfiguration (ESP32-S3)
 * ============================================================ */
const HW_CONFIG = Object.freeze({
  PORT: Number(process.env.PIXEL_FRAME_SIM_PORT || 3000),
  BOARD_NAME: 'Waveshare ESP32-S3-RS485-WLED (N16R8)',
  LED_PIN: 16,
  MATRIX_W: 32,
  MATRIX_H: 32,
  NUM_LEDS: 1024,
  BYTES_PER_FRAME: 3072,
  LEGACY_MATRIX_W: 16,
  LEGACY_MATRIX_H: 16,
  LEGACY_BYTES_PER_FRAME: 768,
  SERPENTINE: true, // Provisional inherited default; verify against the matrix datasheet.
  VOLTAGE_V: 5.0,
  PSU_MAX_MA: 6000,
  SOFTWARE_LIMIT_MA: 7500,
  BASE_CURRENT_MA: 180,
  TOTAL_PSRAM_BYTES: 8388608,
  TOTAL_SRAM_BYTES: 524288,          // 512 KB SRAM (520 KB physikalisch)
  TOTAL_FLASH_BYTES: 16777216,       // 16 MB Flash
  PROGRAM_FLASH_BYTES: 1572864,      // ~1,5 MB Firmware-Binary
  MAX_FRAMES: 65535,
  MAX_UPLOAD_BYTES: 8 + (65535 * 3072),
  CORES: 2,
  // DVFS-Stufen der Xtensa LX7 Kerne
  FREQ_STEPS_MHZ: [80, 160, 240],
  SLEEP_FREQ_MHZ: 40,                // Light-Sleep: RTC mit 40 MHz
  AMBIENT_TEMP_C: 25,                // Umgebungstemperatur
  TEMP_WARN_C: 80,                   // Warnschwelle
  PWM_CHANNELS: 8,                   // LEDC-Kanäle
  PWM_PINS: [2, 4, 5, 12, 13, 14, 15, 17],
  PWM_FREQ_MIN: 1,
  PWM_FREQ_MAX: 10000,
});

function getPixelIndex(x, y, serpentine = HW_CONFIG.SERPENTINE) {
  if (!Number.isInteger(x) || !Number.isInteger(y) ||
      x < 0 || x >= HW_CONFIG.MATRIX_W || y < 0 || y >= HW_CONFIG.MATRIX_H) {
    throw new RangeError(`Matrix-Koordinate außerhalb des Bereichs: (${x}, ${y}).`);
  }
  const rowOffset = y * HW_CONFIG.MATRIX_W;
  return rowOffset + (serpentine && (y & 1) ? HW_CONFIG.MATRIX_W - 1 - x : x);
}

function mapFrameToLeds(frame, frameOffset = 8, serpentine = HW_CONFIG.SERPENTINE) {
  if (!Buffer.isBuffer(frame) || frame.length < frameOffset + HW_CONFIG.BYTES_PER_FRAME) {
    throw new Error('PXF-Frame ist unvollständig.');
  }
  const leds = Buffer.alloc(HW_CONFIG.BYTES_PER_FRAME);
  for (let y = 0; y < HW_CONFIG.MATRIX_H; y += 1) {
    for (let x = 0; x < HW_CONFIG.MATRIX_W; x += 1) {
      const source = frameOffset + (y * HW_CONFIG.MATRIX_W + x) * 3;
      const target = getPixelIndex(x, y, serpentine) * 3;
      frame.copy(leds, target, source, source + 3);
    }
  }
  return leds;
}

function migrateLegacyPxf(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) {
    return { ok: false, error: 'Legacy-PXF1-Datei ist kürzer als der 8-Byte-Header.' };
  }
  if (buffer.toString('ascii', 0, 4) !== 'PXF1') {
    return { ok: false, error: 'Legacy-Migration akzeptiert ausschließlich PXF1.' };
  }
  const frames = buffer.readUInt16LE(4);
  const delay = buffer.readUInt16LE(6);
  if (frames === 0 || frames > HW_CONFIG.MAX_FRAMES) {
    return { ok: false, error: `Ungültige Legacy-Frame-Anzahl: ${frames}.` };
  }
  const expectedSize = 8 + frames * HW_CONFIG.LEGACY_BYTES_PER_FRAME;
  if (buffer.length !== expectedSize) {
    return { ok: false, error: `Ungültige Legacy-PXF1-Größe: ${buffer.length} Byte; erwartet werden ${expectedSize} Byte.` };
  }

  const migrated = Buffer.alloc(8 + frames * HW_CONFIG.BYTES_PER_FRAME);
  migrated.write('PXF2', 0, 'ascii');
  migrated.writeUInt16LE(frames, 4);
  migrated.writeUInt16LE(delay, 6);
  const xOffset = (HW_CONFIG.MATRIX_W - HW_CONFIG.LEGACY_MATRIX_W) / 2;
  const yOffset = (HW_CONFIG.MATRIX_H - HW_CONFIG.LEGACY_MATRIX_H) / 2;
  for (let frame = 0; frame < frames; frame += 1) {
    const sourceFrame = 8 + frame * HW_CONFIG.LEGACY_BYTES_PER_FRAME;
    const targetFrame = 8 + frame * HW_CONFIG.BYTES_PER_FRAME;
    for (let y = 0; y < HW_CONFIG.LEGACY_MATRIX_H; y += 1) {
      for (let x = 0; x < HW_CONFIG.LEGACY_MATRIX_W; x += 1) {
        const source = sourceFrame + (y * HW_CONFIG.LEGACY_MATRIX_W + x) * 3;
        const target = targetFrame + ((y + yOffset) * HW_CONFIG.MATRIX_W + x + xOffset) * 3;
        buffer.copy(migrated, target, source, source + 3);
      }
    }
  }
  return { ok: true, frames, delay, size: migrated.length, buffer: migrated };
}

/* ============================================================
 * 2. Simulierter Hardware-Zustand
 * ============================================================ */
const HW_STATE = {
  startTime: Date.now(),
  brightness: 140,
  safeBrightness: 140,
  frameDelayMs: 200,
  currentPxf: Buffer.alloc(0),
  currentPxfFormat: 'PXF2',
  storedPxfBytes: 0,
  lastPeakMa: HW_CONFIG.BASE_CURRENT_MA,
  limiterActive: false,
  totalUploads: 0,
  activeMode: 'ANIMATION',
  // --- Neu: Live-Hardware-Monitor ---
  sleepMode: 'NONE',                 // NONE | LIGHT | DEEP
  sleepUntil: 0,                     // ms-Zeitstempel Auto-Wake
  temperatureC: HW_CONFIG.AMBIENT_TEMP_C,
  coreLoad: [0.04, 0.04],            // relativer CPU-Load Core 0 / 1
  freqMHz: 240,
  throttleActive: false,
  totalBoots: 1,
};

/* ============================================================
 * 3. Web-App- und LittleFS-Speichersimulation
 * ============================================================ */
const EMBEDDED_WEB = {}; // wird unten mit index.html / style.css / app.js befüllt

const STORAGE_SIM = {
  webRoot: null,
  tempPath: path.join(__dirname, 'temp.pxf'),
  currentPath: path.join(__dirname, 'current.pxf'),
  backupPath: path.join(__dirname, 'current.pxf.bak'),
  nvsPath: path.join(__dirname, 'nvs.json'),

  init() {
    // Vorhandenen Web-App-Ordner bevorzugen, sonst eingebettete App ausrollen
    const candidates = [
      path.resolve(__dirname, '..', 'webapp'),
      path.resolve(__dirname, '..', 'data'),
      path.resolve(__dirname, 'webapp'),
      __dirname,
    ];
    this.webRoot = candidates.find((candidate) =>
      fs.existsSync(path.join(candidate, 'index.html')),
    );

    if (!this.webRoot) {
      this.webRoot = path.join(__dirname, 'webapp');
      fs.mkdirSync(this.webRoot, { recursive: true });
    }

    // Fehlende Kern-Dateien aus dem eingebetteten Vorrat nachliefern
    for (const [fileName, content] of Object.entries(EMBEDDED_WEB)) {
      const target = path.join(this.webRoot, fileName);
      if (!fs.existsSync(target)) fs.writeFileSync(target, content);
    }

    if (fs.existsSync(this.currentPath)) {
      const savedPxf = fs.readFileSync(this.currentPath);
      const validation = this.validatePxf(savedPxf);
      if (validation.ok) {
        HW_STATE.currentPxf = savedPxf;
        HW_STATE.currentPxfFormat = 'PXF2';
        HW_STATE.storedPxfBytes = savedPxf.length;
        HW_STATE.frameDelayMs = savedPxf.readUInt16LE(6);
      } else {
        const migration = migrateLegacyPxf(savedPxf);
        if (migration.ok) {
          HW_STATE.currentPxf = migration.buffer;
          HW_STATE.currentPxfFormat = 'PXF1';
          HW_STATE.storedPxfBytes = savedPxf.length;
          HW_STATE.frameDelayMs = migration.delay;
          console.warn(`[STORAGE] Legacy-PXF1 (16x16) mittig in 32x32 geladen; Originaldatei bleibt unverändert.`);
        } else {
          console.warn(`[STORAGE] Gespeicherte PXF-Datei ignoriert: ${validation.error}`);
        }
      }
    }
  },

  validatePxf(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 8) {
      return { ok: false, error: 'PXF-Paket ist kürzer als der 8-Byte-Header.' };
    }

    const magic = buffer.toString('ascii', 0, 4);
    if (magic === 'PXF1') {
      return { ok: false, error: 'PXF1 ist ein Legacy-Format mit 16x16 Pixeln; für Uploads wird PXF2 mit 32x32 Pixeln erwartet.' };
    }
    if (magic !== 'PXF2') {
      return { ok: false, error: `Ungültiger PXF-Header "${magic}"; erwartet wird "PXF2".` };
    }

    const frames = buffer.readUInt16LE(4);
    if (frames === 0 || frames > HW_CONFIG.MAX_FRAMES) {
      return { ok: false, error: `Ungültige Frame-Anzahl: ${frames} (max. ${HW_CONFIG.MAX_FRAMES}).` };
    }
    const expectedSize = 8 + (frames * HW_CONFIG.BYTES_PER_FRAME);
    if (buffer.length !== expectedSize) {
      return {
        ok: false,
        error: `Ungültige PXF-Größe: ${buffer.length} Byte; erwartet werden ${expectedSize} Byte für ${frames} Frames.`,
      };
    }

    return { ok: true, frames, delay: buffer.readUInt16LE(6), size: buffer.length };
  },

  savePxfAtomic(buffer) {
    let tempCreated = false;
    let oldFileMoved = false;

    try {
      fs.writeFileSync(this.tempPath, buffer);
      tempCreated = true;

      const validation = this.validatePxf(buffer);
      if (!validation.ok) {
        fs.rmSync(this.tempPath, { force: true });
        return validation;
      }

      if (fs.existsSync(this.currentPath)) {
        fs.rmSync(this.backupPath, { force: true });
        fs.renameSync(this.currentPath, this.backupPath);
        oldFileMoved = true;
      }

      try {
        fs.renameSync(this.tempPath, this.currentPath);
        tempCreated = false;
      } catch (error) {
        if (oldFileMoved && !fs.existsSync(this.currentPath)) {
          fs.renameSync(this.backupPath, this.currentPath);
          oldFileMoved = false;
        }
        throw error;
      }

      if (oldFileMoved) {
        try {
          fs.rmSync(this.backupPath, { force: true });
        } catch (error) {
          console.warn(`[STORAGE] Neue PXF-Datei gespeichert; Backup-Bereinigung fehlgeschlagen: ${error.message}`);
        }
        oldFileMoved = false;
      }

      return validation;
    } catch (error) {
      if (tempCreated) fs.rmSync(this.tempPath, { force: true });
      if (oldFileMoved && !fs.existsSync(this.currentPath) && fs.existsSync(this.backupPath)) {
        try {
          fs.renameSync(this.backupPath, this.currentPath);
        } catch (restoreError) {
          return {
            ok: false,
            error: `PXF-Speicherung fehlgeschlagen (${error.message}); Wiederherstellung der alten Datei ebenfalls fehlgeschlagen (${restoreError.message}).`,
          };
        }
      }
      return { ok: false, error: `PXF-Datei konnte nicht sicher gespeichert werden: ${error.message}` };
    }
  },

  getWebFile(requestPath) {
    const publicFiles = {
      '/': 'index.html',
      '/index.html': 'index.html',
      '/style.css': 'style.css',
      '/app.js': 'app.js',
    };
    const fileName = publicFiles[requestPath];
    if (!fileName) return null;

    const filePath = path.join(this.webRoot, fileName);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
    return { filePath, fileName };
  },
};

/* ============================================================
 * 4. NVS (Non-Volatile Storage) – Key-Value, über Datei persistent
 * ============================================================ */
const NVS = {
  data: {},

  init() {
    try {
      if (fs.existsSync(STORAGE_SIM.nvsPath)) {
        const parsed = JSON.parse(fs.readFileSync(STORAGE_SIM.nvsPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) this.data = parsed;
      }
    } catch (error) {
      console.warn(`[NVS] Speicherdatei fehlerhaft, NVS wird leer gestartet: ${error.message}`);
      this.data = {};
    }
  },

  save() {
    const tmpPath = STORAGE_SIM.nvsPath + '.tmp';
    fs.writeFileSync(tmpPath, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmpPath, STORAGE_SIM.nvsPath);
  },

  set(key, value) {
    this.data[key] = String(value);
    this.save();
  },

  get(key) {
    return Object.prototype.hasOwnProperty.call(this.data, key) ? this.data[key] : null;
  },

  remove(key) {
    if (!Object.prototype.hasOwnProperty.call(this.data, key)) return false;
    delete this.data[key];
    this.save();
    return true;
  },

  wipe() {
    this.data = {};
    this.save();
  },
};

/* ============================================================
 * 5. Strom-, Leistungs- und Helligkeitsbegrenzer
 * ============================================================ */
const POWER_ENGINE = {
  measurePeak(buffer, brightness) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 8) {
      return { currentMa: HW_CONFIG.BASE_CURRENT_MA, frame: 1 };
    }

    const frames = buffer.readUInt16LE(4);
    let peakMa = HW_CONFIG.BASE_CURRENT_MA;
    let peakFrame = 1;

    for (let frame = 0; frame < frames; frame += 1) {
      let frameMa = HW_CONFIG.BASE_CURRENT_MA;
      const offset = 8 + (frame * HW_CONFIG.BYTES_PER_FRAME);
      let scaledChannels = 0;

      for (let channel = 0; channel < HW_CONFIG.BYTES_PER_FRAME; channel += 1) {
        scaledChannels += (buffer[offset + channel] * brightness * 20) / (255 * 255);
      }
      frameMa += Math.floor(scaledChannels);

      if (frameMa > peakMa) {
        peakMa = frameMa;
        peakFrame = frame + 1;
      }
    }

    return { currentMa: peakMa, frame: peakFrame };
  },

  evaluate(buffer, requestedBrightness = HW_STATE.brightness) {
    const raw = this.measurePeak(buffer, requestedBrightness);
    let safeBrightness = requestedBrightness;
    let limited = raw.currentMa > HW_CONFIG.SOFTWARE_LIMIT_MA;

    if (limited) {
      const availableLedCurrent = HW_CONFIG.SOFTWARE_LIMIT_MA - HW_CONFIG.BASE_CURRENT_MA;
      const requestedLedCurrent = raw.currentMa - HW_CONFIG.BASE_CURRENT_MA;
      safeBrightness = Math.max(
        5,
        Math.floor(requestedBrightness * (availableLedCurrent / requestedLedCurrent)),
      );
    }

    const final = this.measurePeak(buffer, safeBrightness);
    HW_STATE.safeBrightness = safeBrightness;
    HW_STATE.lastPeakMa = final.currentMa;
    HW_STATE.limiterActive = limited;

    return {
      rawPeakMa: raw.currentMa,
      finalMa: final.currentMa,
      peakFrame: raw.frame,
      frameCount: Buffer.isBuffer(buffer) && buffer.length >= 8 ? buffer.readUInt16LE(4) : 0,
      safeBrightness,
      limited,
      watts: (final.currentMa * HW_CONFIG.VOLTAGE_V) / 1000,
      psuLoadPct: (final.currentMa / HW_CONFIG.PSU_MAX_MA) * 100,
    };
  },
};

/* ============================================================
 * 6. Dual-Core Task-Scheduling (xTaskCreatePinnedToCore)
 *    Core 0: WLAN/System – Core 1: Anwendungslogik
 * ============================================================ */
const TASK_SCHEDULER = {
  tasks: [
    // Core 0 – System/WLAN
    { name: 'wifi_stack',     core: 0, prio: 22, state: 'RUNNING', baseLoad: 0.07 },
    { name: 'http_server',    core: 0, prio: 18, state: 'RUNNING', baseLoad: 0.03 },
    { name: 'nvs_daemon',     core: 0, prio: 8,  state: 'BLOCKED', baseLoad: 0.005 },
    // Core 1 – Anwendung
    { name: 'anim_renderer',  core: 1, prio: 20, state: 'RUNNING', baseLoad: 0.0 },
    { name: 'pwm_service',    core: 1, prio: 12, state: 'BLOCKED', baseLoad: 0.0 },
    { name: 'telemetry_task', core: 1, prio: 6,  state: 'BLOCKED', baseLoad: 0.01 },
  ],
  lastHttpActivity: 0,

  notifyHttp() {
    this.lastHttpActivity = Date.now();
  },

  // Soll-Last pro Kern (0..1) aus dem aktuellen Systemzustand ableiten
  targetLoad(core) {
    const now = Date.now();
    if (HW_STATE.sleepMode === 'DEEP') return core === 0 ? 0.01 : 0.0; // nur RTC
    if (HW_STATE.sleepMode === 'LIGHT') return core === 0 ? 0.03 : 0.0;

    if (core === 0) {
      const httpBurst = now - this.lastHttpActivity < 1000 ? 0.12 : 0.0;
      const wifiLoad = 0.05 + Math.min(0.1, HW_STATE.totalUploads * 0.002); // BLE/WLAN-Traffic
      return Math.min(0.95, 0.05 + wifiLoad + httpBurst + (HW_STATE.activeMode === 'LED_TEST' ? 0.06 : 0));
    }

    // Core 1: Rendering hängt an FPS und Datenmenge
    const fps = HW_STATE.frameDelayMs > 0 ? 1000 / HW_STATE.frameDelayMs : 0;
    const frames = HW_STATE.currentPxf.length >= 8 ? HW_STATE.currentPxf.readUInt16LE(4) : 0;
    let load = 0.06; // Idle-Grundlast Core 1
    if (frames > 0) load += Math.min(0.55, fps * 0.11);
    if (HW_STATE.activeMode === 'LED_TEST') load += 0.25;
    load += PWM_CONTROLLER.activeChannels() * 0.03;
    return Math.min(0.97, load);
  },
};

/* ============================================================
 * 7. PWM / LEDC-Controller
 * ============================================================ */
const PWM_CONTROLLER = {
  // channel -> { pin, freqHz, duty8 (0..255), enabled }
  channels: new Map(),

  setChannel(channel, pin, freqHz, duty8) {
    if (!Number.isInteger(channel) || channel < 0 || channel >= HW_CONFIG.PWM_CHANNELS) {
      throw new Error(`Ungültiger LEDC-Kanal ${channel} (0..${HW_CONFIG.PWM_CHANNELS - 1}).`);
    }
    if (!HW_CONFIG.PWM_PINS.includes(pin)) {
      throw new Error(`GPIO ${pin} ist kein PWM-fähiger Pin (${HW_CONFIG.PWM_PINS.join(', ')}).`);
    }
    for (const [ch, cfg] of this.channels) {
      if (ch !== channel && cfg.pin === pin) {
        throw new Error(`GPIO ${pin} wird bereits von LEDC-Kanal ${ch} verwendet.`);
      }
    }
    freqHz = Number(freqHz);
    duty8 = Number(duty8);
    if (!Number.isFinite(freqHz) || freqHz < HW_CONFIG.PWM_FREQ_MIN || freqHz > HW_CONFIG.PWM_FREQ_MAX) {
      throw new Error(`Frequenz außerhalb von ${HW_CONFIG.PWM_FREQ_MIN}..${HW_CONFIG.PWM_FREQ_MAX} Hz.`);
    }
    if (!Number.isFinite(duty8) || duty8 < 0 || duty8 > 255) {
      throw new Error('Duty-Cycle muss zwischen 0 und 255 (8-Bit) liegen.');
    }

    const cfg = { pin, freqHz: Math.round(freqHz), duty8: Math.round(duty8), enabled: duty8 > 0 };
    this.channels.set(channel, cfg);

    const task = TASK_SCHEDULER.tasks.find((t) => t.name === 'pwm_service');
    if (task) task.state = this.activeChannels() > 0 ? 'RUNNING' : 'BLOCKED';
    return cfg;
  },

  stopChannel(channel) {
    if (this.channels.has(channel)) this.channels.delete(channel);
    const task = TASK_SCHEDULER.tasks.find((t) => t.name === 'pwm_service');
    if (task) task.state = this.activeChannels() > 0 ? 'RUNNING' : 'BLOCKED';
  },

  activeChannels() {
    let count = 0;
    for (const cfg of this.channels.values()) if (cfg.enabled) count += 1;
    return count;
  },

  snapshot() {
    const out = [];
    for (let ch = 0; ch < HW_CONFIG.PWM_CHANNELS; ch += 1) {
      const cfg = this.channels.get(ch);
      out.push(cfg ? { channel: ch, ...cfg } : { channel: ch, pin: HW_CONFIG.PWM_PINS[ch], freqHz: 0, duty8: 0, enabled: false });
    }
    return out;
  },
};

/* ============================================================
 * 8. Deep-Sleep & Light-Sleep Modus
 * ============================================================ */
const SLEEP_MANAGER = {
  wakeTimer: null,

  enter(mode, durationMs) {
    if (mode !== 'LIGHT' && mode !== 'DEEP') throw new Error('Modus muss LIGHT oder DEEP sein.');
    if (this.wakeTimer) { clearTimeout(this.wakeTimer); this.wakeTimer = null; }

    HW_STATE.sleepMode = mode;
    HW_STATE.activeMode = mode === 'DEEP' ? 'DEEP_SLEEP' : 'LIGHT_SLEEP';

    // WLAN/Rendering abschalten
    for (const task of TASK_SCHEDULER.tasks) {
      if (task.name !== 'wifi_stack') task.state = 'SUSPENDED';
    }

    if (Number.isFinite(durationMs) && durationMs > 0) {
      HW_STATE.sleepUntil = Date.now() + durationMs;
      this.wakeTimer = setTimeout(() => this.wake('Timer'), durationMs);
    } else {
      HW_STATE.sleepUntil = 0; // nur per GPIO-/externem Interrupt
    }

    const draw = mode === 'DEEP' ? 0.5 : 10; // mA
    console.log(`[SLEEP] ${mode === 'DEEP' ? 'Deep-Sleep' : 'Light-Sleep'} aktiviert` +
      (durationMs > 0 ? ` für ${durationMs} ms` : ' (Wake per GPIO 0 / /api/wake)') +
      ` | ~${draw} mA`);
    TELEMETRY.log(`SYSTEM: ${mode === 'DEEP' ? 'Deep-Sleep' : 'Light-Sleep'} eingetreten, Strom ~${draw} mA`);
    HW_STATE.lastDrawMa = draw;
  },

  wake(source) {
    if (HW_STATE.sleepMode === 'NONE') return;
    if (this.wakeTimer) { clearTimeout(this.wakeTimer); this.wakeTimer = null; }

    HW_STATE.sleepMode = 'NONE';
    HW_STATE.sleepUntil = 0;
    HW_STATE.activeMode = 'ANIMATION';
    for (const task of TASK_SCHEDULER.tasks) {
      if (task.name === 'nvs_daemon' || task.name === 'telemetry_task' || task.name === 'pwm_service') {
        task.state = 'BLOCKED';
      } else {
        task.state = 'RUNNING';
      }
    }

    const bootCount = Number(NVS.get('bootCount') || '0') + 1;
    NVS.set('bootCount', bootCount);
    HW_STATE.totalBoots = bootCount;

    console.log(`[SLEEP] Aufgewacht (Quelle: ${source}) | Boot #${bootCount} (persistiert in NVS)`);
    TELEMETRY.log(`SYSTEM: Wake-up (${source}), Boot #${bootCount}`);
    TELEMETRY.printFullReport(HW_STATE.currentPxf, 'AUS DEM SLEEP AUFGEWACHT');
  },

  // Simulierter GPIO-Wake (z. B. Touch-Sensor an GPIO 4)
  gpioWake() {
    this.wake('GPIO-Interrupt');
  },
};

/* ============================================================
 * 9. Live-Hardware-Monitor (Temperatur, CPU, Frequenz, Speicher)
 * ============================================================ */
const HARDWARE_MONITOR = {
  lastTick: Date.now(),

  // RAM-Auslastung: Firmware-Grundbedarf + Puffer pro Task/Upload
  sramUsage() {
    const frames = HW_STATE.currentPxf.length >= 8 ? HW_STATE.currentPxf.readUInt16LE(4) : 0;
    const baseKb = 178; // BLE/WiFi-Stack, RTOS, Treiber
    const taskKb = TASK_SCHEDULER.tasks.filter((t) => t.state !== 'SUSPENDED').length * 4;
    const animKb = frames > 0 ? 24 : 0;
    const usedBytes = Math.min(HW_CONFIG.TOTAL_SRAM_BYTES, (baseKb + taskKb + animKb) * 1024);
    return { usedBytes, totalBytes: HW_CONFIG.TOTAL_SRAM_BYTES };
  },

  psramUsage() {
    const frames = HW_STATE.currentPxf.length >= 8 ? HW_STATE.currentPxf.readUInt16LE(4) : 0;
    const usedBytes = frames * HW_CONFIG.BYTES_PER_FRAME; // Frame-Buffer in PSRAM
    return { usedBytes, totalBytes: HW_CONFIG.TOTAL_PSRAM_BYTES };
  },

  flashUsage() {
    const pxfBytes = HW_STATE.storedPxfBytes;
    const usedBytes = HW_CONFIG.PROGRAM_FLASH_BYTES + pxfBytes;
    return { usedBytes, totalBytes: HW_CONFIG.TOTAL_FLASH_BYTES, programBytes: HW_CONFIG.PROGRAM_FLASH_BYTES, pxfBytes };
  },

  tick() {
    const now = Date.now();
    const dtSec = Math.min(2, (now - this.lastTick) / 1000);
    this.lastTick = now;

    // Auto-Wake bei abgelaufenem Timer (Sicherheitsnetz)
    if (HW_STATE.sleepUntil > 0 && now >= HW_STATE.sleepUntil && HW_STATE.sleepMode !== 'NONE') {
      SLEEP_MANAGER.wake('Timer');
    }

    // --- CPU-Last: geglättet auf die Zielwerte zusteuern ---
    const alpha = 1 - Math.exp(-dtSec / 0.8); // Zeitkonstante ~0,8 s
    for (let core = 0; core < HW_CONFIG.CORES; core += 1) {
      const target = TASK_SCHEDULER.targetLoad(core);
      HW_STATE.coreLoad[core] += (target - HW_STATE.coreLoad[core]) * alpha;
    }

    // --- Taktfrequenz (DVFS) ---
    const maxLoad = Math.max(HW_STATE.coreLoad[0], HW_STATE.coreLoad[1]);
    if (HW_STATE.sleepMode === 'DEEP') HW_STATE.freqMHz = 0;            // CPU aus, nur RTC
    else if (HW_STATE.sleepMode === 'LIGHT') HW_STATE.freqMHz = HW_CONFIG.SLEEP_FREQ_MHZ;
    else if (HW_STATE.temperatureC > HW_CONFIG.TEMP_WARN_C) {
      HW_STATE.freqMHz = 80;                                            // Thermischer Throttle
      HW_STATE.throttleActive = true;
    } else {
      HW_STATE.throttleActive = false;
      HW_STATE.freqMHz = maxLoad < 0.3 ? 80 : maxLoad < 0.65 ? 160 : 240;
    }

    // --- Chip-Temperatur: thermisches RC-Glied ---
    // Zieltemperatur steigt mit CPU-Last; Deep-Sleep kühlt auf Umgebung ab
    let targetT;
    if (HW_STATE.sleepMode === 'DEEP') targetT = HW_CONFIG.AMBIENT_TEMP_C + 1;
    else if (HW_STATE.sleepMode === 'LIGHT') targetT = HW_CONFIG.AMBIENT_TEMP_C + 3;
    else targetT = HW_CONFIG.AMBIENT_TEMP_C + 12 + maxLoad * 48 + (HW_STATE.throttleActive ? -4 : 0);
    const tauSec = targetT > HW_STATE.temperatureC ? 25 : 70; // heizen schneller als kühlen
    HW_STATE.temperatureC += (targetT - HW_STATE.temperatureC) * (1 - Math.exp(-dtSec / tauSec));

    // --- Gesamtstrom (SoC + LED) ---
    let socMa;
    if (HW_STATE.sleepMode === 'DEEP') socMa = 0.5;
    else if (HW_STATE.sleepMode === 'LIGHT') socMa = 10;
    else socMa = 40 + (HW_STATE.freqMHz / 240) * 200 * maxLoad; // 40..~240 mA
    const ledMa = HW_STATE.sleepMode === 'NONE' ? HW_STATE.lastPeakMa : 0;
    HW_STATE.totalDrawMa = socMa + ledMa;
  },

  snapshot() {
    const sram = this.sramUsage();
    const psram = this.psramUsage();
    const flash = this.flashUsage();
    return {
      sleepMode: HW_STATE.sleepMode,
      sleepUntil: HW_STATE.sleepUntil,
      temperatureC: Number(HW_STATE.temperatureC.toFixed(1)),
      tempWarning: HW_STATE.temperatureC > HW_CONFIG.TEMP_WARN_C,
      coreLoad: HW_STATE.coreLoad.map((v) => Number((v * 100).toFixed(1))),
      freqMHz: HW_STATE.freqMHz,
      throttleActive: HW_STATE.throttleActive,
      sram: { usedKb: Math.round(sram.usedBytes / 1024), totalKb: sram.totalBytes / 1024 },
      psram: { usedKb: Math.round(psram.usedBytes / 1024), totalKb: psram.totalBytes / 1024 },
      flash: {
        usedKb: Math.round(flash.usedBytes / 1024),
        totalKb: flash.totalBytes / 1024,
        programKb: Math.round(flash.programBytes / 1024),
        pxfKb: Math.round(flash.pxfBytes / 1024),
      },
      totalDrawMa: Number((HW_STATE.totalDrawMa || 0).toFixed(1)),
      tasks: TASK_SCHEDULER.tasks.map((t) => ({ ...t })),
      pwm: PWM_CONTROLLER.snapshot(),
      nvs: { ...NVS.data },
      activeMode: HW_STATE.activeMode,
    };
  },
};

/* ============================================================
 * 10. Terminal-Telemetrie + serieller Monitor
 * ============================================================ */
const SERIAL_LOG = []; // Ringpuffer für den seriellen Monitor (letzte 200 Einträge)

const TELEMETRY = {
  log(message) {
    const stamp = new Date().toISOString().substr(11, 8);
    SERIAL_LOG.push({ t: stamp, msg: message });
    if (SERIAL_LOG.length > 200) SERIAL_LOG.shift();
    EVENT_BUS.emit('log', { t: stamp, msg: message });
  },

  printBanner() {
    console.log('==============================================================');
    console.log('          PIXEL FRAME | ESP32-S3 HARDWARE-SIMULATOR');
    console.log('==============================================================');
    console.log(`Board:      ${HW_CONFIG.BOARD_NAME}`);
    console.log(`Matrix:     ${HW_CONFIG.MATRIX_W}x${HW_CONFIG.MATRIX_H} WS2812B | GPIO ${HW_CONFIG.LED_PIN} | Serpentine: ${HW_CONFIG.SERPENTINE ? 'Ja' : 'Nein'}`);
    console.log('Hinweis: Physische Orientierung und Datenrichtung am Herstellerdatenblatt prüfen.');
    console.log(`CPU:        Dual-Core Xtensa LX7 @ 80/160/240 MHz | Deep-/Light-Sleep`);
    console.log(`PWM:        ${HW_CONFIG.PWM_CHANNELS} LEDC-Kanäle an GPIO ${HW_CONFIG.PWM_PINS.join('/')}`);
    console.log(`Netzteil:   ${HW_CONFIG.VOLTAGE_V.toFixed(1)} V / ${HW_CONFIG.PSU_MAX_MA} mA | Softwarelimit: ${HW_CONFIG.SOFTWARE_LIMIT_MA} mA (Schätzung, kein Schutz)`);
    console.log(`Speicher:   Flash ${(HW_CONFIG.TOTAL_FLASH_BYTES / 1048576).toFixed(0)} MB | SRAM ${(HW_CONFIG.TOTAL_SRAM_BYTES / 1024)} KB | PSRAM ${(HW_CONFIG.TOTAL_PSRAM_BYTES / 1048576).toFixed(0)} MB`);
    console.log(`Web-App:    http://localhost:${HW_CONFIG.PORT}`);
    console.log(`Web-Dateien: ${STORAGE_SIM.webRoot}`);
    console.log('==============================================================\n');
  },

  printFullReport(buffer, reason) {
    const hasPxf = Buffer.isBuffer(buffer) && buffer.length >= 8;
    const frames = hasPxf ? buffer.readUInt16LE(4) : 0;
    const delay = hasPxf ? buffer.readUInt16LE(6) : HW_STATE.frameDelayMs;
    const power = POWER_ENGINE.evaluate(buffer, HW_STATE.brightness);
    const frameBytes = frames * HW_CONFIG.BYTES_PER_FRAME;
    const flashBytes = hasPxf ? HW_STATE.storedPxfBytes : 0;
    const fps = delay > 0 ? 1000 / delay : 0;
    const psramPercent = (frameBytes / HW_CONFIG.TOTAL_PSRAM_BYTES) * 100;
    const flashPercent = (flashBytes / HW_CONFIG.TOTAL_FLASH_BYTES) * 100;

    console.log(`\n+-- ${reason} ${'-'.repeat(Math.max(1, 52 - reason.length))}`);
    console.log('| HARDWARE & SPEICHER');
    const format = HW_STATE.currentPxfFormat === 'PXF1' ? 'PXF1 Legacy (in RAM erweitert)' : 'PXF2';
    console.log(`| Datei:       ${hasPxf ? `${flashBytes} Byte (${(flashBytes / 1024).toFixed(2)} KB) | ${format}, ${frames} Frame(s), ${delay} ms, ${fps.toFixed(2)} FPS` : 'Noch kein PXF-Bild gespeichert'}`);
    console.log(`| Flash:       ${(flashBytes / 1024).toFixed(2)} / ${(HW_CONFIG.TOTAL_FLASH_BYTES / 1024).toFixed(0)} KB (${flashPercent.toFixed(4)}%)`);
    console.log(`| PSRAM:       ${(frameBytes / 1024).toFixed(2)} / ${(HW_CONFIG.TOTAL_PSRAM_BYTES / 1024).toFixed(0)} KB (${psramPercent.toFixed(4)}%)`);
    console.log('| STROM & SCHUTZ');
    console.log(`| Helligkeit:  ${HW_STATE.brightness}/255 angefordert -> ${power.safeBrightness}/255 effektiv`);
    console.log(`| Stromschätzung: ${power.finalMa.toFixed(2)} mA${hasPxf ? ` | Frame ${power.peakFrame}` : ''} | ${(power.watts).toFixed(2)} W`);
    console.log(`| Netzteil:    ${power.psuLoadPct.toFixed(2)}% von ${HW_CONFIG.PSU_MAX_MA} mA (${(HW_CONFIG.PSU_MAX_MA - power.finalMa).toFixed(2)} mA Reserve)`);
    console.log(`| Softwarelimit: ${power.limited ? `AKTIV (vorher ${power.rawPeakMa.toFixed(2)} mA)` : 'INAKTIV'} | kein elektrischer Schutz`);
    console.log('| FRAME 1 (R=Rot, G=Grün, B=Blau, #=hell, +=Farbe, .=aus)');

    if (hasPxf) this.printAsciiPreview(buffer);
    else console.log('|   (keine Vorschau vorhanden)');

    console.log('+--------------------------------------------------------------\n');
    this.log(`PXF: ${reason} | ${frames} Frames @ ${delay} ms | ${power.finalMa.toFixed(1)} mA`);
  },

  printAsciiPreview(buffer) {
    const ledFrame = mapFrameToLeds(buffer);
    for (let y = 0; y < HW_CONFIG.MATRIX_H; y += 1) {
      let row = '|   ';
      for (let x = 0; x < HW_CONFIG.MATRIX_W; x += 1) {
        const offset = getPixelIndex(x, y) * 3;
        const red = ledFrame[offset];
        const green = ledFrame[offset + 1];
        const blue = ledFrame[offset + 2];
        const luminance = red + green + blue;

        if (luminance === 0) row += '. ';
        else if (red > green + 60 && red > blue + 60) row += 'R ';
        else if (green > red + 60 && green > blue + 60) row += 'G ';
        else if (blue > red + 60 && blue > green + 60) row += 'B ';
        else if (luminance > 550) row += '# ';
        else row += '+ ';
      }
      console.log(row);
    }
  },
};

/* ============================================================
 * 11. SSE-Eventbus (Live-Updates an das Web-Dashboard)
 * ============================================================ */
const EVENT_BUS = {
  clients: new Set(),

  addClient(response) {
    this.clients.add(response);
    response.on('close', () => this.clients.delete(response));
  },

  emit(event, data) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of this.clients) {
      try { client.write(frame); } catch { this.clients.delete(client); }
    }
  },
};

/* ============================================================
 * 12. HTTP-Server und API
 * ============================================================ */
const API_SERVER = {
  setCorsHeaders(response) {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  },

  sendJson(response, statusCode, data) {
    response.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(data));
  },

  sendError(response, statusCode, message) {
    response.writeHead(statusCode, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end(message);
  },

  readBody(request, maxBytes) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let settled = false;

      request.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          settled = true;
          reject(new Error(`Anfrage überschreitet das Limit von ${maxBytes} Byte.`));
          request.resume();
          return;
        }
        chunks.push(chunk);
      });

      request.on('end', () => {
        if (!settled) resolve(Buffer.concat(chunks, size));
      });
      request.on('error', (error) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      });
    });
  },

  parseSettings(url, body) {
    const settings = {};

    if (url.searchParams.has('b')) settings.brightness = url.searchParams.get('b');
    if (url.searchParams.has('s')) settings.delay = url.searchParams.get('s');

    if (body && body.length > 0) {
      let parsed;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        throw new Error('Einstellungen enthalten kein gültiges JSON.');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Einstellungen müssen als JSON-Objekt gesendet werden.');
      }
      if (Object.prototype.hasOwnProperty.call(parsed, 'brightness')) settings.brightness = parsed.brightness;
      if (Object.prototype.hasOwnProperty.call(parsed, 'delay')) settings.delay = parsed.delay;
      if (Object.prototype.hasOwnProperty.call(parsed, 'speed')) settings.delay = parsed.speed;
    }

    for (const [key, min, max] of [['brightness', 5, 255], ['delay', 30, 2000]]) {
      if (settings[key] === undefined) continue;
      const value = Number(settings[key]);
      if (!Number.isFinite(value) || !Number.isInteger(value)) {
        throw new Error(`Ungültiger Wert für ${key}; erwartet wird eine ganze Zahl.`);
      }
      settings[key] = Math.max(min, Math.min(max, value));
    }

    return settings;
  },

  getStatus() {
    const pxf = HW_STATE.currentPxf;
    const frameCount = pxf.length >= 8 ? pxf.readUInt16LE(4) : 0;
    const psramUsedBytes = frameCount * HW_CONFIG.BYTES_PER_FRAME;
    return {
      status: 'online',
      board: HW_CONFIG.BOARD_NAME,
      matrix: {
        width: HW_CONFIG.MATRIX_W,
        height: HW_CONFIG.MATRIX_H,
        leds: HW_CONFIG.NUM_LEDS,
        bytesPerFrame: HW_CONFIG.BYTES_PER_FRAME,
        serpentine: HW_CONFIG.SERPENTINE,
      },
      uptimeSec: Math.floor((Date.now() - HW_STATE.startTime) / 1000),
      brightness: HW_STATE.brightness,
      safeBrightness: HW_STATE.safeBrightness,
      frameDelayMs: HW_STATE.frameDelayMs,
      currentMa: Number(HW_STATE.lastPeakMa.toFixed(2)),
      currentIsEstimate: true,
      limiterActive: HW_STATE.limiterActive,
      totalUploads: HW_STATE.totalUploads,
      flashUsedBytes: HW_STATE.storedPxfBytes,
      psramUsedBytes,
      freeHeap: HW_CONFIG.TOTAL_PSRAM_BYTES - psramUsedBytes,
      hardware: HARDWARE_MONITOR.snapshot(),
    };
  },

  async handleSettings(request, response, url) {
    if (request.method !== 'GET' && request.method !== 'POST') {
      response.setHeader('Allow', 'GET, POST, OPTIONS');
      this.sendError(response, 405, 'Methode nicht erlaubt.');
      return;
    }

    let body = Buffer.alloc(0);
    if (request.method === 'POST') {
      try {
        body = await this.readBody(request, 64 * 1024);
      } catch (error) {
        this.sendError(response, 413, error.message);
        return;
      }
    }

    let settings;
    try {
      settings = this.parseSettings(url, body);
    } catch (error) {
      this.sendError(response, 400, error.message);
      return;
    }

    let brightnessChanged = false;
    if (settings.brightness !== undefined && settings.brightness !== HW_STATE.brightness) {
      HW_STATE.brightness = settings.brightness;
      brightnessChanged = true;
    }
    if (settings.delay !== undefined && settings.delay !== HW_STATE.frameDelayMs) {
      HW_STATE.frameDelayMs = settings.delay;
      console.log(`[TIMER] Frame-Geschwindigkeit: ${settings.delay} ms (${(1000 / settings.delay).toFixed(2)} FPS)`);
    }

    HW_STATE.activeMode = 'ANIMATION';
    if (brightnessChanged) {
      TELEMETRY.printFullReport(HW_STATE.currentPxf, 'HELLIGKEIT GEÄNDERT');
    }
    this.sendJson(response, 200, this.getStatus());
  },

  async handleUpload(request, response) {
    let buffer;
    try {
      buffer = await this.readBody(request, HW_CONFIG.MAX_UPLOAD_BYTES);
    } catch (error) {
      this.sendError(response, 413, error.message);
      return;
    }

    const result = STORAGE_SIM.savePxfAtomic(buffer);
    if (!result.ok) {
      console.warn(`[UPLOAD] Abgelehnt: ${result.error}`);
      this.sendError(response, 400, result.error);
      return;
    }

    // Upload wirkt wie ein Interrupt: Gerät weckt aus dem Sleep auf
    if (HW_STATE.sleepMode !== 'NONE') SLEEP_MANAGER.wake('PXF-Upload (Interrupt)');

    HW_STATE.currentPxf = buffer;
    HW_STATE.currentPxfFormat = 'PXF2';
    HW_STATE.storedPxfBytes = buffer.length;
    HW_STATE.frameDelayMs = result.delay;
    HW_STATE.totalUploads += 1;
    HW_STATE.activeMode = 'ANIMATION';
    TELEMETRY.printFullReport(buffer, `UPLOAD #${HW_STATE.totalUploads}`);
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('GESPEICHERT');
  },

  handleEvents(request, response) {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    response.write(`event: telemetry\ndata: ${JSON.stringify(HARDWARE_MONITOR.snapshot())}\n\n`);
    response.write(`event: status\ndata: ${JSON.stringify(this.getStatus())}\n\n`);
    response.write(`event: log-history\ndata: ${JSON.stringify(SERIAL_LOG.slice(-50))}\n\n`);
    EVENT_BUS.addClient(response);
  },

  handleSleep(request, response, url) {
    const mode = (url.searchParams.get('mode') || 'DEEP').toUpperCase();
    const durationMs = Number(url.searchParams.get('duration') || 0);
    try {
      SLEEP_MANAGER.enter(mode, durationMs);
    } catch (error) {
      this.sendError(response, 400, error.message);
      return;
    }
    this.sendJson(response, 200, { sleepMode: HW_STATE.sleepMode, sleepUntil: HW_STATE.sleepUntil });
  },

  handlePwm(request, response, url) {
    const channel = Number(url.searchParams.get('channel') ?? url.searchParams.get('ch') ?? 0);
    const pin = Number(url.searchParams.get('pin') ?? HW_CONFIG.PWM_PINS[channel] ?? HW_CONFIG.PWM_PINS[0]);
    const freq = Number(url.searchParams.get('freq') ?? 1000);
    const duty = Number(url.searchParams.get('duty') ?? 128);

    try {
      const cfg = PWM_CONTROLLER.setChannel(channel, pin, freq, duty);
      console.log(`[PWM] LEDC ch${channel} | GPIO ${pin} | ${cfg.freqHz} Hz | Duty ${cfg.duty8}/255 (${Math.round(cfg.duty8 / 2.55)}%)`);
      TELEMETRY.log(`LEDC: Kanal ${channel}, GPIO ${pin}, ${cfg.freqHz} Hz, Duty ${cfg.duty8}/255`);
      this.sendJson(response, 200, { ok: true, channel, ...cfg });
    } catch (error) {
      this.sendError(response, 400, error.message);
    }
  },

  handleNvs(request, response, url) {
    if (request.method === 'GET') {
      this.sendJson(response, 200, { entries: NVS.data });
      return;
    }

    if (request.method === 'DELETE') {
      const key = url.searchParams.get('key');
      if (!key) { this.sendError(response, 400, 'Parameter "key" fehlt.'); return; }
      if (!NVS.remove(key)) { this.sendError(response, 404, `Schlüssel "${key}" nicht gefunden.`); return; }
      TELEMETRY.log(`NVS: Schlüssel "${key}" gelöscht`);
      this.sendJson(response, 200, { ok: true, entries: NVS.data });
      return;
    }

    if (request.method === 'POST') {
      this.readBody(request, 64 * 1024).then((raw) => {
        let parsed;
        try {
          parsed = JSON.parse(raw.toString('utf8'));
        } catch {
          this.sendError(response, 400, 'NVS-Anfrage enthält kein gültiges JSON.');
          return;
        }
        const key = parsed.key;
        const value = parsed.value;
        if (!key || typeof key !== 'string' || key.length > 32) {
          this.sendError(response, 400, 'Schlüssel muss ein String mit max. 32 Zeichen sein (NVS-Limit).');
          return;
        }
        NVS.set(key, value);
        TELEMETRY.log(`NVS: ${key} = ${value}`);
        this.sendJson(response, 200, { ok: true, entries: NVS.data });
      }).catch((error) => this.sendError(response, 413, error.message));
      return;
    }

    response.setHeader('Allow', 'GET, POST, DELETE, OPTIONS');
    this.sendError(response, 405, 'Methode nicht erlaubt.');
  },

  handleRequest(request, response) {
    this.setCorsHeaders(response);
    TASK_SCHEDULER.notifyHttp();

    if (request.method === 'OPTIONS') {
      response.writeHead(204);
      response.end();
      return;
    }

    let url;
    try {
      url = new URL(request.url, `http://localhost:${HW_CONFIG.PORT}`);
    } catch {
      this.sendError(response, 400, 'Ungültige URL.');
      return;
    }

    if (url.pathname === '/api/settings' || url.pathname === '/api/status') {
      void this.handleSettings(request, response, url);
      return;
    }

    if (url.pathname === '/api/events') {
      this.handleEvents(request, response, url);
      return;
    }

    if (url.pathname === '/api/sleep') {
      this.handleSleep(request, response, url);
      return;
    }

    if (url.pathname === '/api/wake') {
      SLEEP_MANAGER.gpioWake();
      this.sendJson(response, 200, { awake: HW_STATE.sleepMode === 'NONE' });
      return;
    }

    if (url.pathname === '/api/pwm') {
      this.handlePwm(request, response, url);
      return;
    }

    if (url.pathname === '/api/nvs') {
      void this.handleNvs(request, response, url);
      return;
    }

    if (url.pathname === '/api/test') {
      if (request.method !== 'GET' && request.method !== 'POST') {
        response.setHeader('Allow', 'GET, POST, OPTIONS');
        this.sendError(response, 405, 'Methode nicht erlaubt.');
        return;
      }
      request.resume();
      HW_STATE.activeMode = 'LED_TEST';
      console.log(`[HARDWARE-TEST] RGB-Test für ${HW_CONFIG.NUM_LEDS} LEDs | GPIO ${HW_CONFIG.LED_PIN}`);
      TELEMETRY.log(`TEST: RGB-Lauf über ${HW_CONFIG.NUM_LEDS} LEDs (GPIO ${HW_CONFIG.LED_PIN})`);
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('TEST OK');
      return;
    }

    if (url.pathname === '/api/upload') {
      if (request.method !== 'POST') {
        response.setHeader('Allow', 'POST, OPTIONS');
        this.sendError(response, 405, 'PXF-Upload erfordert POST.');
        return;
      }
      void this.handleUpload(request, response);
      return;
    }

    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET, OPTIONS');
      this.sendError(response, 405, 'Methode nicht erlaubt.');
      return;
    }

    const webFile = STORAGE_SIM.getWebFile(url.pathname);
    if (!webFile) {
      this.sendError(response, 404, 'Datei nicht gefunden.');
      return;
    }

    const contentTypes = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
    };
    response.writeHead(200, { 'Content-Type': contentTypes[path.extname(webFile.fileName)] });
    const stream = fs.createReadStream(webFile.filePath);
    stream.on('error', (error) => {
      console.error(`[HTTP] Datei konnte nicht gelesen werden: ${error.message}`);
      if (!response.headersSent) this.sendError(response, 500, 'Datei konnte nicht gelesen werden.');
      else response.destroy(error);
    });
    stream.pipe(response);
  },

  start() {
    STORAGE_SIM.init();
    NVS.init();
    HW_STATE.totalBoots = Number(NVS.get('bootCount') || '1');
    TELEMETRY.printBanner();
    TELEMETRY.log(`BOOT #${HW_STATE.totalBoots} – Simulator gestartet`);

    const server = http.createServer((request, response) => {
      this.handleRequest(request, response);
    });

    server.on('error', (error) => {
      console.error(`[SERVER] HTTP-Serverfehler: ${error.message}`);
      process.exitCode = 1;
    });

    server.listen(HW_CONFIG.PORT, () => {
      console.log(`[SERVER] Lauscht auf http://localhost:${HW_CONFIG.PORT}`);
      if (HW_STATE.currentPxf.length > 0) {
        TELEMETRY.printFullReport(HW_STATE.currentPxf, 'GESPEICHERTE DATEI GELADEN');
      }
    });

    // Simulationstakt: 2 Hz für Live-Telemetrie + Plotter
    setInterval(() => {
      HARDWARE_MONITOR.tick();
      EVENT_BUS.emit('telemetry', HARDWARE_MONITOR.snapshot());
      EVENT_BUS.emit('status', this.getStatus());
    }, 500);

    // Stromspur für den seriellen Plotter bei jedem Takt mitloggen
    setInterval(() => {
      TELEMETRY.log(`TELEM: T=${HW_STATE.temperatureC.toFixed(1)}C | Core0=${(HW_STATE.coreLoad[0] * 100).toFixed(0)}% | Core1=${(HW_STATE.coreLoad[1] * 100).toFixed(0)}% | ${HW_STATE.freqMHz} MHz | ${HW_STATE.totalDrawMa.toFixed(1)} mA`);
    }, 5000);
  },
};

/* ============================================================
 * 13. Eingebettete Web-App (Fallback, wird beim Start in ./webapp
 *     ausgerollt, falls dort keine index.html existiert)
 * ============================================================ */
EMBEDDED_WEB['index.html'] = `<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ESP32-S3 Hardware-Simulator</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
<header>
  <h1>ESP32-S3 Hardware-Simulator</h1>
  <div class="statusbar">
    <span id="mode-badge" class="badge">BOOT</span>
    <span id="temp-badge" class="badge">-- &deg;C</span>
    <span id="freq-badge" class="badge">-- MHz</span>
    <span id="draw-badge" class="badge">-- mA</span>
    <span id="conn-badge" class="badge ok">VERBUNDEN</span>
  </div>
</header>

<main class="grid">
  <section class="panel" id="panel-monitor">
    <h2>Hardware-Monitor</h2>
    <div class="meter-block">
      <div class="meter-label"><span>Chip-Temperatur</span><span id="temp-val">-- &deg;C</span></div>
      <div class="meter"><div class="meter-fill" id="temp-bar"></div></div>
      <div class="warn" id="temp-warn" hidden>&#9888; &Uuml;berhitzung &gt; 80 &deg;C &ndash; Throttling aktiv!</div>
    </div>
    <div class="meter-block">
      <div class="meter-label"><span>Core 0 (WLAN/System)</span><span id="core0-val">--%</span></div>
      <div class="meter"><div class="meter-fill core0" id="core0-bar"></div></div>
    </div>
    <div class="meter-block">
      <div class="meter-label"><span>Core 1 (Anwendung)</span><span id="core1-val">--%</span></div>
      <div class="meter"><div class="meter-fill core1" id="core1-bar"></div></div>
    </div>
    <div class="meter-block">
      <div class="meter-label"><span>SRAM</span><span id="sram-val">--</span></div>
      <div class="meter"><div class="meter-fill sram" id="sram-bar"></div></div>
    </div>
    <div class="meter-block">
      <div class="meter-label"><span>PSRAM</span><span id="psram-val">--</span></div>
      <div class="meter"><div class="meter-fill psram" id="psram-bar"></div></div>
    </div>
    <div class="meter-block">
      <div class="meter-label"><span>Flash (Programm + PXF)</span><span id="flash-val">--</span></div>
      <div class="meter"><div class="meter-fill flash" id="flash-bar"></div></div>
    </div>
    <p class="hint">Taktfrequenz (DVFS): <strong id="freq-val">-- MHz</strong> &nbsp;|&nbsp; Gesamtstrom: <strong id="draw-val">-- mA</strong> &nbsp;|&nbsp; Uptime: <strong id="uptime-val">--</strong></p>
  </section>

  <section class="panel" id="panel-tasks">
    <h2>Task-Scheduler (xTaskCreatePinnedToCore)</h2>
    <table class="tasks">
      <thead><tr><th>Task</th><th>Core</th><th>Prio</th><th>Status</th></tr></thead>
      <tbody id="tasks-body"></tbody>
    </table>
  </section>

  <section class="panel" id="panel-led">
    <h2>LED-Matrix (32&times;32 WS2812B)</h2>
    <div class="row">
      <label>Helligkeit <span id="bri-val">140</span>/255</label>
      <input type="range" id="bri-slider" min="5" max="255" value="140">
    </div>
    <div class="row">
      <label>Frame-Delay <span id="fps-val">200</span> ms (<span id="fps-calc">5.0</span> FPS)</label>
      <input type="range" id="fps-slider" min="30" max="2000" value="200">
    </div>
    <div class="row btn-row">
      <label class="file-btn">PXF hochladen<input type="file" id="pxf-file" accept=".pxf" hidden></label>
      <button id="led-test">RGB-Test</button>
      <span id="upload-info" class="hint"></span>
    </div>
    <canvas id="matrix-preview" width="256" height="256"></canvas>
  </section>

  <section class="panel" id="panel-pwm">
    <h2>PWM / LEDC-Controller</h2>
    <div class="row">
      <label>Kanal</label>
      <select id="pwm-channel"></select>
      <label>Pin</label>
      <select id="pwm-pin"></select>
    </div>
    <div class="row">
      <label>Frequenz <span id="pwm-freq-val">1000</span> Hz</label>
      <input type="range" id="pwm-freq" min="1" max="10000" value="1000">
    </div>
    <div class="row">
      <label>Duty-Cycle <span id="pwm-duty-val">128</span>/255 (<span id="pwm-duty-pct">50</span>%)</label>
      <input type="range" id="pwm-duty" min="0" max="255" value="128">
    </div>
    <div class="row btn-row">
      <button id="pwm-apply">Kanal setzen</button>
      <button id="pwm-stop" class="danger">Kanal stoppen</button>
    </div>
    <canvas id="pwm-scope" width="320" height="120"></canvas>
    <div class="meter-block">
      <div class="meter-label"><span>Helligkeit (Duty)</span><span id="pwm-pct-val">50%</span></div>
      <div class="meter"><div class="meter-fill pwm" id="pwm-pct-bar"></div></div>
    </div>
  </section>

  <section class="panel" id="panel-sleep">
    <h2>Stromspar-Modi</h2>
    <div class="row">
      <label>Dauer (ms, 0 = endlos)</label>
      <input type="number" id="sleep-duration" value="10000" min="0" step="1000">
    </div>
    <div class="row btn-row">
      <button id="sleep-light">Light-Sleep</button>
      <button id="sleep-deep" class="danger">Deep-Sleep</button>
      <button id="wake-btn">Wake (GPIO-Int)</button>
    </div>
    <p class="hint" id="sleep-state">Aktiver Modus: NONE</p>
  </section>

  <section class="panel" id="panel-nvs">
    <h2>NVS (Non-Volatile Storage)</h2>
    <table class="tasks">
      <thead><tr><th>Schl&uuml;ssel</th><th>Wert</th><th></th></tr></thead>
      <tbody id="nvs-body"></tbody>
    </table>
    <div class="row">
      <input type="text" id="nvs-key" placeholder="Schl&uuml;ssel" maxlength="32">
      <input type="text" id="nvs-value" placeholder="Wert">
      <button id="nvs-set">Setzen</button>
    </div>
    <p class="hint">Werte &uuml;berleben einen Neustart des Simulators (gespeichert in nvs.json).</p>
  </section>

  <section class="panel wide" id="panel-serial">
    <h2>Serieller Plotter &amp; Monitor (UART0)</h2>
    <div class="row">
      <label>Kan&auml;le:</label>
      <label><input type="checkbox" class="plot-ch" value="temperatureC" checked> Temperatur</label>
      <label><input type="checkbox" class="plot-ch" value="core0" checked> Core 0</label>
      <label><input type="checkbox" class="plot-ch" value="core1" checked> Core 1</label>
      <label><input type="checkbox" class="plot-ch" value="freqMHz"> Frequenz</label>
      <label><input type="checkbox" class="plot-ch" value="totalDrawMa"> Strom</label>
    </div>
    <canvas id="plot" width="720" height="220"></canvas>
    <div id="serial-log" class="serial-log"></div>
  </section>
</main>

<script src="app.js"></script>
</body>
</html>`;

EMBEDDED_WEB['style.css'] = `*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Segoe UI',system-ui,sans-serif;background:#14161c;color:#d8dce6;padding:16px}
header{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;margin-bottom:16px}
h1{font-size:1.25rem;color:#7dd3fc}
.statusbar{display:flex;gap:8px;flex-wrap:wrap}
.badge{background:#232733;border-radius:6px;padding:4px 10px;font-size:.8rem;font-variant-numeric:tabular-nums}
.badge.ok{background:#14532d;color:#86efac}
.badge.warn{background:#7f1d1d;color:#fca5a5}
.badge.hot{background:#7f1d1d;color:#fff;animation:blink 1s infinite}
@keyframes blink{50%{opacity:.5}}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:16px}
.panel{background:#1c1f2b;border:1px solid #2a2e3d;border-radius:10px;padding:16px}
.panel.wide{grid-column:1/-1}
.panel h2{font-size:.95rem;color:#93c5fd;margin-bottom:12px;text-transform:uppercase;letter-spacing:.05em}
.meter-block{margin-bottom:10px}
.meter-label{display:flex;justify-content:space-between;font-size:.8rem;margin-bottom:3px}
.meter{background:#12141b;border-radius:4px;height:10px;overflow:hidden}
.meter-fill{height:100%;width:0;background:linear-gradient(90deg,#f59e0b,#ef4444);transition:width .4s}
.meter-fill.core0{background:#38bdf8}
.meter-fill.core1{background:#a78bfa}
.meter-fill.sram{background:#34d399}
.meter-fill.psram{background:#fbbf24}
.meter-fill.flash{background:#94a3b8}
.meter-fill.pwm{background:#fb923c}
.warn{color:#fca5a5;font-size:.78rem;margin-top:4px}
.row{display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap}
.row label{font-size:.82rem;color:#9aa3b5}
input[type=range]{flex:1;accent-color:#38bdf8}
input[type=number],input[type=text],select{background:#12141b;border:1px solid #2a2e3d;color:#d8dce6;border-radius:6px;padding:6px 8px;font-size:.82rem}
button,.file-btn{background:#2563eb;color:#fff;border:0;border-radius:6px;padding:7px 14px;font-size:.82rem;cursor:pointer}
button:hover,.file-btn:hover{background:#1d4ed8}
button.danger{background:#b91c1c}
button.danger:hover{background:#991b1b}
.hint{font-size:.75rem;color:#6b7280;margin-top:8px}
.tasks{width:100%;border-collapse:collapse;font-size:.8rem}
.tasks th{text-align:left;color:#6b7280;padding:4px 6px;border-bottom:1px solid #2a2e3d;font-weight:600}
.tasks td{padding:4px 6px;border-bottom:1px solid #222634;font-variant-numeric:tabular-nums}
.st-RUNNING{color:#86efac}.st-BLOCKED{color:#9aa3b5}.st-SUSPENDED{color:#f59e0b}
#matrix-preview,#pwm-scope,#plot{background:#0b0d12;border:1px solid #2a2e3d;border-radius:6px;width:100%;image-rendering:pixelated}
#matrix-preview{max-width:256px}
#pwm-scope{max-width:320px}
.serial-log{background:#0b0d12;border:1px solid #2a2e3d;border-radius:6px;height:160px;overflow-y:auto;font-family:Consolas,monospace;font-size:.72rem;padding:8px;margin-top:10px}
.serial-log div{white-space:pre-wrap;padding:1px 0}
.serial-log .t{color:#565f73;margin-right:8px}`;

EMBEDDED_WEB['app.js'] = `(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var PWM_PINS = [2, 4, 5, 12, 13, 14, 15, 17];
  var history = []; // Ringpuffer fuer Plotter (max. 240 Punkte)

  function setBar(id, pct) { $(id).style.width = Math.max(0, Math.min(100, pct)) + '%'; }
  function setText(id, txt) { $(id).textContent = txt; }

  /* ---------- SSE: Live-Daten vom Simulator ---------- */
  var es = new EventSource('/api/events');
  es.onerror = function () {
    var b = $('conn-badge');
    b.textContent = 'GETRENNT';
    b.className = 'badge warn';
  };
  es.onopen = function () {
    var b = $('conn-badge');
    b.textContent = 'VERBUNDEN';
    b.className = 'badge ok';
  };
  es.addEventListener('telemetry', function (e) { onTelemetry(JSON.parse(e.data)); });
  es.addEventListener('status', function (e) { onStatus(JSON.parse(e.data)); });
  es.addEventListener('log', function (e) { appendLog(JSON.parse(e.data)); });
  es.addEventListener('log-history', function (e) {
    var arr = JSON.parse(e.data);
    for (var i = 0; i < arr.length; i++) appendLog(arr[i]);
  });

  /* ---------- Hardware-Monitor ---------- */
  function onTelemetry(hw) {
    history.push(hw);
    if (history.length > 240) history.shift();

    setText('temp-val', hw.temperatureC.toFixed(1) + ' \u00B0C');
    setBar('temp-bar', hw.temperatureC);
    $('temp-warn').hidden = !hw.tempWarning;
    $('temp-badge').textContent = hw.temperatureC.toFixed(1) + ' \u00B0C';
    $('temp-badge').className = 'badge' + (hw.tempWarning ? ' hot' : '');

    setText('core0-val', hw.coreLoad[0].toFixed(0) + '%');
    setBar('core0-bar', hw.coreLoad[0]);
    setText('core1-val', hw.coreLoad[1].toFixed(0) + '%');
    setBar('core1-bar', hw.coreLoad[1]);

    setText('sram-val', hw.sram.usedKb + ' / ' + hw.sram.totalKb + ' KB');
    setBar('sram-bar', hw.sram.usedKb / hw.sram.totalKb * 100);
    setText('psram-val', (hw.psram.usedKb / 1024).toFixed(2) + ' / 8 MB');
    setBar('psram-bar', hw.psram.usedKb / hw.psram.totalKb * 100);
    setText('flash-val', hw.flash.usedKb + ' / ' + (hw.flash.totalKb / 1024).toFixed(0) + ' MB (Programm ' + hw.flash.programKb + ' KB + PXF ' + hw.flash.pxfKb + ' KB)');
    setBar('flash-bar', hw.flash.usedKb / hw.flash.totalKb * 100);

    var freqTxt = hw.freqMHz === 0 ? 'CPU aus (RTC)' : hw.freqMHz + ' MHz' + (hw.throttleActive ? ' (throttled)' : '');
    setText('freq-val', freqTxt);
    setText('freq-badge', hw.freqMHz + ' MHz');
    setText('draw-val', hw.totalDrawMa + ' mA');
    setText('draw-badge', hw.totalDrawMa + ' mA');
    setText('sleep-state', 'Aktiver Modus: ' + hw.sleepMode + (hw.sleepUntil ? ' | Wake in ' + Math.max(0, Math.round((hw.sleepUntil - Date.now()) / 1000)) + ' s' : ''));

    renderTasks(hw.tasks);
    renderNvs(hw.nvs);
    drawPlot();
  }

  function onStatus(st) {
    setText('mode-badge', st.hardware ? st.hardware.activeMode : 'ANIMATION');
    var up = st.uptimeSec;
    var h = Math.floor(up / 3600), m = Math.floor(up % 3600 / 60), s = up % 60;
    setText('uptime-val', (h > 0 ? h + ' h ' : '') + m + ' min ' + s + ' s');
  }

  /* ---------- Task-Tabelle ---------- */
  var lastTasksHtml = '';
  function renderTasks(tasks) {
    var html = '';
    for (var i = 0; i < tasks.length; i++) {
      var t = tasks[i];
      html += '<tr><td>' + t.name + '</td><td>Core ' + t.core + '</td><td>' + t.prio + '</td><td class="st-' + t.state + '">' + t.state + '</td></tr>';
    }
    if (html !== lastTasksHtml) {
      $('tasks-body').innerHTML = html;
      lastTasksHtml = html;
    }
  }

  /* ---------- NVS ---------- */
  var lastNvsHtml = '';
  function renderNvs(nvs) {
    var keys = Object.keys(nvs);
    if (keys.length === 0) {
      if (lastNvsHtml !== 'EMPTY') { $('nvs-body').innerHTML = '<tr><td colspan="3" class="hint">(leer)</td></tr>'; lastNvsHtml = 'EMPTY'; }
      return;
    }
    var html = '';
    for (var i = 0; i < keys.length; i++) {
      html += '<tr><td>' + keys[i] + '</td><td>' + String(nvs[keys[i]]) + '</td>' +
        '<td><button class="danger nvs-del" data-key="' + keys[i] + '">X</button></td></tr>';
    }
    if (html !== lastNvsHtml) {
      $('nvs-body').innerHTML = html;
      lastNvsHtml = html;
      var btns = document.querySelectorAll('.nvs-del');
      for (var j = 0; j < btns.length; j++) {
        btns[j].onclick = function () { nvsDelete(this.getAttribute('data-key')); };
      }
    }
  }

  function nvsDelete(key) {
    fetch('/api/nvs?key=' + encodeURIComponent(key), { method: 'DELETE' }).catch(function () {});
  }

  $('nvs-set').onclick = function () {
    var k = $('nvs-key').value.trim();
    var v = $('nvs-value').value;
    if (!k) return;
    fetch('/api/nvs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: k, value: v })
    }).then(function () { $('nvs-key').value = ''; $('nvs-value').value = ''; });
  };

  /* ---------- Serieller Monitor ---------- */
  var logBox = $('serial-log');
  function appendLog(entry) {
    var div = document.createElement('div');
    var span = document.createElement('span');
    span.className = 't';
    span.textContent = entry.t;
    div.appendChild(span);
    div.appendChild(document.createTextNode(entry.msg));
    logBox.appendChild(div);
    while (logBox.childNodes.length > 200) logBox.removeChild(logBox.firstChild);
    logBox.scrollTop = logBox.scrollHeight;
  }

  /* ---------- Serieller Plotter (Canvas) ---------- */
  function activeChannels() {
    var out = [];
    var boxes = document.querySelectorAll('.plot-ch');
    for (var i = 0; i < boxes.length; i++) if (boxes[i].checked) out.push(boxes[i].value);
    return out;
  }
  var boxes = document.querySelectorAll('.plot-ch');
  for (var i = 0; i < boxes.length; i++) boxes[i].onchange = drawPlot;

  function chanValue(hw, ch) {
    if (ch === 'core0') return hw.coreLoad[0];
    if (ch === 'core1') return hw.coreLoad[1];
    return hw[ch];
  }

  function drawPlot() {
    var cv = $('plot');
    var ctx = cv.getContext('2d');
    var W = cv.width, H = cv.height;
    ctx.fillStyle = '#0b0d12';
    ctx.fillRect(0, 0, W, H);

    ctx.strokeStyle = '#1e2230';
    ctx.lineWidth = 1;
    for (var gx = 0; gx <= 10; gx++) {
      ctx.beginPath(); ctx.moveTo(gx * W / 10, 0); ctx.lineTo(gx * W / 10, H); ctx.stroke();
    }
    for (var gy = 0; gy <= 4; gy++) {
      ctx.beginPath(); ctx.moveTo(0, gy * H / 4); ctx.lineTo(W, gy * H / 4); ctx.stroke();
    }

    var chans = activeChannels();
    if (history.length < 2) return;

    var ranges = { temperatureC: [20, 100], core0: [0, 100], core1: [0, 100], freqMHz: [0, 250], totalDrawMa: [0, 5000] };
    var colors = { temperatureC: '#ef4444', core0: '#38bdf8', core1: '#a78bfa', freqMHz: '#fbbf24', totalDrawMa: '#34d399' };

    for (var c = 0; c < chans.length; c++) {
      var ch = chans[c];
      var range = ranges[ch] || [0, 100];
      var color = colors[ch] || '#fff';
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (var i = 0; i < history.length; i++) {
        var v = chanValue(history[i], ch);
        var x = i / (history.length - 1) * W;
        var y = H - ((v - range[0]) / (range[1] - range[0])) * H;
        y = Math.max(2, Math.min(H - 2, y));
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }

    var lx = 8;
    ctx.font = '11px Consolas, monospace';
    for (var c2 = 0; c2 < chans.length; c2++) {
      var ch2 = chans[c2];
      var v2 = chanValue(history[history.length - 1], ch2);
      ctx.fillStyle = colors[ch2];
      ctx.fillRect(lx, 6, 8, 8);
      ctx.fillStyle = '#9aa3b5';
      ctx.fillText(ch2 + ' = ' + v2.toFixed(1), lx + 12, 14);
      lx += ctx.measureText(ch2 + ' = ' + v2.toFixed(1)).width + 30;
    }
  }

  /* ---------- LED-Matrix: Steuerung ---------- */
  $('bri-slider').oninput = function () {
    setText('bri-val', this.value);
    fetch('/api/settings?b=' + this.value).catch(function () {});
  };
  $('fps-slider').oninput = function () {
    setText('fps-val', this.value);
    setText('fps-calc', (1000 / this.value).toFixed(1));
    fetch('/api/settings?s=' + this.value).catch(function () {});
  };
  $('led-test').onclick = function () {
    fetch('/api/test').then(function () { setText('upload-info', 'RGB-Test laeuft (siehe serieller Monitor).'); });
  };
  $('pxf-file').onchange = function () {
    var file = this.files[0];
    if (!file) return;
    fetch('/api/upload', { method: 'POST', body: file }).then(function (res) {
      return res.text().then(function (txt) {
        setText('upload-info', res.ok ? txt + ' (' + (file.size / 1024).toFixed(1) + ' KB)' : 'Fehler: ' + txt);
      });
    });
    this.value = '';
  };

  /* ---------- PWM / LEDC ---------- */
  var chSel = $('pwm-channel'), pinSel = $('pwm-pin');
  for (var c3 = 0; c3 < 8; c3++) {
    var o = document.createElement('option');
    o.value = c3; o.textContent = 'Kanal ' + c3;
    chSel.appendChild(o);
  }
  for (var p = 0; p < PWM_PINS.length; p++) {
    var op = document.createElement('option');
    op.value = PWM_PINS[p]; op.textContent = 'GPIO ' + PWM_PINS[p];
    pinSel.appendChild(op);
  }
  pinSel.value = PWM_PINS[0];

  $('pwm-freq').oninput = function () { setText('pwm-freq-val', this.value); drawPwmScope(); };
  $('pwm-duty').oninput = function () {
    setText('pwm-duty-val', this.value);
    setText('pwm-duty-pct', Math.round(this.value / 2.55));
    setText('pwm-pct-val', Math.round(this.value / 2.55) + '%');
    setBar('pwm-pct-bar', this.value / 2.55);
    drawPwmScope();
  };

  $('pwm-apply').onclick = function () {
    var ch = chSel.value, pin = pinSel.value, freq = $('pwm-freq').value, duty = $('pwm-duty').value;
    fetch('/api/pwm?channel=' + ch + '&pin=' + pin + '&freq=' + freq + '&duty=' + duty)
      .then(function (r) { return r.text(); })
      .then(function (t) { appendLog({ t: '--:--:--', msg: '[PWM] ' + t }); });
  };
  $('pwm-stop').onclick = function () {
    fetch('/api/pwm?channel=' + chSel.value + '&duty=0').catch(function () {});
    $('pwm-duty').value = 0;
    $('pwm-duty').oninput();
  };

  function drawPwmScope() {
    var cv = $('pwm-scope');
    var ctx = cv.getContext('2d');
    var W = cv.width, H = cv.height;
    var freq = Number($('pwm-freq').value);
    var duty = Number($('pwm-duty').value) / 255;
    ctx.fillStyle = '#0b0d12';
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = '#1e2230';
    for (var gx = 0; gx <= 10; gx++) { ctx.beginPath(); ctx.moveTo(gx * W / 10, 0); ctx.lineTo(gx * W / 10, H); ctx.stroke(); }

    var cycles = Math.max(1, Math.min(10, Math.round(freq / 500)));
    var hiY = 14, loY = H - 20;
    ctx.strokeStyle = '#fb923c';
    ctx.lineWidth = 2;
    ctx.beginPath();
    var steps = 200;
    for (var i = 0; i <= steps; i++) {
      var phase = (i / steps) * cycles;
      var frac = phase - Math.floor(phase);
      var y = frac < duty ? hiY : loY;
      var x = i / steps * (W - 40) + 5;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.fillStyle = '#9aa3b5';
    ctx.font = '11px Consolas, monospace';
    ctx.fillText(freq + ' Hz / ' + Math.round(duty * 100) + '%', 8, H - 6);
  }
  drawPwmScope();
  $('pwm-duty').oninput();

  /* ---------- Sleep ---------- */
  function doSleep(mode) {
    var dur = Number($('sleep-duration').value) || 0;
    fetch('/api/sleep?mode=' + mode + '&duration=' + dur).catch(function () {});
  }
  $('sleep-light').onclick = function () { doSleep('LIGHT'); };
  $('sleep-deep').onclick = function () { doSleep('DEEP'); };
  $('wake-btn').onclick = function () { fetch('/api/wake').catch(function () {}); };

  setText('bri-val', '140');
})();
`;

/* ============================================================
 * 14. Start
 * ============================================================ */
if (require.main === module) API_SERVER.start();

module.exports = {
  HW_CONFIG,
  STORAGE_SIM,
  POWER_ENGINE,
  getPixelIndex,
  mapFrameToLeds,
  migrateLegacyPxf,
};