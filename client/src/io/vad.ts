/**
 * Voice activity detection on the mic stream.
 * Primary: Silero VAD (v5) via @ricky0123/vad-web, assets self-hosted under /vad/.
 * Fallback: an RMS energy gate with an adaptive noise floor (if the model fails to load).
 *
 * VAD decides WHEN someone is talking (barge-in trigger, silence clock); STT decides WHAT.
 * Speech-end times are back-dated by the redemption window so pause timing is honest.
 */
export type VadHandlers = {
  onSpeechStart: (t: number) => void;
  onSpeechEnd: (t: number) => void;
  onLevel?: (level: number) => void;
};

export interface VadHandle {
  readonly kind: "silero" | "energy";
  stop(): void;
}

const FRAME_MS = 32; // 512 samples at 16 kHz (v5)
const REDEMPTION_FRAMES = 7; // ~224 ms of silence before "speech end"

export async function startVad(stream: MediaStream, h: VadHandlers): Promise<VadHandle> {
  try {
    return await startSilero(stream, h);
  } catch (err) {
    console.warn("[vad] Silero failed, falling back to energy VAD:", err);
    return startEnergy(stream, h);
  }
}

async function startSilero(stream: MediaStream, h: VadHandlers): Promise<VadHandle> {
  const { MicVAD } = await import("@ricky0123/vad-web");
  let speaking = false;
  const vad = await MicVAD.new({
    stream,
    model: "v5",
    baseAssetPath: "/vad/",
    onnxWASMBasePath: "/vad/",
    positiveSpeechThreshold: 0.6,
    negativeSpeechThreshold: 0.4,
    redemptionFrames: REDEMPTION_FRAMES,
    minSpeechFrames: 3,
    preSpeechPadFrames: 3,
    frameSamples: 512,
    submitUserSpeechOnPause: false,
    onFrameProcessed: (p) => h.onLevel?.(p.isSpeech),
    onSpeechStart: () => {
      speaking = true;
      h.onSpeechStart(performance.now());
    },
    onSpeechEnd: () => {
      if (!speaking) return;
      speaking = false;
      h.onSpeechEnd(performance.now() - REDEMPTION_FRAMES * FRAME_MS);
    },
    onVADMisfire: () => {
      if (!speaking) return;
      speaking = false;
      h.onSpeechEnd(performance.now() - REDEMPTION_FRAMES * FRAME_MS);
    },
  } as Parameters<typeof MicVAD.new>[0]);
  vad.start();
  return { kind: "silero", stop: () => vad.destroy() };
}

function startEnergy(stream: MediaStream, h: VadHandlers): VadHandle {
  const ac = new AudioContext();
  const src = ac.createMediaStreamSource(stream);
  const an = ac.createAnalyser();
  an.fftSize = 1024;
  src.connect(an);
  const buf = new Float32Array(an.fftSize);
  let floor = 0.01;
  let speaking = false;
  let above = 0;
  let below = 0;
  const id = window.setInterval(() => {
    an.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    const rms = Math.sqrt(sum / buf.length);
    if (!speaking) floor = floor * 0.98 + rms * 0.02;
    const level = Math.min(1, rms / (floor * 6 + 1e-4));
    h.onLevel?.(level);
    const isSpeech = rms > Math.max(0.015, floor * 3);
    if (isSpeech) {
      above++;
      below = 0;
      if (!speaking && above >= 3) {
        speaking = true;
        h.onSpeechStart(performance.now() - 2 * 20);
      }
    } else {
      below++;
      above = 0;
      if (speaking && below >= 12) {
        speaking = false;
        h.onSpeechEnd(performance.now() - 12 * 20);
      }
    }
  }, 20);
  return {
    kind: "energy",
    stop: () => {
      window.clearInterval(id);
      void ac.close();
    },
  };
}
