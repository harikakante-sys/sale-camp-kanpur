/* Photo quality model, running in the browser (EXPERIMENTAL). In this app it is used only by the admin
   "Photo model check" screen. Copied from the Sale Camp LAB app.

   Three steps, the same idea as the sales-camp-app project's photo model, with lighter models:
     1. YOLO11n-seg finds the goat and outlines it            (models/yolo11n-seg-640.onnx, 11 MB)
     2. DINOv2-small turns the cut-out goat into 768 numbers   (models/dinov2-small-224-int8.onnx, 24 MB)
     3. A small model turns those numbers, plus sex, teeth and weight, into one 1st/2nd/3rd prediction per goat
        (photo_grade_model.json)
   Everything runs inside the browser with
   ONNX Runtime Web (WebAssembly); no photo leaves the phone for this.

   The same code produced the numbers the model was trained on (quality-analysis/train_app_model.py), so
   training and phone cannot disagree.

   Licences: YOLO11 (Ultralytics) is AGPL-3.0 and ONNX Runtime is MIT; DINOv2-small (Meta) and
   Depth Anything V2 Small (used only by shape(), for the 3D view) are Apache-2.0. */
const PhotoModel = (() => {
  const VERSION = 'photo+details-v1';
  const FILES = { yolo: 'models/yolo11n-seg-640.onnx', dino: 'models/dinov2-small-224-int8.onnx',
    depth: ['models/depth-anything-v2-small-int8.part1', 'models/depth-anything-v2-small-int8.part2'] };
  const DEPTH_SIZE = 518, GRID = 200; // depth model input; points along the long side of the 3D shape
  const QUADRUPEDS = new Set([16, 17, 18, 19, 20, 21]); // dog, horse, sheep, cow, elephant, bear: what YOLO calls a goat
  const CONF = 0.10, IOU = 0.7, MAX_CANDIDATES = 10;     // same detection settings as the sales-camp-app project
  const YOLO_SIZE = 640, PROTO = 160, DINO_SIZE = 224, NUM_CLASSES = 80, NUM_COEFFS = 32;
  const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];

  const st = { status: 'idle', error: null, yolo: null, dino: null, depth: null, loading: null, chain: Promise.resolve() };

  function setStatus(s, err) { st.status = s; st.error = err ? String(err.message || err) : null; }
  function status() { return { status: st.status, error: st.error, version: VERSION }; }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if (window.ort) return resolve();
      const s = document.createElement('script'); s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('could not load ' + src));
      document.head.appendChild(s);
    });
  }
  async function fetchBytes(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(url + ' -> ' + r.status);
    return new Uint8Array(await r.arrayBuffer());
  }

  // Downloads (once; the service worker keeps the files) and prepares the models. Safe to call repeatedly.
  function load() {
    if (st.status === 'ready') return Promise.resolve(status());
    if (st.loading) return st.loading;
    setStatus('loading');
    st.loading = (async () => {
      try {
        await loadScript('vendor/ort/ort.wasm.min.js');
        ort.env.wasm.wasmPaths = new URL('vendor/ort/', location.href).href;
        ort.env.wasm.numThreads = 1; // multi-threading needs special web-server headers GitHub Pages cannot send
        const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
        const [yb, db] = await Promise.all([fetchBytes(FILES.yolo), fetchBytes(FILES.dino)]);
        st.yolo = await ort.InferenceSession.create(yb, opts);
        st.dino = await ort.InferenceSession.create(db, opts);
        setStatus('ready');
      } catch (e) {
        console.error('Photo model failed to load', e);
        setStatus('failed', e);
        st.loading = null;
        throw e;
      }
      return status();
    })();
    return st.loading;
  }

  function drawToCanvas(bmp, w, h) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d', { willReadFrequently: true }); x.imageSmoothingQuality = 'high';
    return { c, x };
  }

  // Step 1: outline. Returns { mask160, r, padX, padY } for the largest goat-like animal, or null.
  async function findGoat(bmp) {
    const S = YOLO_SIZE, r = Math.min(S / bmp.width, S / bmp.height);
    const nw = Math.round(bmp.width * r), nh = Math.round(bmp.height * r);
    const padX = Math.floor((S - nw) / 2), padY = Math.floor((S - nh) / 2);
    const { c, x } = drawToCanvas(bmp, S, S);
    x.fillStyle = 'rgb(114,114,114)'; x.fillRect(0, 0, S, S); x.drawImage(bmp, padX, padY, nw, nh);
    const px = x.getImageData(0, 0, S, S).data, plane = S * S, input = new Float32Array(3 * plane);
    for (let i = 0, p = 0; i < plane; i++, p += 4) { input[i] = px[p] / 255; input[plane + i] = px[p + 1] / 255; input[2 * plane + i] = px[p + 2] / 255; }
    const out = await st.yolo.run({ images: new ort.Tensor('float32', input, [1, 3, S, S]) });
    const o0 = out[st.yolo.outputNames[0]], o1 = out[st.yolo.outputNames[1]];
    const a = o0.data, N = o0.dims[2], proto = o1.data;

    // candidates: anchors whose best class (of all 80) is a quadruped, then per-class NMS
    const cands = [];
    for (let i = 0; i < N; i++) {
      let best = -1, bs = 0;
      for (let k = 0; k < NUM_CLASSES; k++) { const v = a[(4 + k) * N + i]; if (v > bs) { bs = v; best = k; } }
      if (bs < CONF || !QUADRUPEDS.has(best)) continue;
      const cx = a[i], cy = a[N + i], w = a[2 * N + i], h = a[3 * N + i];
      cands.push({ i, cls: best, score: bs, x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 });
    }
    cands.sort((p, q) => q.score - p.score);
    const kept = [];
    for (const c0 of cands) {
      if (kept.length >= MAX_CANDIDATES) break;
      let ok = true;
      for (const k of kept) {
        if (k.cls !== c0.cls) continue;
        const iw = Math.min(k.x1, c0.x1) - Math.max(k.x0, c0.x0), ih = Math.min(k.y1, c0.y1) - Math.max(k.y0, c0.y0);
        if (iw <= 0 || ih <= 0) continue;
        const inter = iw * ih, uni = (k.x1 - k.x0) * (k.y1 - k.y0) + (c0.x1 - c0.x0) * (c0.y1 - c0.y0) - inter;
        if (inter / uni > IOU) { ok = false; break; }
      }
      if (ok) kept.push(c0);
    }
    if (!kept.length) return null;

    // mask of each kept detection (32 coefficients x the 160x160 prototype maps), clipped to its box; biggest wins
    const scale = PROTO / S; let bestMask = null, bestArea = 0;
    for (const c0 of kept) {
      const coeffs = new Float32Array(NUM_COEFFS);
      for (let k = 0; k < NUM_COEFFS; k++) coeffs[k] = a[(4 + NUM_CLASSES + k) * N + c0.i];
      const bx0 = Math.max(0, Math.floor(c0.x0 * scale)), by0 = Math.max(0, Math.floor(c0.y0 * scale));
      const bx1 = Math.min(PROTO, Math.ceil(c0.x1 * scale)), by1 = Math.min(PROTO, Math.ceil(c0.y1 * scale));
      const mask = new Uint8Array(PROTO * PROTO); let area = 0;
      for (let y = by0; y < by1; y++) for (let xx = bx0; xx < bx1; xx++) {
        let z = 0; const base = y * PROTO + xx;
        for (let k = 0; k < NUM_COEFFS; k++) z += coeffs[k] * proto[k * PROTO * PROTO + base];
        if (z > 0) { mask[base] = 1; area++; } // sigmoid(z) > 0.5
      }
      if (area > bestArea) { bestArea = area; bestMask = mask; }
    }
    return bestMask && bestArea >= 20 ? { mask: bestMask, r, padX, padY } : null;
  }

  // Step 2: cut the goat out, crop tight, grey background, 224x224, then DINOv2-small -> 768 numbers.
  async function embed(bmp, found) {
    const W = bmp.width, H = bmp.height;
    const { c: c0, x: x0 } = drawToCanvas(bmp, W, H); x0.drawImage(bmp, 0, 0);
    const img = x0.getImageData(0, 0, W, H), d = img.data;
    const inMask = (px, py) => found.mask[Math.floor((py * found.r + found.padY) / 4) * PROTO + Math.floor((px * found.r + found.padX) / 4)] === 1;
    let minX = W, minY = H, maxX = -1, maxY = -1, count = 0;
    for (let py = 0; py < H; py++) for (let px = 0; px < W; px++) {
      if (inMask(px, py)) { count++; if (px < minX) minX = px; if (px > maxX) maxX = px; if (py < minY) minY = py; if (py > maxY) maxY = py; }
    }
    if (count < 100) return null;
    const pad = Math.floor(0.04 * Math.max(maxX - minX, maxY - minY));
    const cx0 = Math.max(minX - pad, 0), cy0 = Math.max(minY - pad, 0), cx1 = Math.min(maxX + pad + 1, W), cy1 = Math.min(maxY + pad + 1, H);
    const cw = cx1 - cx0, ch = cy1 - cy0;
    const { c: cc, x: cx } = drawToCanvas(bmp, cw, ch);
    const crop = cx.createImageData(cw, ch);
    for (let py = 0; py < ch; py++) for (let px = 0; px < cw; px++) {
      const si = ((py + cy0) * W + (px + cx0)) * 4, di = (py * cw + px) * 4, m = inMask(px + cx0, py + cy0);
      crop.data[di] = m ? d[si] : 128; crop.data[di + 1] = m ? d[si + 1] : 128; crop.data[di + 2] = m ? d[si + 2] : 128; crop.data[di + 3] = 255;
    }
    cx.putImageData(crop, 0, 0);
    const D = DINO_SIZE, s = D / Math.max(cw, ch), tw = Math.max(1, Math.round(cw * s)), th = Math.max(1, Math.round(ch * s));
    const { c: fc, x: fx } = drawToCanvas(bmp, D, D);
    fx.fillStyle = 'rgb(128,128,128)'; fx.fillRect(0, 0, D, D); fx.drawImage(cc, Math.floor((D - tw) / 2), Math.floor((D - th) / 2), tw, th);
    const fp = fx.getImageData(0, 0, D, D).data, plane = D * D, input = new Float32Array(3 * plane);
    for (let i = 0, p = 0; i < plane; i++, p += 4) for (let ch2 = 0; ch2 < 3; ch2++) input[ch2 * plane + i] = (fp[p + ch2] / 255 - MEAN[ch2]) / STD[ch2];
    const out = await st.dino.run({ pixels: new ort.Tensor('float32', input, [1, 3, D, D]) });
    return Float32Array.from(out[st.dino.outputNames[0]].data);
  }

  // Step 3: one prediction per goat. The numbers from each photo in which the goat was found are averaged and
  // combined with sex, teeth and weight; with no usable photo, sex, teeth and weight are used alone.
  // `model` is photo_grade_model.json, made by quality-analysis/train_app_model.py; the order of inputs must match it.
  function predict(model, vecs, goat) {
    const male = String(goat.sex).toLowerCase().startsWith('m') ? 1 : 0;
    const teeth = Math.min(Math.max(Number(goat.teeth) || 0, 0), 8) / 8;
    const logKg = Math.log(Math.max(Number(goat.weight_scale_kg || goat.weight_kg) || 0, 1));
    let x = [male, teeth, logKg, !male && teeth >= 0.75 ? 1 : 0, male * logKg];
    let scaler = model.details.scaler, coef = model.details.coef, intercept = model.details.intercept;
    if (vecs.length) {
      const vec = vecs[0].map((_, i) => vecs.reduce((acc, v) => acc + v[i], 0) / vecs.length);
      const z = vec.map((v, i) => (v - model.scaler1.mean[i]) / model.scaler1.scale[i]);
      x = x.concat(model.pca.components.map(row => row.reduce((acc, w, i) => acc + w * (z[i] - model.pca.mean[i]), 0)));
      scaler = model.scaler2; coef = model.coef; intercept = model.intercept;
    }
    const s = x.map((v, i) => (v - scaler.mean[i]) / scaler.scale[i]);
    const logits = coef.map((row, k) => row.reduce((acc, w, i) => acc + w * s[i], intercept[k]));
    const mx = Math.max(...logits), ex = logits.map(v => Math.exp(v - mx)), sum = ex.reduce((a, b) => a + b, 0);
    const probs = ex.map(v => v / sum), top = probs.indexOf(Math.max(...probs));
    return { guess: ['1st', '2nd', '3rd'][model.classes[top] - 1], conf: probs[top], probs };
  }

  // One photo in (a Blob), result out: { found, vec, ms }. Photos are handled one at a time.
  function analyse(blob) {
    const run = async () => {
      await load();
      const t0 = performance.now();
      const bmp = await createImageBitmap(blob);
      try {
        const found = await findGoat(bmp);
        const tYolo = performance.now();
        if (!found) return { found: false, ms: Math.round(tYolo - t0) };
        const vec = await embed(bmp, found);
        if (!vec) return { found: false, ms: Math.round(performance.now() - t0) };
        return { found: true, vec: Array.from(vec), version: VERSION, ms: Math.round(performance.now() - t0), msOutline: Math.round(tYolo - t0) };
      } finally { bmp.close && bmp.close(); }
    };
    const p = st.chain.then(run, run);
    st.chain = p.catch(() => {});
    return p;
  }

  // For the admin's 3D view (goat_3d.js): the goat cut out of one photo, with an estimate of which parts are
  // nearer. The depth model is fetched only when the view is first opened; it is stored in two parts.
  async function loadDepth(opts) {
    if (st.depth) return;
    const parts = await Promise.all(FILES.depth.map(fetchBytes));
    const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    parts.reduce((at, p) => { bytes.set(p, at); return at + p.length; }, 0);
    st.depth = await ort.InferenceSession.create(bytes, opts);
  }

  async function goatShape(bmp, found) {
    const W = bmp.width, H = bmp.height;
    // the outline is coarse (160 x 160), so it is smoothed by blending neighbouring cells
    const cell = (x, y) => found.mask[Math.max(0, Math.min(PROTO - 1, y)) * PROTO + Math.max(0, Math.min(PROTO - 1, x))];
    const isGoat = (px, py) => {
      const u = (px * found.r + found.padX) / 4 - 0.5, v = (py * found.r + found.padY) / 4 - 0.5;
      const x = Math.floor(u), y = Math.floor(v), fx = u - x, fy = v - y;
      return (cell(x, y) * (1 - fx) + cell(x + 1, y) * fx) * (1 - fy) + (cell(x, y + 1) * (1 - fx) + cell(x + 1, y + 1) * fx) * fy >= 0.5;
    };
    let minX = W, minY = H, maxX = -1, maxY = -1;
    for (let py = 0; py < H; py += 2) for (let px = 0; px < W; px += 2) {
      if (isGoat(px, py)) { if (px < minX) minX = px; if (px > maxX) maxX = px; if (py < minY) minY = py; if (py > maxY) maxY = py; }
    }
    if (maxX - minX < 20 || maxY - minY < 20) return null;
    const pad = Math.floor(0.04 * Math.max(maxX - minX, maxY - minY));
    const x0 = Math.max(minX - pad, 0), y0 = Math.max(minY - pad, 0);
    const cw = Math.min(maxX + pad + 1, W) - x0, ch = Math.min(maxY + pad + 1, H) - y0;
    const { c: photo, x: px2d } = drawToCanvas(bmp, cw, ch); px2d.drawImage(bmp, x0, y0, cw, ch, 0, 0, cw, ch);

    // depth: the crop, longest side about 518 and both sides multiples of 14
    const scale = DEPTH_SIZE / Math.max(cw, ch), side = n => Math.max(14, Math.round(n * scale / 14) * 14);
    const dw = side(cw), dh = side(ch);
    const { x: dx } = drawToCanvas(bmp, dw, dh); dx.drawImage(photo, 0, 0, dw, dh);
    const p = dx.getImageData(0, 0, dw, dh).data, plane = dw * dh, input = new Float32Array(3 * plane);
    for (let i = 0, q = 0; i < plane; i++, q += 4) for (let k = 0; k < 3; k++) input[k * plane + i] = (p[q + k] / 255 - MEAN[k]) / STD[k];
    const out = await st.depth.run({ [st.depth.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, dh, dw]) });
    const tensor = out[st.depth.outputNames[0]], map = tensor.data, mh = tensor.dims[tensor.dims.length - 2], mw = tensor.dims[tensor.dims.length - 1];

    const g = GRID / Math.max(cw, ch), w = Math.max(2, Math.round(cw * g)), h = Math.max(2, Math.round(ch * g));
    const depth = new Float32Array(w * h), mask = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, fx = x / (w - 1), fy = y / (h - 1);
      depth[i] = map[Math.round(fy * (mh - 1)) * mw + Math.round(fx * (mw - 1))];
      mask[i] = isGoat(x0 + fx * (cw - 1), y0 + fy * (ch - 1)) ? 1 : 0;
    }
    return { photo, depth, mask, w, h };
  }

  function shape(blob) {
    const run = async () => {
      await load();
      await loadDepth({ executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
      const t0 = performance.now();
      const bmp = await createImageBitmap(blob);
      try {
        const found = await findGoat(bmp);
        const made = found && await goatShape(bmp, found);
        return made ? { found: true, ...made, ms: Math.round(performance.now() - t0) } : { found: false };
      } finally { bmp.close && bmp.close(); }
    };
    const p = st.chain.then(run, run);
    st.chain = p.catch(() => {});
    return p;
  }

  return { VERSION, load, status, analyse, predict, shape };
})();
