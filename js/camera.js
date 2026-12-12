import { $, rand, fmtCode, peerId, store, show, getAudioCtx, setStatus, fmtBytes, fmtDur, fmtHM, sleep, netLog, getNetLog, resetAll } from './common.js';
import * as DB from './db.js';
import { SegmentRecorder, pickMime } from './recorder.js';
import { MotionDetector, SoundDetector } from './motion.js';

const QUALITY = {
  economia: { w: 640, h: 360, fps: 15, rec: 300000 },
  normal: { w: 960, h: 540, fps: 20, rec: 550000 },
  alta: { w: 1280, h: 720, fps: 25, rec: 1200000 },
};
const DEF = {
  name: 'Casa',
  quality: 'normal',
  record: true,
  keepHours: 48,      // gravação contínua
  motionDays: 7,      // trechos com movimento ficam mais tempo
  maxGB: 0,           // 0 = automático (usa o espaço livre com folga)
  motion: 'med',
  sound: 'med',
  armed: false,
  alerts: { topic: '', motion: true, sound: false, power: true },
};
const SET_KEYS = ['name', 'quality', 'record', 'keepHours', 'motionDays', 'maxGB', 'motion', 'sound', 'armed'];

const cam = {
  peer: null, stream: null, audioTrack: null, facing: 'environment', torch: false,
  viewers: new Map(), siren: null, wake: null, fails: 0, lockedUntil: 0, restartTimer: null,
  battery: null, total: 0, segCount: 0, oldest: 0, newest: 0, quota: 0, usage: 0, persisted: false,
  rec: null, motion: null, sound: null, cur: {}, recent: [], startedAt: Date.now(), lastAlert: {},
};
let S = null;
window.__cam = cam;

const camStatus = (t, l) => { setStatus('camDot', 'camStatus', t, l); const d = $('dimDot'); if (d) d.className = 'dot ' + (l || ''); };

function loadSettings() {
  const s = store.json('settings', {});
  S = { ...DEF, ...s, alerts: { ...DEF.alerts, ...(s.alerts || {}) } };
  if (!S.alerts.topic) { S.alerts.topic = 'vigia-' + rand(16).toLowerCase(); saveSettings(); }
}
const saveSettings = () => store.setJson('settings', S);
const videoTrack = () => cam.stream && cam.stream.getVideoTracks()[0];

/* ---------------- início ---------------- */
export async function startCamera() {
  store.set('mode', 'cam');
  show('cam');
  loadSettings();
  let code = store.get('code');
  if (!code) { code = rand(8); store.set('code', code); }
  let pin = store.get('pin');
  if (!pin) { pin = rand(6, '0123456789'); store.set('pin', pin); }
  cam.code = code; cam.pin = pin;
  $('camCode').textContent = fmtCode(code);
  $('camPin').textContent = pin;
  $('camName').textContent = S.name;
  cam.facing = store.get('facing') || 'environment';

  // se a câmera não abrir agora (ocupada, celular acabou de ligar…), NÃO desiste:
  // fica online, mostra o problema e tenta de novo a cada 10 s
  const tryOpen = async () => {
    try { await openStream(cam.facing); cam.noCam = ''; return true; }
    catch (e) {
      cam.noCam = e.name;
      camStatus(e.name === 'NotAllowedError'
        ? 'Sem permissão de câmera. Libere nas configurações do navegador.'
        : 'Câmera indisponível (' + e.name + '). Tentando de novo…', 'err');
      return false;
    }
  };
  if (!(await tryOpen())) {
    const t = setInterval(async () => {
      if (await tryOpen()) { clearInterval(t); startSound(); updateViewers(); renderDiag(); }
    }, 10000);
  }
  keepAwake();
  watchBattery();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().then((p) => (cam.persisted = p)).catch(() => {});
  await refreshIndex();
  await refreshQuota();

  cam.motion = new MotionDetector($('camPreview'), (s) => onActivity('motion', s));
  cam.motion.setLevel(S.motion);
  cam.motion.start();
  startSound();

  cam.rec = new SegmentRecorder({
    getStream: () => cam.stream,
    mime: pickMime(),
    bitrate: QUALITY[S.quality].rec,
    segMs: Number(store.get('segms')) || 60000,
    onSegment: saveSegment,
    onError: () => renderCamHealth(),
  });
  if (S.record) cam.rec.start();

  connectCamPeer();
  setInterval(camWatchdog, 15000);
  setInterval(() => { renderCamHealth(); broadcast(health()); }, 10000);
  setInterval(() => { refreshQuota(); enforceRetention(); }, 10 * 60 * 1000);
  enforceRetention();
  renderDiag();
  renderCamHealth();
}

function startSound() {
  if (cam.sound || !cam.audioTrack) return;
  cam.sound = new SoundDetector(cam.audioTrack, (s) => onActivity('sound', s));
  cam.sound.setLevel(S.sound);
  cam.sound.start();
}

async function openStream(facing) {
  const old = videoTrack();
  if (old) old.stop(); // muitos celulares não abrem duas câmeras ao mesmo tempo
  const q = QUALITY[S.quality] || QUALITY.normal;
  const video = { facingMode: { ideal: facing }, width: { ideal: q.w }, height: { ideal: q.h }, frameRate: { ideal: q.fps, max: 30 } };
  let vt;
  if (!cam.audioTrack) {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video, audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      vt = s.getVideoTracks()[0];
      cam.audioTrack = s.getAudioTracks()[0] || null;
    } catch (e) {
      if (e.name === 'NotAllowedError' && !old) throw e;
      vt = (await navigator.mediaDevices.getUserMedia({ video })).getVideoTracks()[0];
    }
  } else {
    vt = (await navigator.mediaDevices.getUserMedia({ video })).getVideoTracks()[0];
  }
  vt.contentHint = 'motion';
  cam.stream = new MediaStream([vt, ...(cam.audioTrack ? [cam.audioTrack] : [])]);
  const pv = $('camPreview');
  pv.srcObject = cam.stream;
  pv.play().catch(() => {});
  pv.classList.toggle('mirror', facing === 'user');
  cam.facing = facing;
  cam.torch = false;
  store.set('facing', facing);

  for (const v of cam.viewers.values()) {
    const pc = v.call && v.call.peerConnection;
    if (!pc) continue;
    const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (sender) await sender.replaceTrack(vt).catch(() => {});
    else { try { v.call.close(); } catch {} v.call = null; } // chamada aberta sem imagem: quem assiste religa e recebe o vídeo
  }
  if (cam.motion) cam.motion.mute(4000);
  if (cam.rec) cam.rec.restart();
  setTimeout(sendState, 700); // flash/zoom às vezes só aparecem depois do 1º quadro
}

/* ---------------- recursos da câmera ---------------- */
function caps() {
  const t = videoTrack();
  let c = {}, st = {};
  try { c = (t && t.getCapabilities && t.getCapabilities()) || {}; st = (t && t.getSettings && t.getSettings()) || {}; } catch {}
  const rng = (k) => (c[k] && typeof c[k].max === 'number' && c[k].max > c[k].min)
    ? { min: c[k].min, max: c[k].max, step: c[k].step || (c[k].max - c[k].min) / 50, value: st[k] ?? c[k].min } : null;
  return { torch: !!c.torch, zoom: rng('zoom'), exposureCompensation: rng('exposureCompensation') };
}

async function applyCap(name, value) {
  const t = videoTrack();
  if (!t) return;
  try { await t.applyConstraints({ advanced: [{ [name]: value }] }); } catch {}
  if (name === 'torch') cam.torch = !!value;
  if (cam.motion) cam.motion.mute(name === 'torch' ? 3000 : 1500);
  sendState();
}

let switching = false;
async function switchCamera() {
  if (switching) return;
  switching = true;
  const prev = cam.facing;
  try { await openStream(prev === 'environment' ? 'user' : 'environment'); }
  catch {
    try { await openStream(prev); } catch {}
    broadcast({ t: 'toast', msg: 'Este aparelho não deixou trocar de câmera' });
  }
  switching = false;
  sendState();
}

function setSiren(on) {
  if (on && !cam.siren) {
    try {
      const ctx = getAudioCtx();
      const o = ctx.createOscillator(), g = ctx.createGain(), lfo = ctx.createOscillator(), lg = ctx.createGain();
      o.type = 'sawtooth'; o.frequency.value = 950;
      lfo.frequency.value = 1.6; lg.gain.value = 450; g.gain.value = 0.8;
      lfo.connect(lg).connect(o.frequency);
      o.connect(g).connect(ctx.destination);
      o.start(); lfo.start();
      cam.siren = { o, lfo, timer: setTimeout(() => setSiren(false), 90000) };
      if (cam.sound) cam.sound.mute(95000);
    } catch {}
  } else if (!on && cam.siren) {
    try { cam.siren.o.stop(); cam.siren.lfo.stop(); } catch {}
    clearTimeout(cam.siren.timer);
    cam.siren = null;
    if (cam.sound) cam.sound.mute(2000);
  }
  sendState();
}

/* ---------------- gravação ---------------- */
async function saveSegment({ start, end, blob }) {
  const motion = cam.recent.some((e) => e.ts <= end && e.end >= start);
  await DB.put('blobs', { id: start, blob });
  await DB.put('segments', { id: start, start, end, size: blob.size, mime: blob.type, motion });
  cam.total += blob.size;
  cam.segCount++;
  if (!cam.oldest) cam.oldest = start;
  cam.newest = end;
  cam.recent = cam.recent.filter((e) => e.end > Date.now() - 3 * 3600e3);
  if (cam.segCount % 10 === 0) enforceRetention();
  renderCamHealth();
}

async function refreshIndex() {
  try {
    const segs = await DB.all('segments');
    cam.total = segs.reduce((a, s) => a + s.size, 0);
    cam.segCount = segs.length;
    cam.oldest = segs.length ? segs[0].start : 0;
    cam.newest = segs.length ? segs[segs.length - 1].end : 0;
  } catch {}
}

async function refreshQuota() {
  try {
    const e = await navigator.storage.estimate();
    cam.quota = e.quota || 0;
    cam.usage = e.usage || 0;
  } catch {}
}

function budgetBytes() {
  const free = cam.quota ? Math.max(0, cam.quota - cam.usage) + cam.total : 4e9;
  const auto = free * 0.85;
  return S.maxGB > 0 ? Math.min(S.maxGB * 1e9, auto) : auto;
}

let retaining = false;
async function enforceRetention() {
  if (retaining) return;
  retaining = true;
  try {
    const now = Date.now();
    let segs = await DB.all('segments');
    let total = segs.reduce((a, s) => a + s.size, 0);
    const budget = budgetBytes();
    const drop = async (s) => { await DB.del('segments', s.id); await DB.del('blobs', s.id); total -= s.size; };
    const keep = [];
    for (const s of segs) {
      const age = now - s.end;
      if (s.motion ? age > S.motionDays * 864e5 : age > S.keepHours * 3600e3) await drop(s);
      else keep.push(s);
    }
    segs = keep;
    // passou do espaço: apaga primeiro o mais antigo sem movimento, depois qualquer um
    for (const s of segs.filter((x) => !x.motion)) { if (total <= budget) break; await drop(s); s.gone = true; }
    for (const s of segs) { if (total <= budget) break; if (!s.gone) { await drop(s); s.gone = true; } }

    const evCut = now - Math.max(S.motionDays, 1) * 864e5;
    for (const e of await DB.range('events', 0, evCut)) { await DB.del('events', e.id); await DB.del('thumbs', e.id); }
  } catch {}
  retaining = false;
  await refreshIndex();
  renderCamHealth();
}

/* ---------------- movimento / som ---------------- */
async function snapshotBlob(w = 640, q = 0.7) {
  const v = $('camPreview');
  if (!v.videoWidth) return null;
  const c = document.createElement('canvas');
  c.width = w; c.height = Math.round((w * v.videoHeight) / v.videoWidth);
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  return new Promise((r) => c.toBlob(r, 'image/jpeg', q));
}

async function onActivity(type, score) {
  const now = Date.now();
  const cur = cam.cur[type];
  if (cur && now - cur.end < 30000) {
    cur.end = now;
    cur.peak = Math.max(cur.peak, score);
    if (now - cur.saved > 5000) { cur.saved = now; DB.put('events', pub(cur)).catch(() => {}); }
    return;
  }
  const ev = { id: now, ts: now, end: now, type, peak: score, saved: now };
  cam.cur[type] = ev;
  cam.recent.push(ev);
  const thumb = await snapshotBlob(320, 0.6);
  try {
    await DB.put('events', pub(ev));
    if (thumb) await DB.put('thumbs', { id: ev.id, blob: thumb });
  } catch {}
  broadcast({ t: 'event', ev: pub(ev) });
  if (S.armed) {
    const big = await snapshotBlob(800, 0.75);
    alert(type, type === 'motion' ? 'Movimento detectado' : 'Barulho detectado', 'Às ' + fmtHM(now) + '. Toque para ver ao vivo.', big);
  }
}
const pub = (e) => ({ id: e.id, ts: e.ts, end: e.end, type: e.type, peak: e.peak });

/* ---------------- alertas (ntfy.sh) ---------------- */
async function alert(kind, title, message, blob, force = false) {
  const a = S.alerts;
  if (!a.topic || (!force && !a[kind === 'net' ? 'power' : kind])) return false;
  const now = Date.now();
  if (!force && now - (cam.lastAlert[kind] || 0) < 120000) return false;
  cam.lastAlert[kind] = now;
  const tags = { motion: 'rotating_light', sound: 'loud_sound', power: 'electric_plug', battery: 'battery', test: 'white_check_mark', net: 'globe_with_meridians' }[kind] || 'bell';
  const q = new URLSearchParams({
    title: `${S.name}: ${title}`,
    tags,
    priority: kind === 'power' || kind === 'motion' ? '4' : '3',
    click: location.origin + '/#c=' + cam.code,
  });
  try {
    if (blob) {
      q.set('message', message);
      q.set('filename', 'vigia-' + kind + '.jpg');
      await fetch('https://ntfy.sh/' + a.topic + '?' + q, { method: 'PUT', body: blob });
    } else {
      await fetch('https://ntfy.sh/' + a.topic + '?' + q, { method: 'POST', body: message });
    }
    return true;
  } catch {
    // sem internet: guarda e manda quando voltar (ex.: "saiu da tomada" durante a queda)
    if (!force || kind === 'net') {
      cam.pending = (cam.pending || []).slice(-9);
      cam.pending.push({ kind, title, message, blob, at: Date.now() });
    }
    return false;
  }
}

async function flushPendingAlerts() {
  const list = cam.pending || [];
  cam.pending = [];
  for (const p of list) {
    await alert(p.kind, p.title, p.message + ` (aviso atrasado: aconteceu às ${fmtHM(p.at)})`, p.blob, true);
  }
}

/* ---------------- estado / saúde ---------------- */
function camState() {
  return {
    t: 'state', facing: cam.facing, torch: cam.torch, caps: caps(), siren: !!cam.siren,
    hasMic: !!cam.audioTrack, settings: S, noCam: cam.noCam || '', recSupported: !!(cam.rec && cam.rec.supported),
  };
}
function health() {
  return {
    t: 'health',
    battery: cam.battery,
    rec: { on: !!(cam.rec && cam.rec.running), err: cam.rec ? cam.rec.lastError : '', mime: cam.rec ? cam.rec.mime : null },
    storage: { used: cam.total, count: cam.segCount, oldest: cam.oldest, newest: cam.newest, budget: budgetBytes(), persisted: cam.persisted },
    bytesPerHour: (QUALITY[S.quality].rec + 32000) / 8 * 3600,
    uptime: Date.now() - cam.startedAt,
    net: navigator.connection ? navigator.connection.effectiveType : '',
    soundActive: !!(cam.sound && cam.sound.active),
    log: getNetLog().slice(-20),
    now: Date.now(),
  };
}

function broadcast(msg) {
  for (const v of cam.viewers.values()) if (v.ctl && v.ctl.open) { try { v.ctl.send(msg); } catch {} }
}
const sendState = () => broadcast(camState());

function viewerCount() { let n = 0; for (const v of cam.viewers.values()) if (v.ctl) n++; return n; }
function updateViewers() {
  const n = viewerCount();
  $('camViewers').textContent = n === 0 ? 'Ninguém assistindo' : n === 1 ? '1 pessoa assistindo' : n + ' pessoas assistindo';
  if (cam.peer && cam.peer.open && !cam.noCam) camStatus(n ? 'Ao vivo' : 'No ar, aguardando quem vai assistir', n ? 'live' : 'ok');
}

function renderCamHealth() {
  if (!S) return;
  const parts = [];
  if (!cam.rec || !cam.rec.supported) parts.push('Este navegador não grava');
  else if (!S.record) parts.push('Gravação pausada');
  else if (cam.rec.lastError) parts.push('Erro ao gravar: ' + cam.rec.lastError);
  else parts.push('● Gravando');
  if (cam.oldest) parts.push(fmtDur(Date.now() - cam.oldest) + ' salvas (' + fmtBytes(cam.total) + ')');
  if (cam.battery) parts.push((cam.battery.charging ? '⚡' : '') + cam.battery.level + '%');
  if (cam.offlineSince) parts.push('sem internet há ' + fmtDur(Math.max(60000, Date.now() - cam.offlineSince)));
  if (S.armed) parts.push('Alarme armado');
  $('camHealth').textContent = parts.join(' · ');
  $('camHealth').classList.toggle('bad', !!(cam.rec && cam.rec.lastError) || !!(cam.battery && !cam.battery.charging));
}

function renderDiag() {
  const c = caps();
  const mime = cam.rec ? cam.rec.mime : null;
  const rows = [
    ['Câmera', !!videoTrack(), ''],
    ['Microfone', !!cam.audioTrack, 'sem ele não tem som ambiente nem detector de barulho'],
    ['Gravação', mime !== null, mime ? (mime.includes('mp4') ? 'MP4, toca em iPhone e iPad' : 'WebM: iPhone/iPad podem não tocar, atualize o Chrome') : 'navegador muito antigo'],
    ['Flash', c.torch, 'só a câmera traseira, no Chrome do Android'],
    ['Zoom', !!c.zoom, ''],
    ['Tela sempre ligada', !!navigator.wakeLock, 'ponha o tempo de tela no máximo nas configurações'],
    ['Armazenamento', cam.quota > 0, cam.quota ? 'cabe ~' + fmtDur((budgetBytes() / ((QUALITY[S.quality].rec + 32000) / 8)) * 1000) + ' de vídeo' : ''],
    ['Proteção contra limpeza', cam.persisted, cam.persisted ? '' : 'o navegador pode apagar gravações se o celular encher'],
    ['Bateria', !!navigator.getBattery, 'aviso de falta de energia'],
  ];
  $('camDiag').innerHTML = rows.map(([k, ok, note]) =>
    `<li class="${ok ? 'ok' : 'no'}"><b>${ok ? '✓' : '✕'}</b><span>${k}${note ? `<small>${note}</small>` : ''}</span></li>`).join('');
}

/* ---------------- conexão ---------------- */
function connectCamPeer() {
  clearTimeout(cam.restartTimer);
  if (cam.peer && !cam.peer.destroyed) cam.peer.destroy();
  if (typeof Peer === 'undefined') { camStatus('Sem a biblioteca de conexão. Gravando mesmo assim; tentando de novo…', 'err'); cam.restartTimer = setTimeout(connectCamPeer, 15000); return; }
  camStatus('Conectando ao servidor…', 'warn');
  const peer = new Peer(peerId(cam.code), { debug: 1 });
  cam.peer = peer;

  peer.on('open', () => { updateViewers(); onBackOnline(); });
  peer.on('disconnected', () => {
    if (peer !== cam.peer) return;
    netLog('caiu do servidor de sinalização');
    markOffline();
    // religa com o MESMO crachá: o servidor aceita na hora, sem esperar o código antigo expirar
    setTimeout(() => { if (peer === cam.peer && !peer.destroyed && peer.disconnected) peer.reconnect(); }, 3000);
  });
  peer.on('error', (e) => {
    if (peer !== cam.peer || e.type === 'peer-unavailable') return;
    netLog('erro de conexão: ' + e.type);
    if (e.type === 'unavailable-id') {
      camStatus('Código ainda preso no servidor (até 1 min), tentando de novo…', 'warn');
      cam.restartTimer = setTimeout(connectCamPeer, 5000);
    } else if (peer.destroyed) {
      markOffline();
      cam.restartTimer = setTimeout(connectCamPeer, 5000);
    } else markOffline();
  });

  peer.on('connection', (conn) => {
    conn.on('data', (m) => onCamData(conn, m));
    conn.on('close', () => onConnClose(conn));
    conn.on('error', () => {});
  });

  peer.on('call', (call) => {
    const v = cam.viewers.get(call.peer);
    if (!v || !v.ctl) { call.close(); return; }
    if (v.call && v.call !== call) { try { v.call.close(); } catch {} }
    v.call = call;
    call.answer(cam.stream);
    call.on('stream', (remote) => {
      const a = $('camRemoteAudio');
      a.srcObject = remote;
      a.play().catch(needTap);
    });
    call.on('close', () => { netLog('chamada de vídeo fechou'); if (v.call === call) v.call = null; });
    const pc = call.peerConnection;
    if (pc) pc.addEventListener('iceconnectionstatechange', () => { if (['disconnected', 'failed'].includes(pc.iceConnectionState)) netLog('rede do vídeo: ' + pc.iceConnectionState); });
    call.on('error', () => {});
  });
}

const roleOf = (conn) => (conn.label === 'files' ? 'files' : 'ctl');

function onConnClose(conn) {
  const v = cam.viewers.get(conn.peer);
  if (!v) return;
  const r = roleOf(conn);
  if (v[r] === conn) { v[r] = null; netLog('quem assiste desconectou (' + (r === 'ctl' ? 'controle' : 'gravações') + ')'); }
  if (!v.ctl && !v.files) { try { v.call && v.call.close(); } catch {} cam.viewers.delete(conn.peer); }
  updateViewers();
}

function onCamData(conn, m) {
  if (!m || typeof m !== 'object') return;
  if (m.t === 'auth') return onAuth(conn, m);
  if (!conn._authed) return;
  switch (m.t) {
    case 'switch': switchCamera(); break;
    case 'torch': applyCap('torch', !!m.on); break;
    case 'cap': if (['zoom', 'exposureCompensation'].includes(m.name)) applyCap(m.name, Number(m.value)); break;
    case 'siren': setSiren(!!m.on); break;
    case 'set': applySettings(m.patch || {}); break;
    case 'testAlert':
      alert('test', 'teste de alerta', 'Se você está vendo isto, os alertas funcionam.', null, true)
        .then((ok) => { try { conn.send({ t: 'toast', msg: ok ? 'Alerta de teste enviado' : 'Falhou ao enviar (sem internet?)' }); } catch {} });
      break;
    case 'list': sendList(conn, m); break;
    case 'get': sendSegment(conn, m); break;
    case 'thumb': sendThumb(conn, m); break;
    case 'cancel': cancelled.add(m.rid); break;
    case 'ping': try { conn.send({ t: 'pong' }); } catch {} break;
  }
}

function onAuth(conn, m) {
  const now = Date.now();
  if (now < cam.lockedUntil) { try { conn.send({ t: 'auth', ok: false, locked: true }); } catch {} setTimeout(() => conn.close(), 300); return; }
  if (String(m.pin) !== cam.pin) {
    if (++cam.fails >= 5) { cam.lockedUntil = now + 5 * 60 * 1000; cam.fails = 0; }
    try { conn.send({ t: 'auth', ok: false }); } catch {}
    setTimeout(() => conn.close(), 300);
    return;
  }
  cam.fails = 0;
  conn._authed = true;
  let v = cam.viewers.get(conn.peer);
  if (!v) { v = { ctl: null, files: null, call: null }; cam.viewers.set(conn.peer, v); }
  const r = roleOf(conn);
  if (v[r] && v[r] !== conn) { try { v[r].close(); } catch {} }
  v[r] = conn;
  conn.send({ t: 'auth', ok: true });
  if (r === 'ctl') { conn.send(camState()); conn.send(health()); }
  updateViewers();
}

function applySettings(p) {
  const old = { ...S };
  for (const k of SET_KEYS) if (k in p) S[k] = p[k];
  if (p.alerts) for (const k of ['motion', 'sound', 'power']) if (k in p.alerts) S.alerts[k] = !!p.alerts[k];
  S.name = String(S.name || 'Casa').slice(0, 30);
  if (!QUALITY[S.quality]) S.quality = 'normal';
  saveSettings();
  $('camName').textContent = S.name;
  if (S.quality !== old.quality) { cam.rec.bitrate = QUALITY[S.quality].rec; openStream(cam.facing).catch(() => {}); }
  if (S.armed && !old.armed) cam.cur = {}; // movimento que já estava acontecendo vira evento novo e gera alerta
  if (S.record !== old.record) { S.record ? cam.rec.start() : cam.rec.stop(); }
  if (S.motion !== old.motion && cam.motion) cam.motion.setLevel(S.motion);
  if (S.sound !== old.sound && cam.sound) cam.sound.setLevel(S.sound);
  if (S.keepHours !== old.keepHours || S.motionDays !== old.motionDays || S.maxGB !== old.maxGB) enforceRetention();
  sendState();
  broadcast(health());
  renderCamHealth();
}

/* ---------------- envio de gravações ---------------- */
const cancelled = new Set();

async function sendList(conn, m) {
  try {
    const from = Number(m.from) || 0, to = Number(m.to) || Date.now();
    const out = { t: 'list', rid: m.rid };
    if (m.what !== 'events') out.segments = (await DB.range('segments', from - 120000, to)).map(({ id, start, end, size, mime, motion }) => ({ id, start, end, size, mime, motion }));
    if (m.what !== 'segments') out.events = await DB.range('events', from, to);
    out.recording = cam.rec && cam.rec.running && cam.rec.cur ? Date.now() : 0;
    conn.send(out);
  } catch (e) { try { conn.send({ t: 'err', rid: m.rid, msg: 'Erro lendo gravações' }); } catch {} }
}

async function sendThumb(conn, m) {
  const r = await DB.get('thumbs', Number(m.id)).catch(() => null);
  if (!r) { try { conn.send({ t: 'err', rid: m.rid, msg: 'sem foto' }); } catch {} return; }
  try { conn.send({ t: 'thumb', rid: m.rid, id: m.id, mime: r.blob.type, data: await r.blob.arrayBuffer() }); } catch {}
}

async function sendSegment(conn, m) {
  const seg = await DB.get('segments', Number(m.id)).catch(() => null);
  const rec = seg && (await DB.get('blobs', seg.id).catch(() => null));
  if (!rec) { try { conn.send({ t: 'err', rid: m.rid, msg: 'Esse trecho já foi apagado' }); } catch {} return; }
  const buf = await rec.blob.arrayBuffer();
  const CH = 60 * 1024;
  try {
    conn.send({ t: 'begin', rid: m.rid, id: seg.id, size: buf.byteLength, mime: seg.mime });
    for (let o = 0; o < buf.byteLength; o += CH) {
      if (cancelled.has(m.rid) || !conn.open) break;
      while (conn.dataChannel && conn.dataChannel.bufferedAmount > 1024 * 1024) { await sleep(25); if (!conn.open) return; }
      conn.send({ t: 'chunk', rid: m.rid, data: buf.slice(o, o + CH) });
    }
    if (!cancelled.has(m.rid)) conn.send({ t: 'end', rid: m.rid });
  } catch {}
  cancelled.delete(m.rid);
}

/* ---------------- energia / tela ---------------- */
async function watchBattery() {
  if (!navigator.getBattery) return;
  try {
    const b = await navigator.getBattery();
    let wasCharging = b.charging, lowSent = false;
    const upd = () => {
      cam.battery = { level: Math.round(b.level * 100), charging: b.charging };
      if (wasCharging && !b.charging) alert('power', 'saiu da tomada', 'Falta de energia ou cabo solto. Bateria em ' + cam.battery.level + '%.', null);
      if (!wasCharging && b.charging) alert('power', 'voltou para a tomada', 'Energia restabelecida. Bateria em ' + cam.battery.level + '%.', null);
      if (!b.charging && cam.battery.level <= 15 && !lowSent) { lowSent = true; alert('power', 'bateria acabando', 'Bateria em ' + cam.battery.level + '%. A câmera vai desligar logo.', null); }
      if (b.charging) lowSent = false;
      wasCharging = b.charging;
      broadcast(health());
      renderCamHealth();
    };
    b.addEventListener('levelchange', upd);
    b.addEventListener('chargingchange', upd);
    upd();
  } catch {}
}

async function keepAwake() {
  try {
    if (!navigator.wakeLock || document.visibilityState !== 'visible') return;
    cam.wake = await navigator.wakeLock.request('screen');
    cam.wake.addEventListener('release', () => { cam.wake = null; });
  } catch { cam.wake = null; }
}

/* ---------------- queda de internet ---------------- */
function markOffline() {
  if (!cam.offlineSince) cam.offlineSince = Date.now();
  camStatus('Sem internet desde ' + fmtHM(cam.offlineSince) + '. Gravando normalmente; reconecta sozinho.', 'warn');
  renderCamHealth();
}
function onBackOnline() {
  const since = cam.offlineSince;
  if (since) netLog('internet voltou (ficou ' + Math.round((Date.now() - since) / 1000) + ' s fora)');
  cam.offlineSince = 0;
  renderCamHealth();
  const dur = since ? Date.now() - since : 0;
  setTimeout(flushPendingAlerts, 1500);
  if (dur > (Number(store.get('netAlertMs')) || 60000)) {
    alert('net', 'internet voltou', `Ficou sem internet das ${fmtHM(since)} às ${fmtHM(Date.now())} (${fmtDur(dur)}). A gravação continuou no aparelho.`, null);
  }
}
function reconnectNow() {
  const p = cam.peer;
  if (!p || p.destroyed) connectCamPeer();
  else if (p.disconnected) { try { p.reconnect(); } catch { connectCamPeer(); } }
  else if (p.open && cam.offlineSince) { onBackOnline(); updateViewers(); } // conexão com o servidor nem chegou a cair
}
window.addEventListener('online', () => { if (store.get('mode') === 'cam' && cam.code) setTimeout(reconnectNow, 500); });
window.addEventListener('offline', () => { if (store.get('mode') === 'cam' && cam.code) markOffline(); });

function camWatchdog() {
  const p = cam.peer;
  if (!p || p.destroyed) { connectCamPeer(); return; }
  if (p.disconnected) { try { p.reconnect(); } catch {} }
  const vt = videoTrack();
  if (vt && vt.readyState === 'ended' && !switching) {
    netLog('a câmera parou, reabrindo');
    openStream(cam.facing).then(() => { cam.camFails = 0; updateViewers(); }).catch((e) => {
      cam.camFails = (cam.camFails || 0) + 1;
      camStatus('A câmera parou (' + e.name + '). Tentando reabrir…', 'err');
      // travou de vez: recarrega a página (volta sozinha no modo câmera), no máximo 1x a cada 10 min
      const last = Number(store.get('lastReload')) || 0;
      if (cam.camFails >= 4 && Date.now() - last > 10 * 60 * 1000) {
        store.set('lastReload', String(Date.now()));
        location.reload();
      }
    });
  }
  if (!cam.wake) keepAwake();
}

function needTap() { $('camTap').hidden = false; }
function unlockCamAudio() {
  getAudioCtx();
  const a = $('camRemoteAudio');
  if (a.srcObject) a.play().catch(() => {});
  $('camTap').hidden = true;
}

export function setupCamUI() {
  $('camTap').addEventListener('click', unlockCamAudio);
  $('camReset').addEventListener('click', resetAll);
  document.addEventListener('pointerdown', () => { if (store.get('mode') === 'cam') { unlockCamAudio(); renderCamHealth(); } }, { once: true });

  $('camShare').addEventListener('click', async () => {
    const url = location.origin + '/#c=' + cam.code;
    const text = `Câmera Vigia (${S.name})\nCódigo: ${fmtCode(cam.code)}\nPIN: ${cam.pin}\n${url}`;
    try {
      if (navigator.share) await navigator.share({ title: 'Câmera Vigia', text });
      else { await navigator.clipboard.writeText(text); $('camShare').textContent = 'Copiado!'; setTimeout(() => ($('camShare').textContent = 'Enviar acesso'), 1500); }
    } catch {}
  });

  $('camDim').addEventListener('click', () => { $('dim').hidden = false; });
  let last = 0;
  $('dim').addEventListener('pointerdown', () => { const n = Date.now(); if (n - last < 450) $('dim').hidden = true; last = n; });

  $('camNewPin').addEventListener('click', () => {
    if (!confirm('Gerar novo PIN? Quem estiver assistindo cai e precisa do PIN novo.')) return;
    cam.pin = rand(6, '0123456789');
    store.set('pin', cam.pin);
    $('camPin').textContent = cam.pin;
    for (const v of [...cam.viewers.values()]) { try { v.ctl && v.ctl.close(); v.files && v.files.close(); v.call && v.call.close(); } catch {} }
    cam.viewers.clear();
    updateViewers();
  });

  $('camExit').addEventListener('click', () => {
    if (!confirm('Parar a câmera? As gravações continuam salvas neste aparelho.')) return;
    store.del('mode');
    location.hash = '';
    location.reload();
  });

  $('camWipe').addEventListener('click', async () => {
    if (!confirm('Apagar TODAS as gravações e eventos deste aparelho? Não dá para desfazer.')) return;
    for (const s of ['segments', 'blobs', 'events', 'thumbs']) for (const r of await DB.all(s)) await DB.del(s, r.id);
    await refreshIndex();
    renderCamHealth();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && store.get('mode') === 'cam') keepAwake();
  });
}
