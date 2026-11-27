// 一个会话的声音解码（在 Worker 里，见 console-worker.ts）：优先用 WebCodecs 解码 Opus，PCM 经主线程给的端口
// 直接交给音频线程（AudioWorklet，见 audio.ts、audio-worklet.ts），不经过主线程。
// WKWebView 在 Safari 26 之前没有 AudioDecoder：这时改用构建里自带的 WASM 解码器（libopus），
// 输出的 PCM 和时间戳跟 WebCodecs 那条路一样，抖动缓冲和音画同步不用改。
import { OpusDecoder } from "opus-decoder";
import type { PlayerMessage } from "./audio-worklet";

/** 与 airhand_proto::session::AUDIO_* 一致 */
export const SAMPLE_RATE = 48000;
export const CHANNELS = 2;
const FRAME_SAMPLES = 960;
export const OPUS: AudioDecoderConfig = { codec: "opus", sampleRate: SAMPLE_RATE, numberOfChannels: CHANNELS };

/** WASM 编译完之前先攒着的包（约 1 秒）：编译只要几十毫秒，再多就是出问题了，丢掉最老的 */
const WASM_QUEUE = 50;

interface Packet {
  start: boolean;
  hostUs: number;
  data: Uint8Array;
}

export class AudioStream {
  /** 音频线程的端口；null = 不播放（收到的包丢掉） */
  private port: MessagePort | null = null;
  private decoder: AudioDecoder | null = null;
  /** WASM 解码器（WebCodecs 不支持 Opus 时用）；还在编译时在 wasmLoading 里 */
  private wasm: OpusDecoder<typeof SAMPLE_RATE> | null = null;
  private wasmLoading: Promise<OpusDecoder<typeof SAMPLE_RATE> | null> | null = null;
  /** 关掉解码器时加一：还在编译的 WASM 解码器就是过期的，编译完直接释放 */
  private wasmGen = 0;
  private wasmFailed = false;
  /** WebCodecs 配不了 Opus：这个流之后都走 WASM */
  private useWasm = false;
  private queued: Packet[] = [];
  /** 音画同步：让声音额外缓冲（换了端口也要带过去） */
  private extraMs = 0;
  /**
   * 已送去解码、还没出结果的包（按顺序一一对应）。不用解码输出的时间戳：
   * 浏览器可能按采样数自己推算输出时间戳，跳过静音段之后就对不上了。
   */
  private inflight: { hostUs: number; start: boolean }[] = [];

  /** 开始 / 停止播放（主线程打开、关闭了这个会话的声音输出） */
  setPort(port: MessagePort | null) {
    this.closeDecoders();
    this.port?.close();
    this.port = port;
    if (this.extraMs > 0) this.post({ type: "extra", ms: this.extraMs });
  }

  setExtraDelay(ms: number) {
    this.extraMs = ms;
    this.post({ type: "extra", ms });
  }

  /** 新的会话流：解码器与缓冲都从头开始 */
  reset() {
    this.closeDecoders();
    this.post({ type: "reset" });
  }

  push(start: boolean, hostUs: number, data: Uint8Array) {
    if (!this.port) return;
    if (this.useWasm || typeof AudioDecoder === "undefined") {
      this.pushWasm({ start, hostUs, data });
      return;
    }
    if (!this.decoder || this.decoder.state === "closed") this.openDecoder();
    const dec = this.decoder;
    // 有 AudioDecoder 但配不出 Opus：改用 WASM
    if (!dec) {
      this.useWasm = true;
      this.pushWasm({ start, hostUs, data });
      return;
    }
    // 解码跟不上（几乎不会发生）：丢掉积压，重新开始
    if (dec.decodeQueueSize > 25) {
      this.closeDecoders();
      return;
    }
    this.inflight.push({ hostUs, start });
    try {
      dec.decode(new EncodedAudioChunk({ type: "key", timestamp: hostUs, data }));
    } catch {
      this.closeDecoders();
    }
  }

  private post(m: PlayerMessage, transfer: Transferable[] = []) {
    this.port?.postMessage(m, transfer);
  }

  private openDecoder() {
    const decoder = new AudioDecoder({
      output: (d) => this.output(decoder, d),
      error: (e) => {
        console.warn("audio decoder error", e);
        if (this.decoder === decoder) this.closeDecoders();
      },
    });
    try {
      decoder.configure(OPUS);
      this.decoder = decoder;
    } catch (e) {
      console.warn("can't configure the audio decoder", e);
    }
  }

  private closeDecoders() {
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    this.decoder = null;
    this.inflight = [];
    this.wasmGen++;
    this.wasmLoading = null;
    this.wasm?.free();
    this.wasm = null;
    this.queued = [];
    this.wasmFailed = false;
  }

  private output(decoder: AudioDecoder, d: AudioData) {
    const info = this.decoder === decoder ? this.inflight.shift() : undefined;
    if (!this.port || !info) {
      d.close();
      return;
    }
    const n = d.numberOfFrames;
    const planes: Float32Array[] = [];
    for (let c = 0; c < Math.min(d.numberOfChannels, CHANNELS); c++) {
      const p = new Float32Array(n);
      d.copyTo(p, { planeIndex: c, format: "f32-planar" });
      planes.push(p);
    }
    d.close();
    // 解码器刚创建时会丢掉开头的编码器前瞻（输出比一包短）：丢的是包的前面部分
    const hostUs = info.hostUs + (Math.max(0, FRAME_SAMPLES - n) / SAMPLE_RATE) * 1e6;
    this.post({ type: "pcm", planes, start: info.start, hostUs }, planes.map((p) => p.buffer));
  }

  /** 没有 WebCodecs 时的解码：先把包攒着，WASM 编译完再按顺序解码 */
  private pushWasm(p: Packet) {
    if (this.wasmFailed) return;
    if (!this.wasm) {
      this.queued.push({ start: p.start, hostUs: p.hostUs, data: p.data.slice() });
      if (this.queued.length > WASM_QUEUE) this.queued.shift();
      this.openWasm();
      return;
    }
    this.decodeWasm(p);
  }

  private openWasm() {
    if (this.wasm || this.wasmLoading || this.wasmFailed) return;
    const gen = this.wasmGen;
    let decoder: OpusDecoder<typeof SAMPLE_RATE>;
    try {
      decoder = new OpusDecoder<typeof SAMPLE_RATE>({ sampleRate: SAMPLE_RATE, channels: CHANNELS });
    } catch (e) {
      this.wasmFailed = true;
      console.warn("can't start the WASM Opus decoder", e);
      return;
    }
    this.wasmLoading = decoder.ready.then(
      () => {
        if (gen !== this.wasmGen) {
          decoder.free();
          return null;
        }
        this.wasm = decoder;
        this.wasmLoading = null;
        const queued = this.queued;
        this.queued = [];
        for (const p of queued) this.decodeWasm(p);
        return decoder;
      },
      (e) => {
        if (gen === this.wasmGen) {
          this.wasmFailed = true;
          this.wasmLoading = null;
          this.queued = [];
        }
        console.warn("can't start the WASM Opus decoder", e);
        return null;
      },
    );
  }

  private decodeWasm(p: Packet) {
    const decoder = this.wasm;
    if (!decoder || !this.port) return;
    let decoded;
    try {
      decoded = decoder.decodeFrame(p.data);
    } catch (e) {
      console.warn("can't decode an Opus packet", e);
      return;
    }
    const n = decoded.samplesDecoded;
    if (n <= 0) return;
    // 解码器会复用输出缓冲区，交给音频线程（transfer）之前复制一份
    const planes = decoded.channelData.map((c) => c.slice(0, n));
    // 时间戳就是 captureUs：被控端已经按"解码后第一个采样"扣掉了编码器的前瞻
    this.post({ type: "pcm", planes, start: p.start, hostUs: p.hostUs }, planes.map((plane) => plane.buffer));
  }
}