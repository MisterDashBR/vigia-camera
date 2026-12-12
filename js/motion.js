import { getAudioCtx } from './common.js';

// Movimento: compara quadros pequenos (64x48) em tons de cinza.
// Desconta a mudança média de brilho, para luz acendendo/nuvem não contar como movimento.
const MOTION_TH = { low: 0.06, med: 0.025, high: 0.01 };

export class MotionDetector {
  constructor(video, onMotion) {
    this.video = video;
    this.onMotion = onMotion;
    this.c = document.createElement('canvas');
    this.c.width = 64; this.c.height = 48;
    this.ctx = this.c.getContext('2d', { willReadFrequently: true });
    this.prev = null;
    this.level = 'med';
    this.hits = 0;
    this.mutedUntil = 0;
    this.score = 0;
  }
  setLevel(l) { this.level = l; this.prev = null; this.hits = 0; }
  mute(ms) { this.mutedUntil = Date.now() + ms; this.prev = null; }
  start() { this.timer = setInterval(() => this.tick(), 500); }

  tick() {
    const v = this.video;
    if (this.level === 'off' || v.readyState < 2 || !v.videoWidth) return;
    let data;
    try { this.ctx.drawImage(v, 0, 0, 64, 48); data = this.ctx.getImageData(0, 0, 64, 48).data; } catch { return; }
    const n = 64 * 48;
    const g = new Uint8Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) g[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
    const prev = this.prev;
    this.prev = g;
    if (!prev || Date.now() < this.mutedUntil) return;
    let mean = 0;
    for (let i = 0; i < n; i++) mean += g[i] - prev[i];
    mean /= n;
    let changed = 0;
    for (let i = 0; i < n; i++) if (Math.abs(g[i] - prev[i] - mean) > 24) changed++;
    this.score = changed / n;
    if (this.score > MOTION_TH[this.level]) {
      if (++this.hits >= 2) this.onMotion(this.score);
    } else this.hits = 0;
  }
}

// Som: compara o volume com o "normal" do ambiente (média que se adapta devagar).
const SOUND_MARGIN = { low: 26, med: 18, high: 11 };

export class SoundDetector {
  constructor(track, onSound) {
    this.track = track;
    this.onSound = onSound;
    this.level = 'med';
    this.base = null;
    this.hits = 0;
    this.db = -100;
    this.mutedUntil = 0;
  }
  setLevel(l) { this.level = l; this.hits = 0; }
  mute(ms) { this.mutedUntil = Date.now() + ms; }
  get active() { return !!(this.ctx && this.ctx.state === 'running'); }

  start() {
    try {
      this.ctx = getAudioCtx();
      const src = this.ctx.createMediaStreamSource(new MediaStream([this.track]));
      this.an = this.ctx.createAnalyser();
      this.an.fftSize = 1024;
      src.connect(this.an);
      this.buf = new Float32Array(this.an.fftSize);
      this.timer = setInterval(() => this.tick(), 250);
    } catch {}
  }

  tick() {
    if (this.level === 'off' || !this.active || this.track.readyState !== 'live') return;
    this.an.getFloatTimeDomainData(this.buf);
    let s = 0;
    for (const x of this.buf) s += x * x;
    const db = 10 * Math.log10(s / this.buf.length + 1e-10);
    this.db = db;
    if (this.base === null) { this.base = db; return; }
    const loud = db > this.base + SOUND_MARGIN[this.level] && db > -50;
    // som alto não "ensina" o normal, senão um barulho longo vira normal
    this.base = loud ? this.base : this.base * 0.98 + db * 0.02;
    if (Date.now() < this.mutedUntil) { this.hits = 0; return; }
    if (loud) { if (++this.hits >= 3) { this.onSound(db - this.base); this.hits = 0; } }
    else this.hits = 0;
  }
}
