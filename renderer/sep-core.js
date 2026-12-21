// 人声/背景分离本地 DSP 核心（MDX-Net Kim_Vocal_2，免费本地版）
// 纯 JS：7680 点 FFT（Bluestein + 基2）、STFT/iSTFT、重叠相加分块、
// WAV 读写。主进程 worker 里 require 本文件跑推理，渲染进程不加载。
// 参数（UVR MDX 公开模型 Kim_Vocal_2）：n_fft=7680 hop=1024
// dim_f=3072 dim_t=256，44.1kHz 立体声，Hann 窗（periodic），
// center reflect padding，前 3 个频点置零，chunk=261120 样本
// （hop*(dim_t-1)），overlap=0.25，iSTFT 频点零填充回 3841。
// 模型预测人声谱，背景 = 原混音 - 人声 * 1.009。
'use strict';

const SEP_P = {
  nFft: 7680, hop: 1024, dimF: 3072, dimT: 256,
  chunk: 261120, overlap: 0.25, sampleRate: 44100,
  compensate: 1.009, zeroBins: 3,
};

// ---------- 基2 FFT（迭代位反转，Float64） ----------
function makeFftRadix2(n) {
  const levels = Math.round(Math.log2(n));
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let j = 0; j < levels; j++) r |= ((i >> j) & 1) << (levels - 1 - j);
    rev[i] = r;
  }
  // 每级旋转因子表
  const stages = [];
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const cos = new Float64Array(half), sin = new Float64Array(half);
    for (let k = 0; k < half; k++) {
      const a = -2 * Math.PI * k / size;
      cos[k] = Math.cos(a); sin[k] = Math.sin(a);
    }
    stages.push({ size, half, cos, sin });
  }
  // inverse=true 时共轭旋转并除以 n
  return function fft(re, im, inverse) {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    const sgn = inverse ? -1 : 1;
    for (const st of stages) {
      const { size, half, cos, sin } = st;
      for (let base = 0; base < n; base += size) {
        for (let k = 0; k < half; k++) {
          const i1 = base + k, i2 = i1 + half;
          const wr = cos[k], wi = sgn * sin[k];
          const xr = re[i2] * wr - im[i2] * wi;
          const xi = re[i2] * wi + im[i2] * wr;
          re[i2] = re[i1] - xr; im[i2] = im[i1] - xi;
          re[i1] += xr; im[i1] += xi;
        }
      }
    }
    if (inverse) {
      const s = 1 / n;
      for (let i = 0; i < n; i++) { re[i] *= s; im[i] *= s; }
    }
  };
}

// ---------- Bluestein：7680 点 FFT ----------
// X[k] = chirp[k] * sum_n (x[n]*chirp[n]) * conj(chirp[k-n])，
// chirp[n] = exp(-i*pi*n^2/N)，卷积用 16384 点基2 FFT。
const N_FFT = SEP_P.nFft;
const BLUE_M = 16384;
const fftBlue = makeFftRadix2(BLUE_M);
const chirpRe = new Float64Array(N_FFT), chirpIm = new Float64Array(N_FFT);
for (let n = 0; n < N_FFT; n++) {
  const a = -Math.PI * ((n * n) % (2 * N_FFT)) / N_FFT;
  chirpRe[n] = Math.cos(a); chirpIm[n] = Math.sin(a);
}
// 卷积核 b[m] = conj(chirp[m])（m=-(N-1)..N-1 循环放置）的 FFT，预计算
const kernRe = new Float64Array(BLUE_M), kernIm = new Float64Array(BLUE_M);
{
  const bRe = new Float64Array(BLUE_M), bIm = new Float64Array(BLUE_M);
  for (let m = 0; m < N_FFT; m++) { bRe[m] = chirpRe[m]; bIm[m] = -chirpIm[m]; }
  for (let m = 1; m < N_FFT; m++) { bRe[BLUE_M - m] = chirpRe[m]; bIm[BLUE_M - m] = -chirpIm[m]; }
  fftBlue(bRe, bIm, false);
  kernRe.set(bRe); kernIm.set(bIm);
}
const blueRe = new Float64Array(BLUE_M), blueIm = new Float64Array(BLUE_M);
// re/im 长度 N_FFT，原地变换；inverse 用共轭法
function fft7680(re, im, inverse) {
  if (inverse) {
    for (let i = 0; i < N_FFT; i++) im[i] = -im[i];
    fft7680(re, im, false);
    const s = 1 / N_FFT;
    for (let i = 0; i < N_FFT; i++) { re[i] *= s; im[i] = -im[i] * s; }
    return;
  }
  blueRe.fill(0); blueIm.fill(0);
  for (let n = 0; n < N_FFT; n++) {
    blueRe[n] = re[n] * chirpRe[n] - im[n] * chirpIm[n];
    blueIm[n] = re[n] * chirpIm[n] + im[n] * chirpRe[n];
  }
  fftBlue(blueRe, blueIm, false);
  for (let i = 0; i < BLUE_M; i++) {
    const r = blueRe[i] * kernRe[i] - blueIm[i] * kernIm[i];
    blueIm[i] = blueRe[i] * kernIm[i] + blueIm[i] * kernRe[i];
    blueRe[i] = r;
  }
  fftBlue(blueRe, blueIm, true);
  for (let k = 0; k < N_FFT; k++) {
    re[k] = blueRe[k] * chirpRe[k] - blueIm[k] * chirpIm[k];
    im[k] = blueRe[k] * chirpIm[k] + blueIm[k] * chirpRe[k];
  }
}

// ---------- Hann 窗（periodic，与 torch.hann_window 一致） ----------
const hann = new Float64Array(N_FFT);
for (let n = 0; n < N_FFT; n++) hann[n] = 0.5 - 0.5 * Math.cos(2 * Math.PI * n / N_FFT);

// reflect 填充（不重复端点，与 torch center padding 一致）
function reflectPad(x, pad) {
  const n = x.length;
  const out = new Float32Array(n + 2 * pad);
  out.set(x, pad);
  for (let i = 0; i < pad; i++) {
    out[i] = x[Math.min(n - 1, pad - i)];
    out[pad + n + i] = x[Math.max(0, n - 2 - i)];
  }
  return out;
}

// 立体声 chunk -> 模型输入 [4, dimF, dimT]（L实 L虚 R实 R虚）。
// 双声道打包进一次复 FFT：Z=FFT(L + iR)，再拆出两路谱，FFT 数减半。
const frameRe = new Float64Array(N_FFT), frameIm = new Float64Array(N_FFT);
function stftChunk(L, R) {
  const { dimF, dimT, hop, zeroBins } = SEP_P;
  const plane = dimF * dimT;
  const out = new Float32Array(4 * plane);
  const Lp = reflectPad(L, N_FFT >> 1), Rp = reflectPad(R, N_FFT >> 1);
  for (let t = 0; t < dimT; t++) {
    const start = t * hop;
    for (let n = 0; n < N_FFT; n++) {
      frameRe[n] = Lp[start + n] * hann[n];
      frameIm[n] = Rp[start + n] * hann[n];
    }
    fft7680(frameRe, frameIm, false);
    for (let f = zeroBins; f < dimF; f++) {
      const k2 = (N_FFT - f) % N_FFT;
      // A=(Z[k]+conj(Z[N-k]))/2，B=(Z[k]-conj(Z[N-k]))/(2i)
      const ar = 0.5 * (frameRe[f] + frameRe[k2]);
      const ai = 0.5 * (frameIm[f] - frameIm[k2]);
      const br = 0.5 * (frameIm[f] + frameIm[k2]);
      const bi = -0.5 * (frameRe[f] - frameRe[k2]);
      out[f * dimT + t] = ar;
      out[plane + f * dimT + t] = ai;
      out[2 * plane + f * dimT + t] = br;
      out[3 * plane + f * dimT + t] = bi;
    }
  }
  return out;
}

// 模型输出谱 -> 立体声 chunk（WOLA 归一，去 center padding）。
// 双路打包一次逆 FFT：IFFT(XL + i*XR) = xL + i*xR。
function istftChunk(spec) {
  const { dimF, dimT, hop, chunk, zeroBins } = SEP_P;
  const plane = dimF * dimT;
  const pad = N_FFT >> 1;
  const accL = new Float64Array(chunk + 2 * pad), accR = new Float64Array(chunk + 2 * pad);
  const env = new Float64Array(chunk + 2 * pad);
  const xlRe = new Float64Array(N_FFT), xlIm = new Float64Array(N_FFT);
  const xrRe = new Float64Array(N_FFT), xrIm = new Float64Array(N_FFT);
  for (let t = 0; t < dimT; t++) {
    xlRe.fill(0); xlIm.fill(0); xrRe.fill(0); xrIm.fill(0);
    for (let f = zeroBins; f < dimF; f++) {
      xlRe[f] = spec[f * dimT + t];
      xlIm[f] = spec[plane + f * dimT + t];
      xrRe[f] = spec[2 * plane + f * dimT + t];
      xrIm[f] = spec[3 * plane + f * dimT + t];
    }
    xlIm[0] = 0; xrIm[0] = 0;
    // 共轭对称补全到 7680，Nyquist 点 3840 为 0（频点零填充回 3841）
    for (let f = 1; f < N_FFT >> 1; f++) {
      xlRe[N_FFT - f] = xlRe[f]; xlIm[N_FFT - f] = -xlIm[f];
      xrRe[N_FFT - f] = xrRe[f]; xrIm[N_FFT - f] = -xrIm[f];
    }
    for (let f = 0; f < N_FFT; f++) {
      frameRe[f] = xlRe[f] - xrIm[f];
      frameIm[f] = xlIm[f] + xrRe[f];
    }
    fft7680(frameRe, frameIm, true);
    const start = t * hop;
    for (let n = 0; n < N_FFT; n++) {
      const w = hann[n];
      accL[start + n] += frameRe[n] * w;
      accR[start + n] += frameIm[n] * w;
      env[start + n] += w * w;
    }
  }
  const L = new Float32Array(chunk), R = new Float32Array(chunk);
  for (let i = 0; i < chunk; i++) {
    const e = env[pad + i];
    if (e > 1e-10) { L[i] = accL[pad + i] / e; R[i] = accR[pad + i] / e; }
  }
  return [L, R];
}

// ---------- 整段分离：分块重叠相加 ----------
// runModel(inputFloat32) -> Promise<Float32Array 同形状>
// onProgress(doneChunks, totalChunks)，shouldCancel() -> bool
async function separateStereo(L, R, runModel, onProgress, shouldCancel) {
  const { chunk, overlap, compensate } = SEP_P;
  const n = L.length;
  const step = Math.round(chunk * (1 - overlap));
  const margin = chunk - step; // 两端 reflect 填充，让首尾也被两块覆盖
  const Lp = reflectPad(L, margin), Rp = reflectPad(R, margin);
  const total = Lp.length;
  const starts = [];
  for (let s = 0; s + chunk <= total; s += step) starts.push(s);
  if (!starts.length || starts[starts.length - 1] + chunk < total)
    starts.push(Math.max(0, total - chunk));
  const accL = new Float64Array(total), accR = new Float64Array(total);
  const wsum = new Float64Array(total);
  // 交叉淡化权重：块首/尾 overlap 区 sin^2 斜坡
  const fade = chunk - step;
  const weight = new Float64Array(chunk).fill(1);
  for (let i = 0; i < fade; i++) {
    const w = Math.sin(0.5 * Math.PI * (i + 0.5) / fade);
    weight[i] = w * w;
    weight[chunk - 1 - i] = w * w;
  }
  for (let ci = 0; ci < starts.length; ci++) {
    if (shouldCancel && shouldCancel()) {
      const err = new Error('已取消分离');
      err.cancelled = true;
      throw err;
    }
    const s = starts[ci];
    const cL = Lp.subarray(s, s + chunk), cR = Rp.subarray(s, s + chunk);
    const spec = stftChunk(cL, cR);
    const outSpec = await runModel(spec);
    const [vL, vR] = istftChunk(outSpec);
    for (let i = 0; i < chunk; i++) {
      const w = weight[i];
      accL[s + i] += vL[i] * w;
      accR[s + i] += vR[i] * w;
      wsum[s + i] += w;
    }
    if (onProgress) onProgress(ci + 1, starts.length);
  }
  const vocalL = new Float32Array(n), vocalR = new Float32Array(n);
  const bgL = new Float32Array(n), bgR = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const w = wsum[margin + i] || 1;
    vocalL[i] = accL[margin + i] / w;
    vocalR[i] = accR[margin + i] / w;
    bgL[i] = L[i] - vocalL[i] * compensate;
    bgR[i] = R[i] - vocalR[i] * compensate;
  }
  return { vocalL, vocalR, bgL, bgR, chunks: starts.length };
}

// ---------- WAV 读写（PCM16/24/32、Float32） ----------
function parseWav(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (o) => String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('不是 WAV 文件');
  let fmt = null, dataOff = -1, dataLen = 0;
  for (let o = 12; o + 8 <= buf.length;) {
    const id = tag(o), size = dv.getUint32(o + 4, true);
    if (id === 'fmt ') {
      fmt = {
        format: dv.getUint16(o + 8, true),
        channels: dv.getUint16(o + 10, true),
        sampleRate: dv.getUint32(o + 12, true),
        bits: dv.getUint16(o + 22, true),
      };
      // WAVE_FORMAT_EXTENSIBLE：子格式在 fmt+24 的 GUID 前两字节
      if (fmt.format === 0xfffe && size >= 40) fmt.format = dv.getUint16(o + 32, true);
    } else if (id === 'data') { dataOff = o + 8; dataLen = Math.min(size, buf.length - dataOff); }
    o += 8 + size + (size % 2);
  }
  if (!fmt || dataOff < 0) throw new Error('WAV 缺 fmt/data 段');
  const bytesPer = fmt.bits >> 3;
  const frames = Math.floor(dataLen / (bytesPer * fmt.channels));
  const chans = [];
  for (let c = 0; c < fmt.channels; c++) chans.push(new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < fmt.channels; c++) {
      const o = dataOff + (i * fmt.channels + c) * bytesPer;
      let v = 0;
      if (fmt.format === 3) v = fmt.bits === 64 ? dv.getFloat64(o, true) : dv.getFloat32(o, true);
      else if (fmt.bits === 16) v = dv.getInt16(o, true) / 32768;
      else if (fmt.bits === 24) {
        let x = buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16);
        if (x & 0x800000) x -= 0x1000000;
        v = x / 8388608;
      } else if (fmt.bits === 32) v = dv.getInt32(o, true) / 2147483648;
      else if (fmt.bits === 8) v = (buf[o] - 128) / 128;
      chans[c][i] = v;
    }
  }
  const L = chans[0];
  const R = fmt.channels > 1 ? chans[1] : chans[0]; // 单声道复制
  return { sampleRate: fmt.sampleRate, channels: fmt.channels, L, R, frames };
}
function encodeWav16(L, R, sampleRate) {
  const n = L.length;
  const buf = new Uint8Array(44 + n * 4);
  const dv = new DataView(buf.buffer);
  const put = (o, s) => { for (let i = 0; i < s.length; i++) buf[o + i] = s.charCodeAt(i); };
  put(0, 'RIFF'); dv.setUint32(4, 36 + n * 4, true); put(8, 'WAVE');
  put(12, 'fmt '); dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); dv.setUint16(22, 2, true);
  dv.setUint32(24, sampleRate, true); dv.setUint32(28, sampleRate * 4, true);
  dv.setUint16(32, 4, true); dv.setUint16(34, 16, true);
  put(36, 'data'); dv.setUint32(40, n * 4, true);
  for (let i = 0; i < n; i++) {
    const a = Math.max(-1, Math.min(1, L[i])), b = Math.max(-1, Math.min(1, R[i]));
    dv.setInt16(44 + i * 4, Math.round(a * 32767), true);
    dv.setInt16(46 + i * 4, Math.round(b * 32767), true);
  }
  return buf;
}

const SepCore = { SEP_P, fft7680, stftChunk, istftChunk, separateStereo, parseWav, encodeWav16, reflectPad };
if (typeof module !== 'undefined' && module.exports) module.exports = SepCore;
if (typeof window !== 'undefined') window.SepCore = SepCore;
