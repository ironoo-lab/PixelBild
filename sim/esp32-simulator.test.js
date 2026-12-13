'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  HW_CONFIG,
  STORAGE_SIM,
  POWER_ENGINE,
  getPixelIndex,
  mapFrameToLeds,
  migrateLegacyPxf,
} = require('./esp32-simulator');

function makePxf(magic = 'PXF2', frames = 1, bytesPerFrame = HW_CONFIG.BYTES_PER_FRAME) {
  const buffer = Buffer.alloc(8 + frames * bytesPerFrame);
  buffer.write(magic, 0, 'ascii');
  buffer.writeUInt16LE(frames, 4);
  buffer.writeUInt16LE(200, 6);
  return buffer;
}

test('matrix configuration and serpentine/linear mapping cover all 32x32 pixels', () => {
  assert.equal(HW_CONFIG.MATRIX_W, 32);
  assert.equal(HW_CONFIG.MATRIX_H, 32);
  assert.equal(HW_CONFIG.NUM_LEDS, 1024);
  assert.equal(HW_CONFIG.BYTES_PER_FRAME, 3072);

  assert.equal(getPixelIndex(0, 0, false), 0);
  assert.equal(getPixelIndex(31, 0, false), 31);
  assert.equal(getPixelIndex(0, 1, false), 32);
  assert.equal(getPixelIndex(31, 31, false), 1023);
  assert.equal(getPixelIndex(0, 1, true), 63);
  assert.equal(getPixelIndex(31, 1, true), 32);
  assert.equal(getPixelIndex(0, 31, true), 1023);
  assert.equal(getPixelIndex(31, 31, true), 992);
  assert.throws(() => getPixelIndex(32, 0), RangeError);
  assert.throws(() => getPixelIndex(0, -1), RangeError);
});

test('physical LED buffer mapping preserves logical pixels in both layouts', () => {
  const pxf = makePxf();
  const logicalOffset = 8 + (32 * 3);
  pxf.set([12, 34, 56], logicalOffset);

  const serpentine = mapFrameToLeds(pxf);
  assert.deepEqual([...serpentine.subarray(getPixelIndex(0, 1) * 3, getPixelIndex(0, 1) * 3 + 3)], [12, 34, 56]);

  const linear = mapFrameToLeds(pxf, 8, false);
  assert.deepEqual([...linear.subarray(32 * 3, 32 * 3 + 3)], [12, 34, 56]);
});

test('PXF2 validation checks header, frame count, exact size, and rejects PXF1', () => {
  assert.deepEqual(
    (({ ok, frames, delay, size }) => ({ ok, frames, delay, size }))(STORAGE_SIM.validatePxf(makePxf())),
    { ok: true, frames: 1, delay: 200, size: 3080 },
  );
  assert.match(STORAGE_SIM.validatePxf(makePxf('PXF1', 1, 768)).error, /Legacy-Format/);
  assert.match(STORAGE_SIM.validatePxf(makePxf('NOPE')).error, /PXF2/);
  assert.match(STORAGE_SIM.validatePxf(makePxf('PXF2', 0)).error, /Frame-Anzahl/);
  assert.match(STORAGE_SIM.validatePxf(makePxf('PXF2', 1, 1000)).error, /PXF-Größe/);
  assert.match(STORAGE_SIM.validatePxf(makePxf('PXF2').subarray(0, 100)).error, /PXF-Größe/);
});

test('legacy PXF1 is explicitly migrated into a centered 32x32 PXF2 frame', () => {
  const legacy = makePxf('PXF1', 1, HW_CONFIG.LEGACY_BYTES_PER_FRAME);
  const sourceOffset = 8 + (15 * 16 + 15) * 3;
  legacy.set([9, 8, 7], sourceOffset);

  const migrated = migrateLegacyPxf(legacy);
  assert.equal(migrated.ok, true);
  assert.equal(migrated.buffer.toString('ascii', 0, 4), 'PXF2');
  assert.deepEqual(STORAGE_SIM.validatePxf(migrated.buffer).ok, true);
  const centeredOffset = 8 + (23 * 32 + 23) * 3;
  assert.deepEqual([...migrated.buffer.subarray(centeredOffset, centeredOffset + 3)], [9, 8, 7]);
  assert.deepEqual([...migrated.buffer.subarray(8, 11)], [0, 0, 0]);
  assert.equal(migrateLegacyPxf(makePxf('PXF1', 1, 768).subarray(0, 100)).ok, false);
});

test('PXF2 import persists the exact bytes and invalid input preserves the saved file', () => {
  const originalPaths = {
    tempPath: STORAGE_SIM.tempPath,
    currentPath: STORAGE_SIM.currentPath,
    backupPath: STORAGE_SIM.backupPath,
  };
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-frame-pxf-'));
  const pxf = makePxf();
  pxf.set([1, 2, 3], 8);

  try {
    STORAGE_SIM.tempPath = path.join(tempDir, 'temp.pxf');
    STORAGE_SIM.currentPath = path.join(tempDir, 'current.pxf');
    STORAGE_SIM.backupPath = path.join(tempDir, 'current.pxf.bak');
    assert.equal(STORAGE_SIM.savePxfAtomic(pxf).ok, true);
    assert.deepEqual(fs.readFileSync(STORAGE_SIM.currentPath), pxf);

    const invalid = makePxf('PXF1', 1, HW_CONFIG.LEGACY_BYTES_PER_FRAME);
    assert.equal(STORAGE_SIM.savePxfAtomic(invalid).ok, false);
    assert.deepEqual(fs.readFileSync(STORAGE_SIM.currentPath), pxf);
    assert.equal(fs.existsSync(STORAGE_SIM.tempPath), false);
  } finally {
    Object.assign(STORAGE_SIM, originalPaths);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('power estimate uses all RGB channels and proportionally limits brightness', () => {
  const fullWhite = makePxf();
  fullWhite.fill(255, 8);

  const raw = POWER_ENGINE.measurePeak(fullWhite, 255);
  assert.equal(raw.currentMa, 180 + (1024 * 3 * 20));
  const limited = POWER_ENGINE.evaluate(fullWhite, 255);
  assert.equal(limited.limited, true);
  assert.ok(limited.safeBrightness < 255);
  assert.ok(limited.finalMa <= HW_CONFIG.SOFTWARE_LIMIT_MA);
  assert.ok(limited.finalMa > HW_CONFIG.SOFTWARE_LIMIT_MA - 250);
});
