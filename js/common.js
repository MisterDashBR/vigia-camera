export const $ = (id) => document.getElementById(id);
export const PREFIX = 'vigia-cam-';
export const APP_VERSION = '5'; // igual ao VERSION do sw.js
export const REPO = 'https://github.com/renaninacio040708-pixel/vigia-camera';
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export const rand = (n, a = ALPHA) =>
  [...crypto.getRandomValues(new Uint32Array(n))].map((x) => a[x % a.length]).join('');
export const fmtCode = (c) => (c.length > 4 ? c.slice(0, 4) + '-' + c.slice(4) : c);
export const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
export const peerId = (code) => PREFIX + code.toLowerCase();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const show = (id) => document.querySelectorAll('.screen').forEach((s) => (s.hidden = s.id !== id));

export const store = {
  get: (k) => localStorage.getItem('vigia.' + k),
  set: (k, v) => localStorage.setItem('vigia.' + k, v),
  del: (k) => localStorage.removeItem('vigia.' + k),
  json(k, fallback = null) {
    try { const v = localStorage.getItem('vigia.' + k); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
  },
  setJson: (k, v) => localStorage.setItem('vigia.' + k, JSON.stringify(v)),
};

let audioCtx = null;
export function getAudioCtx() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}

export function setStatus(dotId, textId, text, level) {
  const t = $(textId), d = $(dotId);
  if (t) t.textContent = text;
  if (d) d.className = 'dot ' + (level || '');
}

let toastTimer;
export function toast(msg, ms = 3000) {
  let el = document.querySelector('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

const p2 = (n) => String(n).padStart(2, '0');
export const fmtTime = (ts) => { const d = new Date(ts); return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`; };
export const fmtHM = (ts) => { const d = new Date(ts); return `${p2(d.getHours())}:${p2(d.getMinutes())}`; };
export const fmtDay = (ts) => {
  const d = new Date(ts), today = startOfDay(Date.now());
  if (startOfDay(ts) === today) return 'Hoje';
  if (startOfDay(ts) === today - 864e5) return 'Ontem';
  return d.toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' });
};
export const fmtDateTime = (ts) => `${fmtDay(ts)} ${fmtTime(ts)}`;
export const startOfDay = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };
export const fmtStamp = (ts) => { const d = new Date(ts); return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`; };
export function fmtBytes(b) {
  if (!b && b !== 0) return '—';
  if (b < 1e6) return Math.round(b / 1e3) + ' KB';
  if (b < 1e9) return Math.round(b / 1e6) + ' MB';
  return (b / 1e9).toFixed(1).replace('.', ',') + ' GB';
}
export function fmtDur(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return m + ' min';
  const h = Math.floor(m / 60), r = m % 60;
  if (h < 48) return r ? `${h} h ${r} min` : `${h} h`;
  return Math.round(h / 24) + ' dias';
}

export function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

export const extFor = (mime) => (String(mime).includes('mp4') ? 'mp4' : 'webm');

/* ---------- diagnóstico: histórico de quedas (fica no aparelho) ---------- */
export function netLog(msg) {
  const l = store.json('netlog', []);
  const last = l[l.length - 1];
  if (last && last[1] === msg && Date.now() - last[0] < 2000) return; // evita repetir a mesma linha
  l.push([Date.now(), msg]);
  store.setJson('netlog', l.slice(-40));
}
export const getNetLog = () => store.json('netlog', []);

/* ---------- reset geral: cache, app guardado e configurações (gravações ficam) ---------- */
export async function resetAll() {
  if (!confirm('Resetar tudo neste aparelho?\n\nApaga: cache do app, câmeras salvas, código/PIN, ajustes e histórico de conexão.\nNÃO apaga as gravações (para isso use "Apagar gravações").\n\nNa câmera, o código e o PIN mudam: adicione a câmera de novo no iPhone/iPad.')) return;
  try { for (const r of (await navigator.serviceWorker?.getRegistrations?.()) || []) await r.unregister(); } catch {}
  try { for (const k of await caches.keys()) await caches.delete(k); } catch {}
  for (const k of Object.keys(localStorage)) if (k.startsWith('vigia.')) localStorage.removeItem(k);
  try { sessionStorage.clear(); } catch {}
  location.replace(location.pathname + '?r=' + Date.now());
}
