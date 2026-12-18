import { clamp } from '../engine/Spring';
import { LofiSynth } from './LofiSynth';

export interface SoundSettings {
  master: number;
  ambience: number;
  musicOn: boolean;
  ambienceOn: boolean;
}

interface Graph {
  context: AudioContext;
  master: GainNode;
  ambience: GainNode;
  music: GainNode;
  synthBus: GainNode;
  trackBus: GainNode;
  engineGain: GainNode;
  engineFilter: BiquadFilterNode;
  engineOscillators: OscillatorNode[];
  roadGain: GainNode;
  rainGain: GainNode;
  chatter: GainNode;
  noise: AudioBuffer;
  synth: LofiSynth;
}

const AUDIO_FILE = /\.(mp3|wav|ogg|oga|m4a|aac|flac|opus)$/i;

/**
 * The whole soundscape, synthesised with Web Audio. Nothing is created until a
 * user gesture calls `unlock`, to respect autoplay rules.
 */
export class SoundEngine {
  private static readonly defaultVolumes = { master: 0.8, ambience: 0.8 } as const;
  readonly settings: SoundSettings = { ...SoundEngine.defaultVolumes, musicOn: true, ambienceOn: true };
  /** Called with the track name whenever a user track starts. */
  onTrack: (name: string) => void = () => {};
  onStateChange: () => void = () => {};

  private graph: Graph | null = null;
  private playlist: { name: string; url: string }[] = [];
  private trackIndex = 0;
  private readonly player = new Audio();
  private playerRouted = false;
  private rainAmount = 0;
  private dropTimer = 0;
  private murmurTimer = 0;
  private hornReady = 0;
  private paused = false;

  constructor() {
    this.player.preload = 'auto';
    this.player.addEventListener('ended', () => this.playTrack(this.trackIndex + 1));
  }

  get running(): boolean {
    return this.graph?.context.state === 'running';
  }

  get usingTracks(): boolean {
    return this.playlist.length > 0;
  }

  unlock(): void {
    this.graph ??= this.build();
    const { context, synth } = this.graph;
    if (this.paused) {
      if (context.state === 'running') void context.suspend();
      return;
    }
    if (context.state !== 'running') {
      void context.resume().then(() => this.onStateChange());
    }
    if (!this.usingTracks) synth.start();
    this.applySettings();
    this.onStateChange();
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      this.player.pause();
      if (this.graph) void this.graph.context.suspend().then(() => this.onStateChange());
    } else {
      this.graph ??= this.build();
      void this.graph.context.resume().then(() => this.onStateChange());
      if (!this.usingTracks) this.graph.synth.start();
      else if (this.settings.musicOn) void this.player.play().catch(() => {});
      this.applySettings();
    }
  }

  resetVolumes(): void {
    Object.assign(this.settings, SoundEngine.defaultVolumes);
    this.applySettings();
  }

  applySettings(): void {
    const g = this.graph;
    if (!g) return;
    const { master, ambience, musicOn, ambienceOn } = this.settings;
    ramp(g.context, g.master.gain, master);
    ramp(g.context, g.ambience.gain, ambienceOn ? ambience : 0);
    ramp(g.context, g.music.gain, musicOn ? 0.85 : 0);
  }

  toggleMusic(): void {
    this.settings.musicOn = !this.settings.musicOn;
    this.applySettings();
    if (!this.usingTracks) return;
    if (this.settings.musicOn && !this.paused) void this.player.play().catch(() => {});
    else this.player.pause();
  }

  toggleAmbience(): void {
    this.settings.ambienceOn = !this.settings.ambienceOn;
    this.applySettings();
  }

  /** Replaces the playlist with the user's own files and crossfades to them. */
  loadFiles(files: Iterable<File>): number {
    const accepted = Array.from(files).filter((f) => f.type.startsWith('audio/') || AUDIO_FILE.test(f.name));
    if (accepted.length === 0) return 0;
    this.unlock();
    for (const track of this.playlist) URL.revokeObjectURL(track.url);
    this.playlist = accepted.map((f) => ({ name: f.name.replace(/\.[^.]+$/, ''), url: URL.createObjectURL(f) }));
    const g = this.graph!;
    if (!this.playerRouted) {
      g.context.createMediaElementSource(this.player).connect(g.trackBus);
      this.playerRouted = true;
    }
    this.settings.musicOn = true;
    this.applySettings();
    ramp(g.context, g.synthBus.gain, 0, 0.7);
    ramp(g.context, g.trackBus.gain, 1, 0.7);
    window.setTimeout(() => {
      if (this.usingTracks) g.synth.stop();
    }, 2500);
    this.playTrack(0);
    this.onStateChange();
    return accepted.length;
  }

  update(dt: number, speed: number, accel: number, rain: number, riders: number, chatting: boolean, nearStop: boolean): void {
    const g = this.graph;
    if (!g || this.paused || g.context.state !== 'running') return;
    if (riders <= 0) {
      g.chatter.gain.cancelScheduledValues(g.context.currentTime);
      g.chatter.gain.setValueAtTime(0, g.context.currentTime);
    } else {
      ramp(g.context, g.chatter.gain, Math.min(1, riders / 13) * (chatting ? 1.24 : 1), 0.45);
      this.murmurTimer -= dt;
      if (this.murmurTimer <= 0) {
        this.murmur(g);
        this.murmurTimer = (0.24 + Math.random() * 0.63) * (chatting ? 0.7 : 1);
      }
    }
    if (nearStop && speed > 1 && accel < -0.55 && g.context.currentTime >= this.hornReady) {
      this.hornReady = g.context.currentTime + 20 + Math.random() * 15;
      for (const delay of [0, 0.245]) {
        for (const hz of [392, 493]) this.tone(g, hz, delay, delay ? 0.19 : 0.135, 0.037, 'triangle');
      }
    }
    const rpm = clamp(speed / 12, 0, 1);
    const load = clamp(accel / 1.2, 0, 1);
    // Sawtooth "firing" note plus a sub, both climbing with speed.
    const base = 31 + rpm * 26 + load * 9;
    g.engineOscillators[0]!.frequency.setTargetAtTime(base, g.context.currentTime, 0.2);
    g.engineOscillators[1]!.frequency.setTargetAtTime(base * 0.5, g.context.currentTime, 0.2);
    g.engineOscillators[2]!.frequency.setTargetAtTime(base * 2.01, g.context.currentTime, 0.2);
    g.engineFilter.frequency.setTargetAtTime(110 + rpm * 150 + load * 120, g.context.currentTime, 0.25);
    g.engineGain.gain.setTargetAtTime(0.11 + rpm * 0.05 + load * 0.05, g.context.currentTime, 0.25);
    g.roadGain.gain.setTargetAtTime(rpm * 0.2, g.context.currentTime, 0.3);

    this.rainAmount = rain;
    g.rainGain.gain.setTargetAtTime(rain * 0.17, g.context.currentTime, 0.8);

    // Individual drops tapping the glass.
    this.dropTimer -= dt;
    if (this.dropTimer <= 0) {
      this.dropTimer = 0.03 + Math.random() * 0.16;
      if (this.rainAmount > 0.15) {
        this.burst(g.ambience, 1800 + Math.random() * 3600, 9, 0.025 * this.rainAmount * Math.random(), 0.03);
      }
    }
  }

  tapCard(): void {
    const g = this.graph;
    if (g && !this.paused && this.running) this.tone(g, 2500, 0, 0.087, 0.028, 'sine');
  }

  private tone(g: Graph, hz: number, delay: number, length: number, level: number, type: OscillatorType): void {
    const at = g.context.currentTime + delay;
    const voice = g.context.createOscillator();
    voice.type = type;
    voice.frequency.setValueAtTime(hz, at);
    voice.frequency.linearRampToValueAtTime(hz * 0.988, at + length);
    const amp = g.context.createGain();
    amp.gain.setValueAtTime(0, at).linearRampToValueAtTime(level, at + 0.009)
      .setValueAtTime(level, at + length * 0.7).linearRampToValueAtTime(0, at + length);
    voice.connect(amp).connect(g.ambience);
    voice.start(at);
    voice.stop(at + length);
  }

  /** A breathy, low voiced phrase. Two moving resonances share a syllable envelope. */
  private murmur(g: Graph): void {
    const c = g.context;
    const voice = c.createOscillator();
    voice.type = 'sawtooth';
    const pitch = 101 + Math.random() * 97;
    const breath = c.createBufferSource();
    breath.buffer = g.noise;
    const air = c.createGain();
    air.gain.value = 0.43;
    breath.connect(air);
    const amp = c.createGain();
    amp.gain.value = 0;
    amp.connect(g.chatter);
    const bands = [440, 1190].map((hz) => {
      const band = c.createBiquadFilter();
      band.type = 'bandpass';
      band.frequency.value = hz;
      band.Q.value = 3.8;
      voice.connect(band);
      air.connect(band);
      band.connect(amp);
      return band;
    });
    let at = c.currentTime;
    const count = 3 + Math.floor(Math.random() * 4);
    voice.frequency.value = pitch;
    voice.start(at);
    breath.start(at, Math.random());
    for (let i = 0; i < count; i++) {
      const length = 0.12 + Math.random() * 0.14;
      voice.frequency.setTargetAtTime(pitch * (0.88 + Math.random() * 0.22), at, 0.06);
      bands[0]!.frequency.setTargetAtTime(320 + Math.random() * 310, at, 0.045);
      bands[1]!.frequency.setTargetAtTime(890 + Math.random() * 690, at, 0.055);
      amp.gain.setValueAtTime(0, at).linearRampToValueAtTime(0.028 + Math.random() * 0.037, at + length * 0.36)
        .linearRampToValueAtTime(0, at + length);
      at += length + Math.random() * 0.034;
    }
    voice.stop(at);
    breath.stop(at);
  }

  bump(strength: number): void {
    const g = this.graph;
    if (!g || !this.running) return;
    const now = g.context.currentTime;
    const thump = g.context.createOscillator();
    thump.frequency.setValueAtTime(82, now);
    thump.frequency.exponentialRampToValueAtTime(34, now + 0.22);
    const amp = g.context.createGain();
    amp.gain.setValueAtTime(0.32 * strength, now);
    amp.gain.exponentialRampToValueAtTime(0.001, now + 0.3);
    thump.connect(amp).connect(g.ambience);
    thump.start(now);
    thump.stop(now + 0.32);
    // Loose panels and grab rings.
    const rattles = Math.round(2 + strength * 6);
    for (let i = 0; i < rattles; i++) {
      this.burst(g.ambience, 900 + Math.random() * 2400, 11, 0.09 * strength, 0.035, i * 0.034 + Math.random() * 0.03);
    }
  }

  doorHiss(opening: boolean): void {
    const g = this.graph;
    if (!g || !this.running) return;
    this.burst(g.ambience, opening ? 5200 : 3400, 0.9, 0.2, opening ? 0.75 : 0.55, 0, opening ? 1700 : 4800);
    // The panels knocking into their stop.
    this.burst(g.ambience, 240, 3, 0.16, 0.12, opening ? 0.95 : 0.85);
  }

  dispose(): void {
    // Closing the context fires events; nothing should be listening by then.
    this.onStateChange = () => {};
    this.onTrack = () => {};
    this.graph?.synth.stop();
    this.player.pause();
    for (const track of this.playlist) URL.revokeObjectURL(track.url);
    void this.graph?.context.close();
    this.graph = null;
  }

  private playTrack(index: number): void {
    if (this.playlist.length === 0) return;
    this.trackIndex = ((index % this.playlist.length) + this.playlist.length) % this.playlist.length;
    const track = this.playlist[this.trackIndex]!;
    this.player.src = track.url;
    if (this.paused) {
      this.onTrack(track.name);
      return;
    }
    void this.player.play().then(
      () => this.onTrack(track.name),
      () => this.onTrack(`Couldn't play ${track.name}`),
    );
  }

  private burst(
    output: AudioNode,
    frequency: number,
    q: number,
    level: number,
    duration: number,
    delay = 0,
    sweepTo?: number,
  ): void {
    const g = this.graph!;
    const start = g.context.currentTime + delay;
    const source = g.context.createBufferSource();
    source.buffer = g.noise;
    const filter = g.context.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = q;
    filter.frequency.setValueAtTime(frequency, start);
    if (sweepTo) filter.frequency.exponentialRampToValueAtTime(sweepTo, start + duration);
    const amp = g.context.createGain();
    amp.gain.setValueAtTime(0, start);
    amp.gain.linearRampToValueAtTime(level, start + Math.min(0.02, duration * 0.2));
    amp.gain.exponentialRampToValueAtTime(0.0005, start + duration);
    source.connect(filter).connect(amp).connect(output);
    source.start(start, Math.random() * 1.5);
    source.stop(start + duration + 0.02);
  }

  private build(): Graph {
    const context = new AudioContext();
    const limiter = context.createDynamicsCompressor();
    limiter.threshold.value = -12;
    limiter.ratio.value = 6;
    limiter.connect(context.destination);

    const gain = (value: number, output: AudioNode) => {
      const node = context.createGain();
      node.gain.value = value;
      node.connect(output);
      return node;
    };
    const master = gain(0, limiter);
    const ambience = gain(0, master);
    const music = gain(0, master);
    const synthBus = gain(1, music);
    const trackBus = gain(0, music);

    const noise = noiseBuffer(context, 3, 'white');
    const brown = noiseBuffer(context, 5, 'brown');
    const loop = (buffer: AudioBuffer, ...chain: AudioNode[]) => {
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      chain.reduce<AudioNode>((from, to) => from.connect(to), source);
      source.start();
    };
    const filter = (type: BiquadFilterType, frequency: number, q = 0.7) => {
      const node = context.createBiquadFilter();
      node.type = type;
      node.frequency.value = frequency;
      node.Q.value = q;
      return node;
    };

    // Diesel: three oscillators through a lowpass, with a slow firing throb.
    const engineGain = gain(0.11, ambience);
    const engineFilter = filter('lowpass', 130, 1.2);
    const throb = gain(1, engineGain);
    engineFilter.connect(throb);
    const engineOscillators = (['sawtooth', 'sine', 'square'] as const).map((type, i) => {
      const osc = context.createOscillator();
      osc.type = type;
      osc.frequency.value = [31, 15.5, 62][i]!;
      const level = gain([0.55, 0.8, 0.14][i]!, engineFilter);
      osc.connect(level);
      osc.start();
      return osc;
    });
    const lfo = context.createOscillator();
    lfo.frequency.value = 11;
    const depth = context.createGain();
    depth.gain.value = 0.16;
    lfo.connect(depth).connect(throb.gain);
    lfo.start();

    const roadGain = gain(0, ambience);
    loop(brown, filter('lowpass', 420), roadGain);

    // AC vents.
    loop(noise, filter('highpass', 1800), filter('lowpass', 6500), gain(0.016, ambience));

    // Rain on the roof (muffled) and on the glass (brighter).
    const rainGain = gain(0, ambience);
    loop(noise, filter('highpass', 700), filter('lowpass', 3800), gain(0.55, rainGain));
    loop(brown, filter('bandpass', 520, 0.6), gain(0.9, rainGain));

    const reverb = context.createConvolver();
    reverb.buffer = impulseResponse(context, 2.6);
    reverb.connect(gain(0.55, synthBus));
    const synth = new LofiSynth(context, synthBus, reverb);

    context.addEventListener('statechange', () => this.onStateChange());

    return {
      context,
      master,
      ambience,
      music,
      synthBus,
      trackBus,
      engineGain,
      engineFilter,
      engineOscillators,
      roadGain,
      rainGain,
      chatter: gain(0, ambience),
      noise,
      synth,
    };
  }
}

function ramp(context: AudioContext, param: AudioParam, value: number, timeConstant = 0.15): void {
  param.setTargetAtTime(value, context.currentTime, timeConstant);
}

function noiseBuffer(context: AudioContext, seconds: number, color: 'white' | 'brown'): AudioBuffer {
  const buffer = context.createBuffer(1, context.sampleRate * seconds, context.sampleRate);
  const data = buffer.getChannelData(0);
  let last = 0;
  for (let i = 0; i < data.length; i++) {
    const white = Math.random() * 2 - 1;
    if (color === 'white') {
      data[i] = white;
    } else {
      last = (last + 0.02 * white) / 1.02;
      data[i] = last * 3.5;
    }
  }
  return buffer;
}

function impulseResponse(context: AudioContext, seconds: number): AudioBuffer {
  const length = Math.floor(context.sampleRate * seconds);
  const buffer = context.createBuffer(2, length, context.sampleRate);
  for (let channel = 0; channel < 2; channel++) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < length; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, 3.2) * 0.4;
  }
  return buffer;
}
