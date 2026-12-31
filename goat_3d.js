/* 3D view of a goat from ONE photo (admin only, a trial).
   PhotoModel.shape() cuts the goat out and estimates which parts are nearer (Depth Anything V2 Small,
   Apache-2.0). This file turns that into a raised surface carrying the photo, which can be tilted by dragging.
   It is only the side the camera saw: the far side does not exist, and the depth is an estimate, not a
   measurement. */
const Goat3D = (() => {
  const RELIEF = 0.45, JUMP = 0.08; // how far the shape stands out; the largest step a surface may bridge

  // Keeps only the biggest connected piece of the outline, so that loose bits (a shoe, a hand) do not float about.
  function largest(mask, w, h) {
    const seen = new Uint8Array(mask.length), keep = new Uint8Array(mask.length);
    let best = [];
    for (let start = 0; start < mask.length; start++) {
      if (!mask[start] || seen[start]) continue;
      const piece = [start];
      seen[start] = 1;
      for (let n = 0; n < piece.length; n++) {
        const i = piece[n], x = i % w;
        for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
          if (j >= 0 && j < mask.length && mask[j] && !seen[j]) { seen[j] = 1; piece.push(j); }
        }
      }
      if (piece.length > best.length) best = piece;
    }
    best.forEach(i => { keep[i] = 1; });
    return keep;
  }

  // depth: larger = nearer; mask: 1 = goat. Both w x h. Returns vertex positions, photo coordinates and triangles.
  function mesh(depth, outline, w, h) {
    const mask = largest(outline, w, h);
    const inside = [];
    for (let i = 0; i < mask.length; i++) if (mask[i]) inside.push(depth[i]);
    inside.sort((a, b) => a - b);
    const at = q => inside[Math.floor((inside.length - 1) * q)] || 0;
    const mid = at(0.5), span = (at(0.98) - at(0.02)) || 1, long = Math.max(w, h) - 1;
    const positions = new Float32Array(w * h * 3), uvs = new Float32Array(w * h * 2);
    for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) {
      const z = Math.max(-0.6, Math.min(0.6, (depth[i] - mid) / span)) * RELIEF;
      positions.set([(x - (w - 1) / 2) / long, ((h - 1) / 2 - y) / long, z], i * 3);
      uvs.set([x / (w - 1), y / (h - 1)], i * 2);
    }
    const indices = [];
    const add = (a, b, c) => {
      if (!mask[a] || !mask[b] || !mask[c]) return;
      const za = positions[a * 3 + 2], zb = positions[b * 3 + 2], zc = positions[c * 3 + 2];
      if (Math.max(za, zb, zc) - Math.min(za, zb, zc) <= JUMP) indices.push(a, b, c);
    };
    for (let y = 0; y < h - 1; y++) for (let x = 0; x < w - 1; x++) {
      const i = y * w + x;
      add(i, i + w, i + 1);
      add(i + 1, i + w, i + w + 1);
    }
    return { positions, uvs, indices: new Uint16Array(indices) }; // the grid stays under 65,536 points
  }

  // Draws the mesh and returns a function that shows it turned (yaw, pitch in radians).
  function renderer(canvas, data, photo) {
    const gl = canvas.getContext('webgl', { preserveDrawingBuffer: true });
    if (!gl) throw new Error('this phone cannot draw 3D (no WebGL)');
    const shader = (type, src) => {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const program = gl.createProgram();
    gl.attachShader(program, shader(gl.VERTEX_SHADER, 'attribute vec3 p; attribute vec2 t; uniform vec2 turn, size; varying vec2 uv;' +
      'void main() { float cy = cos(turn.x), sy = sin(turn.x), cx = cos(turn.y), sx = sin(turn.y);' +
      ' vec3 a = vec3(cy * p.x + sy * p.z, p.y, cy * p.z - sy * p.x);' +
      ' vec3 b = vec3(a.x, cx * a.y - sx * a.z, sx * a.y + cx * a.z);' +
      ' uv = t; gl_Position = vec4(b.x * size.x, b.y * size.y, -b.z * 0.5, 1.0); }'));
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER, 'precision mediump float; uniform sampler2D photo; varying vec2 uv;' +
      'void main() { gl_FragColor = texture2D(photo, uv); }'));
    gl.linkProgram(program); gl.useProgram(program);
    const buffer = (target, values) => { const b = gl.createBuffer(); gl.bindBuffer(target, b); gl.bufferData(target, values, gl.STATIC_DRAW); };
    const attribute = (name, values, n) => {
      buffer(gl.ARRAY_BUFFER, values);
      const loc = gl.getAttribLocation(program, name);
      gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, n, gl.FLOAT, false, 0, 0);
    };
    attribute('p', data.positions, 3);
    attribute('t', data.uvs, 2);
    buffer(gl.ELEMENT_ARRAY_BUFFER, data.indices);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, photo);
    for (const [name, value] of [[gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_MIN_FILTER, gl.LINEAR]]) gl.texParameteri(gl.TEXTURE_2D, name, value);
    gl.enable(gl.DEPTH_TEST);
    gl.clearColor(0.08, 0.08, 0.08, 1);
    const turn = gl.getUniformLocation(program, 'turn'), size = gl.getUniformLocation(program, 'size');
    return (yaw, pitch) => {
      const w = Math.round(canvas.clientWidth * devicePixelRatio), h = Math.round(canvas.clientHeight * devicePixelRatio);
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      // fit the whole photo (long side 1.0) on screen, with a little room for turning
      const long = Math.max(photo.width, photo.height), fit = 0.9 * Math.min(w / (photo.width / long), h / (photo.height / long));
      gl.viewport(0, 0, w, h);
      gl.uniform2f(turn, yaw, pitch);
      gl.uniform2f(size, 2 * fit / w, 2 * fit / h);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.drawElements(gl.TRIANGLES, data.indices.length, gl.UNSIGNED_SHORT, 0);
    };
  }

  let box = null, showing = 0;
  function close() {
    showing++;
    if (box) box.remove();
    box = null;
  }

  // Full-screen view for one photo address.
  async function open(url) {
    close();
    const mine = ++showing;
    box = document.createElement('div');
    box.id = 'goat3d';
    box.style.cssText = 'position:fixed; inset:0; z-index:500; background:#141414; color:#fff; display:flex; flex-direction:column;';
    box.innerHTML = '<div style="display:flex; justify-content:space-between; align-items:center; padding:10px 14px;"><b>3D</b>' +
      '<button type="button" style="font-size:26px; background:none; border:0; color:#fff;">✕</button></div>' +
      '<div id="goat3dStatus" style="padding:0 14px; font-size:13px; line-height:1.5;"></div>' +
      '<canvas style="flex:1; min-height:0; width:100%; touch-action:none; display:block;"></canvas>' +
      '<div style="padding:10px 14px; font-size:12px; line-height:1.5; opacity:.8;">' +
      L('Drag to tilt. This is only the side the camera saw, with estimated depth. Do not price from it.',
        'झुकाने के लिए उँगली खिसकाएँ। यह सिर्फ़ कैमरे को दिखा हिस्सा है, गहराई अनुमान है। इससे दाम तय न करें।') + '</div>';
    document.body.appendChild(box);
    box.querySelector('button').onclick = close;
    const status = box.querySelector('#goat3dStatus'), canvas = box.querySelector('canvas');
    status.textContent = L('Making the 3D view (first time: about 27 MB more to download)…', '3D बन रहा है (पहली बार: लगभग 27 MB और डाउनलोड)…');
    try {
      const resp = await fetch(url, { cache: 'no-store' });
      if (!resp.ok) throw new Error('photo download ' + resp.status);
      const shape = await PhotoModel.shape(await resp.blob());
      if (mine !== showing) return;
      if (!shape.found) { status.textContent = L('The goat could not be found in this photo. Try the other photo.', 'इस फ़ोटो में बकरी नहीं मिली। दूसरी फ़ोटो आज़माएँ।'); return; }
      const draw = renderer(canvas, mesh(shape.depth, shape.mask, shape.w, shape.h), shape.photo);
      status.textContent = '';
      let yaw = 0, pitch = 0, from = null, touched = false;
      canvas.onpointerdown = e => { touched = true; from = { x: e.clientX, y: e.clientY, yaw, pitch }; try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* not a real finger */ } };
      canvas.onpointermove = e => {
        if (!from) return;
        yaw = Math.max(-0.7, Math.min(0.7, from.yaw + (e.clientX - from.x) / 200));
        pitch = Math.max(-0.5, Math.min(0.5, from.pitch + (e.clientY - from.y) / 200));
        draw(yaw, pitch);
      };
      canvas.onpointerup = canvas.onpointercancel = () => { from = null; };
      const rock = t => { // rocks gently until touched, so the shape is noticed
        if (mine !== showing || touched) return;
        yaw = 0.45 * Math.sin(t / 900); draw(yaw, pitch); requestAnimationFrame(rock);
      };
      draw(0, 0);
      requestAnimationFrame(rock);
    } catch (e) {
      console.error('3D view failed', e);
      if (mine === showing) status.textContent = L('Could not make the 3D view: ', '3D नहीं बन सका: ') + (e && e.message ? e.message : e);
    }
  }

  return { mesh, largest, open, close };
})();
window.Goat3D = Goat3D;
