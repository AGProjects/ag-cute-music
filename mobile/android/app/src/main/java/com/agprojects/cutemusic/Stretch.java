package com.agprojects.cutemusic;

// Sound played a hair faster or slower (1 % at most), to stay with the leader: each output frame taken from the
// song at its own place, between its samples (a windowed sinc, 32 samples wide). Stereo floats.

final class Stretch {

    /** The song's frames: as many as it has ready, up to max; 0: none now; -1: its end */
    interface Frames {
        int read(float[] into, int offset, int max) throws java.io.IOException;
    }

    private static final int HALF = 16, TAPS = 2 * HALF, PHASES = 512;
    private static final float[] TABLE = new float[(PHASES + 1) * TAPS];

    static {
        for (int p = 0; p <= PHASES; p++) {
            double fraction = (double) p / PHASES, sum = 0;
            double[] row = new double[TAPS];
            for (int t = 0; t < TAPS; t++) {
                double x = t - (HALF - 1) - fraction;
                double sinc = Math.abs(x) < 1e-9 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
                double w = x / HALF;
                double window = Math.abs(w) >= 1 ? 0 : 0.42 + 0.5 * Math.cos(Math.PI * w) + 0.08 * Math.cos(2 * Math.PI * w);
                row[t] = sinc * window;
                sum += row[t];
            }
            for (int t = 0; t < TAPS; t++) TABLE[p * TAPS + t] = (float) (row[t] / sum);
        }
    }

    private final float[] held = new float[2 * 16384];
    private int count;              // frames held
    private int base = HALF - 1;    // the frame the next output is taken at (the ones before it: the filter's)
    private double fraction;        // ... and how far after it, 0..1
    private boolean ended;

    Stretch() {
        count = HALF - 1;           // (silence before the song)
    }

    boolean ended() {
        return ended && base >= count;
    }

    /** Frames of the song left out (a start inside a sample too) */
    void skip(double frames) {
        fraction += frames;
        int whole = (int) Math.floor(fraction);
        base += whole;
        fraction -= whole;
    }

    /** n frames written into out, each step frames of the song after the one before; fewer: the song has no more
     *  ready (ended(): at its end, the rest is for the next one) */
    int process(Frames song, float[] out, int offset, int n, double step) throws java.io.IOException {
        int done = 0;
        while (done < n) {
            while (!ended && base + HALF >= count) {
                compact();
                if (base - (HALF - 1) > count) {            // (a skip past what is held: passed over)
                    base -= count;
                    count = 0;
                    int got = song.read(held, 0, held.length / 2);
                    if (got < 0) ended = true;
                    if (got == 0) return done;
                    if (got > 0 && got <= base - (HALF - 1)) base -= got;
                    else if (got > 0) count = got;
                    continue;
                }
                int got = song.read(held, count * 2, held.length / 2 - count);
                if (got < 0) ended = true;
                if (got == 0) return done;
                if (got > 0) count += got;
            }
            if (base >= count) return done;                  // (its end)
            int o = (offset + done) * 2;
            if (fraction < 1e-9 && step == 1.0) {
                out[o] = held[base * 2];
                out[o + 1] = held[base * 2 + 1];
            } else {
                double phase = fraction * PHASES;
                int p = (int) phase;
                float q = (float) (phase - p);
                int row = p * TAPS, from = base - (HALF - 1);
                float left = 0, right = 0;
                for (int t = 0; t < TAPS; t++) {
                    int f = from + t;
                    if (f < 0 || f >= count) continue;       // (past its end: silence)
                    float c = TABLE[row + t] + q * (TABLE[row + TAPS + t] - TABLE[row + t]);
                    left += c * held[f * 2];
                    right += c * held[f * 2 + 1];
                }
                out[o] = left;
                out[o + 1] = right;
            }
            done++;
            fraction += step;
            while (fraction >= 1) {
                fraction -= 1;
                base++;
            }
        }
        return done;
    }

    private void compact() {
        int from = Math.min(base - (HALF - 1), count);
        if (from > 0) {
            System.arraycopy(held, from * 2, held, 0, (count - from) * 2);
            count -= from;
            base -= from;
        }
    }
}
