// Grava em arquivos curtos e independentes (cada um abre sozinho).
// Um MediaRecorder novo por segmento: se o app cair, perde no máximo 1 segmento.
export function pickMime() {
  if (!window.MediaRecorder) return null;
  const list = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2', // toca em tudo, inclusive iPhone
    'video/mp4;codecs=avc1,opus',
    'video/mp4',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm',
  ];
  for (const m of list) { try { if (MediaRecorder.isTypeSupported(m)) return m; } catch {} }
  return '';
}

export class SegmentRecorder {
  constructor({ getStream, mime, bitrate, segMs = 60000, onSegment, onError }) {
    Object.assign(this, { getStream, mime, bitrate, segMs, onSegment, onError });
    this.running = false;
    this.cur = null;
    this.timer = null;
    this.lastError = '';
  }

  get supported() { return this.mime !== null; }

  start() {
    if (this.running || !this.supported) return;
    this.running = true;
    this._next();
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    this._finish();
  }

  // stream mudou (troca de câmera / qualidade): fecha o arquivo atual e abre outro
  restart() {
    if (!this.running) return;
    clearTimeout(this.timer);
    this._finish();
    this.timer = setTimeout(() => this._next(), 300);
  }

  _next() {
    if (!this.running) return;
    const stream = this.getStream();
    const vt = stream && stream.getVideoTracks()[0];
    if (!vt || vt.readyState !== 'live') { this.timer = setTimeout(() => this._next(), 2000); return; }
    let rec;
    try {
      const opts = { videoBitsPerSecond: this.bitrate, audioBitsPerSecond: 32000 };
      if (this.mime) opts.mimeType = this.mime;
      rec = new MediaRecorder(stream, opts);
    } catch (e) {
      this._fail(e);
      this.timer = setTimeout(() => this._next(), 15000);
      return;
    }
    const chunks = [];
    const start = Date.now();
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.onstop = () => {
      const end = Date.now();
      if (!chunks.length) return;
      const blob = new Blob(chunks, { type: (rec.mimeType || this.mime || 'video/webm').split(';')[0] });
      if (blob.size > 2000 && end - start > 1500) {
        this.lastError = '';
        Promise.resolve(this.onSegment({ start, end, blob })).catch((e) => this._fail(e));
      }
    };
    rec.onerror = (e) => this._fail(e.error || e);
    try { rec.start(5000); } catch (e) { this._fail(e); this.timer = setTimeout(() => this._next(), 15000); return; }
    this.cur = rec;
    this.timer = setTimeout(() => { this._finish(); this._next(); }, this.segMs);
  }

  _finish() {
    const r = this.cur;
    this.cur = null;
    if (r && r.state !== 'inactive') { try { r.stop(); } catch {} }
  }

  _fail(e) {
    this.lastError = (e && (e.message || e.name)) || String(e);
    if (this.onError) this.onError(this.lastError);
  }
}
