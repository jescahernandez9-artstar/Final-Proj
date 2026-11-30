/* AnneTea BrewTrack — Integrated Identity Verification (IT 312 Final Project)
   Required sequence:
   ID Upload → ID Scanning (OCR) → Face Registration → Face Matching → Personal Information → Final Verification

   Open-source stack (runs in the browser, no paid APIs):
   - Tesseract.js  → OCR of the uploaded ID
   - face-api.js   → face detection, landmarks (head pose) and 128-d face descriptors

   Privacy: ID photo and camera frames stay in memory only and are discarded when the dialog closes.
   Saved: the verification record (masked ID number, result, scores), the account, and a FACE TEMPLATE
   (numeric descriptors, not photos) so the person can sign in with their face. */
(function () {
  'use strict';

  const P = window.IDVParser;
  const MODEL_URL = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.13/model/';
  const MAX_FACE_ATTEMPTS = 3;
  const MAX_SCAN_ATTEMPTS = 3;
  const MATCH_BEST = 0.55;    // best frontal distance must be at or under this
  const MATCH_MEDIAN = 0.60;  // and the median frontal distance at or under this
  const STEP_NAMES = ['ID Upload', 'ID Scan', 'Face Capture', 'Face Match', 'Your Info', 'Result'];
  const CAPTURE_STEPS = [
    { key: 'straight', text: 'Look straight at the camera' },
    { key: 'left', text: 'Look to the left' },
    { key: 'right', text: 'Look to the right' },
    { key: 'closer', text: 'Move closer to the camera' },
    { key: 'farther', text: 'Move slightly farther away' }
  ];

  let S = null;            // state of the current verification attempt
  let modelsPromise = null;

  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function freshState() {
    return {
      step: 1, consent: false, idType: '', file: null, previewUrl: '', idCanvas: null,
      fileReady: false, scanAttempts: 0,
      idOk: false, idFields: null, idDescriptor: null, ocrConf: 0, idNumberHash: '',
      captureDone: false, descriptors: {}, faceAttempts: 0, faceOk: false, faceDistance: null, faceDistances: [],
      forcedSteps: [], finalized: false, record: null, failReasons: [], loopToken: 0, stream: null, forceNow: false
    };
  }

  // =====================================================================
  // SEQUENCE ENFORCEMENT — a step can only be entered if all earlier steps passed
  // =====================================================================
  function canEnter(n) {
    if (!S) return false;
    if (n >= 2 && !(S.fileReady && S.consent && S.idType)) return false;
    if (n >= 3 && !S.idOk) return false;
    if (n >= 4 && !S.captureDone) return false;
    if (n >= 5 && !S.faceOk) return false;                 // personal info needs ID scan AND face match
    if (n >= 6 && !S.finalized) return false;
    return true;
  }

  function go(n) {
    if (!canEnter(n)) {
      toast('Please complete the previous verification steps first.', 'err');
      return;
    }
    stopCamera();
    S.step = n;
    render();
  }

  // =====================================================================
  // OPEN / CLOSE
  // =====================================================================
  function canVerify(user) {
    return !!session && (isOwner() || (!!user && user === session.username));
  }

  window.openIdentityVerification = function (targetUser) {
    if (!canVerify(targetUser)) return;
    if (targetUser && (!loadAccounts()[targetUser] || loadAccounts()[targetUser].idVerified)) return;
    cleanup();
    S = freshState(); S.target = (typeof targetUser === 'string' && targetUser) ? targetUser : '';
    $('idvModal').classList.add('show');
    render();
    ensureModels().catch(() => {}); // warm up in background
  };

  function cleanup() {
    if (S) {
      S.loopToken++;
      if (S.previewUrl) { try { URL.revokeObjectURL(S.previewUrl); } catch (e) {} }
      S.worker?.terminate().catch(() => {});
      S.worker = null;
      S.idCanvas = null; S.idDescriptor = null; S.descriptors = {};
    }
    stopCamera();
    S = null;
  }

  window.idvCancel = function (silent) {
    if (S && S.step > 1 && S.step < 6 && !silent) {
      if (!confirm('Cancel identity verification? Your progress will be lost.')) return;
    }
    cleanup();
    $('idvModal').classList.remove('show');
    $('idvRoot').replaceChildren();
  };

  // Make sure the camera is released whenever any code closes all dialogs
  const _closeAll = window.closeAllModals;
  window.closeAllModals = function () {
    if (S) window.idvCancel(true);
    if (_closeAll) _closeAll();
  };

  // =====================================================================
  // LIBRARIES
  // =====================================================================
  function ensureModels() {
    if (modelsPromise) return modelsPromise;
    modelsPromise = (async () => {
      if (!window.faceapi) throw new Error('Face recognition library could not be loaded. Check your internet connection and reload.');
      try { await faceapi.tf.ready(); } catch (e) {}
      await Promise.all([
        faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
        faceapi.nets.ssdMobilenetv1.loadFromUri(MODEL_URL),
        faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
        faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL)
      ]);
    })().catch((e) => { modelsPromise = null; throw e; });
    return modelsPromise;
  }

  // =====================================================================
  // RENDERING
  // =====================================================================
  function stepperHtml() {
    return '<ol class="idv-stepper" aria-label="Verification progress">' + STEP_NAMES.map((n, i) => {
      const k = i + 1;
      const cls = k < S.step ? 'done' : k === S.step ? 'active' : '';
      return `<li class="${cls}"><span class="dot">${k < S.step ? '✓' : k}</span><span class="nm">${n}</span></li>`;
    }).join('') + '</ol>';
  }

  function render() {
    const root = $('idvRoot');
    if (!S) { root.innerHTML = ''; return; }
    let body = '';
    if (S.step === 1) body = step1Html();
    else if (S.step === 2) body = step2Html();
    else if (S.step === 3) body = step3Html();
    else if (S.step === 4) body = step4Html();
    else if (S.step === 5) body = step5Html();
    else body = step6Html();
    root.innerHTML = stepperHtml() + '<div class="idv-panel">' + body + '</div>';
    if (S.step === 1) bindStep1();
    else if (S.step === 2) runScan();
    else if (S.step === 3) startFaceCapture();
    else if (S.step === 4) runMatch();
    else if (S.step === 5) bindStep5();
    const box = root.closest('.modal-box'); if (box) box.scrollTop = 0;
  }

  // ---------------------------------------------------------------------
  // STEP 1 — VALID ID UPLOAD
  // ---------------------------------------------------------------------
  function step1Html() {
    const types = Object.entries(P.ID_TYPES);
    return `
      <h3>Step 1 · Add a photo of a government ID</h3>
      <p class="hint-text">Supported IDs (choose one):</p>
      <ul class="idv-chips">${types.map(([, t]) => `<li>${esc(t.label)}</li>`).join('')}</ul>
      <div class="field">
        <label for="idvType">ID type</label>
        <select id="idvType">
          <option value="">— Select ID type —</option>
          ${types.map(([k, t]) => `<option value="${k}" ${S.idType === k ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label for="idvFile">Photo of the ID (front side)</label>
        <input type="file" id="idvFile" accept="image/jpeg,image/png,image/webp" />
        <button type="button" id="idvOpenCamera" class="btn-sm">Open camera</button>
      </div>
      <div id="idvPreview" class="idv-preview" ${S.previewUrl ? '' : 'hidden'}>${S.previewUrl ? `<img src="${S.previewUrl}" alt="Uploaded ID preview" />` : ''}</div>
      <p id="idvFileMsg" class="error-msg" role="alert" hidden></p>
      <p class="hint-text idv-tips">Tips: place the ID flat, upright and fully in frame with all four corners visible, in good light and without glare. Upload the side that shows your photo and personal details.</p>
      <label class="check idv-consent"><input type="checkbox" id="idvConsent" ${S.consent ? 'checked' : ''}/> <span>I consent to my ID and face being processed <b>on this device</b> for identity verification. The ID photo and camera images are not saved. A numeric <b>face template</b> (not a photo) is saved with my account so I can use face sign-in. The Owner can remove it with my verified ID. (Use sample / synthetic IDs for testing and demos.)</span></label>
      <div class="idv-actions">
        <button type="button" class="btn-primary" id="idvNext1" disabled>Scan ID</button>
        <button type="button" class="modal-close" onclick="idvCancel()">Cancel</button>
      </div>`;
  }

  function bindStep1() {
    const type = $('idvType'), file = $('idvFile'), consent = $('idvConsent'), next = $('idvNext1');
    const refresh = () => { next.disabled = !(S.consent && S.idType && S.fileReady); };
    type.addEventListener('change', () => { S.idType = type.value; refresh(); });
    consent.addEventListener('change', () => { S.consent = consent.checked; refresh(); });
    const current = S;
    let photoRequest = 0;
    async function selectPhoto(source) {
      if (!source || S !== current || S.step !== 1) return;
      const request = ++photoRequest;
      const selecting = () => S === current && S.step === 1 && request === photoRequest;
      const msg = $('idvFileMsg'), preview = $('idvPreview');
      msg.hidden = true;
      current.fileReady = false;
      current.idCanvas = null;
      if (current.previewUrl.startsWith('blob:')) URL.revokeObjectURL(current.previewUrl);
      current.previewUrl = '';
      preview.replaceChildren();
      preview.hidden = true;
      refresh();
      const fromCamera = typeof source === 'string';
      let url = '';
      try {
        if (!fromCamera && !/^image\/(jpeg|png|webp)$/.test(source.type)) throw new Error('Use a JPG, PNG or WebP photo.');
        if (!fromCamera && source.size > 8 * 1024 * 1024) throw new Error('Image is too large (max 8 MB).');
        url = fromCamera ? source : URL.createObjectURL(source);
        const canvas = await loadImageToCanvas(url);
        if (!selecting()) return;
        current.previewUrl = url;
        const image = document.createElement('img');
        image.src = url;
        image.alt = 'ID photo preview';
        preview.replaceChildren(image);
        preview.hidden = false;
        const check = imageQuality(canvas);
        if (check.problem) throw new Error(check.problem);
        current.idCanvas = canvas;
        current.fileReady = true;
      } catch (error) {
        if (!selecting()) return;
        msg.textContent = error.message || 'Could not read the ID photo.';
        msg.hidden = false;
      } finally {
        if (!fromCamera && url && url !== current.previewUrl) URL.revokeObjectURL(url);
        if (selecting()) refresh();
      }
    }
    file.addEventListener('change', () => {
      const source = file.files[0];
      file.value = '';
      selectPhoto(source);
    });
    $('idvOpenCamera').addEventListener('click', () => openCamera(selectPhoto, {
      title: 'Take a photo of the front of the ID', max: 2000, nativeFile: true
    }));
    next.addEventListener('click', () => go(2));
    refresh();
  }

  function loadImageToCanvas(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const max = 2000;
        const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        resolve(c);
      };
      img.onerror = () => { reject(new Error('The file could not be opened as an image.')); };
      img.src = url;
    });
  }

  // Basic "is this image usable?" check: size, brightness, sharpness
  function imageQuality(canvas) {
    if (Math.min(canvas.width, canvas.height) < 400) return { problem: 'Image resolution is too low (at least 400 px on the short side). Please submit a clearer photo.' };
    const w = 640, h = Math.round(canvas.height * (w / canvas.width));
    const t = document.createElement('canvas'); t.width = w; t.height = h;
    const ctx = t.getContext('2d'); ctx.drawImage(canvas, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    const g = new Float32Array(w * h);
    let sum = 0;
    for (let i = 0, p = 0; i < d.length; i += 4, p++) { g[p] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; sum += g[p]; }
    const mean = sum / g.length;
    if (mean < 45) return { problem: 'The image is too dark. Retake it in better lighting.' };
    if (mean > 240) return { problem: 'The image is overexposed. Avoid glare and retake it.' };
    // variance of Laplacian = sharpness
    let s = 0, s2 = 0, n = 0;
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const l = g[i - 1] + g[i + 1] + g[i - w] + g[i + w] - 4 * g[i];
      s += l; s2 += l * l; n++;
    }
    const variance = s2 / n - (s / n) * (s / n);
    if (variance < 20) return { problem: 'The image looks blurry or unreadable. Hold the camera steady and submit it again.' };
    return { problem: '' };
  }

  // ---------------------------------------------------------------------
  // STEP 2 — ID SCANNING & INFORMATION EXTRACTION (OCR)
  // ---------------------------------------------------------------------
  function step2Html() {
    return `
      <h3>Step 2 · Scanning your ID</h3>
      <div id="idvScan" class="idv-scan">
        <div class="idv-spinner" aria-hidden="true"></div>
        <p id="idvScanMsg">Preparing scanner…</p>
        <div class="idv-bar"><i id="idvScanBar" style="width:4%"></i></div>
        <p class="hint-text">The first scan downloads the OCR language data and face models, so it can take a little while.</p>
      </div>`;
  }

  function setScan(msg, pct) {
    const m = $('idvScanMsg'), b = $('idvScanBar');
    if (m) m.textContent = msg;
    if (b && pct != null) b.style.width = Math.max(4, Math.min(100, pct)) + '%';
  }

  function preprocessForOCR(src) {
    const longest = Math.max(src.width, src.height);
    const scale = longest < 1400 ? 1400 / longest : Math.min(1, 2200 / longest);
    const c = document.createElement('canvas');
    c.width = Math.round(src.width * scale); c.height = Math.round(src.height * scale);
    const ctx = c.getContext('2d');
    ctx.drawImage(src, 0, 0, c.width, c.height);
    const img = ctx.getImageData(0, 0, c.width, c.height);
    const d = img.data;
    let lo = 255, hi = 0;
    for (let i = 0; i < d.length; i += 4) {
      const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      d[i] = d[i + 1] = d[i + 2] = g;
      if (g < lo) lo = g; if (g > hi) hi = g;
    }
    const range = Math.max(1, hi - lo);
    for (let i = 0; i < d.length; i += 4) { const v = ((d[i] - lo) / range) * 255; d[i] = d[i + 1] = d[i + 2] = v; }
    ctx.putImageData(img, 0, 0);
    return c;
  }

  // High-contrast black/white version (local adaptive threshold) — helps with glare, shadows and faint print on laminated cards.
  function binarizeForOCR(src) {
    const w = src.width, h = src.height;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d'); ctx.drawImage(src, 0, 0);
    const img = ctx.getImageData(0, 0, w, h), d = img.data;
    const integ = new Float64Array((w + 1) * (h + 1));
    for (let y = 1; y <= h; y++) {
      let row = 0;
      for (let x = 1; x <= w; x++) { row += d[((y - 1) * w + (x - 1)) * 4]; integ[y * (w + 1) + x] = integ[(y - 1) * (w + 1) + x] + row; }
    }
    const r = Math.max(8, Math.round(Math.min(w, h) / 24));
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
        const sum = integ[y1 * (w + 1) + x1] - integ[y0 * (w + 1) + x1] - integ[y1 * (w + 1) + x0] + integ[y0 * (w + 1) + x0];
        const mean = sum / ((x1 - x0) * (y1 - y0)), i = (y * w + x) * 4;
        const v = d[i] < mean * 0.9 ? 0 : 255;
        d[i] = d[i + 1] = d[i + 2] = v;
      }
    }
    ctx.putImageData(img, 0, 0);
    return c;
  }

  async function ocrOnce(canvas, psm, label, base, span) {
    const current = S;
    const worker = await Tesseract.createWorker('eng', 1, {
      logger: (m) => { if (S === current && m.status === 'recognizing text') setScan(label + ' ' + Math.round(m.progress * 100) + '%', base + m.progress * span); }
    });
    try {
      if (S !== current) return { text: '', conf: 0 };
      current.worker = worker;
      await worker.setParameters({ tessedit_pageseg_mode: String(psm), user_defined_dpi: '300' });
      const { data } = await worker.recognize(canvas);
      return { text: data.text || '', conf: data.confidence || 0 };
    } finally {
      if (S === current) current.worker = null;
      await worker.terminate().catch(() => {});
    }
  }

  function rotateCanvas(src, deg) {
    const swap = deg === 90 || deg === 270, c = document.createElement('canvas');
    c.width = swap ? src.height : src.width; c.height = swap ? src.width : src.height;
    const ctx = c.getContext('2d'); ctx.translate(c.width / 2, c.height / 2); ctx.rotate(deg * Math.PI / 180);
    ctx.drawImage(src, -src.width / 2, -src.height / 2); return c;
  }

  async function detectIdFace(canvas) {
    const tries = [0, 90, 270, 180];
    for (const deg of tries) {
      let c = canvas;
      if (deg) {
        c = document.createElement('canvas');
        const swap = deg === 90 || deg === 270;
        c.width = swap ? canvas.height : canvas.width; c.height = swap ? canvas.width : canvas.height;
        const ctx = c.getContext('2d');
        ctx.translate(c.width / 2, c.height / 2); ctx.rotate(deg * Math.PI / 180);
        ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
      }
      const all = await faceapi.detectAllFaces(c, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.35 })).withFaceLandmarks().withFaceDescriptors();
      if (all.length) {
        all.sort((a, b) => b.detection.box.area - a.detection.box.area); // main portrait = biggest face
        return all[0];
      }
    }
    return null;
  }

  async function runScan() {
    const current = S;
    const isCurrent = () => S === current && current.step === 2;
    const fail = reasons => { if (isCurrent()) return scanFailed(reasons); };
    if (!window.Tesseract) return fail(['The ID scanner did not load. Reload and try again.']);
    try {

      // --- OCR ---
      const prepared = preprocessForOCR(S.idCanvas);
      setScan('Reading text (pass 1)…', 15);
      let r1 = await ocrOnce(prepared, 11, 'Reading text (pass 1)…', 15, 35);
      if (!isCurrent()) return;
      let text = r1.text, conf = r1.conf;
      const mismatch = () => {
        const detected = P.detectType(text);
        return conf >= 30 && detected.best && detected.best !== current.idType &&
          detected.score - detected.runnerUp >= 2;
      };
      const warn = () => warnCategory(current.idType, P.detectType(text).best);
      if (mismatch()) return warn();
      let parsed = P.parseID(text, S.idType);
      let check = P.validateExtraction(S.idType, parsed.fields);
      if (!parsed.typeMatch || (!check.ok && check.missing.length)) {
        setScan('Some fields missing — trying a second pass…', 52);
        const r2 = await ocrOnce(prepared, 6, 'Reading text (pass 2)…', 52, 28);
        if (!isCurrent()) return;
        text = text + '\n' + r2.text; conf = Math.max(conf, r2.conf);
        if (mismatch()) return warn();
        parsed = P.mergeParsed(P.parseID(text.split('\n').slice(0, r1.text.split('\n').length).join('\n'), S.idType), P.parseID(r2.text, S.idType));
        check = P.validateExtraction(S.idType, parsed.fields);
      }
      // Still missing something? Third pass on a high-contrast copy of the photo, then fill only the gaps.
      if (!parsed.typeMatch || (!check.ok && check.missing.length)) {
        setScan('Still missing details — trying a sharper copy of the photo…', 60);
        try {
          const bin = binarizeForOCR(prepared);
          const r3 = await ocrOnce(bin, 6, 'Reading text (pass 3)…', 60, 10);
          if (!isCurrent()) return;
          const r4 = await ocrOnce(bin, 11, 'Reading text (pass 4)…', 70, 10);
          if (!isCurrent()) return;
          text = text + '\n' + r3.text + '\n' + r4.text; conf = Math.max(conf, r3.conf, r4.conf);
          if (mismatch()) return warn();
          const p3 = P.parseID(r3.text, S.idType), p4 = P.parseID(r4.text, S.idType);
          parsed = P.mergeParsed(P.mergeParsed(parsed, p3), p4);
          // Fields can also be spread across passes (label in one, value in another), so parse the combined text as a last gap-filler.
          parsed = P.mergeParsed(parsed, P.parseID(text, S.idType));
          check = P.validateExtraction(S.idType, parsed.fields);
        } catch (e) { console.warn('Extra OCR pass failed', e); }
      }
      // Nothing recognisable? The photo may be sideways or upside down — try rotating it.
      if (!P.detectType(text).best) {
        for (const deg of [90, 270, 180]) {
          setScan('Card not recognised — trying the photo rotated ' + deg + '°…', 70);
          const rr = await ocrOnce(rotateCanvas(prepared, deg), 11, 'Reading rotated photo…', 70, 12);
          if (!isCurrent()) return;
          if (P.detectType(rr.text).best) {
            text = rr.text; conf = Math.max(conf, rr.conf);
            if (mismatch()) return warn();
            parsed = P.parseID(text, S.idType); check = P.validateExtraction(S.idType, parsed.fields); break;
          }
        }
      }
      S.ocrConf = Math.round(conf);

      const reasons = [];
      const alnum = text.replace(/[^A-Za-z0-9]/g, '').length;
      if (alnum < 25 || conf < 30) reasons.push('The ID text is unreadable (OCR confidence ' + Math.round(conf) + '%). Retake the photo with less glare and better focus.');
      else {
        if (!parsed.typeMatch) {
          const det = P.detectType(text), want = P.ID_TYPES[S.idType];
          reasons.push('This does not look like a ' + want.label + '.' + (det.best && det.best !== S.idType
            ? ' It looks like a ' + P.ID_TYPES[det.best].label + ' — choose that ID type and scan again.'
            : ' Upload the front of the card showing ' + want.hint + ', upright and sharp, without glare.'));
        }
        check.missing.forEach((k) => reasons.push(P.FIELD_LABELS[k] + ' is missing or unreadable.'));
        check.problems.forEach((p) => reasons.push(p));
      }

      if (reasons.length) return fail(reasons);
      setScan('Locating the photo on the ID…', 84);
      await ensureModels();
      if (!isCurrent()) return;
      const idFace = await detectIdFace(current.idCanvas);
      if (!isCurrent()) return;
      if (!idFace) reasons.push('No clear face photo was found on the ID. Make sure the portrait is visible and not covered by glare.');

      // --- Duplicate ID check (same ID number already used for a verified account) ---
      let hash = '';
      if (parsed.fields.idNumber) {
        hash = await sha256((S.idType + ':' + parsed.fields.idNumber).toUpperCase());
        if (!isCurrent()) return;
        const accts = loadAccounts();
        const dup = loadRecords().find((r) => r.status === 'verified' && r.idNumberHash === hash && accts[r.username]);
        if (dup || remoteIdHashes.includes(hash)) reasons.push('This ID has already been used to verify an account.');
      }

      setScan('Finishing…', 98);
      if (reasons.length) return fail(reasons);

      S.idOk = true; S.idFields = parsed.fields; S.idDescriptor = idFace.descriptor; S.idNumberHash = hash;
      scanSucceeded();
    } catch (e) {
      console.error(e);
      fail([(e && e.message) || 'Scanning failed unexpectedly. Please try again.']);
    }
  }

  function warnCategory(selected, detected) {
    $('idvScan').outerHTML = `
      <div class="idv-result bad" role="alert">
        <h3>ID category does not match the photo</h3>
        <p>You selected <b>${esc(P.ID_TYPES[selected].label)}</b>. The photo appears to show <b>${esc(P.ID_TYPES[detected].label)}</b>.</p>
        <p>Confirm the detected category to scan this photo again, or choose a different photo.</p>
      </div>
      <div class="idv-actions">
        <button id="idvUseDetected" type="button" class="btn-primary">Use ${esc(P.ID_TYPES[detected].label)}</button>
        <button type="button" class="modal-close" onclick="idvRetryUpload()">Choose a different photo</button>
        <button type="button" class="modal-close" onclick="idvCancel()">Cancel</button>
      </div>`;
    const button = $('idvUseDetected');
    button.addEventListener('click', () => { S.idType = detected; go(2); });
    button.focus();
  }

  function scanSucceeded() {
    const f = S.idFields, type = P.ID_TYPES[S.idType];
    const rows = ['name', 'dob', 'address', 'idNumber', 'expiry']
      .filter((k) => f[k] || type.required.includes(k))
      .map((k) => `<tr><th>${P.FIELD_LABELS[k]}</th><td>${esc(f[k] || '—')}</td><td class="ok">✓</td></tr>`).join('');
    $('idvScan').outerHTML = `
      <div class="idv-result ok"><div class="big">✓</div><h3>ID scanned successfully</h3>
        <p class="hint-text"><b>Recognised as: ${esc(type.label)}</b></p>
        <p class="hint-text">OCR confidence ${S.ocrConf}% · all required details are readable · portrait found.</p></div>
      <table class="idv-table"><tbody>${rows}</tbody></table>
      <p class="hint-text">You can review and correct these details later. Next: face registration with your camera.</p>
      <div class="idv-actions">
        <button type="button" class="btn-primary" onclick="idvGo(3)">Continue to face registration</button>
        <button type="button" class="modal-close" onclick="idvCancel()">Cancel</button>
      </div>`;
  }

  async function scanFailed(reasons) {
    S.scanAttempts++;
    S.failReasons = reasons;
    const left = MAX_SCAN_ATTEMPTS - S.scanAttempts;
    if (left <= 0) {
      await finalizeFailure('ID scanning failed ' + MAX_SCAN_ATTEMPTS + ' times: ' + reasons.join(' '));
      return;
    }
    $('idvScan').outerHTML = `
      <div class="idv-result bad"><div class="big">✗</div><h3>This ID needs to be submitted again</h3></div>
      <ul class="idv-reasons">${reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
      <p class="hint-text">Attempt ${S.scanAttempts} of ${MAX_SCAN_ATTEMPTS}. ${left} retr${left === 1 ? 'y' : 'ies'} left.</p>
      <div class="idv-actions">
        <button type="button" class="btn-primary" onclick="idvRetryUpload()">Upload ID again</button>
        <button type="button" class="modal-close" onclick="idvCancel()">Cancel</button>
      </div>`;
  }

  window.idvRetryUpload = function () {
    if (!S) return;
    if (S.previewUrl) { try { URL.revokeObjectURL(S.previewUrl); } catch (e) {} }
    S.previewUrl = ''; S.file = null; S.idCanvas = null; S.fileReady = false;
    S.idOk = false; S.idFields = null; S.idDescriptor = null;
    S.step = 1; render();
  };
  window.idvGo = go;

  // ---------------------------------------------------------------------
  // STEP 3 — FACE REGISTRATION & CAPTURE (guided)
  // ---------------------------------------------------------------------
  function step3Html() {
    return `
      <h3>Step 3 · Face registration</h3>
      <div class="idv-cam">
        <video id="idvVideo" autoplay playsinline muted></video>
        <div class="idv-oval" aria-hidden="true"></div>
        <div class="idv-banner" id="idvBanner">Starting camera…</div>
      </div>
      <div class="idv-pills">
        <span class="pill" id="pillFace">Entire face visible</span>
        <span class="pill" id="pillLight">Proper lighting</span>
        <span class="pill" id="pillClear">No glasses / mask</span>
      </div>
      <ol class="idv-capsteps" id="idvCapList">
        ${CAPTURE_STEPS.map((c, i) => `<li id="cap-${c.key}" class="${i === 0 ? 'now' : ''}"><span class="ci">${i + 1}</span>${c.text}</li>`).join('')}
      </ol>
      <p class="hint-text">Follow the instructions one at a time. <b>Remove eyeglasses, sunglasses, face mask, cap or anything covering your face</b> — the scan will not continue while your face is covered. Make sure the room is well lit. Capture happens automatically.</p>
      <button type="button" class="btn-sm idv-force" id="idvForce" hidden>Capture this step anyway</button>
      <p id="idvCamErr" class="error-msg" role="alert" hidden></p>
      <div class="idv-actions">
        <button type="button" class="modal-close" id="idvRestartCap">Restart capture</button>
        <button type="button" class="modal-close" onclick="idvCancel()">Cancel</button>
      </div>`;
  }

  function stopCamera() {
    if (S) S.loopToken++;
    const v = $('idvVideo');
    if (v) { try { v.pause(); } catch (e) {} v.srcObject = null; }
    if (S && S.stream) { S.stream.getTracks().forEach((t) => t.stop()); S.stream = null; }
  }

  function banner(text, kind) {
    const b = $('idvBanner'); if (!b) return;
    b.textContent = text; b.className = 'idv-banner' + (kind ? ' ' + kind : '');
  }
  function pill(id, ok) { const p = $(id); if (p) p.className = 'pill ' + (ok === null ? '' : ok ? 'ok' : 'bad'); }

  async function startFaceCapture() {
    S.descriptors = {}; S.forcedSteps = []; S.captureDone = false;
    const current = S, attempt = ++S.loopToken;
    const stillCapturing = () => S === current && S.step === 3 && S.loopToken === attempt;
    const camErr = $('idvCamErr');
    $('idvRestartCap').addEventListener('click', () => { if (S) { stopCamera(); render(); } });
    $('idvForce').addEventListener('click', () => { if (S) S.forceNow = true; });
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('This browser cannot access the camera. Use Chrome or Edge over https:// or localhost.');
      banner('Loading face models…');
      await ensureModels();
      if (!stillCapturing()) return;
      banner('Requesting camera access…');
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
      if (!stillCapturing()) { stream.getTracks().forEach((t) => t.stop()); return; }
      S.stream = stream;
      const video = $('idvVideo');
      video.srcObject = stream;
      await video.play().catch(() => {});
      if (stillCapturing()) captureLoop(attempt);
    } catch (e) {
      const name = e && e.name;
      let msg = (e && e.message) || 'Camera error.';
      if (name === 'NotAllowedError') msg = 'Camera permission was denied. Allow camera access in the browser and try again.';
      else if (name === 'NotFoundError') msg = 'No camera was found on this device.';
      else if (name === 'NotReadableError') msg = 'The camera is being used by another application.';
      banner('Camera unavailable', 'bad');
      camErr.textContent = msg; camErr.hidden = false;
    }
  }

  function faceMetrics(det, video) {
    const box = det.detection.box, vw = video.videoWidth, vh = video.videoHeight;
    const pts = det.landmarks.positions;
    const jawL = pts[0].x, jawR = pts[16].x, nose = pts[30].x;
    const yaw = (nose - (jawL + jawR) / 2) / Math.max(1, (jawR - jawL)); // + = user's left (raw, un-mirrored frame)
    const inside = pts.every((p) => p.x > 2 && p.y > 2 && p.x < vw - 2 && p.y < vh - 2) &&
      box.x > -box.width * 0.02 && box.y > -box.height * 0.02;
    return { box, yaw, wRatio: box.width / vw, inside };
  }

  const lumCanvas = document.createElement('canvas');
  function lighting(video, box) {
    const w = 64, h = 48;
    lumCanvas.width = w; lumCanvas.height = h;
    const ctx = lumCanvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(video, 0, 0, w, h);
    const sx = Math.max(0, Math.floor(box.x / video.videoWidth * w)), sy = Math.max(0, Math.floor(box.y / video.videoHeight * h));
    const sw = Math.max(4, Math.min(w - sx, Math.floor(box.width / video.videoWidth * w))), sh = Math.max(4, Math.min(h - sy, Math.floor(box.height / video.videoHeight * h)));
    const d = ctx.getImageData(sx, sy, sw, sh).data;
    let sum = 0, sum2 = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) { const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; sum += l; sum2 += l * l; n++; }
    const mean = sum / n, sd = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
    if (mean < 55) return { ok: false, msg: 'Too dark — move to a brighter place or face a light.' };
    if (mean > 220) return { ok: false, msg: 'Too bright — avoid strong backlight or glare.' };
    if (sd < 10) return { ok: false, msg: 'Lighting looks flat or uneven — adjust the light on your face.' };
    return { ok: true };
  }

  // ---------------------------------------------------------------------
  // OBSTRUCTION CHECK — eyeglasses, sunglasses, face mask (v9)
  // face-api.js has no "glasses" model, so this looks at the pixels around the 68 face landmarks:
  //   • glasses: a thin line across the nose bridge between the eyes, or a frame edge under the eyes
  //   • sunglasses: the eye area is much darker than the cheeks
  //   • mask / cloth: the chin, mouth and cheeks are a different colour from the forehead and nose top
  // Best effort: thick or dark frames, sunglasses and masks are caught reliably; very thin rimless glasses may pass.
  // ---------------------------------------------------------------------
  const obCanvas = document.createElement('canvas');
  function obstruction(src, landmarks) {
    const P = landmarks.positions || landmarks;
    const avg = (ids) => ids.reduce((a, i) => ({ x: a.x + P[i].x / ids.length, y: a.y + P[i].y / ids.length }), { x: 0, y: 0 });
    const eL = avg([36, 37, 38, 39, 40, 41]), eR = avg([42, 43, 44, 45, 46, 47]);
    const d0 = Math.hypot(eR.x - eL.x, eR.y - eL.y); if (d0 < 20) return null;   // face too small to judge
    // level the eyes and scale the face so the eyes are 64 px apart
    const W = 256, H = 256, d = 64, EY = 96, S = d / d0, ang = Math.atan2(eR.y - eL.y, eR.x - eL.x), cx = (eL.x + eR.x) / 2, cy = (eL.y + eR.y) / 2;
    const c = Math.cos(-ang), sn = Math.sin(-ang);
    const Q = P.map((p) => { const dx = p.x - cx, dy = p.y - cy; return { x: (dx * c - dy * sn) * S + W / 2, y: (dx * sn + dy * c) * S + EY }; });
    obCanvas.width = W; obCanvas.height = H;
    const g = obCanvas.getContext('2d', { willReadFrequently: true });
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, W, H);
    g.translate(W / 2, EY); g.scale(S, S); g.rotate(-ang); g.translate(-cx, -cy); g.drawImage(src, 0, 0);
    const px = g.getImageData(0, 0, W, H).data, N = W * H;
    const Y = new Float32Array(N), CB = new Float32Array(N), CR = new Float32Array(N);
    for (let i = 0; i < N; i++) { const r = px[i * 4], gg = px[i * 4 + 1], b = px[i * 4 + 2]; Y[i] = 0.299 * r + 0.587 * gg + 0.114 * b; CB[i] = 128 - 0.1687 * r - 0.3313 * gg + 0.5 * b; CR[i] = 128 + 0.5 * r - 0.4187 * gg - 0.0813 * b; }
    const R = (x0, y0, x1, y1) => [Math.max(1, Math.round(Math.min(x0, x1))), Math.max(1, Math.round(Math.min(y0, y1))), Math.min(W - 2, Math.round(Math.max(x0, x1))), Math.min(H - 2, Math.round(Math.max(y0, y1)))];
    const mean = (A, r) => { const [x0, y0, x1, y1] = R(...r); let t = 0, n = 0; for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { t += A[y * W + x]; n++; } return n ? t / n : 0; };
    const rowsOf = (r) => { const [x0, y0, x1, y1] = R(...r), rows = []; for (let y = y0; y <= y1; y++) { let t = 0; for (let x = x0; x <= x1; x++) t += Y[y * W + x]; rows.push(t / (x1 - x0 + 1)); } return rows; };
    const rowLine = (r) => { const rows = rowsOf(r); let m = 0; for (let i = 3; i < rows.length - 3; i++) for (const k of [2, 3]) m = Math.max(m, Math.abs(rows[i] - (rows[i - k] + rows[i + k]) / 2)); return m / Math.max(30, mean(Y, r)); };
    const rowEdge = (r) => { const rows = rowsOf(r); let m = 0; for (let i = 3; i < rows.length; i++) m = Math.max(m, Math.abs(rows[i] - rows[i - 3])); return m / Math.max(30, mean(Y, r)); };
    const colLine = (r) => {
      const [x0, y0, x1, y1] = R(...r), vals = [];
      for (let x = x0 + 1; x < x1; x++) { let m = 0; const v = (q) => (Y[q * W + x - 1] + Y[q * W + x] + Y[q * W + x + 1]) / 3; for (let y = y0 + 3; y <= y1 - 3; y++) for (const k of [2, 3]) m = Math.max(m, Math.abs(v(y) - (v(y - k) + v(y + k)) / 2)); vals.push(m); }
      vals.sort((a, b) => a - b); return (vals[Math.floor(vals.length / 2)] || 0) / Math.max(30, mean(Y, r));
    };
    const gap = Q[42].x - Q[39].x, lowL = Math.max(Q[40].y, Q[41].y), lowR = Math.max(Q[46].y, Q[47].y);
    const bridgeLine = rowLine([Q[39].x + 0.25 * gap, EY - 0.32 * d, Q[42].x - 0.25 * gap, EY + 0.1 * d]);
    const bridgeEdge = rowEdge([Q[39].x + 6, EY - 0.5 * d, Q[42].x - 6, EY + 0.12 * d]);
    const rimLine = (colLine([Q[36].x, lowL + 0.12 * d, Q[39].x, lowL + 0.55 * d]) + colLine([Q[42].x, lowR + 0.12 * d, Q[45].x, lowR + 0.55 * d])) / 2;
    const eyeLum = (mean(Y, [Q[36].x - 4, EY - 0.28 * d, Q[39].x + 2, EY + 0.25 * d]) + mean(Y, [Q[42].x - 2, EY - 0.28 * d, Q[45].x + 4, EY + 0.25 * d])) / 2;
    const chL = [Q[2].x + 0.15 * d, Q[29].y, Q[31].x - 0.1 * d, Q[31].y + 0.15 * d], chR = [Q[35].x + 0.1 * d, Q[29].y, Q[14].x - 0.15 * d, Q[35].y + 0.15 * d];
    const dark = eyeLum / Math.max(1, (mean(Y, chL) + mean(Y, chR)) / 2);
    const chroma = (r) => [mean(CB, r), mean(CR, r)], dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    const refs = [chroma([Q[21].x, Q[21].y - 0.4 * d, Q[22].x, Q[21].y - 0.12 * d]), chroma([Q[27].x - 0.12 * d, Q[27].y, Q[28].x + 0.12 * d, Q[29].y])];   // forehead, top of nose
    const far = (r) => Math.min(...refs.map((ref) => dist(chroma(r), ref)));
    const cheeks = ((a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2])(chroma(chL), chroma(chR));
    const maskScore = Math.min(far([Q[7].x, Q[57].y + 0.12 * d, Q[9].x, Q[8].y - 0.1 * d]), far([Q[48].x + 0.1 * d, Q[33].y + 0.06 * d, Q[54].x - 0.1 * d, Q[51].y - 0.05 * d]), Math.min(...refs.map((ref) => dist(cheeks, ref))));
    let kind = null;
    if (maskScore >= 21) kind = 'mask';
    else if (dark < 0.40) kind = 'sunglasses';
    else if (bridgeLine >= 0.14 || rimLine >= 0.45 || bridgeEdge >= 0.30) kind = 'glasses';
    return { kind, bridgeLine: +bridgeLine.toFixed(3), bridgeEdge: +bridgeEdge.toFixed(3), rimLine: +rimLine.toFixed(3), dark: +dark.toFixed(3), maskScore: +maskScore.toFixed(1) };
  }
  const OBSTRUCTION_MSG = {
    glasses: 'Please remove your eyeglasses — the face scan needs your eyes fully visible.',
    sunglasses: 'Please remove your sunglasses — the face scan needs your eyes fully visible.',
    mask: 'Please remove your face mask or anything covering your mouth, nose or chin.'
  };
  // Decide on the last few frames, so one noisy frame neither blocks nor lets through.
  function obstructionTracker() {
    const hist = []; let lastKind = null;
    return function (det, video, yaw) {
      if (Math.abs(yaw) <= 0.14) {             // only judge while facing the camera; a turned head distorts the regions
        let r = null; try { r = obstruction(video, det.landmarks); } catch (e) { r = null; }
        if (r) { hist.push(r.kind); if (hist.length > 6) hist.shift(); if (r.kind) lastKind = r.kind; window.__lastObstruction = r; }
      }
      const flagged = hist.filter(Boolean).length;
      if (flagged >= 3 || (flagged >= 2 && flagged * 2 > hist.length)) return lastKind;
      return null;
    };
  }

  function poseCheck(key, m, baseW) {
    const ay = Math.abs(m.yaw);
    switch (key) {
      case 'straight':
        if (ay > 0.10) return { pass: false, hint: 'Face the camera directly.' };
        if (m.wRatio < 0.18) return { pass: false, hint: 'Move a little closer.' };
        if (m.wRatio > 0.65) return { pass: false, hint: 'Move back a little.' };
        return { pass: true };
      case 'left':
        return m.yaw >= 0.16 ? { pass: true } : { pass: false, hint: 'Turn your head slowly to your left.' };
      case 'right':
        return m.yaw <= -0.16 ? { pass: true } : { pass: false, hint: 'Turn your head slowly to your right.' };
      case 'closer':
        if (ay > 0.2) return { pass: false, hint: 'Face the camera while moving closer.' };
        return m.wRatio >= baseW * 1.25 ? { pass: true } : { pass: false, hint: 'Move closer to the camera.' };
      case 'farther':
        if (ay > 0.2) return { pass: false, hint: 'Face the camera while moving back.' };
        if (m.wRatio < 0.12) return { pass: false, hint: 'A bit closer — your face is too small.' };
        return m.wRatio <= baseW * 0.8 ? { pass: true } : { pass: false, hint: 'Move slightly farther from the camera.' };
    }
    return { pass: false };
  }

  async function captureLoop(token) {
    const video = $('idvVideo');
    const opts = new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.5 });
    let idx = 0, okFrames = 0, baseW = null, stepStart = Date.now(), noFaceSince = Date.now();
    const obTrack = obstructionTracker();
    while (S && token === S.loopToken) {
      await sleep(170);
      if (!S || token !== S.loopToken) return;
      if (video.readyState < 2 || !video.videoWidth) continue;
      const cur = CAPTURE_STEPS[idx];
      let dets;
      try { dets = await faceapi.detectAllFaces(video, opts).withFaceLandmarks(); } catch (e) { continue; }
      if (!S || token !== S.loopToken) return;

      if (!dets.length) {
        okFrames = 0; pill('pillFace', false); pill('pillLight', null);
        banner(Date.now() - noFaceSince > 3000 ? 'No face detected — position your face inside the oval.' : 'Looking for your face…', 'bad');
        continue;
      }
      noFaceSince = Date.now();
      if (dets.length > 1) { okFrames = 0; pill('pillFace', false); banner('Only one person should be in the frame.', 'bad'); continue; }
      const det = dets[0];
      const m = faceMetrics(det, video);
      pill('pillFace', m.inside);
      if (!m.inside) { okFrames = 0; banner('Make sure your entire face is visible.', 'bad'); continue; }
      const lt = lighting(video, m.box);
      pill('pillLight', lt.ok);
      if (!lt.ok) { okFrames = 0; banner(lt.msg, 'bad'); continue; }
      const ob = obTrack(det, video, m.yaw);
      pill('pillClear', !ob);
      if (ob) { okFrames = 0; banner(OBSTRUCTION_MSG[ob], 'bad'); continue; }

      const pc = poseCheck(cur.key, m, baseW || m.wRatio);
      const forced = S.forceNow && cur.key !== 'straight';
      if (!pc.pass && !forced) {
        okFrames = 0;
        banner(cur.text + (pc.hint ? ' — ' + pc.hint : ''));
        $('idvForce').hidden = !(cur.key !== 'straight' && Date.now() - stepStart > 14000);
        continue;
      }
      okFrames++;
      if (okFrames < 4 && !forced) { banner('Hold still…', 'ok'); continue; }

      // Capture: compute the 128-d descriptor for this pose
      let full;
      try { full = await faceapi.detectSingleFace(video, opts).withFaceLandmarks().withFaceDescriptor(); } catch (e) { full = null; }
      if (!S || token !== S.loopToken) return;
      if (!full) { okFrames = 0; continue; }
      S.descriptors[cur.key] = full.descriptor;
      if (forced) S.forcedSteps.push(cur.key);
      if (cur.key === 'straight') baseW = m.wRatio;
      S.forceNow = false; $('idvForce').hidden = true;
      const li = $('cap-' + cur.key); if (li) { li.classList.remove('now'); li.classList.add('done'); }
      idx++; okFrames = 0; stepStart = Date.now();
      if (idx >= CAPTURE_STEPS.length) {
        S.captureDone = true;
        banner('All captures complete ✓', 'ok');
        await sleep(600);
        if (S && token === S.loopToken) go(4);
        return;
      }
      const nxt = $('cap-' + CAPTURE_STEPS[idx].key); if (nxt) nxt.classList.add('now');
      banner(CAPTURE_STEPS[idx].text);
    }
  }

  // ---------------------------------------------------------------------
  // STEP 4 — FACE RECOGNITION & IDENTITY MATCHING
  // ---------------------------------------------------------------------
  function step4Html() {
    return `
      <h3>Step 4 · Matching your face with the ID</h3>
      <div id="idvMatch" class="idv-scan"><div class="idv-spinner" aria-hidden="true"></div><p>Comparing your face with the ID photo…</p></div>`;
  }

  async function runMatch() {
    await sleep(500);
    if (!S || S.step !== 4) return;
    const frontal = ['straight', 'closer', 'farther'].map((k) => S.descriptors[k]).filter(Boolean);
    if (!frontal.length || !S.idDescriptor) {
      return matchResult(false, null, 'The captured face images were unclear. Please repeat the face capture.', true);
    }
    const dists = frontal.map((d) => faceapi.euclideanDistance(d, S.idDescriptor)).sort((a, b) => a - b);
    const best = dists[0], median = dists[Math.floor(dists.length / 2)];
    S.faceDistances = dists.map((d) => +d.toFixed(3));
    S.faceDistance = +best.toFixed(3);
    const ok = best <= MATCH_BEST && median <= MATCH_MEDIAN;
    matchResult(ok, best, '', false);
  }

  function matchResult(ok, best, note, unclear) {
    const box = $('idvMatch'); if (!box) return;
    if (ok) {
      S.faceOk = true;
      box.outerHTML = `
        <div class="idv-result ok"><div class="big">✓</div><h3>Face matches the ID</h3>
          <p class="hint-text">Match distance ${best.toFixed(2)} (must be ≤ ${MATCH_BEST.toFixed(2)}). The captured face matches the person shown on the ID.</p></div>
        <div class="idv-actions">
          <button type="button" class="btn-primary" onclick="idvGo(5)">Continue to personal information</button>
        </div>`;
    } else {
      S.faceOk = false; S.faceAttempts++;
      const left = MAX_FACE_ATTEMPTS - S.faceAttempts;
      if (left <= 0) {
        finalizeFailure('Face did not match the ID photo after ' + MAX_FACE_ATTEMPTS + ' attempts' + (best != null ? ' (best distance ' + best.toFixed(2) + ').' : '.'));
        return;
      }
      box.outerHTML = `
        <div class="idv-result bad"><div class="big">✗</div><h3>Face does not match the ID</h3>
          <p class="hint-text">${esc(note || (best != null ? 'Match distance ' + best.toFixed(2) + ' is above the allowed ' + MATCH_BEST.toFixed(2) + '.' : ''))}
          Make sure you are the person on the ID, remove glasses or hats if possible, and face a light source.</p></div>
        <p class="hint-text">Attempt ${S.faceAttempts} of ${MAX_FACE_ATTEMPTS}. ${left} retr${left === 1 ? 'y' : 'ies'} left.</p>
        <div class="idv-actions">
          <button type="button" class="btn-primary" onclick="idvRetryFace()">Repeat face capture</button>
          <button type="button" class="modal-close" onclick="idvCancel()">Cancel</button>
        </div>`;
    }
  }

  window.idvRetryFace = function () {
    if (!S) return;
    S.captureDone = false; S.descriptors = {}; S.faceOk = false;
    go(3);
  };

  // ---------------------------------------------------------------------
  // STEP 5 — PERSONAL INFORMATION (only reachable after ID scan AND face match)
  // ---------------------------------------------------------------------
  function step5Html() {
    if (!S.idOk || !S.faceOk) return '<p class="error-msg">Access denied. Complete ID scanning and face matching first.</p>';
    const f = S.idFields, type = P.ID_TYPES[S.idType];
    const showExpiry = !!(f.expiry || type.hasExpiry);
    return `
      <h3>Step 5 · Personal information</h3>
      <p class="hint-text">Filled in automatically from your ID. Please review — OCR can make mistakes, so fix anything that is wrong. Edited fields are noted in the verification record.</p>
      <form id="idvForm" autocomplete="off" novalidate>
        <div class="field"><label for="pfName">Full name</label><input type="text" id="pfName" value="${esc(f.name)}" required /></div>
        <div class="idv-row">
          <div class="field"><label for="pfDob">Date of birth</label><input type="date" id="pfDob" value="${esc(f.dob)}" required /></div>
          <div class="field"><label for="pfAge">Age (automatic)</label><input type="text" id="pfAge" readonly /></div>
        </div>
        <div class="field"><label for="pfAddress">Address</label><input type="text" id="pfAddress" value="${esc(f.address)}" ${type.required.includes('address') ? 'required' : ''} /></div>
        <div class="idv-row">
          <div class="field"><label for="pfIdType">ID type</label><input type="text" id="pfIdType" value="${esc(type.label)}" readonly /></div>
          <div class="field"><label for="pfIdNo">ID number</label><input type="text" id="pfIdNo" value="${esc(f.idNumber)}" required /></div>
        </div>
        ${showExpiry ? `<div class="field"><label for="pfExp">Expiration date</label><input type="date" id="pfExp" value="${esc(f.expiry)}" /></div>` : ''}
        ${S.target ? '' : `        <h4 class="idv-sub">Account setup</h4>
        <div class="idv-row">
          <div class="field"><label for="pfUser">Username</label><input type="text" id="pfUser" autocomplete="off" required /></div>
          <div class="field"><label for="pfRole">Role</label>
            <select id="pfRole"><option value="staff">Staff</option><option value="co_owner">Co-owner</option><option value="owner">Owner</option></select></div>
        </div>
        <div class="field"><label for="pfEmail">Gmail address</label><input type="email" id="pfEmail" placeholder="name@gmail.com" autocomplete="off" /></div>
        <div class="field"><label for="pfPass">Password</label><input type="password" id="pfPass" autocomplete="new-password" minlength="8" maxlength="15" required />
          <p class="hint-text" style="margin-top:4px">8–15 · upper · lower · number · symbol (e.g. Pass@1234)</p></div>
`}
        <p id="pfErr" class="error-msg" role="alert" hidden></p>
        <div class="idv-actions">
          <button type="submit" class="btn-primary">Submit for final verification</button>
          <button type="button" class="modal-close" onclick="idvCancel()">Cancel</button>
        </div>
      </form>`;
  }

  function bindStep5() {
    if (!S.idOk || !S.faceOk) { S.step = 1; return; }
    const dob = $('pfDob'), age = $('pfAge');
    const upd = () => { const a = P.computeAge(dob.value); age.value = a == null || isNaN(a) ? '' : a + ' years old'; };
    dob.addEventListener('input', upd); upd();
    $('idvForm').addEventListener('submit', submitInfo);
  }

  async function submitInfo(e) {
    e.preventDefault();
    if (!S || !S.idOk || !S.faceOk || !canVerify(S.target) || !checkExpiry()) return;
    const current = S, active = session;
    const err = $('pfErr'); err.hidden = true;
    const bad = (m) => { err.textContent = m; err.hidden = false; };
    const v = (id) => ($(id) ? $(id).value.trim() : '');
    const info = { name: v('pfName'), dob: v('pfDob'), address: v('pfAddress'), idNumber: v('pfIdNo'), expiry: v('pfExp') };
    const type = P.ID_TYPES[S.idType];
    const existing = S.target ? loadAccounts()[S.target] : null;
    const user = existing ? S.target : v('pfUser').toLowerCase(), role = existing ? existing.role : v('pfRole'), email = existing ? (existing.email || '') : v('pfEmail').toLowerCase(), pass = existing ? '' : $('pfPass').value;

    if (info.name.split(/\s+/).filter(Boolean).length < 2) return bad('Please enter your full name.');
    const age = P.computeAge(info.dob);
    if (!info.dob || age == null || isNaN(age) || age < 0 || age > 120) return bad('Please enter a valid date of birth.');
    if (type.required.includes('address') && info.address.length < 8) return bad('Please enter your address.');
    if (info.idNumber.length < 6) return bad('Please enter the ID number.');
    if (info.expiry && new Date(info.expiry + 'T23:59:59') < new Date()) return bad('The expiration date shows this ID has expired.');
    const accounts = loadAccounts();
    if (!existing) {
      if (!/^[a-z0-9_.-]{2,40}$/.test(user) || ['__proto__', 'constructor', 'prototype'].includes(user)) {
        return bad('Use 2–40 letters, numbers, dots, underscores or hyphens for the username.');
      }
      if (!['owner', 'co_owner', 'staff'].includes(role)) return bad('Choose a valid role.');
      if (accounts[user]) return bad('Username already exists.');
      const pol = validatePasswordPolicy(pass); if (pol) return bad(pol);
      if (email && !isValidGmail(email)) return bad('Gmail must end with @gmail.com');
    }

    const edited = ['name', 'dob', 'address', 'idNumber', 'expiry'].filter((k) => (info[k] || '') !== (S.idFields[k] || ''));
    const idNo = info.idNumber.toUpperCase();
    const rec = {
      id: 'IDV-' + Date.now().toString(36).toUpperCase(),
      time: new Date().toISOString(), status: 'verified', username: user, role,
      idType: S.idType, idTypeLabel: type.label,
      idNumberMasked: P.maskId(idNo), idNumberHash: await sha256((S.idType + ':' + S.idFields.idNumber).toUpperCase()),
      fullName: P.titleCase(info.name), dob: info.dob, age, address: info.address, expiry: info.expiry || '',
      ocrConfidence: S.ocrConf, faceDistance: S.faceDistance, faceAttempts: S.faceAttempts + 1,
      editedFields: edited, manualCaptureSteps: S.forcedSteps.slice(),
      reasons: [], verifiedBy: (typeof session !== 'undefined' && session && session.username) || ''
    };
    // Face template = descriptors of the live captures (numbers only, no images). Used for face sign-in and for confirming ID deletion.
    const faceTemplate = {};
    ['straight', 'left', 'right', 'closer', 'farther'].forEach((k) => { if (S.descriptors[k]) faceTemplate[k] = Array.from(S.descriptors[k]).map((x) => +x.toFixed(4)); });
    const faceFields = { fullName: rec.fullName, idVerified: true, verificationId: rec.id, faceTemplate, faceTemplateAt: rec.time, faceLogin: false, idDeletedAt: '', idDeletedBy: '' };
    if (existing) accounts[user] = Object.assign({}, existing, faceFields);
    else accounts[user] = Object.assign({
      pass: await sha256(pass), role,
      name: role === 'owner' ? 'Owner' : role === 'co_owner' ? 'Co-owner' : 'Staff',
      email: email || ''
    }, faceFields);
    if (session !== active || S !== current) return;
    if (!await saveAccounts(accounts, user, { verification: rec })) return bad('Could not save the account.');
    if (session !== active || S !== current) return;
    saveRecord(rec);
    S.record = rec; S.finalized = true;
    go(6);
  }

  // ---------------------------------------------------------------------
  // STEP 6 — FINAL VERIFICATION RESULT
  // ---------------------------------------------------------------------
  function step6Html() {
    const r = S.record;
    if (r && r.status === 'verified') {
      return `
        <div class="idv-result ok"><div class="big">✓</div><h3>Identity verified</h3>
          <p class="hint-text">Account <b>${esc(r.username)}</b> ${S.target ? 'is now verified' : 'was created'} for <b>${esc(r.fullName)}</b>.</p></div>
        <div class="idv-loginpick" id="idvLoginPick">
          <h4 class="idv-sub">How do you want to sign in?</h4>
          <p class="hint-text">Choose one. You can change it later under “My ID”.</p>
          <label class="check idv-choice"><input type="radio" name="idvLogin" value="password" onchange="idvPickLogin(this.value)"/> <span><b>Password only</b><br><span class="hint-text">Sign in with username and password.</span></span></label>
          <label class="check idv-choice"><input type="radio" name="idvLogin" value="face" onchange="idvPickLogin(this.value)"/> <span><b>Password or face recognition</b><br><span class="hint-text">Also allow signing in with my face. Your face template is stored with your account.</span></span></label>
        </div>
        <table class="idv-table"><tbody>
          <tr><th>ID upload</th><td>${esc(r.idTypeLabel)}</td><td class="ok">✓</td></tr>
          <tr><th>ID scan (OCR)</th><td>Confidence ${r.ocrConfidence}% · ${esc(r.idNumberMasked)}</td><td class="ok">✓</td></tr>
          <tr><th>Face match</th><td>Distance ${r.faceDistance.toFixed(2)} · attempt ${r.faceAttempts}</td><td class="ok">✓</td></tr>
          <tr><th>Information reviewed</th><td>${r.editedFields.length ? 'Edited: ' + esc(r.editedFields.join(', ')) : 'No edits'}</td><td class="ok">✓</td></tr>
          <tr><th>Record saved</th><td>${esc(r.id)} · ${new Date(r.time).toLocaleString()}</td><td class="ok">✓</td></tr>
        </tbody></table>
        ${limitationsHtml()}
        <div class="idv-actions"><button type="button" class="btn-primary" id="idvDoneBtn" onclick="idvDone()" disabled>Done</button><span class="hint-text" id="idvDoneHint">Pick a sign-in method to continue.</span></div>`;
    }
    const reasons = (r && r.reasons) || S.failReasons || [];
    return `
      <div class="idv-result bad"><div class="big">✗</div><h3>Verification unsuccessful</h3>
        <p class="hint-text">No account was created. This attempt has been recorded${r ? ' (' + esc(r.id) + ')' : ''}.</p></div>
      <ul class="idv-reasons">${reasons.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
      <div class="idv-actions">
        <button type="button" class="btn-primary" onclick="openIdentityVerification()">Start over</button>
        <button type="button" class="modal-close" onclick="idvDone()">Close</button>
      </div>`;
  }

  function limitationsHtml() {
    return `<details class="idv-limits"><summary>Limitations of this verification</summary>
      <ul>
        <li>Successful OCR and a face match do <b>not</b> prove the ID is genuine. The system cannot check holograms, security features, or the issuing agency's database, so a forged or edited ID could still pass.</li>
        <li>There is no liveness detection. The multi-pose capture makes simple photo spoofing harder but does not stop a determined attempt (e.g. video replay).</li>
        <li>OCR accuracy depends on photo quality, glare and ID layout; face matching can be affected by lighting, age of the ID photo, glasses and image quality.</li>
        <li>All checks run in the browser, so they can be tampered with by someone with technical access. A production system should repeat them on a server and use a trusted verification source.</li>
        <li>Use only consenting users and sample / synthetic IDs for demos.</li>
      </ul></details>`;
  }

  window.idvPickLogin = function (v) {
    if (!S) return; S.loginChoice = v;
    const b = $('idvDoneBtn'); if (b) b.disabled = false; const h = $('idvDoneHint'); if (h) h.hidden = true;
  };

  window.idvDone = async function () {
    if (S && S.record && S.record.status === 'verified') {
      if (!S.loginChoice) return;
      const accounts = loadAccounts(), a = accounts[S.record.username];
      if (!canVerify(S.target)) return;
      const current = S;
      if (a) {
        a.faceLogin = S.loginChoice === 'face';
        if (!await saveAccounts(accounts, S.record.username)) return;
      }
      if (current !== S) return;
    }
    window.idvCancel(true);
    if (typeof renderAccountsTable === 'function') renderAccountsTable();
  };

  async function finalizeFailure(reason) {
    const rec = {
      id: 'IDV-' + Date.now().toString(36).toUpperCase(),
      time: new Date().toISOString(), status: 'failed', username: '',
      idType: S.idType, idTypeLabel: S.idType ? P.ID_TYPES[S.idType].label : '',
      idNumberMasked: S.idFields ? P.maskId(S.idFields.idNumber) : '', idNumberHash: S.idNumberHash || '',
      fullName: '', dob: '', age: null, address: '', expiry: '',
      ocrConfidence: S.ocrConf || 0, faceDistance: S.faceDistance, faceAttempts: S.faceAttempts,
      editedFields: [], manualCaptureSteps: [], reasons: [reason],
      verifiedBy: (typeof session !== 'undefined' && session && session.username) || ''
    };
    saveRecord(rec);
    S.record = rec; S.finalized = true; S.step = 6;
    stopCamera();
    render();
  }

  // =====================================================================
  // VERIFICATION RECORDS (saved locally + pushed to the shared server if present)
  // =====================================================================
  window.idvRecords = {
    load: function () { return loadRecords(); },
    save: function (list) { localStorage.setItem('at_verifications', JSON.stringify(list.slice(0, 500))); }
  };
  function loadRecords() {
    try { return JSON.parse(localStorage.getItem('at_verifications') || '[]'); } catch (e) { return []; }
  }
  function saveRecord(rec) {
    const list = loadRecords(); list.unshift(rec);
    localStorage.setItem('at_verifications', JSON.stringify(list.slice(0, 500)));
    if (sharedMode && rec.status === 'failed') sharedWrite('/api/verifications', rec).catch(() => {});
  }

  window.renderVerificationLog = function () {
    const el = $('verifTable'); if (!el) return;
    const list = loadRecords();
    if (!list.length) { el.innerHTML = '<p class="hint-text" style="padding:8px 2px">No verification attempts yet.</p>'; return; }
    el.innerHTML = '<table><thead><tr><th>Date</th><th>Result</th><th>Account</th><th>ID</th><th>Face distance</th></tr></thead><tbody>' +
      list.slice(0, 50).map((r) => `<tr>
        <td style="font-size:.8rem">${esc(new Date(r.time).toLocaleString())}</td>
        <td><span class="pill-status ${r.status === 'verified' ? 'ok' : 'bad'}" title="${esc((r.reasons || []).join(' ') + (r.deletedAt ? ' · deleted by ' + (r.deletedBy || '?') + ' via ' + (r.deleteMethod || '?') + ' on ' + new Date(r.deletedAt).toLocaleString() : ''))}">${r.status === 'verified' ? '✓ Verified' : r.status === 'deleted' ? '🗑 ID deleted' : '✗ Failed'}</span></td>
        <td>${esc(r.username || '—')}</td>
        <td style="font-size:.8rem">${esc(r.idTypeLabel || '—')}<br>${esc(r.idNumberMasked || '')}</td>
        <td>${r.faceDistance == null ? '—' : esc(r.faceDistance)}</td></tr>`).join('') + '</tbody></table>';
  };

  // Pull records that other devices pushed (shared mode)
  window.idvMergeRemoteRecords = function (remote) {
    if (!Array.isArray(remote)) return;
    const byId = new Map();
    loadRecords().concat(remote).forEach((r) => {
      if (!r || !r.id) return;
      const old = byId.get(r.id);
      if (!old || (r.status === 'deleted' && old.status !== 'deleted')) byId.set(r.id, r);   // a deletion always wins
    });
    const merged = Array.from(byId.values()).sort((a, b) => String(b.time).localeCompare(String(a.time))).slice(0, 500);
    localStorage.setItem('at_verifications', JSON.stringify(merged));
  };

  // Shared helpers for face-auth.js (face sign-in, ID deletion)
  window.IDVFace = { ensureModels, faceMetrics, lighting, poseCheck, obstruction, obstructionTracker, OBSTRUCTION_MSG };

  // Esc key handled here for this dialog (app.js ignores it)
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !S || !$('idvModal').classList.contains('show')) return;
    if ($('camModal')?.classList.contains('show')) $('camCancel').click();
    else window.idvCancel();
  });
})();
