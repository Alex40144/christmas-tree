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
//   Helix (2):
//     byte 2      bit 0 = travel (0 up, 1 down), bit 1 = slope (0 "/", 1 "\")
//     byte 3      stripes around the tree, 1..4
//     byte 4      width of stripe A, map units, 1..255
//     byte 5      width of stripe B, map units, 1..255
//     bytes 6-8   colour A R G B
//     bytes 9-11  colour B R G B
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
  const angle = Number($("scan-view").value); // fixed at the start: changing the list mid-scan does nothing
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
    if (foundCount < 10) {
      setScanStatus(`Only ${foundCount} pixels found. Check the camera view and threshold. View not saved.`);
    } else {
      views[angle] = spots;
      saveViews();
      setScanStatus(`Scan complete: ${foundCount} of ${NUM_PIXELS} pixels found in this view.`);
      buildMapFromViews();
    }
  } else if (stopRequested) {
    setScanStatus(`Stopped after finding ${foundCount} pixels. View not saved.`);
  }
  showViewsStatus();
  updateButtons();
}

/* ------------------------------------------------------------------ *
 * Building the map from one or more views
 *
 * Map coordinates (all 0..255, one shared scale so shapes aren't squashed):
 *   y  height: bottom of the tree 0, top 255
 *   x  left-right as seen from the Front view, centre line 128, right bigger
 *   z  front-back, centre line 128, FRONT bigger (towards where you stood)
 * (0, 0, 0) means "not found".
 *
 * A camera at angle a (0 = front, +90 = to the right as you face the tree)
 * sees a point (x, z), measured from the centre line, at screen position
 *     u = x * cos(a) - z * sin(a)
 * Every view that saw a pixel gives one such equation; two or more views
 * from different angles pin down x and z (least squares).
 * ------------------------------------------------------------------ */
const VIEW_NAMES = { "-90": "90° left", "-45": "45° left", 0: "Front", 45: "45° right", 90: "90° right" };
const OUTLIER = 20; // map units: a view this far from the others is treated as a bad detection
const MAX_GAP = 6; // fill missing pixels from string neighbours at most this many places away
const MIN_COMMON = 10; // pixels a view must share with the reference view to be aligned to it

let views = loadSavedViews(); // { angle: spots[] }, spots in analysis-canvas pixels

function loadSavedViews() {
  try {
    const saved = JSON.parse(localStorage.getItem("tree-views"));
    if (saved && typeof saved === "object") return saved;
    // A scan made by the earlier 2D page: treat it as the Front view.
    const old = JSON.parse(localStorage.getItem("tree-spots"));
    if (Array.isArray(old) && old.length === NUM_PIXELS) return { 0: old };
  } catch {
    /* ignore corrupt saved views */
  }
  return {};
}

function saveViews() {
  localStorage.setItem("tree-views", JSON.stringify(views));
}

function showViewsStatus() {
  const angles = Object.keys(views).map(Number).sort((a, b) => a - b);
  if (!angles.length) {
    $("views-status").textContent = "No views scanned yet";
    return;
  }
  const parts = angles.map((a) => `${VIEW_NAMES[a]} (${views[a].filter(Boolean).length})`);
  $("views-status").textContent = "Views scanned: " + parts.join(", ");
}

function clearViews() {
  if (!confirm("Forget every scanned view? The current map is kept until you scan again.")) return;
  views = {};
  saveViews();
  showViewsStatus();
  updateButtons();
}

const median = (values) => {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

// Least-squares line fit  target = p * x + q, ignoring points more than
// OUTLIER away on a second pass (bad detections in either view).
function fitLine(pairs) {
  const fit = (pts) => {
    const n = pts.length;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (const [x, y] of pts) {
      sx += x; sy += y; sxx += x * x; sxy += x * y;
    }
    const p = (n * sxy - sx * sy) / (n * sxx - sx * sx);
    return { p, q: (sy - p * sx) / n };
  };
  let line = fit(pairs);
  const kept = pairs.filter(([x, y]) => Math.abs(line.p * x + line.q - y) <= OUTLIER);
  if (kept.length >= MIN_COMMON) line = fit(kept);
  return line;
}

// Turn one view's screen positions into {u, h} in map units.
//   h: height. The reference view is scaled so its lowest pixel is 0 and
//      highest 255. Other views are lined up with the reference using the
//      pixels both saw, so a camera a little nearer or further doesn't matter.
//   u: screen left-right, same scale, 0 = the tree's centre line. The centre
//      line is found from the top of the tree, which sits on the trunk axis.
function normaliseView(spots, refHeights) {
  const found = spots.filter(Boolean);
  // Top and bottom of the tree on screen (screen y counts downwards). Taken
  // at the 1st and 99th percentile, not the extremes, so a single stray
  // detection (a reflection on the ceiling, say) can't stretch the scale.
  const ys = found.map((s) => s.y).sort((a, b) => a - b);
  const top = ys[Math.floor(ys.length * 0.01)];
  const bottom = ys[Math.ceil(ys.length * 0.99) - 1];

  // height = p * screenY + q  (p is negative: up the screen = higher)
  let p = -255 / (bottom - top);
  let q = (255 * bottom) / (bottom - top);
  if (refHeights) {
    const pairs = [];
    spots.forEach((s, n) => {
      if (s && refHeights[n] != null) pairs.push([s.y, refHeights[n]]);
    });
    if (pairs.length >= MIN_COMMON) {
      const line = fitLine(pairs);
      if (line.p < 0) ({ p, q } = line);
    }
  }
  const unitsPerScreenPixel = -p;

  // Centre line: the tree's top sits on the trunk axis, so take the median
  // screen x of the highest 5% of pixels (median: one stray point among them
  // doesn't move it).
  const byHeight = [...found].sort((a, b) => a.y - b.y); // highest first
  const topCount = Math.max(3, Math.round(found.length * 0.05));
  const centreX = median(byHeight.slice(0, topCount).map((s) => s.x));

  return spots.map((s) => (s ? { u: (s.x - centreX) * unitsPerScreenPixel, h: p * s.y + q } : null));
}

// Combine the views for one pixel. obs = [{c, s, u, h}] from each view that
// saw it. Returns {y, x, z} (x and z null if the views can't pin them down).
function solvePixel(obs, flat) {
  // Height: every view measures it directly. With 3+ views, drop any that
  // disagree with the median (a reflection, or the wrong spot detected).
  if (obs.length >= 3) {
    const m = median(obs.map((o) => o.h));
    const agree = obs.filter((o) => Math.abs(o.h - m) <= OUTLIER);
    if (agree.length >= 2) obs = agree;
  }
  const y = obs.reduce((a, o) => a + o.h, 0) / obs.length;

  // Only one viewing angle in the whole scan set: a flat 2D map, x = u.
  if (flat) return { y, x: obs[0].u, z: 0, residual: 0 };

  for (;;) {
    // Normal equations for  u = c*x - s*z  over all observations.
    let a11 = 0, a12 = 0, a22 = 0, b1 = 0, b2 = 0;
    for (const o of obs) {
      a11 += o.c * o.c; a12 += -o.c * o.s; a22 += o.s * o.s;
      b1 += o.c * o.u; b2 += -o.s * o.u;
    }
    const det = a11 * a22 - a12 * a12;
    if (det < 0.2) return { y, x: null, z: null }; // one angle only, or two opposite ones
    const x = (b1 * a22 - b2 * a12) / det;
    const z = (a11 * b2 - a12 * b1) / det;

    const errs = obs.map((o) => Math.abs(o.c * x - o.s * z - o.u));
    const worst = errs.indexOf(Math.max(...errs));
    if (obs.length >= 3 && errs[worst] > OUTLIER) {
      obs = obs.filter((_, i) => i !== worst); // drop the bad view and solve again
      continue;
    }
    return { y, x, z, residual: errs.reduce((a, e) => a + e, 0) / errs.length };
  }
}

function buildMapFromViews() {
  const angles = Object.keys(views).map(Number);
  if (!angles.length) return;

  // Reference view: Front if scanned, otherwise the one that found most pixels.
  const refAngle = angles.includes(0)
    ? 0
    : angles.reduce((best, a) => (views[a].filter(Boolean).length > views[best].filter(Boolean).length ? a : best));
  const ref = normaliseView(views[refAngle], null);
  const refHeights = ref.map((r) => (r ? r.h : null));

  const norm = {};
  for (const a of angles) norm[a] = a === refAngle ? ref : normaliseView(views[a], refHeights);
  const flat = angles.length === 1;

  // Solve each pixel from the views that saw it.
  const solved = new Array(NUM_PIXELS).fill(null);
  let residualSum = 0;
  let residualCount = 0;
  for (let n = 0; n < NUM_PIXELS; n++) {
    const obs = [];
    for (const a of angles) {
      const v = norm[a][n];
      if (!v) continue;
      const rad = (a * Math.PI) / 180;
      obs.push({ c: Math.cos(rad), s: Math.sin(rad), u: v.u, h: v.h });
    }
    if (!obs.length) continue;
    solved[n] = solvePixel(obs, flat);
    if (solved[n].residual != null) {
      residualSum += solved[n].residual;
      residualCount++;
    }
  }

  // Fill gaps from neighbours along the string: pixel n sits between n-1 and
  // n+1. Used for x/z when the views couldn't pin them down, and for pixels
  // no view saw at all (e.g. behind the tree, against the wall).
  const complete = (n) => solved[n] && solved[n].x != null;
  const interpolated = new Array(NUM_PIXELS).fill(false);
  const filled = solved.map((s) => (s ? { ...s } : null));
  for (let n = 0; n < NUM_PIXELS; n++) {
    if (complete(n)) continue;
    let lo = n - 1;
    while (lo >= 0 && n - lo <= MAX_GAP && !complete(lo)) lo--;
    let hi = n + 1;
    while (hi < NUM_PIXELS && hi - n <= MAX_GAP && !complete(hi)) hi++;
    const okLo = lo >= 0 && n - lo <= MAX_GAP && complete(lo);
    const okHi = hi < NUM_PIXELS && hi - n <= MAX_GAP && complete(hi);
    if (!okLo || !okHi) continue; // too far from measured pixels: leave as not found
    const t = (n - lo) / (hi - lo);
    const mix = (a, b) => a + (b - a) * t;
    const A = solved[lo];
    const B = solved[hi];
    let x;
    let z;
    if (flat) {
      x = mix(A.x, B.x);
      z = 0;
    } else {
      // The string wraps round the tree, so a straight line between the two
      // measured neighbours would cut through the trunk. Go round instead:
      // blend angle and distance from the centre line. Which way round?
      // The way the string was already heading just before `lo`.
      const angLo = Math.atan2(A.z, A.x);
      let delta = Math.atan2(B.z, B.x) - angLo;
      delta = Math.atan2(Math.sin(delta), Math.cos(delta)); // shortest way, -pi..pi
      if (lo > 0 && complete(lo - 1)) {
        let step = angLo - Math.atan2(solved[lo - 1].z, solved[lo - 1].x);
        step = Math.atan2(Math.sin(step), Math.cos(step));
        if (Math.abs(step) > 0.05 && Math.sign(step) !== Math.sign(delta)) {
          delta += delta > 0 ? -2 * Math.PI : 2 * Math.PI; // the long way, as the string goes
        }
      }
      const ang = angLo + delta * t;
      const rad = mix(Math.hypot(A.x, A.z), Math.hypot(B.x, B.z));
      x = rad * Math.cos(ang);
      z = rad * Math.sin(ang);
    }
    filled[n] = { x, z, y: solved[n] ? solved[n].y : mix(A.y, B.y) }; // keep a measured height
    interpolated[n] = true;
  }

  // To bytes.
  const clamp = (v) => Math.min(255, Math.max(0, Math.round(v)));
  const result = new Uint8Array(NUM_PIXELS * 3); // all zeros = all "not found"
  let measured = 0;
  let guessed = 0;
  filled.forEach((p, n) => {
    if (!p || p.x == null) return;
    result[n * 3] = clamp(128 + p.x);
    result[n * 3 + 1] = clamp(p.y);
    result[n * 3 + 2] = clamp(128 + p.z);
    // Never let a real pixel look like "not found".
    if (!result[n * 3] && !result[n * 3 + 1] && !result[n * 3 + 2]) result[n * 3 + 2] = 1;
    if (interpolated[n]) guessed++;
    else measured++;
  });

  map = result;
  mapGuessed = interpolated;
  localStorage.setItem("tree-map", JSON.stringify(Array.from(map)));
  const quality = residualCount ? `, views agree to ±${(residualSum / residualCount).toFixed(1)}` : "";
  setScanStatus(
    `${flat ? "2D" : "3D"} map built from ${angles.length} view(s): ${measured} measured, ` +
      `${guessed} filled from neighbours, ${NUM_PIXELS - measured - guessed} not placed${quality}.`,
  );
  showMapStatus();
}

let mapGuessed = null; // which pixels were filled from neighbours (only known until reload)

// Two panels: front view (x across, height up) and top view (x across, front down).
function drawMapPreview() {
  const canvas = $("map-preview");
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = "#444";
  ctx.strokeRect(0.5, 0.5, 255, 255);
  ctx.strokeRect(256.5, 0.5, 255, 255);
  if (!map) return;
  for (let n = 0; n < NUM_PIXELS; n++) {
    const x = map[n * 3];
    const y = map[n * 3 + 1];
    const z = map[n * 3 + 2];
    if (!x && !y && !z) continue;
    ctx.fillStyle = mapGuessed && mapGuessed[n] ? "#fa0" : "#0f0";
    ctx.fillRect(x - 1, 255 - y - 1, 3, 3);
    ctx.fillRect(256 + x - 1, z - 1, 3, 3);
  }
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
  let allX128 = true;
  let allZ128 = true;
  for (let n = 0; n < NUM_PIXELS; n++) {
    if (map[n * 3] === 0 && map[n * 3 + 1] === 0 && map[n * 3 + 2] === 0) continue;
    found++;
    if (map[n * 3] !== 128) allX128 = false;
    if (map[n * 3 + 2] !== 128) allZ128 = false;
  }
  const kind = !allZ128 ? "3D" : allX128 ? "height only" : "2D";
  setMapStatus(`Map ready: ${found} of ${NUM_PIXELS} pixels placed, ${kind} (saved on this phone)`);
  drawMapPreview();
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
  } else if (effect === 2) {
    bytes[2] = Number($("helix-direction").value);
    bytes[3] = Number($("helix-stripes").value);
    bytes[4] = byteInput("helix-width-a");
    bytes[5] = byteInput("helix-width-b");
    bytes.set(hexToRgb($("helix-ca").value), 6);
    bytes.set(hexToRgb($("helix-cb").value), 9);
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
  } else if (bytes[0] === 2) {
    $("helix-direction").value = String(bytes[2]);
    $("helix-stripes").value = String(bytes[3]);
    $("helix-width-a").value = String(bytes[4]);
    $("helix-width-b").value = String(bytes[5]);
    $("helix-ca").value = rgbToHex(bytes[6], bytes[7], bytes[8]);
    $("helix-cb").value = rgbToHex(bytes[9], bytes[10], bytes[11]);
  }
  showEffectOptions();
}

// Show only the options that belong to the chosen effect.
function showEffectOptions() {
  const effect = Number($("pat-effect").value);
  $("opts-wipe").hidden = effect !== 0;
  $("opts-bands").hidden = effect !== 1;
  $("opts-helix").hidden = effect !== 2;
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
  $("btn-clear-views").disabled = scanning || !Object.keys(views).length;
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
$("btn-clear-views").addEventListener("click", clearViews);

if (!navigator.bluetooth) {
  setStatus("Web Bluetooth isn't available here. Use Chrome on Android.");
}
showMapStatus();
showViewsStatus();
updateButtons();
