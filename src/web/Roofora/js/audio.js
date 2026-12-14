/*
    Roofora - audio.js

    Calm generated sound, no audio files: a slow pentatonic music box over
    a soft pad, birds by day, crickets at night, rain, wind and a distant
    city hum, plus quiet interface sounds. Starts on the first tap (browsers
    need a gesture) and follows the weather and time of day.
*/

const SCALE = [0, 2, 4, 7, 9, 12, 14, 16, 19, 21];
const CHORDS = [[0, 4, 7], [9, 12, 16], [5, 9, 12], [7, 11, 14]];

function mtof(m) {
    return 440 * Math.pow(2, (m - 69) / 12);
}

export class Sound {
    constructor() {
        this.ctx = null;
        this.vol = { music: 0.5, ambience: 0.6, sfx: 0.6 };
        this.nextNote = 0;
        this.nextChord = 0;
        this.chord = 0;
        this.nextBird = 0;
        this.nextCricket = 0;
        this.weather = "clear";
        this.night = 0;
    }

    start() {
        if (this.ctx) {
            if (this.ctx.state === "suspended") {
                this.ctx.resume();
            }
            return;
        }
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) {
            return;
        }
        const ctx = (this.ctx = new AC());
        this.master = ctx.createGain();
        this.master.gain.value = 0.9;
        this.master.connect(ctx.destination);
        this.musicBus = ctx.createGain();
        this.ambBus = ctx.createGain();
        this.sfxBus = ctx.createGain();
        //A soft echo for the music
        const delay = ctx.createDelay(1);
        delay.delayTime.value = 0.42;
        const fb = ctx.createGain();
        fb.gain.value = 0.32;
        const wet = ctx.createGain();
        wet.gain.value = 0.35;
        const lp = ctx.createBiquadFilter();
        lp.type = "lowpass";
        lp.frequency.value = 2600;
        this.musicIn = ctx.createGain();
        this.musicIn.connect(lp);
        lp.connect(this.musicBus);
        lp.connect(delay);
        delay.connect(fb);
        fb.connect(delay);
        delay.connect(wet);
        wet.connect(this.musicBus);
        this.musicBus.connect(this.master);
        this.ambBus.connect(this.master);
        this.sfxBus.connect(this.master);
        //Noise beds: rain, wind, city hum
        const buf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
        const d = buf.getChannelData(0);
        let last = 0;
        for (let i = 0; i < d.length; i++) {
            const w = Math.random() * 2 - 1;
            last = (last + 0.02 * w) / 1.02;
            d[i] = w * 0.6 + last * 3;
        }
        const bed = (type, freq, q) => {
            const src = ctx.createBufferSource();
            src.buffer = buf;
            src.loop = true;
            const f = ctx.createBiquadFilter();
            f.type = type;
            f.frequency.value = freq;
            f.Q.value = q;
            const g = ctx.createGain();
            g.gain.value = 0;
            src.connect(f);
            f.connect(g);
            g.connect(this.ambBus);
            src.start();
            return { g, f };
        };
        this.rainBed = bed("bandpass", 1400, 0.6);
        this.windBed = bed("lowpass", 420, 0.8);
        this.humBed = bed("lowpass", 160, 0.7);
        this.applyVolumes();
    }

    setVolumes(v) {
        Object.assign(this.vol, v);
        this.applyVolumes();
    }

    applyVolumes() {
        if (!this.ctx) {
            return;
        }
        const t = this.ctx.currentTime;
        this.musicBus.gain.setTargetAtTime(this.vol.music * 0.5, t, 0.3);
        this.ambBus.gain.setTargetAtTime(this.vol.ambience * 0.7, t, 0.3);
        this.sfxBus.gain.setTargetAtTime(this.vol.sfx * 0.6, t, 0.05);
    }

    note(midi, when, dur, gain, type = "sine") {
        const ctx = this.ctx;
        const o = ctx.createOscillator();
        const o2 = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = type;
        o2.type = "sine";
        o.frequency.value = mtof(midi);
        o2.frequency.value = mtof(midi + 12);
        const g2 = ctx.createGain();
        g2.gain.value = 0.18;
        o.connect(g);
        o2.connect(g2);
        g2.connect(g);
        g.connect(this.musicIn);
        g.gain.setValueAtTime(0, when);
        g.gain.linearRampToValueAtTime(gain, when + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0008, when + dur);
        o.start(when);
        o2.start(when);
        o.stop(when + dur + 0.05);
        o2.stop(when + dur + 0.05);
    }

    pad(root, when, dur) {
        const ctx = this.ctx;
        for (const iv of CHORDS[this.chord]) {
            const o = ctx.createOscillator();
            o.type = "triangle";
            o.frequency.value = mtof(root + iv);
            const g = ctx.createGain();
            g.gain.setValueAtTime(0, when);
            g.gain.linearRampToValueAtTime(0.018, when + 2.4);
            g.gain.linearRampToValueAtTime(0, when + dur);
            o.connect(g);
            g.connect(this.musicIn);
            o.start(when);
            o.stop(when + dur + 0.1);
        }
    }

    chirp(when) {
        const ctx = this.ctx;
        const n = 2 + Math.floor(Math.random() * 3);
        const base = 2600 + Math.random() * 1400;
        const pan = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
        for (let k = 0; k < n; k++) {
            const t = when + k * (0.09 + Math.random() * 0.05);
            const o = ctx.createOscillator();
            const g = ctx.createGain();
            o.type = "sine";
            o.frequency.setValueAtTime(base, t);
            o.frequency.exponentialRampToValueAtTime(base * (1.2 + Math.random() * 0.4), t + 0.06);
            g.gain.setValueAtTime(0, t);
            g.gain.linearRampToValueAtTime(0.05, t + 0.01);
            g.gain.exponentialRampToValueAtTime(0.0005, t + 0.08);
            o.connect(g);
            if (pan) {
                pan.pan.value = Math.random() * 1.6 - 0.8;
                g.connect(pan);
            } else {
                g.connect(this.ambBus);
            }
            o.start(t);
            o.stop(t + 0.1);
        }
        if (pan) {
            pan.connect(this.ambBus);
        }
    }

    cricket(when) {
        const ctx = this.ctx;
        for (let k = 0; k < 3; k++) {
            const t = when + k * 0.07;
            const o = ctx.createOscillator();
            const g = ctx.createGain();
            o.frequency.value = 4400 + Math.random() * 300;
            g.gain.setValueAtTime(0, t);
            g.gain.linearRampToValueAtTime(0.012, t + 0.01);
            g.gain.linearRampToValueAtTime(0, t + 0.045);
            o.connect(g);
            g.connect(this.ambBus);
            o.start(t);
            o.stop(t + 0.06);
        }
    }

    //Called every frame with the world state
    update(hour, weather, night, speed) {
        if (!this.ctx || this.ctx.state !== "running") {
            return;
        }
        const ctx = this.ctx;
        const now = ctx.currentTime;
        const t = now;
        this.rainBed.g.gain.setTargetAtTime(weather === "rain" ? 0.16 : 0, t, 1.5);
        this.windBed.g.gain.setTargetAtTime(weather === "wind" ? 0.22 : weather === "breezy" ? 0.08 : 0.02, t, 1.5);
        this.humBed.g.gain.setTargetAtTime(0.05 * (1 - night * 0.5), t, 2);
        if (this.vol.music > 0 && now >= this.nextChord) {
            this.chord = (this.chord + 1 + Math.floor(Math.random() * 2)) % CHORDS.length;
            const root = night > 0.5 ? 45 : 48;
            this.pad(root, now + 0.05, 9);
            this.nextChord = now + 8;
        }
        if (this.vol.music > 0 && now >= this.nextNote) {
            const slow = night > 0.5 ? 1.6 : 1;
            if (Math.random() < 0.7) {
                const chordNotes = CHORDS[this.chord];
                const useChord = Math.random() < 0.5;
                const iv = useChord ? chordNotes[Math.floor(Math.random() * 3)] + 12 : SCALE[Math.floor(Math.random() * SCALE.length)];
                const base = night > 0.5 ? 57 : 60;
                this.note(base + iv, now + 0.02, 2.6, 0.07, Math.random() < 0.3 ? "triangle" : "sine");
                if (Math.random() < 0.25) {
                    this.note(base + iv + (Math.random() < 0.5 ? 7 : 4), now + 0.28, 2.2, 0.045);
                }
            }
            this.nextNote = now + (0.9 + Math.random() * 1.8) * slow;
        }
        if (night < 0.3 && weather !== "rain" && now >= this.nextBird) {
            if (Math.random() < 0.6) {
                this.chirp(now + 0.02);
            }
            this.nextBird = now + 2.5 + Math.random() * 7;
        }
        if (night > 0.6 && weather !== "rain" && now >= this.nextCricket) {
            this.cricket(now + 0.02);
            this.nextCricket = now + 0.6 + Math.random() * 1.4;
        }
    }

    play(name) {
        if (!this.ctx || this.ctx.state !== "running" || this.vol.sfx <= 0) {
            return;
        }
        const ctx = this.ctx;
        const t = ctx.currentTime + 0.01;
        const tone = (f, at, dur, g, type = "sine") => {
            const o = ctx.createOscillator();
            const gg = ctx.createGain();
            o.type = type;
            o.frequency.value = f;
            gg.gain.setValueAtTime(0, at);
            gg.gain.linearRampToValueAtTime(g, at + 0.008);
            gg.gain.exponentialRampToValueAtTime(0.0005, at + dur);
            o.connect(gg);
            gg.connect(this.sfxBus);
            o.start(at);
            o.stop(at + dur + 0.02);
        };
        switch (name) {
            case "click":
                tone(880, t, 0.08, 0.08);
                break;
            case "open":
                tone(660, t, 0.1, 0.06);
                tone(990, t + 0.05, 0.12, 0.05);
                break;
            case "place":
                tone(220, t, 0.16, 0.18, "triangle");
                tone(330, t + 0.03, 0.12, 0.06);
                break;
            case "remove":
                tone(300, t, 0.12, 0.12, "triangle");
                tone(200, t + 0.06, 0.14, 0.1, "triangle");
                break;
            case "deny":
                tone(240, t, 0.14, 0.08, "triangle");
                break;
            case "unlock":
                [0, 4, 7, 12].forEach((s, k) => tone(mtof(72 + s), t + k * 0.08, 0.5, 0.07));
                break;
            case "gift":
                [7, 12, 16].forEach((s, k) => tone(mtof(72 + s), t + k * 0.1, 0.6, 0.06));
                break;
            case "join":
                [0, 7, 12, 16, 19].forEach((s, k) => tone(mtof(60 + s), t + k * 0.09, 0.7, 0.07));
                break;
        }
    }
}
