/**
 * Frost DSP Lab — Stereo WAV Encoder (16-bit PCM, 24-bit PCM, or 32-bit IEEE Float)
 */

export type WavBitDepth = 16 | 24 | 32;

export function encodeStereoWav(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  bitDepth: WavBitDepth = 24
): Blob {
  const numChannels = 2;
  const numFrames = Math.min(left.length, right.length);
  const bytesPerSample = bitDepth / 8;
  const blockAlign = numChannels * bytesPerSample;
  const dataBytes = numFrames * blockAlign;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, bitDepth === 32 ? 3 : 1, true); // 3 = IEEE float, 1 = PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  let off = 44;
  if (bitDepth === 32) {
    for (let i = 0; i < numFrames; i++) {
      view.setFloat32(off, left[i], true); off += 4;
      view.setFloat32(off, right[i], true); off += 4;
    }
  } else if (bitDepth === 24) {
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < 2; ch++) {
        const s = Math.max(-1, Math.min(1, ch === 0 ? left[i] : right[i]));
        const v = Math.round(s * 8388607);
        view.setUint8(off, v & 0xff);
        view.setUint8(off + 1, (v >> 8) & 0xff);
        view.setUint8(off + 2, (v >> 16) & 0xff);
        off += 3;
      }
    }
  } else {
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < 2; ch++) {
        const s = Math.max(-1, Math.min(1, ch === 0 ? left[i] : right[i]));
        view.setInt16(off, Math.round(s * 32767), true);
        off += 2;
      }
    }
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

export function triggerDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
