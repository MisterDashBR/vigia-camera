import {
  $, fmtCode, normCode, peerId, store, show, getAudioCtx, setStatus, toast, fmtTime, fmtHM, fmtDay,
  fmtDateTime, startOfDay, fmtStamp, fmtBytes, fmtDur, download, extFor, netLog, getNetLog, resetAll,
} from './common.js';

const log = (m) => { netLog('iPhone: ' + m); renderNetLog(); };

const V = {
  cams: [], cur: null, peer: null, ctl: null, files: null, filesReady: false, call: null,
  mic: null, silent: null, talking: false, state: {}, health: {}, active: false,
  redialTimer: null, authTimer: null, reqs: new Map(), rid: 0, tab: 'live',
  day: startOfDay(Date.now()), segs: [], dayEvents: [], cache: new Map(), events: [], evFilter: 'all',
  night: false,
};
const PB = { seg: null, token: 0, rate: 1, prefetched: null };
window.__V = V; window.__PB = PB;
const liveStatus = (t, l) => setStatus('liveDot', 'liveStatus', t, l);
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/* ================= lista de câmeras ================= */
function loadCams() {
  V.cams = store.json('cams', []);
  const oc = store.get('vcode'), op = store.get('vpin'); // migra versão antiga
  if (oc && op && !V.cams.some((c) => c.code === oc)) { V.cams.push({ code: oc, pin: op, name: 'Câmera' }); saveCams(); }
  store.del('vcode'); store.del('vpin');
}
const saveCams = () => store.setJson('cams', V.cams);

export function startViewer(prefill) {
  store.set('mode', 'view');
  loadCams();
  show('view');
  showList();
  if (prefill) {
    const code = normCode(prefill);
    const known = V.cams.find((c) => c.code === code);
    if (known) { openCam(known); return; }
    $('addCode').value = fmtCode(code);
    $('addPin').focus();
  } else if (V.cams.length === 1 && store.get('lastCam') === V.cams[0].code) {
    // só uma câmera salva: já abre direto (o toque em "Conectar" libera o som depois)
    openCam(V.cams[0]);
  }
}

function showList() {
  $('vList').hidden = false;
  $('vCam').hidden = true;
  const ul = $('camList');
  ul.innerHTML = '';
  for (const c of V.cams) {
    const li = document.createElement('li');
    li.innerHTML = `<button class="camItem"><span class="camIco"></span><span><strong></strong><small>${fmtCode(c.code)}</small></span><i>›</i></button><button class="camDel" aria-label="Remover">✕</button>`;
    li.querySelector('strong').textContent = c.name || 'Câmera';
    li.querySelector('.camItem').addEventListener('click', () => openCam(c));
    li.querySelector('.camDel').addEventListener('click', () => {
      if (!confirm(`Remover "${c.name}" desta lista? (não apaga nada na câmera)`)) return;
      V.cams = V.cams.filter((x) => x !== c);
      saveCams();
      showList();
    });
    ul.appendChild(li);
  }
  $('camListEmpty').hidden = V.cams.length > 0;
  $('addTitle').textContent = V.cams.length ? 'Adicionar outra câmera' : 'Adicionar câmera';
}

function addCam(e) {
  e.preventDefault();
  const code = normCode($('addCode').value);
  const pin = $('addPin').value.replace(/\D/g, '');
  if (code.length !== 8) { $('addErr').textContent = 'O código tem 8 caracteres (ex.: ABCD-2345).'; return; }
  if (pin.length !== 6) { $('addErr').textContent = 'O PIN tem 6 números.'; return; }
  $('addErr').textContent = '';
  let c = V.cams.find((x) => x.code === code);
  if (c) c.pin = pin;
  else { c = { code, pin, name: 'Câmera ' + (V.cams.length + 1) }; V.cams.push(c); }
  saveCams();
  $('addCode').value = ''; $('addPin').value = '';
  openCam(c);
}

/* ================= conexão ================= */
function openCam(c) {
  getAudioCtx(); // aproveita o toque para liberar o áudio (iPhone exige)
  V.cur = c;
  store.set('lastCam', c.code);
  $('vList').hidden = true;
  $('vCam').hidden = false;
  $('camTitle').textContent = c.name || 'Câmera';
  V.active = true;
  V.lostAt = 0;
  V.state = {}; V.health = {};
  V.segs = []; V.dayEvents = []; V.events = [];
  V.day = startOfDay(Date.now());
  clearCache();
  setTab('live');
  renderState(); renderHealth();
  if (!V.silent) {
    try { V.silent = getAudioCtx().createMediaStreamDestination().stream.getAudioTracks()[0]; } catch {}
  }
  startPeer();
}

function startPeer() {
  if (V.peer && !V.peer.destroyed) V.peer.destroy();
  liveStatus('Conectando ao servidor…', 'warn');
  const peer = new Peer({ debug: 1 });
  V.peer = peer;
  peer.on('open', dial);
  peer.on('disconnected', () => {
    if (peer === V.peer && V.active) log('caiu do servidor de sinalização (o vídeo pode continuar)');
    if (peer === V.peer && V.active) setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, 1500);
  });
  peer.on('error', (e) => {
    if (peer !== V.peer || !V.active) return;
    if (e.type === 'peer-unavailable') {
      if (!V.lostAt) V.lostAt = Date.now();
      liveStatus('Câmera sem internet desde ' + fmtHM(V.lostAt) + '. Reconecta sozinho.', 'err');
      scheduleRedial(5000, 'câmera não está no servidor (sem internet ou app fechado)');
      return;
    }
    if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(e.type)) {
      liveStatus('Sem internet, tentando de novo…', 'err');
      V.lastWhy = 'sem internet aqui (' + e.type + ')'; log(V.lastWhy);
      clearTimeout(V.redialTimer);
      V.redialTimer = setTimeout(() => V.active && startPeer(), 5000);
    }
  });
}

function closeLinks() {
  clearTimeout(V.authTimer);
  for (const k of ['call', 'files', 'ctl']) { try { V[k] && V[k].close(); } catch {} V[k] = null; }
  V.filesReady = false;
  failRequests('Conexão caiu');
  if (V.talking) { V.talking = false; if (V.mic) { V.mic.stop(); V.mic = null; } }
}

// rede do iPhone/iPad voltou: tenta na hora em vez de esperar o próximo ciclo
window.addEventListener('online', () => { if (V.active && !(V.call && $('liveVideo').srcObject && V.ctl && V.ctl.open)) scheduleRedial(300); });

function scheduleRedial(ms = 4000, why = '') {
  if (why) { V.lastWhy = why; log(why); }
  if (!V.lostAt) V.lostAt = Date.now();
  clearTimeout(V.redialTimer);
  setControls(false);
  V.redialTimer = setTimeout(() => {
    if (!V.active) return;
    if (!V.peer || V.peer.destroyed) startPeer();
    else if (V.peer.disconnected) V.peer.reconnect();
    else dial();
  }, ms);
}

function dial() {
  if (!V.active) return;
  closeLinks();
  liveStatus(V.lostAt ? 'Sem contato desde ' + fmtHM(V.lostAt) + (V.lastWhy ? ' (' + V.lastWhy + ')' : '') + '. Tentando de novo…' : 'Chamando a câmera…', V.lostAt ? 'err' : 'warn');
  const ctl = V.peer.connect(peerId(V.cur.code), { reliable: true, label: 'ctl' });
  V.ctl = ctl;
  V.authTimer = setTimeout(() => { if (V.ctl === ctl) { liveStatus('A câmera não respondeu. Tentando de novo…', 'err'); scheduleRedial(3000, 'câmera não respondeu em 15 s'); } }, 15000);
  ctl.on('open', () => ctl.send({ t: 'auth', pin: V.cur.pin }));
  ctl.on('data', (m) => onCtl(ctl, m));
  ctl.on('close', () => { if (V.ctl === ctl && V.active) { liveStatus('Conexão caiu. Reconectando…', 'err'); scheduleRedial(4000, 'canal de controle fechou'); } });
  ctl.on('error', () => {});
}

function openFiles() {
  if (!V.active || !V.peer) return;
  const f = V.peer.connect(peerId(V.cur.code), { reliable: true, label: 'files' });
  V.files = f;
  V.filesReady = false;
  f.on('open', () => f.send({ t: 'auth', pin: V.cur.pin }));
  f.on('data', (m) => onFiles(f, m));
  f.on('close', () => {
    if (V.files !== f) return;
    V.files = null; V.filesReady = false;
    failRequests('Conexão das gravações caiu');
    if (V.active && V.ctl && V.ctl.open) setTimeout(openFiles, 2000);
  });
  f.on('error', () => {});
}

function onCtl(conn, m) {
  if (conn !== V.ctl || !m || typeof m !== 'object') return;
  switch (m.t) {
    case 'auth':
      clearTimeout(V.authTimer);
      if (!m.ok) { leaveCam(m.locked ? 'Muitas tentativas erradas. Espere 5 minutos.' : 'PIN errado. Confira na tela do celular-câmera e adicione de novo.'); return; }
      openFiles();
      placeCall();
      break;
    case 'state': {
      V.state = m;
      const nm = m.settings && m.settings.name;
      if (nm && V.cur.name !== nm) { V.cur.name = nm; saveCams(); $('camTitle').textContent = nm; }
      renderState(); renderSettings();
      break;
    }
    case 'health': V.health = m; renderHealth(); break;
    case 'event': onLiveEvent(m.ev); break;
    case 'toast': toast(m.msg); break;
  }
}

function placeCall() {
  liveStatus('Abrindo vídeo…', 'warn');
  const tracks = V.silent ? [V.silent] : [];
  const call = V.peer.call(peerId(V.cur.code), new MediaStream(tracks), {
    constraints: { offerToReceiveAudio: true, offerToReceiveVideo: true },
  });
  V.call = call;
  // conectou mas o vídeo não chegou (câmera sem imagem): avisa e tenta de novo
  const noVideo = setTimeout(() => {
    if (V.call !== call || $('liveVideo').srcObject) return;
    liveStatus(V.state.noCam ? 'Conectado, mas a câmera do celular está sem imagem (' + V.state.noCam + ')' : 'O vídeo não chegou. Tentando de novo…', 'err');
    scheduleRedial(5000, 'vídeo não chegou em 15 s');
  }, 15000);
  call.on('stream', (s) => {
    clearTimeout(noVideo);
    const v = $('liveVideo');
    if (v.srcObject !== s) v.srcObject = s;
    v.muted = false;
    v.play().catch(() => { v.muted = true; v.play().catch(() => {}); $('liveUnmute').hidden = false; renderState(); });
    liveStatus('Ao vivo', 'live');
    if (V.lostAt) log('ao vivo de novo (ficou ' + Math.round((Date.now() - V.lostAt) / 1000) + ' s fora)');
    V.lastWhy = '';
    if (V.lostAt && Date.now() - V.lostAt > 20000) toast('Câmera de volta. Ficou fora ' + fmtDur(Math.max(60000, Date.now() - V.lostAt)) + '; o que aconteceu está em Gravações.', 5000);
    V.lostAt = 0;
    setControls(true);
  });
  call.on('close', () => { if (V.call === call && V.active) { liveStatus('Vídeo caiu. Reconectando…', 'err'); scheduleRedial(4000, 'chamada de vídeo fechou'); } });
  call.on('error', () => {});
  const pc = call.peerConnection;
  if (pc) {
    let t = null;
    pc.addEventListener('iceconnectionstatechange', () => {
      const s = pc.iceConnectionState;
      clearTimeout(t);
      if (s === 'disconnected' || s === 'failed') log('rede do vídeo: ' + s);
      if (s === 'failed') { liveStatus('A rede bloqueou o vídeo. Tentando de novo…', 'err'); scheduleRedial(2000, 'a rede bloqueou o vídeo (ICE failed)'); }
      else if (s === 'disconnected') t = setTimeout(() => { if (V.call === call) { liveStatus('Sinal instável. Reconectando…', 'err'); scheduleRedial(1000, 'sinal instável por 8 s'); } }, 8000);
    });
  }
}

const send = (msg) => { if (V.ctl && V.ctl.open) V.ctl.send(msg); };

function leaveCam(err) {
  V.active = false;
  clearTimeout(V.redialTimer);
  closeLinks();
  if (V.peer && !V.peer.destroyed) V.peer.destroy();
  V.peer = null;
  $('liveVideo').srcObject = null;
  const pb = $('pbVideo'); pb.pause(); pb.removeAttribute('src'); pb.load();
  clearCache();
  setControls(false);
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  showList();
  if (err) { $('addErr').textContent = err; if (V.cur) { $('addCode').value = fmtCode(V.cur.code); } }
}

/* ================= pedidos de arquivos ================= */
async function waitFiles(ms = 15000) {
  const t0 = Date.now();
  while (!V.filesReady) {
    if (!V.active || Date.now() - t0 > ms) throw new Error('Sem conexão com a câmera');
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function request(msg, onProgress) {
  await waitFiles();
  return new Promise((resolve, reject) => {
    const rid = ++V.rid;
    const r = { resolve, reject, onProgress, chunks: [], size: 0, got: 0, mime: '', last: Date.now() };
    V.reqs.set(rid, r);
    try { V.files.send({ ...msg, rid }); } catch (e) { V.reqs.delete(rid); reject(e); return; }
    const watch = setInterval(() => {
      if (!V.reqs.has(rid)) { clearInterval(watch); return; }
      if (Date.now() - r.last > 20000) { clearInterval(watch); V.reqs.delete(rid); reject(new Error('A câmera parou de responder')); }
    }, 2000);
  });
}

function failRequests(msg) {
  for (const r of V.reqs.values()) r.reject(new Error(msg));
  V.reqs.clear();
}

function onFiles(conn, m) {
  if (conn !== V.files || !m || typeof m !== 'object') return;
  if (m.t === 'auth') {
    if (m.ok) { V.filesReady = true; if (V.tab === 'rec') loadDay(V.day); if (V.tab === 'events') loadEvents(); }
    return;
  }
  const r = V.reqs.get(m.rid);
  if (!r) return;
  r.last = Date.now();
  switch (m.t) {
    case 'list': V.reqs.delete(m.rid); r.resolve(m); break;
    case 'thumb': V.reqs.delete(m.rid); r.resolve(new Blob([m.data], { type: m.mime || 'image/jpeg' })); break;
    case 'begin': r.size = m.size; r.mime = m.mime; break;
    case 'chunk':
      r.chunks.push(m.data);
      r.got += m.data.byteLength;
      if (r.onProgress) r.onProgress(r.got, r.size);
      break;
    case 'end': V.reqs.delete(m.rid); r.resolve(new Blob(r.chunks, { type: r.mime || 'video/webm' })); break;
    case 'err': V.reqs.delete(m.rid); r.reject(new Error(m.msg || 'Erro')); break;
  }
}

/* ================= ao vivo ================= */
function setControls(on) {
  for (const id of ['cSwitch', 'cTorch', 'cTalk', 'cSiren', 'cSnap', 'cPip']) $(id).disabled = !on;
  if (on) renderState();
}

const label = (id, txt) => { $(id).querySelector('span').textContent = txt; };

function renderState() {
  const s = V.state, st = s.settings || {}, c = s.caps || {};
  const live = !!(V.call && $('liveVideo').srcObject);
  label('cSwitch', s.facing === 'user' ? 'Traseira' : 'Frontal');
  $('cTorch').classList.toggle('on', !!s.torch);
  $('cTorch').disabled = !live || !c.torch;
  label('cTorch', !c.torch && s.facing === 'user' ? 'Flash (traseira)' : s.torch ? 'Flash ligado' : 'Flash');
  $('cSiren').classList.toggle('on', !!s.siren);
  label('cSiren', s.siren ? 'Parar sirene' : 'Sirene');
  $('cTalk').classList.toggle('on', V.talking);
  $('cTalk').disabled = !live;
  label('cTalk', V.talking ? 'Falando…' : 'Falar');
  const muted = $('liveVideo').muted;
  $('cMute').classList.toggle('on', !muted);
  label('cMute', s.hasMic === false ? 'Sem mic' : muted ? 'Som desligado' : 'Som ligado');
  $('cNight').classList.toggle('on', V.night);
  $('cArm').classList.toggle('on', !!st.armed);
  label('cArm', st.armed ? 'Armado' : 'Desarmado');
  $('armBadge').hidden = !st.armed;
  // controles que dependem do aparelho
  for (const [key, id] of [['zoom', 'zoomRow'], ['exposureCompensation', 'expoRow']]) {
    const r = c[key];
    $(id).hidden = !r;
    if (r) {
      const inp = $(id).querySelector('input');
      inp.min = r.min; inp.max = r.max; inp.step = r.step;
      if (document.activeElement !== inp) inp.value = r.value;
    }
  }
}

function renderHealth() {
  const h = V.health, b = h.battery;
  $('liveBattery').textContent = b ? (b.charging ? '⚡' : '') + b.level + '%' : '';
  $('liveBattery').classList.toggle('low', !!(b && !b.charging));
  if (!$('setHealth')) return;
  const st = h.storage || {};
  const rows = [];
  rows.push(['Gravação', !h.rec ? '—' : h.rec.err ? 'Erro: ' + h.rec.err : h.rec.on ? 'Gravando (' + (String(h.rec.mime).includes('mp4') ? 'MP4' : 'WebM') + ')' : 'Pausada']);
  rows.push(['Histórico salvo', st.oldest ? fmtDur((h.now || Date.now()) - st.oldest) + ' · ' + fmtBytes(st.used) : 'nada ainda']);
  if (h.bytesPerHour && st.budget) rows.push(['Cabe no aparelho', '~' + fmtDur((st.budget / h.bytesPerHour) * 3600e3) + ' (' + fmtBytes(st.budget) + ')']);
  rows.push(['Bateria', b ? b.level + '% ' + (b.charging ? '(na tomada)' : '(FORA da tomada)') : 'sem informação']);
  rows.push(['Internet', h.net ? h.net.toUpperCase() : '—']);
  rows.push(['Ligada há', h.uptime ? fmtDur(h.uptime) : '—']);
  rows.push(['Detector de barulho', h.soundActive ? 'ativo' : 'aguardando um toque na tela da câmera']);
  if (st.persisted === false) rows.push(['Atenção', 'o navegador da câmera pode apagar gravações se o celular ficar sem espaço']);
  $('setHealth').innerHTML = rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('');
  renderNetLog();
}

// junta o histórico da câmera (vem no 'health') com o deste aparelho, mais recente primeiro
function renderNetLog() {
  const el = $('setNetLog');
  if (!el) return;
  const cam = ((V.health && V.health.log) || []).map(([t, m]) => [t, 'Câmera: ' + m]);
  const all = [...cam, ...getNetLog()].sort((a, b) => b[0] - a[0]).slice(0, 40);
  const esc = (x) => String(x).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  el.innerHTML = all.length ? all.map(([t, m]) => `<li><time>${fmtDateTime(t)}</time> ${esc(m)}</li>`).join('') : '<li>Nenhuma queda registrada.</li>';
}

async function setTalking(on) {
  const sender = V.call && V.call.peerConnection && V.call.peerConnection.getSenders().find((s) => s.track && s.track.kind === 'audio');
  if (on) {
    try {
      // o microfone só liga enquanto fala: no iPhone, mic ligado abaixa o volume do som
      V.mic = (await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })).getAudioTracks()[0];
    } catch { toast('Libere o microfone para falar'); return; }
    if (sender) await sender.replaceTrack(V.mic).catch(() => {});
    V.talking = true;
  } else {
    if (sender && V.silent) await sender.replaceTrack(V.silent).catch(() => {});
    if (V.mic) { V.mic.stop(); V.mic = null; }
    V.talking = false;
    const v = $('liveVideo'); if (v.paused) v.play().catch(() => {});
  }
  renderState();
}

function dataURLtoBlob(url) {
  const [h, b64] = url.split(',');
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: h.split(':')[1].split(';')[0] });
}

// iPhone/iPad: abre "Salvar imagem/vídeo" (vai para Fotos). Precisa rodar no mesmo toque.
function saveFile(blob, name) {
  try {
    const f = new File([blob], name, { type: blob.type });
    if (navigator.canShare && navigator.canShare({ files: [f] })) {
      navigator.share({ files: [f] }).catch((e) => { if (e.name !== 'AbortError') download(blob, name); });
      return;
    }
  } catch {}
  download(blob, name);
}

function snapshotOf(video) {
  if (!video.videoWidth) return;
  const c = document.createElement('canvas');
  c.width = video.videoWidth; c.height = video.videoHeight;
  c.getContext('2d').drawImage(video, 0, 0);
  saveFile(dataURLtoBlob(c.toDataURL('image/jpeg', 0.92)), `vigia-${fmtStamp(Date.now())}.jpg`);
}

function fullscreen(stage, video) {
  if (document.fullscreenElement || document.webkitFullscreenElement) {
    (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    return;
  }
  const req = stage.requestFullscreen || stage.webkitRequestFullscreen;
  if (req) Promise.resolve(req.call(stage)).catch(() => video.webkitEnterFullscreen && video.webkitEnterFullscreen());
  else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen(); // iPhone
}

async function pip(video) {
  try {
    if (document.pictureInPictureElement) { await document.exitPictureInPicture(); return; }
    if (video.requestPictureInPicture) await video.requestPictureInPicture();
    else if (video.webkitSetPresentationMode) video.webkitSetPresentationMode(video.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
  } catch { toast('Janela flutuante indisponível aqui'); }
}

function onLiveEvent(ev) {
  toast((ev.type === 'motion' ? 'Movimento' : 'Barulho') + ' detectado às ' + fmtHM(ev.ts));
  V.events.unshift(ev);
  if (V.tab === 'events') renderEvents();
  if (startOfDay(ev.ts) === V.day) { V.dayEvents.push(ev); renderTimeline(); }
}

/* ================= gravações ================= */
function clearCache() {
  for (const p of V.cache.values()) Promise.resolve(p).then((e) => e && URL.revokeObjectURL(e.url)).catch(() => {});
  V.cache.clear();
  PB.seg = null;
}

function loadSeg(seg, onProgress) {
  if (V.cache.has(seg.id)) return V.cache.get(seg.id);
  const p = request({ t: 'get', id: seg.id }, onProgress).then((blob) => ({ blob, url: URL.createObjectURL(blob) }));
  V.cache.set(seg.id, p);
  p.catch(() => V.cache.delete(seg.id));
  if (V.cache.size > 8) {
    const k = V.cache.keys().next().value;
    if (!PB.seg || k !== PB.seg.id) { Promise.resolve(V.cache.get(k)).then((e) => URL.revokeObjectURL(e.url)).catch(() => {}); V.cache.delete(k); }
  }
  return p;
}

// janela visível da linha do tempo (zoom): 24 h, 6 h ou 1 h, sempre dentro do dia
V.tlSpan = 864e5;
V.tlStart = V.day;
function fitWindow(center) {
  const c = center ?? (PB.seg ? PB.seg.start + ($('pbVideo').currentTime || 0) * 1000
    : V.day === startOfDay(Date.now()) ? Date.now() : V.day + 432e5);
  V.tlStart = Math.max(V.day, Math.min(V.day + 864e5 - V.tlSpan, c - V.tlSpan / 2));
}
function setZoom(span) {
  V.tlSpan = span;
  fitWindow();
  document.querySelectorAll('[data-zoom]').forEach((b) => b.classList.toggle('on', Number(b.dataset.zoom) === span));
  renderTimeline();
}

async function loadDay(day, center) {
  V.day = day;
  fitWindow(center ?? (day === startOfDay(Date.now()) ? Date.now() : day + 432e5));
  $('dayLabel').textContent = fmtDay(day);
  $('dayNext').disabled = day >= startOfDay(Date.now());
  $('tlSummary').textContent = 'Carregando…';
  try {
    const r = await request({ t: 'list', from: day, to: day + 864e5 - 1, what: 'both' });
    if (V.day !== day) return;
    V.segs = (r.segments || []).filter((s) => s.end > day && s.start < day + 864e5).sort((a, b) => a.start - b.start);
    V.dayEvents = r.events || [];
    renderTimeline();
  } catch (e) {
    $('tlSummary').textContent = e.message;
  }
}

function renderTimeline() {
  const day = V.day, span = 864e5, tl = $('tlTrack');
  const w0 = V.tlStart, ws = V.tlSpan;
  const pct = (t) => Math.max(0, Math.min(100, ((t - w0) / ws) * 100));
  $('tlHours').innerHTML = [0, 1, 2, 3, 4].map((i) => `<span>${ws === 864e5 ? i * 6 + 'h' : fmtHM(w0 + (ws * i) / 4)}</span>`).join('');
  tl.style.setProperty('--grid', ws === 864e5 ? 24 : ws === 216e5 ? 24 : 12);
  const runs = [];
  for (const s of V.segs) {
    const last = runs[runs.length - 1];
    if (last && s.start - last.end < 8000) last.end = Math.max(last.end, s.end);
    else runs.push({ start: s.start, end: s.end });
  }
  let html = runs.map((r) => `<i class="run" style="left:${pct(r.start)}%;width:${Math.max(0.3, pct(r.end) - pct(r.start))}%"></i>`).join('');
  html += V.dayEvents.map((e) => `<b class="tick ${e.type}" style="left:${pct(e.ts)}%"></b>`).join('');
  if (Date.now() < w0 + ws) html += `<s class="future" style="left:${pct(Date.now())}%"></s>`;
  html += '<span id="tlCursor" hidden></span>';
  tl.innerHTML = html;
  const recorded = V.segs.reduce((a, s) => a + (Math.min(s.end, day + span) - Math.max(s.start, day)), 0);
  const nm = V.dayEvents.filter((e) => e.type === 'motion').length, ns = V.dayEvents.length - nm;
  $('tlSummary').textContent = V.segs.length
    ? `${fmtDur(recorded)} gravados · ${nm} movimento${nm === 1 ? '' : 's'}${ns ? ` · ${ns} barulho${ns === 1 ? '' : 's'}` : ''}`
    : 'Nada gravado neste dia';
  if (PB.seg) moveCursor(PB.seg.start + ($('pbVideo').currentTime || 0) * 1000);
}

function moveCursor(ts) {
  const c = $('tlCursor');
  if (!c) return;
  if (V.tlSpan < 864e5 && (ts < V.tlStart || ts > V.tlStart + V.tlSpan) && startOfDay(ts) === V.day) { fitWindow(ts); renderTimeline(); return; }
  const p = ((ts - V.tlStart) / V.tlSpan) * 100;
  c.hidden = p < 0 || p > 100;
  c.style.left = p + '%';
}

async function playAt(ts) {
  if (startOfDay(ts) !== V.day) await loadDay(startOfDay(ts), ts);
  let seg = V.segs.find((s) => s.start <= ts && ts < s.end);
  let off = seg ? (ts - seg.start) / 1000 : 0;
  if (!seg) {
    seg = V.segs.find((s) => s.start > ts);
    if (seg) toast('Sem gravação às ' + fmtHM(ts) + '. Mostrando a partir das ' + fmtHM(seg.start));
    else {
      seg = [...V.segs].reverse().find((s) => s.end <= ts);
      if (!seg) { toast('Nada gravado nesse horário'); return; }
      toast('Sem gravação às ' + fmtHM(ts) + '. Mostrando o último trecho antes');
      off = 0;
    }
  }
  playSeg(seg, off);
}

function once(el, ev, ms = 8000) {
  return new Promise((res) => {
    const f = () => { clearTimeout(t); el.removeEventListener(ev, f); res(); };
    const t = setTimeout(f, ms);
    el.addEventListener(ev, f);
  });
}

// arquivos WebM do gravador não trazem duração; força o navegador a calcular antes de pular
async function seekTo(v, t) {
  if (!Number.isFinite(v.duration)) {
    v.currentTime = 1e7;
    await once(v, 'durationchange', 2000);
    v.currentTime = 0;
  }
  if (t > 0.5) v.currentTime = Math.min(t, Number.isFinite(v.duration) ? v.duration - 0.3 : t);
}

async function playSeg(seg, offset = 0) {
  PB.seg = seg;
  PB.prefetched = null;
  const tok = ++PB.token;
  const v = $('pbVideo');
  $('pbEmpty').hidden = true;
  $('pbWrap').hidden = false;
  $('pbMsg').hidden = true;
  $('pbLoad').hidden = false;
  $('pbBar').style.width = '0%';
  $('pbTime').textContent = fmtDateTime(seg.start + offset * 1000);
  moveCursor(seg.start + offset * 1000);
  let e;
  try {
    e = await loadSeg(seg, (got, size) => { if (PB.token === tok && size) $('pbBar').style.width = Math.round((got / size) * 100) + '%'; });
  } catch (err) {
    if (PB.token === tok) { $('pbLoad').hidden = true; pbMsg(err.message); }
    return;
  }
  if (PB.token !== tok) return;
  $('pbLoad').hidden = true;
  if (!v.canPlayType(seg.mime)) pbMsg('Este aparelho pode não tocar este formato (' + seg.mime + '). Use "Salvar".');
  v.src = e.url;
  v.playbackRate = PB.rate;
  await once(v, 'loadedmetadata');
  if (PB.token !== tok) return;
  await seekTo(v, offset);
  v.playbackRate = PB.rate;
  v.play().catch(() => {});
}

function pbMsg(t) { $('pbMsg').textContent = t; $('pbMsg').hidden = false; }

function neighbor(seg, dir) {
  const i = V.segs.findIndex((s) => s.id === seg.id);
  return i < 0 ? null : V.segs[i + dir] || null;
}

async function nextSeg(seg) {
  let n = neighbor(seg, 1);
  if (!n && V.day < startOfDay(Date.now())) {
    await loadDay(V.day + 864e5);
    n = V.segs[0];
  }
  return n;
}

function onPbTime() {
  const v = $('pbVideo'), seg = PB.seg;
  if (!seg) return;
  const ts = seg.start + v.currentTime * 1000;
  $('pbTime').textContent = fmtDateTime(ts);
  moveCursor(ts);
  if (!PB.prefetched && v.currentTime * 1000 > (seg.end - seg.start) * 0.4) {
    PB.prefetched = seg.id;
    const n = neighbor(seg, 1);
    if (n) loadSeg(n).catch(() => {});
  }
}

async function onPbEnded() {
  const seg = PB.seg;
  if (!seg) return;
  const n = await nextSeg(seg);
  if (!n) { pbMsg('Fim das gravações. O que está acontecendo agora está em "Ao vivo".'); return; }
  if (n.start - seg.end > 15000) toast('Pulando ' + fmtDur(n.start - seg.end) + ' sem gravação');
  playSeg(n, 0);
}

function setupTimeline() {
  const tl = $('tlTrack'), tip = $('tlTip');
  const tsAt = (x) => {
    const r = tl.getBoundingClientRect();
    return V.tlStart + Math.max(0, Math.min(1, (x - r.left) / r.width)) * V.tlSpan;
  };
  let dragging = false;
  const showTip = (x) => {
    const ts = Math.min(tsAt(x), Date.now());
    const r = tl.getBoundingClientRect();
    tip.hidden = false;
    tip.textContent = fmtHM(ts);
    tip.style.left = Math.max(24, Math.min(r.width - 24, x - r.left)) + 'px';
  };
  tl.addEventListener('pointerdown', (e) => { dragging = true; tl.setPointerCapture(e.pointerId); showTip(e.clientX); });
  tl.addEventListener('pointermove', (e) => { if (dragging) showTip(e.clientX); });
  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    tip.hidden = true;
    playAt(Math.min(tsAt(e.clientX), Date.now() - 60000));
  };
  tl.addEventListener('pointerup', end);
  tl.addEventListener('pointercancel', () => { dragging = false; tip.hidden = true; });
}

/* ================= eventos ================= */
async function loadEvents() {
  $('evList').innerHTML = '<li class="muted">Carregando…</li>';
  try {
    const r = await request({ t: 'list', from: Date.now() - 30 * 864e5, to: Date.now(), what: 'events' });
    V.events = (r.events || []).sort((a, b) => b.ts - a.ts);
    renderEvents();
  } catch (e) { $('evList').innerHTML = `<li class="muted">${e.message}</li>`; }
}

const thumbQueue = [];
let thumbBusy = false;
async function pumpThumbs() {
  if (thumbBusy) return;
  thumbBusy = true;
  while (thumbQueue.length) {
    const { id, img } = thumbQueue.shift();
    if (!img.isConnected) continue;
    try { const b = await request({ t: 'thumb', id }); img.src = URL.createObjectURL(b); img.classList.add('loaded'); } catch {}
  }
  thumbBusy = false;
}
const thumbObs = 'IntersectionObserver' in window ? new IntersectionObserver((ents) => {
  for (const en of ents) if (en.isIntersecting) { thumbObs.unobserve(en.target); thumbQueue.push({ id: Number(en.target.dataset.id), img: en.target }); pumpThumbs(); }
}, { rootMargin: '200px' }) : null;

function renderEvents() {
  const list = V.events.filter((e) => V.evFilter === 'all' || e.type === V.evFilter);
  const ul = $('evList');
  if (!list.length) { ul.innerHTML = '<li class="muted">Nenhum evento. Movimentos e barulhos aparecem aqui com foto.</li>'; return; }
  let html = '', lastDay = '';
  for (const e of list.slice(0, 300)) {
    const d = fmtDay(e.ts);
    if (d !== lastDay) { html += `<li class="evDay">${d}</li>`; lastDay = d; }
    const dur = e.end - e.ts > 5000 ? ' · ' + fmtDur(Math.max(60000, e.end - e.ts)) : '';
    html += `<li><button class="evItem" data-ts="${e.ts}"><img data-id="${e.id}" alt=""><span><strong>${e.type === 'motion' ? 'Movimento' : 'Barulho'}</strong><small>${fmtTime(e.ts)}${dur}</small></span><i class="evType ${e.type}"></i></button></li>`;
  }
  ul.innerHTML = html;
  ul.querySelectorAll('img[data-id]').forEach((img) => { if (thumbObs) thumbObs.observe(img); else { thumbQueue.push({ id: Number(img.dataset.id), img }); } });
  if (!thumbObs) pumpThumbs();
}

/* ================= ajustes ================= */
function renderSettings() {
  const st = (V.state && V.state.settings) || null;
  if (!st) return;
  const set = (id, v) => { const el = $(id); if (document.activeElement === el) return; if (el.type === 'checkbox') el.checked = !!v; else el.value = String(v); };
  set('sName', st.name);
  set('sArmed', st.armed);
  set('sQuality', st.quality);
  set('sRecord', st.record);
  set('sKeep', st.keepHours);
  set('sMotionDays', st.motionDays);
  set('sMaxGB', st.maxGB);
  set('sMotion', st.motion);
  set('sSound', st.sound);
  set('sAMotion', st.alerts.motion);
  set('sASound', st.alerts.sound);
  set('sAPower', st.alerts.power);
  $('sTopic').textContent = st.alerts.topic;
  $('sTopicLink').href = 'https://ntfy.sh/' + st.alerts.topic;
  $('recUnsupported').hidden = V.state.recSupported !== false;
}

function setupSettings() {
  const patch = (p) => send({ t: 'set', patch: p });
  $('sName').addEventListener('change', (e) => patch({ name: e.target.value.trim() || 'Casa' }));
  $('sArmed').addEventListener('change', (e) => patch({ armed: e.target.checked }));
  $('sQuality').addEventListener('change', (e) => patch({ quality: e.target.value }));
  $('sRecord').addEventListener('change', (e) => patch({ record: e.target.checked }));
  $('sKeep').addEventListener('change', (e) => patch({ keepHours: Number(e.target.value) }));
  $('sMotionDays').addEventListener('change', (e) => patch({ motionDays: Number(e.target.value) }));
  $('sMaxGB').addEventListener('change', (e) => patch({ maxGB: Number(e.target.value) }));
  $('sMotion').addEventListener('change', (e) => patch({ motion: e.target.value }));
  $('sSound').addEventListener('change', (e) => patch({ sound: e.target.value }));
  $('sAMotion').addEventListener('change', (e) => patch({ alerts: { motion: e.target.checked } }));
  $('sASound').addEventListener('change', (e) => patch({ alerts: { sound: e.target.checked } }));
  $('sAPower').addEventListener('change', (e) => patch({ alerts: { power: e.target.checked } }));
  $('sTest').addEventListener('click', () => send({ t: 'testAlert' }));
  $('sCopyTopic').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('sTopic').textContent); toast('Tópico copiado'); } catch { toast($('sTopic').textContent); }
  });
  $('sRemove').addEventListener('click', () => {
    if (!confirm('Remover esta câmera da lista deste aparelho?')) return;
    V.cams = V.cams.filter((c) => c !== V.cur);
    saveCams();
    leaveCam('');
  });
}

/* ================= abas ================= */
function setTab(t) {
  V.tab = t;
  for (const b of document.querySelectorAll('.tabbar button')) b.classList.toggle('on', b.dataset.tab === t);
  for (const p of document.querySelectorAll('.panel')) p.hidden = p.dataset.panel !== t;
  if (t !== 'rec') $('pbVideo').pause();
  if (t === 'rec' && V.filesReady) loadDay(V.day);
  if (t === 'events' && V.filesReady) loadEvents();
  if (t === 'settings') { renderSettings(); renderHealth(); }
}

/* ================= ligações dos botões ================= */
export function setupViewUI() {
  $('addForm').addEventListener('submit', addCam);
  $('sReset').addEventListener('click', resetAll);
  renderNetLog();
  $('viewBack').addEventListener('click', () => { store.del('mode'); location.hash = ''; show('home'); });
  $('addCode').addEventListener('input', (e) => {
    const c = normCode(e.target.value).slice(0, 8);
    e.target.value = c.length > 4 ? fmtCode(c) : c;
  });
  $('camBack').addEventListener('click', () => leaveCam(''));
  for (const b of document.querySelectorAll('.tabbar button')) b.addEventListener('click', () => setTab(b.dataset.tab));

  $('cSwitch').addEventListener('click', () => { send({ t: 'switch' }); toast('Trocando câmera…'); });
  $('cTorch').addEventListener('click', () => send({ t: 'torch', on: !V.state.torch }));
  $('cSiren').addEventListener('click', () => {
    if (!V.state.siren && !confirm('Tocar a sirene no celular-câmera?')) return;
    send({ t: 'siren', on: !V.state.siren });
  });
  $('cTalk').addEventListener('click', () => setTalking(!V.talking));
  const unmute = () => { const v = $('liveVideo'); v.muted = !v.muted; v.play().catch(() => {}); $('liveUnmute').hidden = true; renderState(); };
  $('cMute').addEventListener('click', unmute);
  $('liveUnmute').addEventListener('click', () => { $('liveVideo').muted = true; unmute(); });
  $('cSnap').addEventListener('click', () => snapshotOf($('liveVideo')));
  $('cNight').addEventListener('click', () => { V.night = !V.night; document.body.classList.toggle('night', V.night); renderState(); });
  $('cFull').addEventListener('click', () => fullscreen($('stage'), $('liveVideo')));
  $('cPip').addEventListener('click', () => pip($('liveVideo')));
  $('cArm').addEventListener('click', () => {
    const on = !(V.state.settings && V.state.settings.armed);
    send({ t: 'set', patch: { armed: on } });
    toast(on ? 'Alarme armado: movimento manda alerta' : 'Alarme desarmado');
  });
  for (const [id, name] of [['zoomIn', 'zoom'], ['expoIn', 'exposureCompensation']]) {
    let t;
    $(id).addEventListener('input', (e) => { clearTimeout(t); t = setTimeout(() => send({ t: 'cap', name, value: Number(e.target.value) }), 120); });
  }

  // gravações
  setupTimeline();
  for (const b of document.querySelectorAll('[data-zoom]')) b.addEventListener('click', () => setZoom(Number(b.dataset.zoom)));
  $('dayPrev').addEventListener('click', () => loadDay(V.day - 864e5));
  $('dayNext').addEventListener('click', () => loadDay(Math.min(V.day + 864e5, startOfDay(Date.now()))));
  for (const b of document.querySelectorAll('[data-ago]')) b.addEventListener('click', () => playAt(Date.now() - Number(b.dataset.ago) * 60000));
  $('goAt').addEventListener('change', (e) => { const ts = new Date(e.target.value).getTime(); if (ts) playAt(ts); });
  const pb = $('pbVideo');
  pb.addEventListener('timeupdate', onPbTime);
  pb.addEventListener('ended', onPbEnded);
  $('pbPrev').addEventListener('click', () => { const p = PB.seg && neighbor(PB.seg, -1); if (p) playSeg(p, 0); else toast('Não há trecho anterior neste dia'); });
  $('pbNext').addEventListener('click', async () => { const n = PB.seg && (await nextSeg(PB.seg)); if (n) playSeg(n, 0); else toast('Este é o trecho mais recente'); });
  $('pbBack').addEventListener('click', () => { pb.currentTime = Math.max(0, pb.currentTime - 10); });
  $('pbFwd').addEventListener('click', () => { pb.currentTime = pb.currentTime + 10; });
  $('pbRate').addEventListener('click', () => {
    const rates = [1, 2, 4, 8];
    PB.rate = rates[(rates.indexOf(PB.rate) + 1) % rates.length];
    pb.playbackRate = PB.rate;
    $('pbRate').textContent = PB.rate + 'x';
  });
  $('pbSave').addEventListener('click', () => {
    if (!PB.seg) return;
    const p = V.cache.get(PB.seg.id);
    // já baixado: salva no mesmo toque (o iPhone exige)
    Promise.resolve(p).then((e) => { if (e) saveFile(e.blob, `vigia-${fmtStamp(PB.seg.start)}.${extFor(e.blob.type)}`); });
  });
  $('pbSnap').addEventListener('click', () => snapshotOf(pb));
  $('pbFull').addEventListener('click', () => fullscreen($('pbStage'), pb));

  // eventos
  $('evList').addEventListener('click', (e) => {
    const b = e.target.closest('.evItem');
    if (!b) return;
    setTab('rec');
    playAt(Number(b.dataset.ts) - 10000);
  });
  for (const b of document.querySelectorAll('[data-evf]')) b.addEventListener('click', () => {
    V.evFilter = b.dataset.evf;
    document.querySelectorAll('[data-evf]').forEach((x) => x.classList.toggle('on', x === b));
    renderEvents();
  });

  setupSettings();

  // iPhone/iPad suspendem a conexão em segundo plano: ao voltar, confere e religa
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !V.active) return;
    const pc = V.call && V.call.peerConnection;
    const bad = !V.ctl || !V.ctl.open || !pc || ['failed', 'disconnected', 'closed'].includes(pc.iceConnectionState);
    if (bad) { liveStatus('Reconectando…', 'warn'); scheduleRedial(300); }
    else { const v = $('liveVideo'); if (v.paused) v.play().catch(() => {}); }
  });
  if (isIOS) document.body.classList.add('ios');
}
