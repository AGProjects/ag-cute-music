package com.agprojects.cutemusic;

// What an mp3's first frame tells of the samples its encoder put before the music (Xing/Info, LAME's tag): players
// differ in leaving them out, and those playing together must mean the same place by the same time.
//
// Android's decoder gives the encoder's own timeline (its 529 samples of decoding delay left out): the music begins
// at `delay` of it. The desktops (mpg123) leave the delay out when the tag is LAME's, else begin 529 samples before
// that timeline; a phone leading (ExoPlayer) leaves it out whenever it is told.

final class Mp3Head {

    static final int DECODER = 529;

    final boolean tagged, lame;
    final int delay, padding, frames, samples;      // samples: a frame's

    private Mp3Head(boolean tagged, boolean lame, int delay, int padding, int frames, int samples) {
        this.tagged = tagged;
        this.lame = lame;
        this.delay = delay;
        this.padding = padding;
        this.frames = frames;
        this.samples = samples;
    }

    /** Samples to take from Android's timeline to have the leader's */
    int shift(boolean phone) {
        if (lame || (phone && tagged)) return delay;
        return phone ? 0 : -DECODER;
    }

    /** The music's length in samples, as the leader plays it; 0: to the end */
    long length(boolean phone) {
        return (lame || (phone && tagged)) && frames > 0 ? (long) frames * samples - delay - padding : 0;
    }

    /** Where the first frame is: after the ID3 tag at the beginning (10 bytes of it read) */
    static long start(byte[] b) {
        if (b.length < 10 || b[0] != 'I' || b[1] != 'D' || b[2] != '3') return 0;
        return 10 + ((b[6] & 127) << 21 | (b[7] & 127) << 14 | (b[8] & 127) << 7 | (b[9] & 127))
            + ((b[5] & 16) != 0 ? 10 : 0);
    }

    /** From the file's first frame on (a few KB) */
    static Mp3Head parse(byte[] b, int length) {
        for (int i = 0; i + 4 < length; i++) {
            if ((b[i] & 255) != 255 || (b[i + 1] & 0xe6) != 0xe2) continue;         // (layer III)
            boolean one = (b[i + 1] & 24) == 24, mono = (b[i + 3] & 192) == 192;
            int samples = one ? 1152 : 576;
            int at = i + 4 + (one ? (mono ? 17 : 32) : (mono ? 9 : 17));
            if (at + 8 > length) break;
            String id = text(b, at, 4);
            if (!id.equals("Xing") && !id.equals("Info")) return new Mp3Head(false, false, 0, 0, 0, samples);
            int flags = number(b, at + 4, 4), p = at + 8, frames = 0;
            if ((flags & 1) != 0) {
                frames = number(b, p, 4);
                p += 4;
            }
            if ((flags & 2) != 0) p += 4;
            if ((flags & 4) != 0) p += 100;
            if ((flags & 8) != 0) p += 4;
            if (p + 24 > length) break;
            int both = number(b, p + 21, 3);
            return new Mp3Head(both != 0, text(b, p, 4).equals("LAME"), both >> 12, both & 4095, frames, samples);
        }
        return new Mp3Head(false, false, 0, 0, 0, 1152);
    }

    private static String text(byte[] b, int at, int n) {
        StringBuilder s = new StringBuilder();
        for (int i = 0; i < n; i++) s.append((char) (b[at + i] & 255));
        return s.toString();
    }

    private static int number(byte[] b, int at, int n) {
        int v = 0;
        for (int i = 0; i < n; i++) v = v << 8 | b[at + i] & 255;
        return v;
    }
}
