import { API_BASE, TURNSTILE_SITE_KEY } from '../config.js';

const POLL_INTERVAL_MS = 30_000;
const TIMEOUT_MS       = 20 * 60 * 1000;

// Large phone-camera photos (Samsung in particular) were failing segmentation
// and were slow to upload. Downscale + re-encode before hashing/uploading;
// already-small images are left untouched.
const MAX_DIMENSION           = 2000;
const JPEG_QUALITY            = 0.82;
const COMPRESS_THRESHOLD_BYTES = 1.5 * 1024 * 1024;

const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const ALLOWED_EXT   = /\.(jpe?g|png|webp)$/i;

let pollTimer = null, timeoutTimer = null, elapsedTimer = null;
let elapsedSeconds = 0, currentHash = null, uploadStartTime = null;
let turnstileToken = null;

window.onTurnstileSuccess = (token) => { turnstileToken = token; };

const fileInput      = document.getElementById('file-input');
const fileDropZone   = document.getElementById('file-drop-zone');
const categorySelect = document.getElementById('category-select');
const btnProcess     = document.getElementById('btn-process');
const btnRetry       = document.getElementById('btn-retry');
const step1          = document.getElementById('upload-step-1');
const step2          = document.getElementById('upload-step-2');
const step3          = document.getElementById('upload-step-3');
const processingMsg  = document.getElementById('processing-msg');
const elapsedLabel   = document.getElementById('elapsed-label');
const errorTitle     = document.getElementById('error-title');
const errorMsg       = document.getElementById('error-msg');

const slug   = new URLSearchParams(location.search).get('shop') || '';
const JOB_KEY = `ss_upload_job_${slug}`;

let selectedFile = null;

fileInput.addEventListener('change', e => { if (e.target.files[0]) setFile(e.target.files[0]); });
fileDropZone.addEventListener('click', () => fileInput.click());
fileDropZone.addEventListener('dragover', e => { e.preventDefault(); fileDropZone.classList.add('drag-over'); });
fileDropZone.addEventListener('dragleave', () => fileDropZone.classList.remove('drag-over'));
fileDropZone.addEventListener('drop', e => {
  e.preventDefault(); fileDropZone.classList.remove('drag-over');
  const f = e.dataTransfer.files[0];
  if (f) setFile(f);
});

function isValidImageFile(file) {
  return ALLOWED_TYPES.includes(file.type) || ALLOWED_EXT.test(file.name);
}

// Best-effort downscale/re-encode. Falls back to the original file on any
// unsupported browser or decode failure — the backend re-validates regardless.
async function compressImage(file) {
  if (file.size <= COMPRESS_THRESHOLD_BYTES) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale  = Math.min(1, MAX_DIMENSION / Math.max(bitmap.width, bitmap.height));
    const w = Math.round(bitmap.width * scale), h = Math.round(bitmap.height * scale);
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);
    const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', JPEG_QUALITY));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.\w+$/, '.jpg'), { type: 'image/jpeg' });
  } catch {
    return file;
  }
}

async function setFile(file) {
  if (!isValidImageFile(file)) { showError('Unsupported file', 'Please upload a JPG, PNG, or WEBP photo.'); return; }
  if (file.size > 20 * 1024 * 1024) { showError('File too large', 'Choose an image under 20MB.'); return; }
  fileDropZone.querySelector('span').textContent = 'Preparing photo…';
  const compressed = await compressImage(file);
  selectedFile = compressed;
  fileDropZone.classList.add('has-file');
  fileDropZone.querySelector('span').textContent = `✓  ${file.name}`;
  btnProcess.disabled = false;
}

async function hashFile(file) {
  const buf = await file.arrayBuffer();
  const h   = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(h)).map(b => b.toString(16).padStart(2,'0')).join('').slice(0,8);
}

async function checkReady(hash) {
  try {
    const res  = await fetch(`${API_BASE}/api/tile/poll/${hash}?slug=${encodeURIComponent(slug)}`, { cache: 'no-store' });
    const data = await res.json();
    return (data.ok && data.ready) ? data : null;
  } catch { return null; }
}

// Persisted so a page reload mid-processing (e.g. the OS reclaiming the tab
// while the camera app was open) can resume polling instead of losing the job.
function saveJob() {
  try { sessionStorage.setItem(JOB_KEY, JSON.stringify({ hash: currentHash, category: categorySelect.value, uploadStartTime })); } catch {}
}
function clearJob() { try { sessionStorage.removeItem(JOB_KEY); } catch {} }

function startPolling(hash) {
  pollTimer = setInterval(async () => {
    const ready = await checkReady(hash);
    if (ready) { clearInterval(pollTimer); stopElapsedTimer(); clearTimeout(timeoutTimer); clearJob(); handleMasksReady(hash, ready); return; }
    const elapsed = Math.floor((Date.now() - uploadStartTime) / 60000);
    processingMsg.textContent = `Preparing your preview — usually 2–3 minutes (${elapsed} min elapsed)…`;
  }, POLL_INTERVAL_MS);

  timeoutTimer = setTimeout(() => {
    clearInterval(pollTimer); stopElapsedTimer();
    showError('Still Processing…', 'This is taking longer than expected. Bookmark this page and check back.');
    btnRetry.textContent = 'Check Again';
    btnRetry.onclick = () => {
      goToStep(2); startElapsedTimer(); uploadStartTime = Date.now(); saveJob();
      startPolling(hash);
    };
  }, TIMEOUT_MS);
}

btnProcess.addEventListener('click', async () => {
  if (!selectedFile || !slug) return;
  if (TURNSTILE_SITE_KEY && !turnstileToken) {
    showError('Verification required', 'Please wait for the security check to complete.');
    return;
  }
  btnProcess.disabled = true;
  processingMsg.textContent = 'Computing fingerprint…';

  const hash     = await hashFile(selectedFile);
  const category = categorySelect.value;
  currentHash    = hash;

  const cached = await checkReady(hash);
  if (cached) { handleMasksReady(hash, cached); return; }

  goToStep(2); startElapsedTimer(); uploadStartTime = Date.now(); saveJob();

  try {
    processingMsg.textContent = 'Uploading photo…';
    const imageBase64 = await fileToBase64(selectedFile);
    const res = await fetch(`${API_BASE}/api/tile/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64, hash, category, slug, turnstileToken }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `Upload error ${res.status}`);
    }
    processingMsg.textContent = 'Preparing your preview — usually 2–3 minutes…';
  } catch (e) {
    clearJob(); showError('Upload Failed', e.message); return;
  }

  startPolling(hash);
});

function handleMasksReady(hash, readyData) {
  document.getElementById('upload-modal').classList.add('hidden');
  const surfaces = readyData.surfaces || ['floor'];
  const masks    = {};
  surfaces.forEach(s => { if (readyData.maskUrls?.[s]) masks[s] = readyData.maskUrls[s]; });
  const userRoom = {
    id: `user_${hash}`, name: 'Your Room', category: categorySelect.value,
    surfaces, photo: readyData.photoUrl || '', masks, hasMasks: true,
  };
  if (selectedFile) {
    userRoom._localPhotoURL = URL.createObjectURL(selectedFile);
    userRoom.photo          = userRoom._localPhotoURL;
  }
  if (window.SS_openRoom) {
    window.SS_openRoom(userRoom);
    if (window.SS_showToast) window.SS_showToast('Your room is ready! Pick a tile to preview.');
  }
}

function startElapsedTimer() {
  elapsedSeconds = 0; updateElapsed();
  elapsedTimer = setInterval(() => { elapsedSeconds++; updateElapsed(); }, 1000);
}
function stopElapsedTimer() { if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null; } }
function updateElapsed() {
  const m = String(Math.floor(elapsedSeconds/60)), s = String(elapsedSeconds%60).padStart(2,'0');
  elapsedLabel.textContent = `Elapsed: ${m}:${s}`;
}
function goToStep(n) {
  [step1,step2,step3].forEach((el,i) => {
    el.classList.toggle('active', i+1===n); el.classList.toggle('hidden', i+1!==n);
  });
}
function showError(title, msg) {
  goToStep(3);
  errorTitle.textContent = title; errorMsg.textContent = msg;
  btnRetry.textContent = 'Try Another Photo'; btnRetry.onclick = resetUpload;
}
function resetUpload() {
  selectedFile = null; currentHash = null; turnstileToken = null;
  clearJob();
  if (pollTimer) clearInterval(pollTimer);
  stopElapsedTimer(); clearTimeout(timeoutTimer);
  fileDropZone.classList.remove('has-file','drag-over');
  fileDropZone.querySelector('span').textContent = 'Drop a photo here or click to browse';
  btnProcess.disabled = true; fileInput.value = '';
  goToStep(1);
  // Turnstile tokens are single-use and don't auto-refresh (Cloudflare docs) —
  // without this, the second upload in a session would fail Turnstile forever.
  if (window.turnstile && window.SS_turnstileWidgetId != null) {
    window.turnstile.reset(window.SS_turnstileWidgetId);
  }
}
window.SS_resetUpload = resetUpload;
// Only reset to a blank step 1 when nothing is in flight — previously the
// "Upload" button always reset, so reopening the modal after it was dismissed
// (accidental backdrop tap, phone rotation, etc.) silently killed the running job.
window.SS_reopenOrReset = () => { if (!pollTimer && !currentHash) resetUpload(); };

function fileToBase64(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload  = () => res(r.result.split(',')[1]);
    r.onerror = rej;
    r.readAsDataURL(file);
  });
}
btnRetry.addEventListener('click', resetUpload);

// Resume a job that was mid-processing before this page load (e.g. the OS
// reloaded the tab while the native camera app had focus).
(function restorePendingJob() {
  if (!slug) return;
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem(JOB_KEY) || 'null'); } catch { saved = null; }
  if (!saved?.hash) return;

  currentHash    = saved.hash;
  uploadStartTime = saved.uploadStartTime || Date.now();
  if (saved.category) categorySelect.value = saved.category;

  document.getElementById('upload-modal').classList.remove('hidden');
  goToStep(2); startElapsedTimer();
  processingMsg.textContent = 'Preparing your preview — usually 2–3 minutes…';
  startPolling(currentHash);
})();
