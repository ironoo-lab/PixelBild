# PIXEL FRAME V2.0

## Matrix und Mapping

Die Firmware, der Simulator und der Web-Editor verwenden eine zusammenhängende
32×32-Matrix (1.024 Pixel). Die RGB-Bilddaten sind zeilenweise gespeichert;
pro Frame sind es 3.072 Bytes. Es gibt keine Panel- oder Tile-Aufteilung.

Das physische LED-Array wird zentral in `getPixelIndex(x, y)` abgebildet.
`SERPENTINE_LAYOUT` in `PIXEL_FRAME_V1.ino` und `SERPENTINE` in
`sim/esp32-simulator.js` schalten zwischen Serpentine- und linearem
Zeilenmapping um. Die tatsächliche Startposition, Orientierung und
Datenrichtung sind nicht verifiziert. Der derzeitige Serpentine-Standard ist
nur der übernommene, vorläufige Softwarewert. Diese Angaben vor dem Anschluss
anhand des Matrix-Herstellerdatenblatts prüfen. GPIO 16 bleibt der im
vorhandenen Sketch konfigurierte Datenpin.

## PXF-Dateien und ältere Inhalte

Neue Exporte und Uploads verwenden PXF2: `PXF2`, zwei Little-Endian-uint16
Werte (Frame-Anzahl und Verzögerung) und danach 3.072 RGB-Bytes pro Frame.
PXF1-Dateien werden nicht als PXF2 akzeptiert. Eine gültige gespeicherte
16×16-PXF1-Animation wird beim Start ausdrücklich als Legacy-Datei erkannt
und für die Vorschau zentriert auf 32×32 erweitert; die Quelldatei wird dabei
nicht überschrieben. Ältere Galerie-Motive werden ebenfalls zentriert
erweitert.

## Strommodell

Die Schätzung verwendet 180 mA Grundlast und 20 mA je Farbkanal bei voller
Helligkeit. Bei Überschreitung des konfigurierten Softwarelimits von 7.500 mA
wird die Helligkeit proportional reduziert. Das ist eine Schätzung, kein
Messwert und keine elektrische Schutzmaßnahme.

## Abhängigkeiten und Tests

- Firmware: Arduino-ESP32 sowie WiFi, WebServer, ESPmDNS, LittleFS,
  Preferences, Adafruit NeoPixel und ESP-Sleep APIs.
- Web-Editor: statisches HTML, CSS und JavaScript; keine Paketinstallation.
- Simulator: Node.js und ausschließlich eingebaute Node-Module.
- Simulator-Tests: `node --test sim/esp32-simulator.test.js`
- Simulator starten: `node sim/esp32-simulator.js`

Der Editor und der Simulator kommunizieren über die vorhandenen HTTP-Endpunkte
(`/api/settings`, `/api/upload`, `/api/test`); PXF2-Daten werden binär
übertragen.