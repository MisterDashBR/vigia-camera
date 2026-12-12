import { $, store, show, getAudioCtx, resetAll, APP_VERSION, REPO } from './common.js';
import { startCamera, setupCamUI } from './camera.js';
import { startViewer, setupViewUI } from './viewer.js';

function boot() {
  setupCamUI();
  setupViewUI();
  $('pickCam').addEventListener('click', () => { getAudioCtx(); startCamera(); });
  $('pickView').addEventListener('click', () => startViewer());
  $('homeReset').addEventListener('click', resetAll);
  document.querySelectorAll('.appVer').forEach((el) => { el.textContent = 'Versão ' + APP_VERSION + ' · código aberto'; el.href = REPO; });

  if (typeof Peer === 'undefined' && store.get('mode') !== 'cam') {
    // a câmera continua gravando mesmo assim; só quem assiste precisa da conexão
    $('homeLead').textContent = 'Não carregou a biblioteca de conexão. Confira a internet e recarregue.';
    show('home');
    return;
  }
  if (!navigator.mediaDevices || !window.RTCPeerConnection) {
    $('homeLead').textContent = 'Este navegador não tem câmera ao vivo. Use Chrome (Android) ou Safari (iPhone/iPad) atualizados.';
  }

  const hashCode = new URLSearchParams(location.hash.slice(1)).get('c');
  if (hashCode) { history.replaceState(null, '', location.pathname); startViewer(hashCode); }
  else if (store.get('mode') === 'cam') startCamera(); // celular-câmera reiniciou: volta sozinho
  else if (store.get('mode') === 'view') startViewer();
  else show('home');

  if ('serviceWorker' in navigator) setupUpdates();
}

// versão nova só entra se a pessoa aceitar; até lá roda a cópia guardada no aparelho
function setupUpdates() {
  let accepted = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (accepted) location.reload(); });
  const offer = (w) => {
    if (!w || !navigator.serviceWorker.controller || document.getElementById('updBar')) return;
    const bar = document.createElement('div');
    bar.id = 'updBar';
    bar.innerHTML = '<p><b>Versão nova do Vigia disponível.</b> Confira as mudanças e toque em Atualizar para usar.</p>'
      + '<div><a class="btn small ghost" href="' + REPO + '/commits/main" target="_blank" rel="noopener">Ver mudanças</a>'
      + '<button class="btn small ghost" id="updLater">Agora não</button><button class="btn small" id="updGo">Atualizar</button></div>';
    document.body.appendChild(bar);
    bar.querySelector('#updLater').onclick = () => bar.remove();
    bar.querySelector('#updGo').onclick = () => { accepted = true; w.postMessage('update'); };
  };
  navigator.serviceWorker.register('/sw.js').then((reg) => {
    if (reg.waiting) offer(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      if (w) w.addEventListener('statechange', () => { if (w.state === 'installed') offer(w); });
    });
  }).catch(() => {});
}

boot();
