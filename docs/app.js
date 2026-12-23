"use strict";

/* ------------------------------------------------------------------ *
 * Bluetooth protocol. These must match the firmware.
 * ------------------------------------------------------------------ */
const SERVICE_UUID = "55555555-1234-5678-1234-56789abcdef5";

// Write 3 bytes: pixel id (uint16, little-endian), then 1 = on / 0 = off.
// "On" lights only that pixel; "off" clears the whole strip.
const LIGHT_UUID = "55555555-1234-5678-1234-56789abcdef4";

// Write: start id (uint16 LE), then up to 6 x (x, y, z) bytes.
// Pieces must arrive in order starting at 0; the board commits the map
// by itself once pixel 299 has arrived (no separate commit write).
const MAP_DATA_UUID = "55555555-1234-5678-1234-56789abcdef6";

// Read/write the 20-byte pattern settings:
//   byte 0      effect id (0 = wipe, 1 = bands)
//   byte 1      period, 100 ms units, 1..255 (bigger = slower)
//   then effect-specific. Unused bytes are sent as 0.
//   Wipe (0):
//     byte 2      direction 0 = down, 1 = up, 2 = bounce
//     byte 3      band width: half the band's thickness in map units, 1..255
//     bytes 4-6   start colour R G B
//     bytes 7-9   mid colour   R G B
//     bytes 10-12 end colour   R G B
//   Bands (1):
//     byte 2      direction the stripes move: 0 = top, then clockwise in
//                 45 degree steps (1 = top right ... 7 = top left)
//     byte 3      width of stripe A, map units, 1..255
//     byte 4      width of stripe B, map units, 1..255
//     bytes 5-7   colour A R G B
//     bytes 8-10  colour B R G B
// The board rejects a write that isn't exactly 20 bytes or fails its checks.
const PATTERN_UUID = "55555555-1234-5678-1234-56789abcdef7";
const PATTERN_LEN = 20;

const NUM_PIXELS = 300;
const PIXELS_PER_PACKET = 6; // 2 + 6 * 3 = 20 bytes, the default BLE write size

/* ------------------------------------------------------------------ *
 * Scan settings
 * ------------------------------------------------------------------ */
const ANALYSIS_WIDTH = 320; // frames are shrunk to this width before analysis
const DARK_REFRESH_EVERY = 20; // retake the "all off" frame this often (camera exposure drifts)
const SPOT_RADIUS = 12; // pixels around the brightest point used to find the centre

/* ------------------------------------------------------------------ *
 * Page elements and state
 * ------------------------------------------------------------------ */
const $ = (id) => document.getElementById(id);
const video = $("video");
const overlay = $("overlay");
const overlayCtx = overlay.getContext("2d");

// Off-screen canvas used to read pixel values out of video frames.
const work = document.createElement("canvas");
const workCtx = work.getContext("2d", { willReadFrequently: true });

let device = null;
let service = null;
let lightChar = null;
let patternChar = null; // stays null on older firmware without the characteristic
let cameraOn = false;
let scanning = false;
let stopRequested = false;

// The finished map: NUM_PIXELS * 3 bytes (x, y, z). (0, 0, 0) = not found.
let map = loadSavedMap();

const setStatus = (msg) => ($("status").textContent = msg);
const setScanStatus = (msg) => ($("scan-status").textContent = msg);
const setMapStatus = (msg) => ($("map-status").textContent = msg);
const setPatternStatus = (msg) => ($("pat-status").textContent = msg);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ *
 * Bluetooth
 * ------------------------------------------------------------------ */

// Web Bluetooth allows only one GATT operation at a time, so all writes
// go through this chain and run one after another.
let gattChain = Promise.resolve();
function gattWrite(characteristic, bytes) {
  const result = gattChain.then(() => characteristic.writeValueWithResponse(bytes));
  gattChain = result.catch(() => {});
  return result;
}
function gattRead(characteristic) {
  const result = gattChain.then(() => characteristic.readValue());
  gattChain = result.catch(() => {});
  return result;
}

async function connect() {
  try {
    setStatus("Choose the tree…");
    device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [SERVICE_UUID] }],
    });
    device.addEventListener("gattserverdisconnected", onDisconnected);

    setStatus("Connecting…");
    const server = await device.gatt.connect();
    service = await server.getPrimaryService(SERVICE_UUID);
    lightChar = await service.getCharacteristic(LIGHT_UUID);
    setStatus(`Connected to ${device.name}`);

    try {
      patternChar = await service.getCharacteristic(PATTERN_UUID);
    } catch {
      patternChar = null;
      setPatternStatus("This firmware has no pattern settings yet");
    }
    if (patternChar) await readPattern(); // show what the tree is running now
  } catch (e) {
    setStatus("Connect failed: " + e.message);
  }
  updateButtons();
}

function onDisconnected() {
  service = null;
  lightChar = null;
  patternChar = null;
  if (scanning) stopRequested = true;
  setStatus("Disconnected");
  updateButtons();
}

function lightPixel(id, on) {
  return gattWrite(lightChar, new Uint8Array([id & 0xff, id >> 8, on ? 1 : 0]));
}

function allOff() {
  return lightPixel(0, false);
}

/* ------------------------------------------------------------------ *
 * Camera
 * ------------------------------------------------------------------ */
async function startCamera() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: "environment" }, // rear camera
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();

    // Analysis and overlay canvases share the video's shape, so a point
    // found in a frame can be drawn straight onto the overlay.
    work.width = overlay.width = ANALYSIS_WIDTH;
    work.height = overlay.height = Math.round(
      (ANALYSIS_WIDTH * video.videoHeight) / video.videoWidth,
    );
    cameraOn = true;
    setScanStatus("Camera ready");
  } catch (e) {
    setScanStatus("Camera failed: " + e.message);
  }
  updateButtons();
}

function nextVideoFrame() {
  return new Promise((resolve) => {
    if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(() => resolve());
    else setTimeout(resolve, 50);
  });
}

// Returns brightness (R + G + B, 0..765) for every point of the shrunken frame.
function grabBrightness() {
  const w = work.width;
  const h = work.height;
  workCtx.drawImage(video, 0, 0, w, h);
  const rgba = workCtx.getImageData(0, 0, w, h).data;
  const out = new Uint16Array(w * h);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    out[i] = rgba[p] + rgba[p + 1] + rgba[p + 2];
  }
  return out;
}

// Wait for the LEDs to change and the camera to catch up, then grab a frame.
// Two fresh frames are skipped so we never analyse one exposed before the change.
async function grabSettled(settleMs) {
  await sleep(settleMs);
  await nextVideoFrame();
  await nextVideoFrame();
  return grabBrightness();
}

// Find the point that got brighter than in the dark frame. Returns {x, y}
// in analysis-canvas coordinates, or null if nothing got brighter enough.
function findSpot(frame, dark, threshold) {
  const w = work.width;
  const h = work.height;

  let best = 0;
  let bestIndex = -1;
  for (let i = 0; i < frame.length; i++) {
    const diff = frame[i] - dark[i];
    if (diff > best) {
      best = diff;
      bestIndex = i;
    }
  }
  if (best < threshold) return null;

  // Weighted centre of the bright blob around the peak: steadier than the
  // single brightest point, which can jump around within the glow.
  const bx = bestIndex % w;
  const by = Math.floor(bestIndex / w);
  let sumX = 0;
  let sumY = 0;
  let sumW = 0;
  for (let y = Math.max(0, by - SPOT_RADIUS); y <= Math.min(h - 1, by + SPOT_RADIUS); y++) {
    for (let x = Math.max(0, bx - SPOT_RADIUS); x <= Math.min(w - 1, bx + SPOT_RADIUS); x++) {
      const diff = frame[y * w + x] - dark[y * w + x];
      if (diff >= best / 2) {
        sumX += x * diff;
        sumY += y * diff;
        sumW += diff;
      }
    }
  }
  return { x: sumX / sumW, y: sumY / sumW };
}

// Redraw the overlay: every found pixel as a small green circle, and the
// one just scanned (index `current`) as a larger yellow circle.
function drawSpots(spots, current) {
  overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
  overlayCtx.lineWidth = 1.5;
  spots.forEach((spot, n) => {
    if (!spot) return;
    const isCurrent = n === current;
    overlayCtx.beginPath();
    overlayCtx.arc(spot.x, spot.y, isCurrent ? 6 : 3, 0, 2 * Math.PI);
    overlayCtx.strokeStyle = isCurrent ? "#ff0" : "#0f0";
    overlayCtx.stroke();
  });
}

/* ------------------------------------------------------------------ *
 * Scan
 * ------------------------------------------------------------------ */
async function scan() {
  const settleMs = Number($("settle").value) || 300;
  const threshold = Number($("threshold").value) || 60;
  const spots = new Array(NUM_PIXELS).fill(null);

  scanning = true;
  stopRequested = false;
  updateButtons();
  overlayCtx.clearRect(0, 0, overlay.width, overlay.height);

  // Stop the screen sleeping half way through a scan.
  let wakeLock = null;
  try {
    wakeLock = await navigator.wakeLock?.request("screen");
  } catch {
    /* not supported: keep tapping the screen */
  }

  let foundCount = 0;
  let completed = false;
  try {
    let dark = null;
    for (let n = 0; n < NUM_PIXELS && !stopRequested; n++) {
      if (n % DARK_REFRESH_EVERY === 0) {
        await allOff();
        dark = await grabSettled(settleMs);
      }
      await lightPixel(n, true);
      const spot = findSpot(await grabSettled(settleMs), dark, threshold);
      spots[n] = spot;
      if (spot) foundCount++;

      drawSpots(spots, n);
      setScanStatus(`Pixel ${n + 1} / ${NUM_PIXELS}, found ${foundCount}`);
    }
    completed = !stopRequested;
    if (lightChar) await allOff();
  } catch (e) {
    setScanStatus("Scan failed: " + e.message);
  } finally {
    scanning = false;
    wakeLock?.release?.();
  }

  if (completed) {
    buildMap(spots, foundCount);
  } else if (stopRequested) {
    setScanStatus(`Stopped after finding ${foundCount} pixels. Map not changed.`);
  }
  updateButtons();
}

// Turn screen positions into map bytes, in 2D (one camera view):
//   y = height: the lowest found pixel gets 0, the highest 255.
//   x = left-right, on the SAME scale as y (so circles on the tree stay
//       circles in the map), centred on 128 = middle of the tree.
//       Left on screen = smaller x. Clamped to 0..255.
//   z = 128 for every found pixel: one view can't measure depth.
//
// "Not found" is (0, 0, 0). A found pixel always has z = 128, so it can never
// be mistaken for "not found", even at x = 0 and y = 0.
function buildMap(spots, foundCount) {
  const found = spots.filter(Boolean);
  if (found.length < 2) {
    setScanStatus(`Only ${found.length} pixels found. Check the camera view and threshold.`);
    return;
  }
  const ys = found.map((s) => s.y);
  const xs = found.map((s) => s.x);
  const top = Math.min(...ys); // screen y counts downwards, so the top is the smallest
  const bottom = Math.max(...ys);
  const centreX = (Math.min(...xs) + Math.max(...xs)) / 2;
  const unitsPerScreenPixel = 255 / (bottom - top); // shared by x and y

  const clamp = (v) => Math.min(255, Math.max(0, Math.round(v)));
  const result = new Uint8Array(NUM_PIXELS * 3); // all zeros = all "not found"
  spots.forEach((s, n) => {
    if (!s) return;
    result[n * 3] = clamp(128 + (s.x - centreX) * unitsPerScreenPixel);
    result[n * 3 + 1] = clamp((bottom - s.y) * unitsPerScreenPixel);
    result[n * 3 + 2] = 128;
  });

  map = result;
  localStorage.setItem("tree-map", JSON.stringify(Array.from(map)));
  // Keep the raw screen positions too, so the map can be rebuilt differently
  // later without rescanning.
  localStorage.setItem("tree-spots", JSON.stringify(spots));
  setScanStatus(`Scan complete: ${foundCount} of ${NUM_PIXELS} pixels found.`);
  showMapStatus();
}

function loadSavedMap() {
  try {
    const saved = JSON.parse(localStorage.getItem("tree-map"));
    if (Array.isArray(saved) && saved.length === NUM_PIXELS * 3) return Uint8Array.from(saved);
  } catch {
    /* ignore a corrupt saved map */
  }
  return null;
}

function showMapStatus() {
  if (!map) {
    setMapStatus("No map yet");
    return;
  }
  let found = 0;
  let minX = 255;
  let maxX = 0;
  for (let n = 0; n < NUM_PIXELS; n++) {
    if (map[n * 3] === 0 && map[n * 3 + 1] === 0 && map[n * 3 + 2] === 0) continue;
    found++;
    minX = Math.min(minX, map[n * 3]);
    maxX = Math.max(maxX, map[n * 3]);
  }
  // A map from the old height-only scan has every x = 128.
  const kind = found && minX === 128 && maxX === 128 ? "height only" : `2D, x ${minX}-${maxX}`;
  setMapStatus(`Map ready: ${found} of ${NUM_PIXELS} pixels placed, ${kind} (saved on this phone)`);
}

/* ------------------------------------------------------------------ *
 * Upload
 * ------------------------------------------------------------------ */
async function uploadMap() {
  try {
    const dataChar = await service.getCharacteristic(MAP_DATA_UUID);

    for (let start = 0; start < NUM_PIXELS; start += PIXELS_PER_PACKET) {
      const count = Math.min(PIXELS_PER_PACKET, NUM_PIXELS - start);
      const packet = new Uint8Array(2 + count * 3);
      packet[0] = start & 0xff;
      packet[1] = start >> 8;
      packet.set(map.subarray(start * 3, (start + count) * 3), 2);
      await gattWrite(dataChar, packet);
      setMapStatus(`Uploading… ${start + count} / ${NUM_PIXELS}`);
    }
    setMapStatus("Uploaded: the tree commits the map after the last piece");
  } catch (e) {
    const hint =
      e.name === "NotFoundError" ? " (the map characteristic isn't in the firmware yet)" : "";
    setMapStatus("Upload failed: " + e.message + hint);
  }
}

/* ------------------------------------------------------------------ *
 * Pattern settings
 * ------------------------------------------------------------------ */
const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const rgbToHex = (r, g, b) => "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");

// Form -> 20 bytes. Only sent when Apply is pressed, so dragging a colour
// picker doesn't cause a flood of writes (each one is saved to flash).
const byteInput = (id) => Math.min(255, Math.max(1, Math.round(Number($(id).value))));

function encodePattern() {
  const bytes = new Uint8Array(PATTERN_LEN); // spare bytes stay 0
  const effect = Number($("pat-effect").value);
  const seconds = Number($("pat-period").value);
  bytes[0] = effect;
  bytes[1] = Math.min(255, Math.max(1, Math.round(seconds * 10)));
  if (effect === 0) {
    bytes[2] = Number($("pat-direction").value);
    bytes[3] = byteInput("pat-width");
    bytes.set(hexToRgb($("pat-c1").value), 4);
    bytes.set(hexToRgb($("pat-c2").value), 7);
    bytes.set(hexToRgb($("pat-c3").value), 10);
  } else if (effect === 1) {
    bytes[2] = Number($("bands-direction").value);
    bytes[3] = byteInput("bands-width-a");
    bytes[4] = byteInput("bands-width-b");
    bytes.set(hexToRgb($("bands-ca").value), 5);
    bytes.set(hexToRgb($("bands-cb").value), 8);
  }
  return bytes;
}

// 20 bytes -> form. Only the chosen effect's fields are filled in; the
// other effect's fields keep whatever they had.
function showPattern(bytes) {
  $("pat-effect").value = String(bytes[0]);
  $("pat-period").value = (bytes[1] / 10).toFixed(1);
  if (bytes[0] === 0) {
    $("pat-direction").value = String(bytes[2]);
    $("pat-width").value = String(bytes[3]);
    $("pat-c1").value = rgbToHex(bytes[4], bytes[5], bytes[6]);
    $("pat-c2").value = rgbToHex(bytes[7], bytes[8], bytes[9]);
    $("pat-c3").value = rgbToHex(bytes[10], bytes[11], bytes[12]);
  } else if (bytes[0] === 1) {
    $("bands-direction").value = String(bytes[2]);
    $("bands-width-a").value = String(bytes[3]);
    $("bands-width-b").value = String(bytes[4]);
    $("bands-ca").value = rgbToHex(bytes[5], bytes[6], bytes[7]);
    $("bands-cb").value = rgbToHex(bytes[8], bytes[9], bytes[10]);
  }
  showEffectOptions();
}

// Show only the options that belong to the chosen effect.
function showEffectOptions() {
  const effect = Number($("pat-effect").value);
  $("opts-wipe").hidden = effect !== 0;
  $("opts-bands").hidden = effect !== 1;
}

async function readPattern() {
  try {
    const view = await gattRead(patternChar);
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    if (bytes.length !== PATTERN_LEN) {
      setPatternStatus(`Tree sent ${bytes.length} bytes, expected ${PATTERN_LEN}`);
      return;
    }
    showPattern(bytes);
    setPatternStatus(`Read from tree: ${Array.from(bytes.subarray(0, 13)).join(" ")}`);
  } catch (e) {
    setPatternStatus("Read failed: " + e.message);
  }
}

async function applyPattern() {
  const bytes = encodePattern();
  try {
    await gattWrite(patternChar, bytes);
    setPatternStatus(`Sent: ${Array.from(bytes.subarray(0, 13)).join(" ")}`);
  } catch (e) {
    // The board answers a bad value with an ATT error, which Chrome reports here.
    setPatternStatus("Tree rejected it: " + e.message);
  }
}

/* ------------------------------------------------------------------ *
 * Buttons
 * ------------------------------------------------------------------ */
function updateButtons() {
  const connected = lightChar !== null;
  $("btn-connect").disabled = connected;
  $("btn-camera").disabled = cameraOn;
  $("btn-test-on").disabled = !connected || scanning;
  $("btn-all-off").disabled = !connected || scanning;
  $("btn-scan").disabled = !connected || !cameraOn || scanning;
  $("btn-stop").disabled = !scanning;
  $("btn-upload").disabled = !connected || !map || scanning;
  $("btn-pat-read").disabled = !patternChar || scanning;
  $("btn-pat-apply").disabled = !patternChar || scanning;
}

async function testLight() {
  const id = Number($("test-pixel").value);
  if (!(id >= 0 && id < NUM_PIXELS)) {
    setStatus(`Pixel must be 0 to ${NUM_PIXELS - 1}`);
    return;
  }
  try {
    await lightPixel(id, true);
    setStatus(`Pixel ${id} on`);
  } catch (e) {
    setStatus("Write failed: " + e.message);
  }
}

async function testAllOff() {
  try {
    await allOff();
    setStatus("All off");
  } catch (e) {
    setStatus("Write failed: " + e.message);
  }
}

$("btn-connect").addEventListener("click", connect);
$("btn-camera").addEventListener("click", startCamera);
$("btn-test-on").addEventListener("click", testLight);
$("btn-all-off").addEventListener("click", testAllOff);
$("btn-scan").addEventListener("click", scan);
$("btn-stop").addEventListener("click", () => (stopRequested = true));
$("btn-upload").addEventListener("click", uploadMap);
$("btn-pat-read").addEventListener("click", readPattern);
$("btn-pat-apply").addEventListener("click", applyPattern);
$("pat-effect").addEventListener("change", showEffectOptions);

if (!navigator.bluetooth) {
  setStatus("Web Bluetooth isn't available here. Use Chrome on Android.");
}
showMapStatus();
updateButtons();
