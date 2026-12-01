// Stereo FIFO fed from the main thread with interleaved Int16 samples.
class DsAudio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = 16384;
    this.l = new Float32Array(this.cap);
    this.r = new Float32Array(this.cap);
    this.head = 0;
    this.len = 0;
    this.started = false;
    this.port.onmessage = (e) => {
      const buf = e.data;
      if (buf === "flush") { this.len = 0; this.started = false; return; }
      const n = buf.length >> 1;
      // Keep latency bounded: drop the oldest samples if the queue grows too long.
      const over = this.len + n - 6000;
      if (over > 0) { const d = Math.min(over, this.len); this.head = (this.head + d) % this.cap; this.len -= d; }
      for (let i = 0; i < n; i++) {
        const p = (this.head + this.len) % this.cap;
        this.l[p] = buf[i * 2] / 32768;
        this.r[p] = buf[i * 2 + 1] / 32768;
        this.len++;
      }
    };
  }
  process(inputs, outputs) {
    const out = outputs[0];
    const a = out[0], b = out[1] || out[0];
    // Wait for a small cushion before playing to avoid crackle at start.
    if (!this.started) { if (this.len < 1600) return true; this.started = true; }
    for (let i = 0; i < a.length; i++) {
      if (this.len < 1) { this.started = false; break; }
      a[i] = this.l[this.head];
      b[i] = this.r[this.head];
      this.head = (this.head + 1) % this.cap;
      this.len--;
    }
    return true;
  }
}
registerProcessor("ds-audio", DsAudio);
