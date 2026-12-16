// ═══════════════════════════════════════════════════════════
// FaceID PWA — распознавание лиц в браузере
// ═══════════════════════════════════════════════════════════

const FACEAPI_CDN = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.12/dist/face-api.js';
const MODEL_URL = 'https://cdn.jsdelivr.net/gh/justadudewhohacks/face-api.js@master/weights';

// ─── Утилиты ───

const $ = (id) => document.getElementById(id);

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function toast(msg, type = 'info', duration = 3500) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = `toast show ${type}`;
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}

function setStatus(text, cls = '') {
  $('status-text').textContent = text;
  $('status').className = 'status ' + cls;
}

function genId() {
  return Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

// ─── Настройки ───

const settings = (() => {
  try {
    const raw = localStorage.getItem('faceid_settings');
    return raw ? { threshold: 0.5, minPhotos: 3, ...JSON.parse(raw) }
               : { threshold: 0.5, minPhotos: 3 };
  } catch { return { threshold: 0.5, minPhotos: 3 }; }
})();

function saveSettings() {
  try { localStorage.setItem('faceid_settings', JSON.stringify(settings)); } catch {}
}

// ─── IndexedDB ───

const DB_NAME = 'faceid_db';
const DB_VERSION = 1;

class FaceDB {
  constructor() { this._promise = null; this.ready = false; }

  open() {
    if (this._promise) return this._promise;
    this._promise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('people')) {
          db.createObjectStore('people', { keyPath: 'id' });
        }
      };
      req.onsuccess = (e) => { this.ready = true; resolve(e.target.result); };
      req.onerror = () => reject(req.error);
    });
    return this._promise;
  }

  async _tx(mode, fn) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('people', mode);
      const store = tx.objectStore('people');
      let result;
      try { result = fn(store); } catch (e) { reject(e); return; }
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
    });
  }

  async getAll() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('people', 'readonly');
      const req = tx.objectStore('people').getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  put(person) {
    return this._tx('readwrite', (s) => s.put(person));
  }

  delete(id) {
    return this._tx('readwrite', (s) => s.delete(id));
  }

  clear() {
    return this._tx('readwrite', (s) => s.clear());
  }
}

const db = new FaceDB();

// ─── Matcher (ансамбль min + centroid) ───

class Matcher {
  constructor() {
    this.people = [];
    this.threshold = 0.5;
  }

  setThreshold(v) { this.threshold = Number(v); }

  setPeople(people) {
    this.people = people
      .filter(p => p.descriptors && p.descriptors.length > 0)
      .map(p => {
        const descs = p.descriptors.map(d =>
          d instanceof Float32Array ? d : new Float32Array(d)
        );
        const centroid = new Float32Array(descs[0].length);
        for (const d of descs) {
          for (let i = 0; i < d.length; i++) centroid[i] += d[i];
        }
        for (let i = 0; i < centroid.length; i++) centroid[i] /= descs.length;
        return { id: p.id, name: p.name, descriptors: descs, centroid };
      });
  }

  match(descriptor) {
    if (!this.people.length) return null;
    const desc = descriptor instanceof Float32Array ? descriptor : new Float32Array(descriptor);

    let best = null;
    for (const p of this.people) {
      let minDist = Infinity;
      for (const stored of p.descriptors) {
        const d = euclideanDist(desc, stored);
        if (d < minDist) minDist = d;
      }
      const centroidDist = euclideanDist(desc, p.centroid);
      const score = 0.5 * minDist + 0.5 * centroidDist;

      if (!best || score < best.score) {
        best = {
          person_id: p.id,
          name: p.name,
          distance: score,
          min_distance: minDist,
          centroid_distance: centroidDist,
          is_match: score < this.threshold,
        };
      }
    }
    return best;
  }
}

function euclideanDist(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

const matcher = new Matcher();

// ─── Качество ───

function assessQuality(canvas, box, detScore) {
  const size = Math.min(box.width, box.height);
  let sizeScore = size < 30 ? 0 : size < 80 ? size / 80 : 1;
  const confScore = Math.max(0, Math.min(1, (detScore - 0.3) / 0.7));

  let sharpScore = 0.5;
  try {
    const w = Math.min(64, Math.round(box.width));
    const h = Math.min(64, Math.round(box.height));
    if (w > 3 && h > 3) {
      const tmp = document.createElement('canvas');
      tmp.width = w; tmp.height = h;
      tmp.getContext('2d').drawImage(canvas, box.x, box.y, box.width, box.height, 0, 0, w, h);
      const data = tmp.getContext('2d').getImageData(0, 0, w, h).data;
      const gray = new Float32Array(w * h);
      for (let i = 0; i < w * h; i++) {
        gray[i] = (data[i * 4] + data[i * 4 + 1] + data[i * 4 + 2]) / 3;
      }
      let sum = 0, sumSq = 0, count = 0;
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const i = y * w + x;
          const l = -4 * gray[i] + gray[i - w] + gray[i + w] + gray[i - 1] + gray[i + 1];
          sum += l; sumSq += l * l; count++;
        }
      }
      const mean = sum / count;
      const variance = sumSq / count - mean * mean;
      sharpScore = Math.min(1, variance / 300);
    }
  } catch {}

  const total = Math.round((sizeScore * 0.35 + confScore * 0.25 + sharpScore * 0.40) * 100);
  return Math.max(0, Math.min(100, total));
}

// ─── Загрузка face-api.js и моделей ───

function loadFaceApiScript() {
  return new Promise((resolve, reject) => {
    if (typeof faceapi !== 'undefined') return resolve();
    const s = document.createElement('script');
    s.src = FACEAPI_CDN;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Не удалось загрузить face-api.js'));
    document.head.appendChild(s);
  });
}

async function loadModels() {
  $('loader-progress').textContent = 'tinyFaceDetector…';
  await faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL);
  $('loader-progress').textContent = 'faceLandmark68…';
  await faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL);
  $('loader-progress').textContent = 'faceRecognition…';
  await faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL);
  $('loader-progress').textContent = 'ssdMobilenetv1…';
  await faceapi.nets.ssdMobilenetv1.loadFromUri(MODEL_URL);
  $('loader-progress').textContent = '';
}

// ─── Обработка фото ───

async function prepareImage(file, maxDim = 1600) {
  const bitmap = await createImageBitmap(file);
  if (bitmap.width <= maxDim && bitmap.height <= maxDim) return bitmap;
  const scale = Math.min(maxDim / bitmap.width, maxDim / bitmap.height);
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  return canvas;
}

async function detectFaces(source) {
  const options = new faceapi.SsdMobilenetv1Options({ minConfidence: 0.5 });
  return faceapi.detectAllFaces(source, options).withFaceLandmarks().withFaceDescriptors();
}

async function cropFace(source, box, size = 128) {
  const canvas = document.createElement('canvas');
  canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext('2d');
  const pad = 0.3;
  const sw0 = source.width || source.videoWidth || source.naturalWidth;
  const sh0 = source.height || source.videoHeight || source.naturalHeight;
  const sx = Math.max(0, box.x - box.width * pad);
  const sy = Math.max(0, box.y - box.height * pad);
  const sw = Math.min(sw0, box.x + box.width * (1 + pad)) - sx;
  const sh = Math.min(sh0, box.y + box.height * (1 + pad)) - sy;
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, size, size);
  return canvas.toDataURL('image/jpeg', 0.85);
}

// ═══════════════════════════════════════════════════════════
// ВКЛАДКА: РАСПОЗНАВАНИЕ
// ═══════════════════════════════════════════════════════════

function setupRecognize() {
  const drop = $('drop-zone');
  const input = $('photo-input');

  drop.addEventListener('click', () => input.click());
  drop.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); }
  });
  ['dragenter', 'dragover'].forEach(ev => {
    drop.addEventListener(ev, e => {
      e.preventDefault(); e.stopPropagation();
      drop.classList.add('drag-over');
    });
  });
  ['dragleave', 'drop'].forEach(ev => {
    drop.addEventListener(ev, e => {
      e.preventDefault(); e.stopPropagation();
      drop.classList.remove('drag-over');
    });
  });
  drop.addEventListener('drop', e => {
    const file = [...e.dataTransfer.files].find(f => f.type.startsWith('image/'));
    if (file) processRecognizeFile(file);
    else toast('Перетащите изображение', 'error');
  });
  input.addEventListener('change', e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) processRecognizeFile(file);
  });

  $('cam-open').addEventListener('click', openRecogCam);
  $('cam-capture').addEventListener('click', captureRecogCam);
  $('cam-close').addEventListener('click', closeRecogCam);
}

async function processRecognizeFile(file) {
  $('recognize-loading').classList.remove('hidden');
  $('result-view').classList.add('hidden');
  $('drop-zone').classList.add('hidden');

  try {
    const source = await prepareImage(file);
    const t0 = performance.now();
    const detections = await detectFaces(source);
    const elapsed = Math.round(performance.now() - t0);

    const canvas = $('photo-canvas');
    const w = source.width || source.videoWidth || source.naturalWidth;
    const h = source.height || source.videoHeight || source.naturalHeight;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(source, 0, 0, w, h);

    const faces = detections.map(det => {
      const descriptor = det.descriptor;
      const match = matcher.match(descriptor);
      const box = det.detection.box;
      const quality = assessQuality(canvas, box, det.detection.score);

      const cropCanvas = document.createElement('canvas');
      cropCanvas.width = 128; cropCanvas.height = 128;
      const cctx = cropCanvas.getContext('2d');
      const pad = 0.3;
      const sx = Math.max(0, box.x - box.width * pad);
      const sy = Math.max(0, box.y - box.height * pad);
      const sw = Math.min(w, box.x + box.width * (1 + pad)) - sx;
      const sh = Math.min(h, box.y + box.height * (1 + pad)) - sy;
      cctx.drawImage(source, sx, sy, sw, sh, 0, 0, 128, 128);

      return {
        box: { x: box.x, y: box.y, width: box.width, height: box.height },
        score: det.detection.score,
        match,
        quality,
        cropDataUrl: cropCanvas.toDataURL('image/jpeg', 0.85),
      };
    });

    drawBoxes(ctx, faces, w);
    renderFaceList(faces);

    $('faces-count').textContent = faces.length;
    $('photo-meta').textContent = `${elapsed} мс · ${w}×${h} · порог ${settings.threshold.toFixed(2)}`;

    $('result-view').classList.remove('hidden');
  } catch (e) {
    console.error(e);
    toast('Ошибка: ' + e.message, 'error', 6000);
  } finally {
    $('recognize-loading').classList.add('hidden');
    $('drop-zone').classList.remove('hidden');
  }
}

function drawBoxes(ctx, faces, canvasWidth) {
  const fontSize = Math.max(14, Math.round(canvasWidth / 50));
  ctx.font = `600 ${fontSize}px -apple-system, sans-serif`;
  ctx.textBaseline = 'top';

  for (const f of faces) {
    const b = f.box;
    const isKnown = f.match && f.match.is_match;
    const color = isKnown ? '#10b981' : '#ef4444';

    let label = '?';
    if (f.match) {
      const pct = Math.round((1 - f.match.distance / 0.6) * 100);
      label = isKnown ? `${f.match.name} · ${pct}%` : `? ${pct}%`;
    }

    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(2, canvasWidth / 400);
    ctx.shadowColor = color;
    ctx.shadowBlur = 12;
    ctx.strokeRect(b.x, b.y, b.width, b.height);
    ctx.shadowBlur = 0;

    const pad = 6;
    const textW = ctx.measureText(label).width;
    const labelH = fontSize + pad * 2;
    const labelY = Math.max(0, b.y - labelH);

    ctx.fillStyle = color;
    ctx.fillRect(b.x, labelY, textW + pad * 2, labelH);
    ctx.fillStyle = '#000';
    ctx.fillText(label, b.x + pad, labelY + pad);
  }
}

function renderFaceList(faces) {
  const list = $('faces-list');
  if (faces.length === 0) {
    list.innerHTML = '<div class="empty-block" style="padding:24px 12px;font-size:12px">Лица не обнаружены</div>';
    return;
  }

  list.innerHTML = faces.map(f => {
    const m = f.match;
    const isKnown = m && m.is_match;
    const name = isKnown ? m.name : 'Неизвестный';
    const dist = m ? m.distance.toFixed(3) : '—';
    const cls = isKnown ? 'known' : 'unknown';
    const barColor = isKnown ? 'var(--success)' : 'var(--danger)';
    const barWidth = m ? Math.max(0, Math.min(100, (1 - m.distance / 0.7) * 100)) : 0;

    const details = m ? `
      <div class="face-meta">
        дистанция: ${dist} ·
        min: ${m.min_distance.toFixed(3)} ·
        centroid: ${m.centroid_distance.toFixed(3)}
      </div>` : '';

    const quality = f.quality
      ? `<span class="quality-tag ${f.quality >= 60 ? 'ok' : 'low'}">${f.quality}%</span>`
      : '';

    return `
      <div class="face-item ${cls}">
        <img class="face-crop" src="${f.cropDataUrl}" alt="">
        <div class="face-body">
          <div>
            <div class="face-name ${isKnown ? '' : 'unknown'}">
              ${escapeHtml(name)} ${quality}
            </div>
            <div class="face-meta">det: ${(f.score * 100).toFixed(0)}%</div>
            ${details}
          </div>
          <div class="confidence-bar">
            <div class="confidence-fill" style="width:${barWidth}%; background:${barColor}"></div>
          </div>
        </div>
      </div>`;
  }).join('');
}

let recogStream = null;

async function openRecogCam() {
  try {
    recogStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
      audio: false,
    });
    $('cam-video').srcObject = recogStream;
    $('cam-wrap').classList.remove('hidden');
    $('cam-open').classList.add('hidden');
    $('drop-zone').classList.add('hidden');
  } catch (e) {
    toast('Камера недоступна: ' + e.message, 'error', 5000);
  }
}

async function captureRecogCam() {
  const video = $('cam-video');
  if (!video.videoWidth) return toast('Камера не готова', 'error');

  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);

  const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.92));
  const file = new File([blob], `cam_${Date.now()}.jpg`, { type: 'image/jpeg' });

  closeRecogCam();
  processRecognizeFile(file);
}

function closeRecogCam() {
  if (recogStream) {
    recogStream.getTracks().forEach(t => t.stop());
    recogStream = null;
  }
  $('cam-video').srcObject = null;
  $('cam-wrap').classList.add('hidden');
  $('cam-open').classList.remove('hidden');
  $('drop-zone').classList.remove('hidden');
}

// ═══════════════════════════════════════════════════════════
// ВКЛАДКА: ДОБАВИТЬ
// ═══════════════════════════════════════════════════════════

let addFiles = [];
let addStream = null;
let pendingDescriptors = [];

function setupAdd() {
  const nameInput = $('add-name');
  const filesInput = $('add-files');

  filesInput.addEventListener('change', e => {
    const picked = [...e.target.files];
    e.target.value = '';
    addFiles.push(...picked);
    renderAddPreview();
  });

  nameInput.addEventListener('input', updateAddUI);

  $('add-reset').addEventListener('click', () => {
    addFiles = [];
    pendingDescriptors = [];
    nameInput.value = '';
    $('add-result').classList.add('hidden');
    renderAddPreview();
  });

  $('add-submit').addEventListener('click', submitAdd);
  $('add-cam-open').addEventListener('click', openAddCam);
  $('add-cam-capture').addEventListener('click', captureAddCam);
  $('add-cam-close').addEventListener('click', closeAddCam);

  renderAddPreview();
}

function renderAddPreview() {
  const preview = $('add-preview');
  const all = [
    ...addFiles.map((f, i) => ({ kind: 'file', name: f.name, idx: i })),
    ...pendingDescriptors.map((p, i) => ({ kind: 'capture', name: `Снимок ${i + 1} (${p.quality}%)`, idx: i })),
  ];

  if (all.length === 0) { preview.innerHTML = ''; updateAddUI(); return; }

  preview.innerHTML = all.map(item => `
    <div class="file-chip">
      ${escapeHtml(item.name)}
      <button class="chip-x" data-kind="${item.kind}" data-i="${item.idx}">✕</button>
    </div>
  `).join('');

  preview.querySelectorAll('.chip-x').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.kind === 'file') addFiles.splice(Number(btn.dataset.i), 1);
      else pendingDescriptors.splice(Number(btn.dataset.i), 1);
      renderAddPreview();
    });
  });

  updateAddUI();
}

function updateAddUI() {
  const name = $('add-name').value.trim();
  const total = addFiles.length + pendingDescriptors.length;
  $('add-submit').disabled = !name || total < settings.minPhotos;
}

async function openAddCam() {
  try {
    addStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
      audio: false,
    });
    $('add-cam-video').srcObject = addStream;
    $('add-cam-wrap').classList.remove('hidden');
    $('add-cam-open').classList.add('hidden');
  } catch (e) {
    toast('Камера недоступна: ' + e.message, 'error', 5000);
  }
}

async function captureAddCam() {
  const video = $('add-cam-video');
  if (!video.videoWidth) return toast('Камера не готова', 'error');

  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);

  try {
    const detections = await detectFaces(canvas);
    if (detections.length === 0) return toast('Лицо не найдено', 'error');

    const det = detections.reduce((a, b) =>
      (a.detection.box.width * a.detection.box.height > b.detection.box.width * b.detection.box.height) ? a : b
    );

    const quality = assessQuality(canvas, det.detection.box, det.detection.score);
    const crop = await cropFace(canvas, det.detection.box, 128);

    pendingDescriptors.push({
      descriptor: Array.from(det.descriptor),
      thumb: crop,
      quality,
    });
    renderAddPreview();
    toast(`Захвачено · качество ${quality}%`, 'success', 2000);
  } catch (e) {
    toast('Ошибка: ' + e.message, 'error');
  }
}

function closeAddCam() {
  if (addStream) {
    addStream.getTracks().forEach(t => t.stop());
    addStream = null;
  }
  $('add-cam-video').srcObject = null;
  $('add-cam-wrap').classList.add('hidden');
  $('add-cam-open').classList.remove('hidden');
}

async function submitAdd() {
  const name = $('add-name').value.trim();
  if (!name) return toast('Введите имя', 'error');

  const btn = $('add-submit');
  btn.disabled = true;
  const box = $('add-result');
  box.classList.remove('hidden');
  box.innerHTML = '<div class="spinner-sm"></div> Обработка фото…';

  const descriptors = [];
  const thumbs = [];
  const rejected = [];

  for (const file of addFiles) {
    try {
      const source = await prepareImage(file);
      const detections = await detectFaces(source);
      if (!detections.length) {
        rejected.push({ name: file.name, reason: 'лицо не найдено' });
        continue;
      }
      const det = detections.reduce((a, b) =>
        (a.detection.box.width * a.detection.box.height > b.detection.box.width * b.detection.box.height) ? a : b
      );

      const canvas = document.createElement('canvas');
      canvas.width = source.width || source.videoWidth || source.naturalWidth;
      canvas.height = source.height || source.videoHeight || source.naturalHeight;
      canvas.getContext('2d').drawImage(source, 0, 0);

      const quality = assessQuality(canvas, det.detection.box, det.detection.score);
      if (quality < 40) {
        rejected.push({ name: file.name, reason: `низкое качество (${quality}%)` });
        continue;
      }

      descriptors.push(Array.from(det.descriptor));
      thumbs.push(await cropFace(canvas, det.detection.box, 128));
    } catch (e) {
      rejected.push({ name: file.name, reason: e.message });
    }
  }

  for (const p of pendingDescriptors) {
    if (p.quality >= 40) {
      descriptors.push(p.descriptor);
      thumbs.push(p.thumb);
    } else {
      rejected.push({ name: `Снимок (${p.quality}%)`, reason: 'низкое качество' });
    }
  }

  if (descriptors.length < settings.minPhotos) {
    box.innerHTML = `<strong style="color:var(--danger)">✗ Недостаточно фото</strong><br>` +
      `Нужно минимум ${settings.minPhotos}, получилось ${descriptors.length}` +
      (rejected.length ? `<div class="rejected"><b>Отклонено:</b>${rejected.map(r => `<div class="rejected-row">${escapeHtml(r.name)} — ${escapeHtml(r.reason)}</div>`).join('')}</div>` : '');
    btn.disabled = false;
    return;
  }

  let consistency = null;
  if (descriptors.length >= 2) {
    let total = 0, count = 0;
    for (let i = 0; i < descriptors.length; i++) {
      for (let j = i + 1; j < descriptors.length; j++) {
        const dist = euclideanDist(new Float32Array(descriptors[i]), new Float32Array(descriptors[j]));
        const sim = 1 - dist / Math.sqrt(2);
        total += sim; count++;
      }
    }
    consistency = total / count;
  }

  const person = {
    id: genId(),
    name,
    thumb: thumbs[0],
    descriptors,
    createdAt: Date.now(),
  };

  try {
    await db.put(person);
    const people = await db.getAll();
    matcher.setPeople(people);
    await loadDatabase();

    let html = `<strong style="color:var(--success)">✓ Сохранено</strong><br>`;
    html += `Имя: <b>${escapeHtml(name)}</b><br>`;
    html += `Фото: <b>${descriptors.length}</b>`;
    if (consistency !== null) {
      const cls = consistency >= 0.55 ? 'ok' : 'low';
      html += `<br>Согласованность: <span class="quality-tag ${cls}">${consistency.toFixed(3)}</span>`;
    }
    if (rejected.length) {
      html += `<div class="rejected"><b>Отклонено (${rejected.length}):</b>`;
      rejected.forEach(r => html += `<div class="rejected-row">${escapeHtml(r.name)} — ${escapeHtml(r.reason)}</div>`);
      html += '</div>';
    }
    box.innerHTML = html;
    toast(`Сохранено: ${name}`, 'success');

    addFiles = [];
    pendingDescriptors = [];
    $('add-name').value = '';
    renderAddPreview();
  } catch (e) {
    box.innerHTML = `<strong style="color:var(--danger)">✗ Ошибка</strong><br>${escapeHtml(e.message)}`;
    toast('Ошибка: ' + e.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

// ═══════════════════════════════════════════════════════════
// ВКЛАДКА: БАЗА
// ═══════════════════════════════════════════════════════════

let allPeople = [];

function setupDatabase() {
  $('db-refresh').addEventListener('click', loadDatabase);
  $('db-export').addEventListener('click', handleExport);
  $('db-clear').addEventListener('click', handleClear);
  $('db-search').addEventListener('input', () => renderDatabase($('db-search').value));

  const drop = $('json-drop');
  const input = $('db-import');

  drop.addEventListener('click', () => input.click());
  drop.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); }
  });
  ['dragenter', 'dragover'].forEach(ev => {
    drop.addEventListener(ev, e => {
      e.preventDefault(); e.stopPropagation();
      drop.classList.add('drag-over');
    });
  });
  ['dragleave', 'drop'].forEach(ev => {
    drop.addEventListener(ev, e => {
      e.preventDefault(); e.stopPropagation();
      drop.classList.remove('drag-over');
    });
  });
  drop.addEventListener('drop', e => {
    const file = [...e.dataTransfer.files].find(
      f => f.name.endsWith('.json') || f.type === 'application/json'
    );
    if (file) handleImportFile(file);
    else toast('Перетащите .json', 'error');
  });
  input.addEventListener('change', e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) handleImportFile(file);
  });
}

async function loadDatabase() {
  try {
    allPeople = await db.getAll();
    matcher.setPeople(allPeople);
    renderDatabase($('db-search').value);
    updateDbCounts();
  } catch (e) {
    toast('Ошибка загрузки: ' + e.message, 'error');
  }
}

function updateDbCounts() {
  $('db-count').textContent = allPeople.length;
  $('db-emb-count').textContent = allPeople.reduce((s, p) => s + (p.descriptors?.length || 0), 0);
}

function renderDatabase(search = '') {
  const q = search.trim().toLowerCase();
  const filtered = q ? allPeople.filter(p => p.name.toLowerCase().includes(q)) : allPeople;

  const list = $('db-list');
  if (filtered.length === 0) {
    list.innerHTML = `<div class="empty-block" style="grid-column:1/-1">
      ${q ? 'Ничего не найдено' : 'База пуста. Добавьте человека во вкладке «Добавить» или импортируйте JSON.'}
    </div>`;
    return;
  }

  list.innerHTML = filtered.map(p => `
    <div class="db-card">
      <div class="db-card-thumb">
        ${p.thumb ? `<img src="${p.thumb}" alt="">` : '👤'}
      </div>
      <div class="db-card-body">
        <div class="db-card-name" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</div>
        <div class="db-card-meta">
          <span>${p.descriptors?.length || 0} фото</span>
          <button class="db-card-del" data-id="${p.id}">Удалить</button>
        </div>
      </div>
    </div>
  `).join('');

  list.querySelectorAll('.db-card-del').forEach(btn => {
    btn.addEventListener('click', () => handleDelete(btn.dataset.id));
  });
}

async function handleDelete(id) {
  const p = allPeople.find(x => x.id === id);
  if (!p) return;
  if (!confirm(`Удалить "${p.name}"?`)) return;
  try {
    await db.delete(id);
    await loadDatabase();
    toast('Удалено', 'success');
  } catch (e) {
    toast('Ошибка: ' + e.message, 'error');
  }
}

async function handleExport() {
  if (allPeople.length === 0) return toast('База пуста', 'info');

  const data = allPeople.map(p => ({
    id: p.id,
    name: p.name,
    thumb: p.thumb,
    descriptors: p.descriptors,
    createdAt: p.createdAt,
  }));

  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `faceid_backup_${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  toast(`Скачано: ${allPeople.length} человек`, 'success');
}

async function handleClear() {
  if (allPeople.length === 0) return toast('База уже пуста', 'info');
  if (!confirm(`Удалить ВСЕХ (${allPeople.length})? Необратимо.`)) return;
  try {
    await db.clear();
    await loadDatabase();
    $('import-result').classList.add('hidden');
    toast('База очищена', 'success');
  } catch (e) {
    toast('Ошибка: ' + e.message, 'error');
  }
}

async function handleImportFile(file) {
  const box = $('import-result');
  box.classList.remove('hidden');
  box.className = 'import-result';
  box.innerHTML = '<div class="spinner-sm"></div> Чтение файла…';

  try {
    const text = await file.text();
    const data = JSON.parse(text);
    await importFromObject(data, box);
  } catch (e) {
    box.className = 'import-result err';
    box.innerHTML = `<strong style="color:var(--danger)">✗ Ошибка импорта</strong><br>${escapeHtml(e.message)}`;
    toast('Ошибка: ' + e.message, 'error', 6000);
  }
}

async function importFromObject(data, box) {
  let people = [];
  if (Array.isArray(data)) people = data;
  else if (Array.isArray(data.people)) people = data.people;
  else if (Array.isArray(data.persons)) people = data.persons;
  else if (Array.isArray(data.data)) people = data.data;
  else throw new Error('Не найден массив людей в JSON');

  box.innerHTML = `<div class="spinner-sm"></div> Обработка ${people.length} записей…`;

  let added = 0;
  let skipped = [];
  let rebuilt = 0;

  for (let idx = 0; idx < people.length; idx++) {
    const p = people[idx];
    if (!p || typeof p !== 'object') {
      skipped.push({ name: `#${idx}`, reason: 'не объект' });
      continue;
    }

    const name = String(p.name || p.full_name || '').trim();
    if (!name) {
      skipped.push({ name: `#${idx}`, reason: 'нет имени' });
      continue;
    }

    let descriptors = [];
    let thumbs = [];

    if (Array.isArray(p.descriptors) && p.descriptors.length > 0) {
      for (const d of p.descriptors) {
        if (Array.isArray(d) && d.length === 128) descriptors.push(d);
      }
      if (p.thumb) thumbs.push(p.thumb);
      else if (p.thumb_b64) thumbs.push(`data:image/jpeg;base64,${p.thumb_b64}`);
    }

    if (descriptors.length === 0) {
      let imgData = null;
      if (typeof p.thumb === 'string' && p.thumb.startsWith('data:image')) imgData = p.thumb;
      else if (typeof p.image_b64 === 'string') imgData = p.image_b64.startsWith('data:') ? p.image_b64 : `data:image/jpeg;base64,${p.image_b64}`;
      else if (typeof p.thumb_b64 === 'string') imgData = `data:image/jpeg;base64,${p.thumb_b64}`;
      else if (Array.isArray(p.images) && p.images.length > 0) {
        const first = p.images[0];
        imgData = first.startsWith('data:') ? first : `data:image/jpeg;base64,${first}`;
      }

      if (imgData) {
        try {
          const resp = await fetch(imgData);
          const blob = await resp.blob();
          const source = await prepareImage(blob);
          const detections = await detectFaces(source);
          if (detections.length > 0) {
            const det = detections.reduce((a, b) =>
              (a.detection.box.width * a.detection.box.height > b.detection.box.width * b.detection.box.height) ? a : b
            );
            descriptors.push(Array.from(det.descriptor));
            const canvas = document.createElement('canvas');
            canvas.width = source.width || source.videoWidth || source.naturalWidth;
            canvas.height = source.height || source.videoHeight || source.naturalHeight;
            canvas.getContext('2d').drawImage(source, 0, 0);
            thumbs.push(await cropFace(canvas, det.detection.box, 128));
            rebuilt++;
          } else {
            skipped.push({ name, reason: 'лицо не найдено на фото' });
            continue;
          }
        } catch (e) {
          skipped.push({ name, reason: `ошибка фото: ${e.message}` });
          continue;
        }
      } else {
        skipped.push({ name, reason: 'нет ни дескрипторов, ни фото' });
        continue;
      }
    }

    if (descriptors.length === 0) {
      skipped.push({ name, reason: 'дескрипторы не извлеклись' });
      continue;
    }

    try {
      await db.put({
        id: genId(),
        name,
        thumb: thumbs[0] || null,
        descriptors,
        createdAt: Date.now(),
      });
      added++;
    } catch (e) {
      skipped.push({ name, reason: `БД: ${e.message}` });
    }
  }

  await loadDatabase();

  let html = '';
  if (added > 0) {
    html += `<strong style="color:var(--success)">✓ Импортировано</strong><br>`;
    html += `Людей добавлено: <b>${added}</b><br>`;
    if (rebuilt > 0) html += `Пересобрано из фото: <b>${rebuilt}</b>`;
  } else {
    html += `<strong style="color:var(--danger)">✗ Ничего не импортировано</strong>`;
  }

  if (skipped.length > 0) {
    html += `<div class="rejected"><b>Пропущено: ${skipped.length}</b>`;
    skipped.slice(0, 30).forEach(s => {
      html += `<div class="rejected-row">${escapeHtml(s.name)} — ${escapeHtml(s.reason)}</div>`;
    });
    if (skipped.length > 30) html += `<div class="rejected-row">…и ещё ${skipped.length - 30}</div>`;
    html += '</div>';
  }

  box.className = `import-result ${added > 0 ? 'ok' : 'err'}`;
  box.innerHTML = html;
  toast(added > 0 ? `Импортировано: ${added}` : 'Ничего не импортировано',
        added > 0 ? 'success' : 'error', 5000);
}

// ═══════════════════════════════════════════════════════════
// НАСТРОЙКИ
// ═══════════════════════════════════════════════════════════

function setupSettings() {
  const slider = $('set-threshold');
  slider.value = settings.threshold;
  $('val-threshold').textContent = settings.threshold.toFixed(2);
  $('current-threshold').textContent = `порог: ${settings.threshold.toFixed(2)}`;

  slider.addEventListener('input', e => {
    settings.threshold = Number(e.target.value);
    $('val-threshold').textContent = settings.threshold.toFixed(2);
    $('current-threshold').textContent = `порог: ${settings.threshold.toFixed(2)}`;
    matcher.setThreshold(settings.threshold);
    saveSettings();
  });

  const minPhotosSlider = $('set-minphotos');
  minPhotosSlider.value = settings.minPhotos;
  $('val-minphotos').textContent = settings.minPhotos;

  minPhotosSlider.addEventListener('input', e => {
    settings.minPhotos = Number(e.target.value);
    $('val-minphotos').textContent = settings.minPhotos;
    saveSettings();
  });
}

// ═══════════════════════════════════════════════════════════
// ИНИЦИАЛИЗАЦИЯ
// ═══════════════════════════════════════════════════════════

function setupTabs() {
  document.querySelectorAll('.tab').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach(s => s.classList.remove('active'));
      btn.classList.add('active');
      $(`tab-${btn.dataset.tab}`).classList.add('active');
      if (btn.dataset.tab === 'database') loadDatabase();
    });
  });
}

async function init() {
  setupTabs();
  setupRecognize();
  setupAdd();
  setupDatabase();
  setupSettings();

  $('loader-text').textContent = 'Загрузка библиотеки…';
  try {
    await loadFaceApiScript();
  } catch (e) {
    $('loader-text').textContent = '❌ Не удалось загрузить face-api.js: ' + e.message;
    $('loader-retry').classList.remove('hidden');
    $('loader-retry').onclick = () => location.reload();
    setStatus('Ошибка', 'err');
    return;
  }

  $('loader-text').textContent = 'Загрузка моделей (~5 МБ)…';
  try {
    await loadModels();
  } catch (e) {
    $('loader-text').textContent = '❌ Ошибка загрузки моделей: ' + e.message;
    $('loader-retry').classList.remove('hidden');
    $('loader-retry').onclick = () => location.reload();
    setStatus('Ошибка', 'err');
    return;
  }

  $('loader-text').textContent = 'Загрузка базы…';
  try {
    await db.open();
    await loadDatabase();
    matcher.setThreshold(settings.threshold);
  } catch (e) {
    console.error('DB:', e);
  }

  $('loader').classList.add('hidden');
  setStatus(`Готово · ${allPeople.length} чел.`, 'ok');

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW:', e));
  }
}

document.addEventListener('DOMContentLoaded', init);