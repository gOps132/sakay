/** Slow generative electric-piano and pad loop. Writes into `output`. */

// Voicings as MIDI notes: Dmaj9, Bm9, Gmaj9, A13sus, then F#m7, Em9.
const PROGRESSION: { bass: number; keys: number[] }[] = [
  { bass: 38, keys: [54, 57, 61, 64] },
  { bass: 35, keys: [50, 54, 57, 61] },
  { bass: 43, keys: [54, 57, 59, 62] },
  { bass: 45, keys: [55, 59, 62, 66] },
  { bass: 42, keys: [52, 57, 61, 64] },
  { bass: 40, keys: [50, 54, 55, 59] },
  { bass: 43, keys: [54, 59, 62, 66] },
  { bass: 45, keys: [55, 59, 62, 64] },
];
const MELODY = [66, 69, 71, 73, 74, 76, 78];
const BEAT = 60 / 66;
const BAR = BEAT * 4;
const LOOKAHEAD = 0.6;

const hz = (midi: number) => 440 * Math.pow(2, (midi - 69) / 12);

export class LofiSynth {
  private timer: number | null = null;
  private nextBarTime = 0;
  private bar = 0;
  private readonly bus: BiquadFilterNode;

  constructor(
    private readonly context: AudioContext,
    output: AudioNode,
    reverb: AudioNode,
  ) {
    this.bus = context.createBiquadFilter();
    this.bus.type = 'lowpass';
    this.bus.frequency.value = 2600;
    this.bus.connect(output);
    const send = context.createGain();
    send.gain.value = 0.4;
    this.bus.connect(send).connect(reverb);
  }

  start(): void {
    if (this.timer !== null) return;
    this.nextBarTime = this.context.currentTime + 0.15;
    this.timer = window.setInterval(() => this.schedule(), 140);
    this.schedule();
  }

  stop(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    const now = this.context.currentTime;
    // After a background-tab stall, resume from the present instead of bursting.
    if (this.nextBarTime < now - 0.2) this.nextBarTime = now + 0.1;
    while (this.nextBarTime < now + LOOKAHEAD) {
      this.playBar(this.nextBarTime, this.bar++);
      this.nextBarTime += BAR;
    }
  }

  private playBar(time: number, bar: number): void {
    const chord = PROGRESSION[Math.floor(bar / 2) % PROGRESSION.length]!;
    const firstBar = bar % 2 === 0;

    if (firstBar) {
      this.pad(time, chord.keys, BAR * 2);
      this.bass(time, chord.bass, BAR * 1.7);
      chord.keys.forEach((note, i) => this.rhodes(time + i * 0.045 + Math.random() * 0.01, note, 0.075, 3.6));
    } else {
      // A softer, swung re-voicing.
      chord.keys.slice(1).forEach((note, i) => this.rhodes(time + BEAT * 1.55 + i * 0.03, note, 0.042, 2.4));
      if (Math.random() < 0.5) this.bass(time + BEAT * 2.5, chord.bass + 7, BEAT);
    }

    let beat = 1 + Math.floor(Math.random() * 2) * 0.5;
    while (beat < 3.8) {
      if (Math.random() < 0.24) this.rhodes(time + beat * BEAT + (beat % 1 ? 0.05 : 0), MELODY[Math.floor(Math.random() * MELODY.length)]!, 0.032, 2);
      beat += 0.5;
    }
  }

  /** Two-operator FM: a bell-like attack that mellows into a sine. */
  private rhodes(time: number, midi: number, level: number, duration: number): void {
    const ctx = this.context;
    const frequency = hz(midi);
    const carrier = ctx.createOscillator();
    carrier.frequency.value = frequency;
    carrier.detune.value = (Math.random() - 0.5) * 7;
    const modulator = ctx.createOscillator();
    modulator.frequency.value = frequency;
    const index = ctx.createGain();
    index.gain.setValueAtTime(frequency * 1.3, time);
    index.gain.exponentialRampToValueAtTime(frequency * 0.12, time + 0.9);
    modulator.connect(index).connect(carrier.frequency);

    const amp = ctx.createGain();
    amp.gain.setValueAtTime(0, time);
    amp.gain.linearRampToValueAtTime(level, time + 0.012);
    amp.gain.setTargetAtTime(0, time + 0.05, duration / 3.2);
    carrier.connect(amp).connect(this.bus);

    for (const osc of [carrier, modulator]) {
      osc.start(time);
      osc.stop(time + duration * 1.4);
    }
  }

  private pad(time: number, notes: number[], duration: number): void {
    const ctx = this.context;
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 850;
    const amp = ctx.createGain();
    amp.gain.setValueAtTime(0, time);
    amp.gain.linearRampToValueAtTime(0.017, time + 2.2);
    amp.gain.setValueAtTime(0.017, time + duration - 0.8);
    amp.gain.linearRampToValueAtTime(0, time + duration + 1.6);
    filter.connect(amp).connect(this.bus);
    for (const note of notes) {
      for (const detune of [-8, 8]) {
        const osc = ctx.createOscillator();
        osc.type = 'triangle';
        osc.frequency.value = hz(note);
        osc.detune.value = detune;
        osc.connect(filter);
        osc.start(time);
        osc.stop(time + duration + 1.8);
      }
    }
  }

  private bass(time: number, midi: number, duration: number): void {
    const ctx = this.context;
    const osc = ctx.createOscillator();
    osc.frequency.value = hz(midi);
    const amp = ctx.createGain();
    amp.gain.setValueAtTime(0, time);
    amp.gain.linearRampToValueAtTime(0.11, time + 0.05);
    amp.gain.setTargetAtTime(0, time + duration * 0.6, duration / 4);
    osc.connect(amp).connect(this.bus);
    osc.start(time);
    osc.stop(time + duration * 1.8);
  }
}
