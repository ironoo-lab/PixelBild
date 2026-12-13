(() => {
  "use strict";

  // Zentrale Konstanten für Matrix, Speicherformate und Galerie.
  const CONFIG = {
    width: 32,
    height: 32,
    galleryKey: "pixel-frame-gallery-v1",
    defaultColor: "#000000",
    frameLimit: 65535,
    powerLimitMa: 7500,
    api: { upload: "/api/upload", settings: "/api/settings", test: "/api/test" },
  };
  const BASE_CURRENT_MA = 180;
  const PIXEL_COUNT = CONFIG.width * CONFIG.height;
  const canvas = document.getElementById("pixelCanvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const gridCanvas = document.getElementById("gridCanvas");
  const gridContext = gridCanvas.getContext("2d");
  const $ = (id) => document.getElementById(id);

  // Laufender Editorzustand: jeder Animationsframe enthält genau 1024 Hexfarben.
  const STATE = {
    frames: [Array(PIXEL_COUNT).fill(CONFIG.defaultColor)],
    frameIndex: 0,
    activeColor: "#ff304f",
    filter: "orig",
    tool: "draw",
    symmetry: false,
    grid: false,
    drawing: false,
    cropDragging: false,
    cropMode: false,
    pointerPosition: null,
    undo: [],
    playing: false,
    animationFrame: 0,
    lastFrameTime: 0,
    sourceImage: null,
    gallery: [],
    toastTimer: 0,
    imageUpdateFrame: 0,
    settingsTimer: 0,
  };

  // Kleine, zugängliche Statusmeldung mit optionaler Geräte-Vibration.
  function showMessage(message, vibrate = false) {
    const toast = $("toast");
    toast.textContent = message;
    toast.classList.add("visible");
    window.clearTimeout(STATE.toastTimer);
    STATE.toastTimer = window.setTimeout(() => toast.classList.remove("visible"), 2800);
    if (vibrate && navigator.vibrate) navigator.vibrate(18);
  }

  // Zeichnet nur die betroffenen Pixel; Vollbild-Rendering bleibt Bulk-Änderungen vorbehalten.
  const COLOR_ENGINE = {
    rgb(hex) {
      return [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));
    },
    hex(red, green, blue) {
      return `#${[red, green, blue].map((value) =>
        Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, "0"),
      ).join("")}`;
    },
    renderPixel(index, color) {
      const [red, green, blue] = this.rgb(color);
      const image = context.createImageData(1, 1);
      image.data.set([red, green, blue, 255]);
      context.putImageData(image, index % CONFIG.width, Math.floor(index / CONFIG.width));
    },
    renderFrame(colors = STATE.frames[STATE.frameIndex]) {
      const image = context.createImageData(CONFIG.width, CONFIG.height);
      colors.forEach((hex, index) => {
        const [red, green, blue] = this.rgb(hex);
        const offset = index * 4;
        image.data[offset] = red;
        image.data[offset + 1] = green;
        image.data[offset + 2] = blue;
        image.data[offset + 3] = 255;
      });
      context.putImageData(image, 0, 0);
      POWER_CALC.update();
    },
  };

  // Bildverarbeitung mit quadratischem Ausschnitt, Kontrast, Helligkeit und LED-Gamma.
  const IMAGE_PROC = {
    schedule() {
      if (!STATE.sourceImage || STATE.imageUpdateFrame) return;
      STATE.imageUpdateFrame = requestAnimationFrame(() => {
        STATE.imageUpdateFrame = 0;
        this.process();
      });
    },
    process() {
      const image = STATE.sourceImage;
      if (!image) return;
      const zoom = Number($("zoomSlider").value) / 100;
      const sourceWidth = image.naturalWidth / zoom;
      const sourceHeight = image.naturalHeight / zoom;
      const maxX = image.naturalWidth - sourceWidth;
      const maxY = image.naturalHeight - sourceHeight;
      const sourceX = maxX / 2 + (Number($("cropX").value) / 100) * maxX / 2;
      const sourceY = maxY / 2 + (Number($("cropY").value) / 100) * maxY / 2;
      const tiny = document.createElement("canvas");
      tiny.width = CONFIG.width;
      tiny.height = CONFIG.height;
      const tinyContext = tiny.getContext("2d", { willReadFrequently: true });
      tinyContext.imageSmoothingEnabled = true;
      tinyContext.imageSmoothingQuality = "high";
      tinyContext.fillStyle = "#ffffff";
      tinyContext.fillRect(0, 0, CONFIG.width, CONFIG.height);
      tinyContext.drawImage(image, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, CONFIG.width, CONFIG.height);

      const data = tinyContext.getImageData(0, 0, CONFIG.width, CONFIG.height).data;
      const brightness = Number($("brightnessSlider").value) / 140;
      const contrast = Number($("contrastSlider").value) / 100;
      const colors = [];
      for (let index = 0; index < data.length; index += 4) {
        let [red, green, blue] = [data[index], data[index + 1], data[index + 2]];
        if (STATE.filter === "bw") {
          const gray = red * 0.299 + green * 0.587 + blue * 0.114;
          red = gray; green = gray; blue = gray;
        } else if (STATE.filter === "boost") {
          const average = (red + green + blue) / 3;
          red = average + (red - average) * 1.45;
          green = average + (green - average) * 1.45;
          blue = average + (blue - average) * 1.45;
        }
        colors.push(COLOR_ENGINE.hex(...[red, green, blue].map((channel) => {
          const adjusted = ((channel - 128) * contrast + 128) * brightness;
          return 255 * Math.pow(Math.max(0, Math.min(255, adjusted)) / 255, 1 / 2.2);
        })));
      }
      STATE.frames[STATE.frameIndex] = colors;
      COLOR_ENGINE.renderFrame(colors);
      renderFrameStrip();
      updateMetaInfo();
    },
  };

  // Stellt Undo bereit und kapselt Zeichnen, Füllen sowie Symmetrie-Werkzeuge.
  const EDITOR_TOOLS = {
    remember() {
      STATE.undo.push(STATE.frames[STATE.frameIndex].slice());
      if (STATE.undo.length > 15) STATE.undo.shift();
      $("btnUndo").disabled = false;
    },
    undo() {
      const previous = STATE.undo.pop();
      if (!previous) return;
      STATE.frames[STATE.frameIndex] = previous;
      COLOR_ENGINE.renderFrame(previous);
      renderFrameStrip();
      $("btnUndo").disabled = STATE.undo.length === 0;
      updateMetaInfo();
    },
    coordinates(event) {
      const rect = canvas.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(CONFIG.width - 1, Math.floor((event.clientX - rect.left) / rect.width * CONFIG.width))),
        y: Math.max(0, Math.min(CONFIG.height - 1, Math.floor((event.clientY - rect.top) / rect.height * CONFIG.height))),
      };
    },
    paint(x, y, color = STATE.activeColor, updatePower = true) {
      const points = [[x, y]];
      if (STATE.symmetry) points.push([CONFIG.width - 1 - x, y]);
      points.forEach(([column, row]) => {
        const index = row * CONFIG.width + column;
        if (STATE.frames[STATE.frameIndex][index] === color) return;
        STATE.frames[STATE.frameIndex][index] = color;
        COLOR_ENGINE.renderPixel(index, color);
      });
      if (updatePower) POWER_CALC.schedule();
    },
    fill(x, y) {
      const colors = STATE.frames[STATE.frameIndex];
      const start = y * CONFIG.width + x;
      const target = colors[start];
      if (target === STATE.activeColor) return;
      this.remember();
      const stack = [[x, y]];
      const visited = new Uint8Array(PIXEL_COUNT);
      while (stack.length) {
        const [column, row] = stack.pop();
        if (column < 0 || column >= CONFIG.width || row < 0 || row >= CONFIG.height) continue;
        const index = row * CONFIG.width + column;
        if (visited[index] || colors[index] !== target) continue;
        visited[index] = 1;
        this.paint(column, row, STATE.activeColor, false);
        stack.push([column + 1, row], [column - 1, row], [column, row + 1], [column, row - 1]);
      }
      POWER_CALC.schedule();
      renderFrameStrip();
      updateMetaInfo();
    },
  };

  // Spitzenstrom-Schätzung mit derselben Kanalformel und Basislast wie der Simulator.
  const POWER_CALC = {
    frame: 0,
    schedule() {
      if (this.frame) return;
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.update();
      });
    },
    update() {
      const brightness = Number($("brightnessSlider").value);
      const worstFrame = Math.max(...STATE.frames.map((frame) => Math.floor(frame.reduce((sum, hex) => {
        const [red, green, blue] = COLOR_ENGINE.rgb(hex);
        const channelMa = (channel) => (channel * brightness * 20) / (255 * 255);
        return sum + channelMa(red) + channelMa(green) + channelMa(blue);
      }, BASE_CURRENT_MA))));
      const output = $("powerEstimate");
      const limited = worstFrame > CONFIG.powerLimitMa;
      output.textContent = limited
        ? "7.500 mA (Softwarelimit aktiv)"
        : `${worstFrame.toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} mA geschätzt / 7.500 mA`;
      output.classList.toggle("warning", worstFrame >= CONFIG.powerLimitMa * 0.8 && worstFrame <= CONFIG.powerLimitMa);
      output.classList.toggle("overload", limited);
      output.title = limited
        ? "Die geschätzte Aufnahme liegt über dem Softwarelimit von 7,5 A."
        : "Stromschätzung aus den RGB-Werten; kein Messwert und keine elektrische Schutzmaßnahme.";
    },
  };

  // PXF2: 4 Byte Magic, uint16 Framezahl, uint16 Delay und 3072 RGB-Bytes je Frame.
  const PXF_PROTOCOL = {
    encode() {
      const frameCount = Math.min(STATE.frames.length, CONFIG.frameLimit);
      const delay = Math.max(1, Math.min(65535, Number($("speedSlider").value)));
      const buffer = new ArrayBuffer(8 + frameCount * PIXEL_COUNT * 3);
      const bytes = new Uint8Array(buffer);
      bytes.set([0x50, 0x58, 0x46, 0x32], 0);
      const view = new DataView(buffer);
      view.setUint16(4, frameCount, true);
      view.setUint16(6, delay, true);
      let offset = 8;
      for (const frame of STATE.frames.slice(0, frameCount)) {
        for (const hex of frame) {
          const [red, green, blue] = COLOR_ENGINE.rgb(hex);
          bytes[offset++] = red; bytes[offset++] = green; bytes[offset++] = blue;
        }
      }
      return new Blob([buffer], { type: "application/octet-stream" });
    },
  };

  // Galerie bleibt lokal nutzbar und akzeptiert zusätzlich gespeicherte Animationen.
  const GALLERY_MGR = {
    isFrame(pixels) {
      return Array.isArray(pixels) && (pixels.length === PIXEL_COUNT || pixels.length === 256) &&
        pixels.every((color) => typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color));
    },
    isItem(item) {
      return item && typeof item.name === "string" &&
        (this.isFrame(item.pixels) || (Array.isArray(item.frames) && item.frames.length > 0 &&
          item.frames.every((frame) => this.isFrame(frame))));
    },
    normalizeFrame(frame) {
      if (frame.length === PIXEL_COUNT) return frame.slice();
      const expanded = Array(PIXEL_COUNT).fill(CONFIG.defaultColor);
      const offsetX = (CONFIG.width - 16) / 2;
      const offsetY = (CONFIG.height - 16) / 2;
      frame.forEach((color, index) => {
        const x = index % 16;
        const y = Math.floor(index / 16);
        expanded[(y + offsetY) * CONFIG.width + x + offsetX] = color;
      });
      return expanded;
    },
    normalizeItem(item) {
      return {
        ...item,
        pixels: item.pixels ? this.normalizeFrame(item.pixels) : undefined,
        frames: item.frames ? item.frames.map((frame) => this.normalizeFrame(frame)) : undefined,
      };
    },
    load() {
      try {
        const stored = localStorage.getItem(CONFIG.galleryKey);
        const parsed = stored ? JSON.parse(stored) : [];
        if (!Array.isArray(parsed)) throw new Error("Galeriedaten haben ein ungültiges Format.");
        STATE.gallery = parsed.filter((item) => this.isItem(item)).map((item) => this.normalizeItem(item));
      } catch (error) {
        console.error("Galerie konnte nicht geladen werden:", error);
        showMessage("Die gespeicherte Galerie konnte nicht gelesen werden.");
        STATE.gallery = [];
      }
      this.render();
    },
    save() {
      try {
        localStorage.setItem(CONFIG.galleryKey, JSON.stringify(STATE.gallery));
        this.render();
        return true;
      } catch (error) {
        console.error("Galerie konnte nicht gespeichert werden:", error);
        showMessage("Galerie-Speicher ist nicht verfügbar oder voll.");
        return false;
      }
    },
    render() {
      const grid = $("galleryGrid");
      grid.replaceChildren();
      $("galleryCount").textContent = String(STATE.gallery.length);
      if (!STATE.gallery.length) {
        const empty = document.createElement("p");
        empty.className = "empty-gallery";
        empty.textContent = "Deine gespeicherten Motive erscheinen hier.";
        grid.appendChild(empty);
        return;
      }
      STATE.gallery.forEach((item, index) => {
        const slot = document.createElement("div");
        slot.className = "gallery-item";
        const thumb = document.createElement("canvas");
        thumb.width = CONFIG.width; thumb.height = CONFIG.height;
        const thumbContext = thumb.getContext("2d");
        const image = thumbContext.createImageData(CONFIG.width, CONFIG.height);
        const colors = item.frames ? item.frames[0] : item.pixels;
        colors.forEach((hex, pixelIndex) => {
          const [red, green, blue] = COLOR_ENGINE.rgb(hex);
          image.data.set([red, green, blue, 255], pixelIndex * 4);
        });
        thumbContext.putImageData(image, 0, 0);
        thumb.addEventListener("click", () => {
          STATE.sourceImage = null;
          $("cropControl").classList.add("hidden");
          STATE.frames = (item.frames || [item.pixels]).map((frame) => frame.slice());
          STATE.frameIndex = 0; STATE.undo = [];
          renderFrameStrip(); COLOR_ENGINE.renderFrame(); updateMetaInfo();
          showMessage(`„${item.name}“ geöffnet.`);
        });
        const name = document.createElement("span");
        name.textContent = item.name;
        const remove = document.createElement("button");
        remove.className = "gallery-delete"; remove.type = "button";
        remove.setAttribute("aria-label", `${item.name} aus der Galerie löschen`);
        remove.textContent = "×";
        remove.addEventListener("click", (event) => {
          event.stopPropagation();
          STATE.gallery.splice(index, 1);
          if (this.save()) showMessage("Motiv aus der Galerie entfernt.", true);
        });
        slot.append(thumb, name, remove);
        grid.appendChild(slot);
      });
    },
  };

  // Kommuniziert ausschließlich über die unveränderten ESP32-Endpunkte.
  const FRAME_API = {
    setConnectionState(online) {
      const badge = $("connectionBadge");
      badge.textContent = online ? "Verbunden" : "Offline";
      badge.classList.toggle("online", online);
      badge.classList.toggle("offline", !online);
    },
    async checkConnection() {
      try {
        const response = await fetch(CONFIG.api.settings);
        this.setConnectionState(response.ok);
      } catch {
        this.setConnectionState(false);
      }
    },
    async post(path, body, contentType) {
      let response;
      try {
        response = await fetch(path, {
          method: "POST",
          headers: contentType ? { "Content-Type": contentType } : undefined,
          body,
        });
      } catch (error) {
        throw new Error(`Keine Verbindung zum Bilderrahmen: ${error.message}`);
      }
      if (!response.ok) {
        const detail = (await response.text()).trim();
        const error = new Error(
          detail
            ? `HTTP ${response.status}: ${detail}`
            : `Bilderrahmen antwortet mit HTTP ${response.status}.`,
        );
        error.status = response.status;
        throw error;
      }
      return response;
    },
    async upload() {
      const settings = {
        brightness: Number($("brightnessSlider").value),
        delay: Number($("speedSlider").value),
        frameCount: STATE.frames.length,
      };
      await this.post(CONFIG.api.settings, JSON.stringify(settings), "application/json");
      this.setConnectionState(true);
      await this.post(CONFIG.api.upload, PXF_PROTOCOL.encode(), "application/octet-stream");
      this.setConnectionState(true);
      showMessage("Auf Bilderrahmen gespeichert!", true);
    },
    async test() {
      await this.post(CONFIG.api.test, JSON.stringify({ duration: 750 }), "application/json");
      showMessage("LED-Test an den Bilderrahmen gesendet.", true);
    },
  };

  // Aktualisiert Status, Miniaturleiste und CSS-Overlays gezielt statt die ganze Oberfläche neu zu bauen.
  const UI_RENDER = {
    meta() {
      $("metaInfo").textContent = `32 × 32 Pixel · ${STATE.frames.length} Frame${STATE.frames.length === 1 ? "" : "s"} · ${PIXEL_COUNT * 3} Bytes/Frame`;
      $("frameCount").textContent = String(STATE.frames.length);
    },
    strip() {
      const strip = $("frameStrip");
      strip.replaceChildren();
      STATE.frames.forEach((frame, index) => {
        const button = document.createElement("button");
        button.type = "button"; button.className = `frame-thumb${index === STATE.frameIndex ? " active" : ""}`;
        button.setAttribute("aria-label", `Frame ${index + 1} auswählen`);
        const thumb = document.createElement("canvas");
        thumb.width = CONFIG.width; thumb.height = CONFIG.height;
        const thumbContext = thumb.getContext("2d");
        const image = thumbContext.createImageData(CONFIG.width, CONFIG.height);
        frame.forEach((hex, pixelIndex) => {
          const [red, green, blue] = COLOR_ENGINE.rgb(hex);
          image.data.set([red, green, blue, 255], pixelIndex * 4);
        });
        thumbContext.putImageData(image, 0, 0);
        const number = document.createElement("span");
        number.textContent = String(index + 1);
        button.append(thumb, number);
        button.addEventListener("click", () => {
          STATE.frameIndex = index; STATE.undo = [];
          COLOR_ENGINE.renderFrame(); this.strip(); $("btnUndo").disabled = true;
          this.meta();
        });
        strip.appendChild(button);
      });
    },
    grid() {
      gridContext.clearRect(0, 0, CONFIG.width, CONFIG.height);
      if (!STATE.grid) return;
      gridContext.strokeStyle = "rgba(255,255,255,.48)";
      gridContext.lineWidth = 0.045;
      gridContext.beginPath();
      for (let i = 1; i < CONFIG.width; i += 1) {
        gridContext.moveTo(i, 0); gridContext.lineTo(i, CONFIG.height);
        gridContext.moveTo(0, i); gridContext.lineTo(CONFIG.width, i);
      }
      gridContext.stroke();
    },
  };

  function updateMetaInfo() { UI_RENDER.meta(); }
  function renderFrameStrip() { UI_RENDER.strip(); }

  // Fünf eingebaute Pixel-Art-Vorlagen mit vollflächigen, animierten Motiven.
  function makeTemplate(name, phase = 0) {
    const frame = Array(PIXEL_COUNT).fill("#080b12");
    const put = (x, y, color) => {
      if (x >= 0 && x < CONFIG.width && y >= 0 && y < CONFIG.height) frame[y * CONFIG.width + x] = color;
    };
    const rect = (x, y, width, height, color) => {
      for (let row = y; row < y + height; row += 1) for (let col = x; col < x + width; col += 1) put(col, row, color);
    };
    if (name === "heart") {
      const pulse = [0.92, 1, 1.08, 0.96][phase];
      for (let y = 2; y < 30; y += 1) {
        for (let x = 2; x < 30; x += 1) {
          const hx = (x - 15.5) / (10.8 * pulse);
          const hy = (15 - y) / (10.8 * pulse);
          if ((hx * hx + hy * hy - 1) ** 3 - hx * hx * hy ** 3 <= 0) {
            put(x, y, y < 14 ? "#ff7189" : (phase === 2 ? "#ff5473" : "#ff304f"));
          }
        }
      }
    } else if (name === "pacman") {
      const mouth = [0.72, 0.36, 0.08, 0.36][phase];
      for (let y = 3; y < 29; y += 1) {
        for (let x = 3; x < 29; x += 1) {
          const dx = x - 15.5;
          const dy = y - 16;
          if (dx * dx + dy * dy <= 13 * 13 &&
              !(dx > 0 && Math.abs(Math.atan2(dy, dx)) < mouth)) put(x, y, "#ffbf3f");
        }
      }
      put(17, 10, "#18202a");
      for (let dot = 0; dot < 4; dot += 1) {
        const x = 27 - ((phase * 2 + dot * 5) % 12);
        put(x, 15, "#ffffff"); put(x, 16, "#ffffff");
      }
    } else if (name === "rainbow") {
      const bands = ["#ff304f", "#ff8c42", "#ffdf4f", "#32d6a0", "#438cff", "#b58aff"];
      for (let x = 1; x < 31; x += 1) {
        const distance = Math.abs(x - 15.5) / 14.5;
        const wave = Math.round(Math.sin(x * 0.55 + phase * Math.PI / 2) * 1.5);
        const arch = 2 + Math.round(20 * distance * distance) + wave;
        bands.forEach((color, band) => put(x, arch + band, color));
        if (phase === 1 || phase === 3) {
          const sparkleX = (phase * 7 + 4) % 28 + 2;
          put(sparkleX, 26, "#ffffff");
        }
      }
    } else if (name === "smiley") {
      for (let y = 2; y < 30; y += 1) {
        for (let x = 2; x < 30; x += 1) {
          if ((x - 15.5) ** 2 + (y - 15.5) ** 2 <= 13.5 ** 2) put(x, y, "#ffbf3f");
        }
      }
      if (phase === 2) {
        rect(9, 11, 4, 1, "#18202a"); rect(20, 11, 4, 1, "#18202a");
      } else {
        rect(10, 9, 2, 4, "#18202a"); rect(21, 9, 2, 4, "#18202a");
      }
      for (let x = 10; x <= 22; x += 1) {
        const smile = Math.round((phase === 3 ? 19 : 20) + 0.045 * (x - 16) ** 2);
        if (phase === 1 || phase === 3) {
          if (smile < 24) put(x, smile, "#18202a");
        } else {
          put(x, smile, "#18202a");
          if (smile < 24) put(x, smile + 1, "#18202a");
        }
      }
    } else if (name === "fire") {
      rect(5, 28, 22, 2, "#9a5429"); rect(7, 27, 18, 1, "#c77b36");
      for (let x = 3; x < 29; x += 1) {
        const wave = Math.sin(x * 0.72 + phase * Math.PI / 2);
        const peak = 6 + Math.round((wave + 1) * 4);
        for (let y = peak; y < 28; y += 1) {
          const depth = (y - peak) / (28 - peak);
          const innerEdge = Math.abs(x - 16) < 3 + Math.sin(y * 0.65 + phase) * 2;
          put(x, y, depth < 0.22 && innerEdge ? "#fff08a" :
            (depth < 0.52 ? "#ffbf3f" : "#ff5b32"));
        }
      }
    }
    return frame;
  }

  function loadTemplate(name, vibrate = true) {
    const templates = {
      heart: Array.from({ length: 4 }, (_, phase) => makeTemplate("heart", phase)),
      pacman: Array.from({ length: 4 }, (_, phase) => makeTemplate("pacman", phase)),
      rainbow: Array.from({ length: 4 }, (_, phase) => makeTemplate("rainbow", phase)),
      smiley: Array.from({ length: 4 }, (_, phase) => makeTemplate("smiley", phase)),
      fire: Array.from({ length: 4 }, (_, phase) => makeTemplate("fire", phase)),
    };
    if (!templates[name]) return;
    stopAnimation();
    STATE.sourceImage = null;
    $("cropControl").classList.add("hidden");
    STATE.frames = templates[name]; STATE.frameIndex = 0; STATE.undo = [];
    $("mediaInput").value = "";
    $("btnUndo").disabled = true;
    UI_RENDER.strip(); UI_RENDER.meta(); COLOR_ENGINE.renderFrame();
    showMessage("Pixel-Art-Vorlage geladen.", vibrate);
  }

  // Animation läuft mit requestAnimationFrame und rendert nur beim Framewechsel neu.
  function animationLoop(timestamp) {
    if (!STATE.playing) return;
    if (!STATE.lastFrameTime) STATE.lastFrameTime = timestamp;
    if (timestamp - STATE.lastFrameTime >= Number($("speedSlider").value)) {
      STATE.frameIndex = (STATE.frameIndex + 1) % STATE.frames.length;
      STATE.lastFrameTime = timestamp;
      COLOR_ENGINE.renderFrame();
      UI_RENDER.strip();
    }
    STATE.animationFrame = requestAnimationFrame(animationLoop);
  }
  function stopAnimation() {
    STATE.playing = false;
    cancelAnimationFrame(STATE.animationFrame);
    $("btnPlay").textContent = "▶ Vorschau abspielen";
    $("btnPlay").setAttribute("aria-pressed", "false");
    STATE.lastFrameTime = 0;
  }

  function downloadFile(name, blob) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url; link.download = name; link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // Farbwahl: Schnellpalette und freier HTML-Farbwähler teilen denselben aktiven Farbzustand.
  $("paletteBar").addEventListener("click", (event) => {
    const button = event.target.closest(".color-dot");
    if (!button) return;
    STATE.activeColor = button.dataset.color;
    document.querySelectorAll(".color-dot").forEach((dot) => dot.classList.toggle("selected", dot === button));
    $("customColor").value = STATE.activeColor;
  });
  $("customColor").addEventListener("input", (event) => {
    STATE.activeColor = event.target.value;
    document.querySelectorAll(".color-dot").forEach((dot) => dot.classList.remove("selected"));
  });

  // Zeichen- und Bildausschnitt-Gesten unterscheiden sich über den expliziten Modus.
  canvas.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    const { x, y } = EDITOR_TOOLS.coordinates(event);
    if (STATE.cropMode && STATE.sourceImage) {
      STATE.cropDragging = true; STATE.pointerPosition = { x: event.clientX, y: event.clientY };
      canvas.setPointerCapture(event.pointerId);
      return;
    }
    if (STATE.tool === "picker") {
      STATE.activeColor = STATE.frames[STATE.frameIndex][y * CONFIG.width + x];
      $("customColor").value = STATE.activeColor;
      document.querySelectorAll(".color-dot").forEach((dot) => dot.classList.toggle("selected", dot.dataset.color === STATE.activeColor));
      setTool("draw");
      return;
    }
    if (STATE.tool === "fill") {
      EDITOR_TOOLS.fill(x, y);
      return;
    }
    EDITOR_TOOLS.remember();
    STATE.drawing = true;
    canvas.setPointerCapture(event.pointerId);
    EDITOR_TOOLS.paint(x, y);
  });
  canvas.addEventListener("pointermove", (event) => {
    if (STATE.cropDragging && STATE.pointerPosition) {
      const rect = canvas.getBoundingClientRect();
      const dx = event.clientX - STATE.pointerPosition.x;
      const dy = event.clientY - STATE.pointerPosition.y;
      const zoom = Number($("zoomSlider").value) / 100;
      const sourceWidth = STATE.sourceImage.naturalWidth / zoom;
      const sourceHeight = STATE.sourceImage.naturalHeight / zoom;
      const cropSpanX = STATE.sourceImage.naturalWidth - sourceWidth;
      const cropSpanY = STATE.sourceImage.naturalHeight - sourceHeight;
      if (cropSpanX > 0) {
        $("cropX").value = String(Math.max(-100, Math.min(100,
          Number($("cropX").value) - dx / rect.width * sourceWidth * 200 / cropSpanX)));
      }
      if (cropSpanY > 0) {
        $("cropY").value = String(Math.max(-100, Math.min(100,
          Number($("cropY").value) - dy / rect.height * sourceHeight * 200 / cropSpanY)));
      }
      STATE.pointerPosition = { x: event.clientX, y: event.clientY };
      updateCropLabels(); IMAGE_PROC.schedule();
      return;
    }
    if (STATE.drawing) {
      const { x, y } = EDITOR_TOOLS.coordinates(event);
      EDITOR_TOOLS.paint(x, y);
    }
  });
  const endPointer = () => {
    STATE.drawing = false; STATE.cropDragging = false; STATE.pointerPosition = null;
    renderFrameStrip(); updateMetaInfo();
  };
  canvas.addEventListener("pointerup", endPointer);
  canvas.addEventListener("pointercancel", endPointer);
  canvas.addEventListener("lostpointercapture", endPointer);

  function setTool(tool) {
    STATE.tool = tool;
    [["draw", "toolDraw"], ["fill", "toolFill"], ["picker", "toolPicker"]].forEach(([name, id]) => {
      $(id).classList.toggle("active", name === tool);
      $(id).setAttribute("aria-pressed", String(name === tool));
    });
  }
  $("toolDraw").addEventListener("click", () => setTool("draw"));
  $("toolFill").addEventListener("click", () => setTool("fill"));
  $("toolPicker").addEventListener("click", () => setTool("picker"));
  $("btnUndo").addEventListener("click", () => EDITOR_TOOLS.undo());
  $("btnSymmetry").addEventListener("click", (event) => {
    STATE.symmetry = !STATE.symmetry;
    event.currentTarget.classList.toggle("active", STATE.symmetry);
    event.currentTarget.setAttribute("aria-pressed", String(STATE.symmetry));
  });
  $("btnGrid").addEventListener("click", (event) => {
    STATE.grid = !STATE.grid;
    event.currentTarget.classList.toggle("active", STATE.grid);
    event.currentTarget.setAttribute("aria-pressed", String(STATE.grid));
    UI_RENDER.grid();
  });
  $("btnCropMode").addEventListener("click", (event) => {
    STATE.cropMode = !STATE.cropMode;
    event.currentTarget.classList.toggle("active", STATE.cropMode);
    event.currentTarget.setAttribute("aria-pressed", String(STATE.cropMode));
    canvas.style.cursor = STATE.cropMode ? "move" : "crosshair";
    if (STATE.cropMode && !STATE.sourceImage) showMessage("Zum Ziehen zuerst ein Foto laden.");
  });
  $("btnGlow").addEventListener("click", (event) => {
    const enabled = event.currentTarget.getAttribute("aria-pressed") !== "true";
    event.currentTarget.setAttribute("aria-pressed", String(enabled));
    event.currentTarget.classList.toggle("active", enabled);
    $("frameBezel").classList.toggle("glow", enabled);
  });
  document.querySelectorAll("[data-view]").forEach((button) => button.addEventListener("click", () => {
    document.querySelectorAll("[data-view]").forEach((item) => item.classList.toggle("active", item === button));
    $("frameBezel").classList.toggle("pixel-mode", button.dataset.view === "pixel");
  }));

  // Bilddatei laden und Regleränderungen pro Animationsframe bündeln.
  $("mediaInput").addEventListener("change", () => {
    const file = $("mediaInput").files && $("mediaInput").files[0];
    if (!file) return;
    if (!["image/png", "image/jpeg", "image/gif"].includes(file.type)) {
      showMessage("Bitte eine PNG-, JPG- oder GIF-Datei auswählen.");
      $("mediaInput").value = ""; return;
    }
    const image = new Image();
    const objectUrl = URL.createObjectURL(file);
    image.onload = () => {
      STATE.sourceImage = image;
      $("zoomSlider").value = "100"; $("cropX").value = "0"; $("cropY").value = "0";
      $("cropControl").classList.remove("hidden");
      updateCropLabels(); IMAGE_PROC.process();
      URL.revokeObjectURL(objectUrl);
      showMessage("Bild wurde in den 32 × 32-Frame geladen.", true);
    };
    image.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      showMessage("Die Bilddatei konnte nicht geladen werden.");
    };
    image.src = objectUrl;
  });
  function updateCropLabels() {
    $("zoomLabel").value = `${$("zoomSlider").value} %`;
    $("zoomLabel").textContent = $("zoomLabel").value;
    $("cropXLabel").value = $("cropX").value; $("cropXLabel").textContent = $("cropX").value;
    $("cropYLabel").value = $("cropY").value; $("cropYLabel").textContent = $("cropY").value;
  }
  ["zoomSlider", "cropX", "cropY"].forEach((id) => $(id).addEventListener("input", () => {
    updateCropLabels(); IMAGE_PROC.schedule();
  }));
  document.querySelectorAll("[data-filter]").forEach((button) => button.addEventListener("click", () => {
    STATE.filter = button.dataset.filter;
    document.querySelectorAll("[data-filter]").forEach((filter) => filter.classList.toggle("active", filter === button));
    IMAGE_PROC.schedule();
  }));
  $("brightnessSlider").addEventListener("input", () => {
    $("brightnessLabel").value = `${$("brightnessSlider").value} / 255`;
    $("brightnessLabel").textContent = $("brightnessLabel").value;
    POWER_CALC.schedule();
    IMAGE_PROC.schedule();
  });
  $("contrastSlider").addEventListener("input", () => {
    $("contrastLabel").value = `${$("contrastSlider").value} %`;
    $("contrastLabel").textContent = $("contrastLabel").value;
    IMAGE_PROC.schedule();
  });
  $("speedSlider").addEventListener("input", () => {
    $("speedLabel").value = `${$("speedSlider").value} ms`;
    $("speedLabel").textContent = $("speedLabel").value;
  });

  // Frame-Leiste verwaltet Einzelbilder; vorhandene Frames bleiben unabhängig editierbar.
  $("btnAddFrame").addEventListener("click", () => {
    if (STATE.frames.length >= CONFIG.frameLimit) return showMessage("Maximale PXF-Framezahl erreicht.");
    STATE.frames.splice(STATE.frameIndex + 1, 0, Array(PIXEL_COUNT).fill(CONFIG.defaultColor));
    STATE.frameIndex += 1; STATE.undo = [];
    UI_RENDER.strip(); UI_RENDER.meta(); COLOR_ENGINE.renderFrame(); $("btnUndo").disabled = true;
  });
  $("btnDuplicateFrame").addEventListener("click", () => {
    if (STATE.frames.length >= CONFIG.frameLimit) return showMessage("Maximale PXF-Framezahl erreicht.");
    STATE.frames.splice(STATE.frameIndex + 1, 0, STATE.frames[STATE.frameIndex].slice());
    STATE.frameIndex += 1; STATE.undo = [];
    UI_RENDER.strip(); UI_RENDER.meta(); COLOR_ENGINE.renderFrame(); $("btnUndo").disabled = true;
    showMessage("Frame kopiert.");
  });
  $("btnDeleteFrame").addEventListener("click", () => {
    if (STATE.frames.length === 1) {
      STATE.frames[0] = Array(PIXEL_COUNT).fill(CONFIG.defaultColor);
      STATE.undo = [];
    } else {
      STATE.frames.splice(STATE.frameIndex, 1);
      STATE.frameIndex = Math.min(STATE.frameIndex, STATE.frames.length - 1);
    }
    UI_RENDER.strip(); UI_RENDER.meta(); COLOR_ENGINE.renderFrame(); $("btnUndo").disabled = true;
  });
  $("btnPlay").addEventListener("click", (event) => {
    if (STATE.playing) stopAnimation();
    else {
      if (STATE.frames.length < 2) return showMessage("Für eine Animation mindestens zwei Frames anlegen.");
      STATE.playing = true; STATE.lastFrameTime = 0;
      event.currentTarget.textContent = "Ⅱ Vorschau pausieren";
      event.currentTarget.setAttribute("aria-pressed", "true");
      STATE.animationFrame = requestAnimationFrame(animationLoop);
    }
  });
  $("templateSelect").addEventListener("change", (event) => {
    loadTemplate(event.target.value); event.target.value = "";
  });

  // Drehung und Spiegelung werden auf den aktiven Frame angewendet und sind rückgängig machbar.
  $("btnRotate").addEventListener("click", () => {
    EDITOR_TOOLS.remember();
    STATE.sourceImage = null;
    $("cropControl").classList.add("hidden");
    const original = STATE.frames[STATE.frameIndex];
    const rotated = Array(PIXEL_COUNT);
    for (let y = 0; y < CONFIG.height; y += 1) {
      for (let x = 0; x < CONFIG.width; x += 1) {
        rotated[x * CONFIG.width + (CONFIG.width - 1 - y)] = original[y * CONFIG.width + x];
      }
    }
    STATE.frames[STATE.frameIndex] = rotated;
    COLOR_ENGINE.renderFrame(); UI_RENDER.strip(); UI_RENDER.meta();
  });
  $("btnFlip").addEventListener("click", () => {
    EDITOR_TOOLS.remember();
    STATE.sourceImage = null;
    $("cropControl").classList.add("hidden");
    const original = STATE.frames[STATE.frameIndex];
    STATE.frames[STATE.frameIndex] = original.map((_, index) =>
      original[Math.floor(index / CONFIG.width) * CONFIG.width + (CONFIG.width - 1 - index % CONFIG.width)]);
    COLOR_ENGINE.renderFrame(); UI_RENDER.strip(); UI_RENDER.meta();
  });

  $("btnSaveGallery").addEventListener("click", () => {
    STATE.gallery.unshift({
      name: `Motiv ${new Date().toLocaleString("de-DE")}`,
      pixels: STATE.frames[STATE.frameIndex].slice(),
      frames: STATE.frames.map((frame) => frame.slice()),
    });
    if (GALLERY_MGR.save()) showMessage("In Galerie abgelegt.", true);
  });
  $("btnClearCanvas").addEventListener("click", () => {
    EDITOR_TOOLS.remember();
    STATE.sourceImage = null; $("mediaInput").value = ""; $("cropControl").classList.add("hidden");
    STATE.frames[STATE.frameIndex] = Array(PIXEL_COUNT).fill(CONFIG.defaultColor);
    COLOR_ENGINE.renderFrame(); UI_RENDER.strip(); UI_RENDER.meta();
    showMessage("Aktueller Frame wurde geleert.");
  });
  $("btnLedTest").addEventListener("click", async () => {
    try { await FRAME_API.test(); }
    catch (error) { console.error("LED-Test fehlgeschlagen:", error); showMessage(`LED-Test nicht möglich: ${error.message}`); }
  });
  $("btnDownloadPxf").addEventListener("click", () => {
    downloadFile("pixel-frame.pxf", PXF_PROTOCOL.encode());
    showMessage("PXF2-Datei wurde heruntergeladen.", true);
  });
  $("btnUploadFrame").addEventListener("click", async () => {
    const button = $("btnUploadFrame");
    button.disabled = true;
    try { await FRAME_API.upload(); }
    catch (error) {
      FRAME_API.setConnectionState(Boolean(error.status));
      console.error("Übertragung fehlgeschlagen:", error);
      showMessage(`Übertragung fehlgeschlagen: ${error.message}`);
    } finally { button.disabled = false; }
  });
  $("btnExportGal").addEventListener("click", () => {
    downloadFile("pixel-frame-galerie.json", new Blob(
      [JSON.stringify({ version: 2, items: STATE.gallery }, null, 2)], { type: "application/json" },
    ));
  });
  $("importGalInput").addEventListener("change", async (event) => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const items = Array.isArray(parsed) ? parsed : parsed.items;
      if (!Array.isArray(items) || !items.every((item) => GALLERY_MGR.isItem(item))) {
        throw new Error("Die Datei enthält keine unterstützten Pixel-Frame-Motive.");
      }
      STATE.gallery = items.map((item) => GALLERY_MGR.normalizeItem(item)).concat(STATE.gallery);
      if (GALLERY_MGR.save()) showMessage(`${items.length} Motiv(e) importiert.`, true);
    } catch (error) {
      console.error("Galerie-Import fehlgeschlagen:", error);
      showMessage(error instanceof SyntaxError ? "Die JSON-Datei ist ungültig." : error.message);
    } finally { event.target.value = ""; }
  });

  // Strg/Cmd+Z macht den letzten Bearbeitungsschritt des aktiven Frames rückgängig.
  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault(); EDITOR_TOOLS.undo();
    }
  });

  UI_RENDER.grid();
  UI_RENDER.strip();
  UI_RENDER.meta();
  COLOR_ENGINE.renderFrame();
  GALLERY_MGR.load();
  FRAME_API.checkConnection();
  $("brightnessLabel").textContent = `${$("brightnessSlider").value} / 255`;
  $("contrastLabel").textContent = `${$("contrastSlider").value} %`;
  $("speedLabel").textContent = `${$("speedSlider").value} ms`;
  $("frameBezel").classList.add("glow");

  // Das Herz zeigt direkt nach jedem Öffnen, wie die mitgelieferten Vorlagen funktionieren.
  loadTemplate("heart", false);
})();
