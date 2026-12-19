package com.agprojects.cutemusic;

// This phone playing along with the player it follows (doc/player-sync.md part 3; on a computer: cutemusic/
// together.py): the same songs, from the same files, each sample when the leader plays it.
//
// - Two threads. "together look" asks the leader where it is (GET /player/position, 4 times a second and when told
//   news: LeaderClock). "together sound" writes the song into the output a little ahead (its buffer), knowing from the
//   output's timestamps when the next frame written will be heard: where the leader will be then is the place of the
//   song to write. A difference is eased in by Stretch (0.4 % at most, 1 % when far), a large one (a seek) opens the
//   song again there.
// - The next song begins where this one ends, in the same output: no gap.
// - Its decoder and its output are Android's (TogetherPlayer), given by a Platform: none of Android in here, so that
//   it runs on a computer too, against the desktop's player (tested so).
//
// Times in seconds, of System.nanoTime (Android's output timestamps are told in it).

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.ConnectException;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class TogetherEngine {

    /** A song of the leader's queue: its library and path there, where its file is (tried in turn) */
    static final class Song {
        final String key;
        final List<String> urls;

        Song(String library, String path, List<String> urls) {
            this.key = key(library, path);
            this.urls = urls;
        }

        static String key(String library, String path) {
            return library + "\n" + path;
        }
    }

    /** The song decoded, stereo floats, from where it was opened */
    interface Sound extends Stretch.Frames {
        int rate();

        /** Where its next frame is in the song (s) */
        double position();

        /** Its length (s), 0: not known */
        double duration();

        void close();
    }

    interface Output {
        int rate();

        /** Written into its buffer, waiting for room */
        void write(float[] stereo, int frames) throws IOException;

        /** {the frames heard, the time (s) that was}; null: not known yet */
        double[] heard();

        void close();
    }

    /** The output gone (unplugged, taken by the system): another one opened */
    @SuppressWarnings("serial")
    static final class OutputLost extends IOException {
        OutputLost(String why) {
            super(why);
        }
    }

    interface Platform {
        /** Opened at (a little before) a place of it; waits for what it needs of the file */
        Sound open(Song song, double at) throws IOException;

        Output output(int rate) throws IOException;

        /** The songs coming: fetched ahead, the others forgotten */
        void ahead(List<Song> songs);

        /** off: how far from the leader (s) */
        void told(String status, double off);

        void log(String text);
    }

    private static final double SLEW = 0.004, HURRY = 0.01;     // the song's speed at most this off; more than FAR off
    private static final double FAR = 0.010, EASE = 2.5, FINE = 0.002, FINE_EASE = 8;
    private static final double IN_SYNC = 0.015;
    private static final double POLL = 0.25, LOST = 10;

    private final Platform platform;
    private final String name, host;
    private final int port;
    private final LeaderClock clock = new LeaderClock();        // (guarded by this)
    private volatile boolean stopped;
    private volatile double delay;                              // s this output is told to play later
    private volatile float volume = 1;
    private List<Song> songs = new ArrayList<>();
    private final Object news = new Object();
    private boolean nudged;

    // what the leader does, as last looked (guarded by this)
    private String state = "";          // playing, paused, or why nothing can be played: its status
    private String leading;             // the song it plays
    private double by;                  // s its own output is told to be later

    TogetherEngine(Platform platform, String name, String host, int port) {
        this.platform = platform;
        this.name = name;
        this.host = host;
        this.port = port;
    }

    void start() {
        for (Runnable work : new Runnable[] {this::look, this::sound}) {
            Thread thread = new Thread(work, "together");
            thread.setDaemon(true);
            thread.start();
        }
    }

    void stop() {
        stopped = true;
        nudge();
        synchronized (this) {
            notifyAll();
        }
    }

    boolean running() {
        return !stopped;
    }

    void setDelay(double seconds) {
        delay = seconds;
    }

    /** The gain, 0..1 */
    void setVolume(float gain) {
        volume = gain;
    }

    /** The song playing and those after it */
    void setSongs(List<Song> list) {
        synchronized (this) {
            songs = new ArrayList<>(list);
            notifyAll();
        }
        platform.ahead(list);
        nudge();
    }

    /** The leader told something: asked at once */
    void nudge() {
        synchronized (news) {
            nudged = true;
            news.notifyAll();
        }
    }

    static double now() {
        return System.nanoTime() / 1e9;
    }

    // ---- the leader

    private void rest(double seconds) {
        long until = System.nanoTime() + (long) (seconds * 1e9);
        synchronized (news) {
            while (!nudged && !stopped) {
                long left = (until - System.nanoTime()) / 1000000;
                if (left <= 0) break;
                try {
                    news.wait(left);
                } catch (InterruptedException e) {
                    break;
                }
            }
            nudged = false;
        }
    }

    private synchronized void leader(String now, String song) {
        state = now;
        if (song != null) leading = song;
        if (!now.equals("playing")) clock.clear();
        notifyAll();
    }

    private void look() {
        Socket socket = null;
        InputStream in = null;
        double heard = now(), starting = 0;
        int burst = LeaderClock.BURST;
        while (!stopped) {
            try {
                if (socket == null) {
                    socket = new Socket();
                    socket.setTcpNoDelay(true);
                    socket.setSoTimeout(2000);
                    socket.connect(new InetSocketAddress(host, port), 2000);
                    in = new BufferedInputStream(socket.getInputStream());
                }
                byte[] request = ("GET /player/position HTTP/1.1\r\nHost: " + host + "\r\n\r\n").getBytes("ISO-8859-1");
                double sent = now();
                socket.getOutputStream().write(request);
                socket.getOutputStream().flush();
                String[] close = new String[1];
                double[] arrived = new double[1];
                String body = answer(in, close, arrived);
                if (close[0] != null) {
                    socket.close();
                    socket = null;
                }
                heard = now();
                if (body == null) {
                    leader(name + " cannot lead yet", null);
                    rest(5);
                    continue;
                }
                JSONObject look = new JSONObject(body);
                if (!look.has("mono")) {
                    leader(name + " needs the same version", null);
                    rest(5);
                    continue;
                }
                if (look.optBoolean("sonos")) {
                    leader(name + " plays on Sonos", null);
                    rest(1);
                    continue;
                }
                String now = look.optString("state");
                if (!now.equals("playing")) {
                    if (starting == 0) starting = heard;
                    // (starting: a seek, another song: what plays goes on meanwhile, not for long)
                    if (!now.equals("starting") || heard - starting > 2) leader("paused", null);
                    else synchronized (this) { clock.clear(); }
                    burst = clockSure() ? 2 : LeaderClock.BURST;
                    rest(now.equals("starting") ? 0.05 : POLL);
                    continue;
                }
                starting = 0;
                JSONArray song = look.optJSONArray("song");
                String key = song == null ? "" : Song.key(song.optString(0), song.optString(1));
                boolean believed;
                synchronized (this) {
                    if (!key.equals(leading)) {
                        clock.clear();
                        burst = clock.sure() ? 2 : LeaderClock.BURST;
                        leading = key;
                        state = "";
                    }
                    believed = clock.add(sent, arrived[0], look.optDouble("pos"), look.optDouble("mono"));
                    by = look.optDouble("by", 0) / 1000;
                    if (believed) burst--;
                    if (believed && burst <= 0) {
                        state = "playing";
                        notifyAll();
                    }
                }
                if (burst > 0 || !believed) Thread.sleep(20);
                else rest(POLL);
            } catch (IOException | JSONException e) {
                if (socket != null) {
                    try {
                        socket.close();
                    } catch (IOException ignored) {
                        // (gone)
                    }
                    socket = null;
                }
                if (e instanceof ConnectException && String.valueOf(e.getMessage()).contains("refused")) {
                    heard = 0;              // (it quit: not a network that comes back)
                }
                if (now() - heard > LOST) leader("lost", null);
                rest(0.5);
            } catch (InterruptedException e) {
                break;
            }
        }
        try {
            if (socket != null) socket.close();
        } catch (IOException ignored) {
            // (gone)
        }
    }

    private synchronized boolean clockSure() {
        return clock.sure();
    }

    // an answer's body; null: not one (404); close[0] set when the connection ends with it; arrived: its first byte
    private static String answer(InputStream in, String[] close, double[] arrived) throws IOException {
        String first = line(in, arrived);
        if (first == null) throw new IOException("closed");
        String[] parts = first.split(" ");
        int status = parts.length > 1 ? Integer.parseInt(parts[1]) : 0, length = -1;
        if (parts[0].equals("HTTP/1.0")) close[0] = "close";
        while (true) {
            String header = line(in, null);
            if (header == null) throw new IOException("closed");
            if (header.isEmpty()) break;
            String lower = header.toLowerCase(java.util.Locale.ROOT);
            if (lower.startsWith("content-length:")) length = Integer.parseInt(lower.substring(15).trim());
            if (lower.startsWith("connection:") && lower.contains("close")) close[0] = "close";
        }
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        for (int i = 0; length < 0 || i < length; i++) {
            int b = in.read();
            if (b < 0) {
                if (length >= 0) throw new IOException("cut");
                break;
            }
            body.write(b);
        }
        return status == 200 ? body.toString("UTF-8") : null;
    }

    private static String line(InputStream in, double[] arrived) throws IOException {
        StringBuilder text = new StringBuilder();
        while (true) {
            int b = in.read();
            if (arrived != null && text.length() == 0) arrived[0] = now();
            if (b < 0) return null;
            if (b == '\n') return text.toString();
            if (b != '\r') text.append((char) b);
        }
    }

    // ---- the sound

    // when each frame written is heard: the time a frame is heard = its number / rate + offset
    private static final class Timeline {
        private final ArrayDeque<Double> offsets = new ArrayDeque<>();
        private double frames = -1, last = Double.NaN;
        private int odd;
        private final int rate;
        double since;       // when its first timestamp came

        Timeline(int rate) {
            this.rate = rate;
        }

        /** A timestamp; true: the output skipped (it had nothing to play): what is heard is no longer where it was */
        boolean add(double[] heard) {
            if (heard == null || heard[0] <= 0 || heard[0] == frames) return false;
            if (heard[0] < frames) offsets.clear();
            frames = heard[0];
            if (since == 0) since = now();
            double offset = heard[1] - heard[0] / rate;
            if (offsets.size() >= 5 && Math.abs(offset - LeaderClock.median(offsets)) > 0.02) {
                if (++odd < 3) return false;
                offsets.clear();
                offsets.addLast(offset);
                odd = 0;
                return true;
            }
            odd = 0;
            offsets.addLast(offset);
            if (offsets.size() > 50) offsets.removeFirst();
            return false;
        }

        boolean known() {
            return offsets.size() >= 5 && now() - since > 0.1;
        }

        double when(double frame) {
            return LeaderClock.median(offsets) + frame / rate;
        }
    }

    private String said = "";
    private double saidAt;

    private void tell(String status, double off) {
        boolean another = !status.equals(said);
        if (another) {
            boolean measured = status.equals("in sync") || status.equals("adjusting");
            double[] clocks;
            synchronized (this) {
                clocks = clock.clocks();
            }
            platform.log(status + (measured ? String.format(java.util.Locale.ROOT, " (%+.1f ms, network %.0f ms)", off * 1000,
                clocks == null ? 0 : clocks[1] * 1000) : ""));
        }
        if (another || now() - saidAt > 1) {
            said = status;
            saidAt = now();
            platform.told(status, off);
        }
    }

    private Song find(String key) {
        for (Song song : songs) if (song.key.equals(key)) return song;
        return null;
    }

    private Song after(Song song) {
        for (int i = 0; i + 1 < songs.size(); i++) if (songs.get(i).key.equals(song.key)) return songs.get(i + 1);
        return null;
    }

    private void sound() {
        Output output = null;
        Timeline line = null;
        Sound sound = null, upcoming = null;
        Stretch stretch = null;
        Song song = null, next = null;              // (the one written now; the one after it, opened ahead)
        String before = null;                       // the song written before this one, while the leader is still in it
        double beforeEnd = 0;
        double place = 0;                           // of the song, at the next frame written (s)
        boolean placed = false;                     // the song set where the leader is
        long written = 0;
        double step = 1, failed = 0, lineFrom = 0, lead = 0.6, lostAt = 0;
        float gain = 0;
        Opening opening = null;
        try {
            while (!stopped) {
                try {
                    String status, led;
                    boolean known;
                    double offset = 0;
                    Song playing, following;
                    synchronized (this) {
                        status = state;
                        led = leading;
                        known = clock.known();
                        if (known) offset = clock.offset() + by - delay;
                        playing = led == null ? null : find(led);
                    }
                    if (!status.equals("playing") && !status.isEmpty()) {
                        // nothing to play: all let go of
                        if (output != null) {
                            output.close();
                            output = null;
                        }
                        if (sound != null) sound.close();
                        if (upcoming != null) upcoming.close();
                        if (opening != null) opening.cancel();
                        sound = upcoming = null;
                        opening = null;
                        song = next = null;
                        before = null;
                        tell(status, 0);
                        synchronized (this) {
                            if (!stopped && state.equals(status)) wait(500);
                        }
                        continue;
                    }
                    if (playing == null || (!known && output == null)) {
                        tell("waiting", 0);
                        synchronized (this) {
                            wait(100);
                        }
                        continue;
                    }
                    // which song is to be written: the leader's, unless the next one was begun at this one's end, or this
                    // one is at its end while the leader is in the next one already
                    boolean ahead = song != null && before != null && before.equals(led) && !song.key.equals(led);
                    boolean behind = false;
                    if (song != null && !song.key.equals(led) && !ahead && sound != null && placed) {
                        synchronized (this) {
                            following = after(song);
                        }
                        double length = sound.duration();
                        behind = following != null && following.key.equals(led) && length > 0 && length - place < 1.5;
                    }
                    if (song == null || (!song.key.equals(led) && !ahead && !behind)) {
                        if (sound != null) sound.close();
                        sound = null;
                        placed = false;
                        before = null;
                        if (upcoming != null && next != null && next.key.equals(led)) {
                            sound = upcoming;
                        } else if (upcoming != null) {
                            upcoming.close();
                        }
                        upcoming = null;
                        next = null;
                        if (opening != null && !opening.song.key.equals(led)) {
                            opening.cancel();
                            opening = null;
                        }
                        song = playing;
                        stretch = new Stretch();
                        if (sound != null) place = sound.position();
                    }
                    if (song.key.equals(led)) before = null;
                    // where the leader is in the song written, at a time t: t + offset - origin
                    double origin = ahead ? beforeEnd : 0;

                    if (sound == null) {
                        // opened in a thread of its own (its file may have to come), where the leader will be then
                        if (opening == null) {
                            if (now() - failed < 5 && failed > 0) {
                                synchronized (this) {
                                    wait(200);
                                }
                                continue;
                            }
                            if (!known) {
                                synchronized (this) {
                                    wait(20);
                                }
                                continue;
                            }
                            opening = new Opening(song, Math.max(0, now() + offset - origin + lead));
                            tell("starting", 0);
                        }
                        if (opening.result == null && opening.failure == null) {
                            if (now() - opening.since > 1.5) tell("fetching", 0);
                            if (output != null) {
                                output.write(new float[output.rate() / 50 * 2], output.rate() / 50);     // (silence)
                                written += output.rate() / 50;
                                line.add(output.heard());
                            } else {
                                Thread.sleep(10);
                            }
                            continue;
                        }
                        if (opening.failure != null) {
                            platform.log("cannot play " + song.key.replace('\n', ' ') + ": " + opening.failure);
                            tell("cannot play this song", 0);
                            failed = now();
                            opening = null;
                            continue;
                        }
                        failed = 0;
                        sound = opening.result;
                        lead = Math.min(15, Math.max(0.6, (now() - opening.since) * 1.2 + 0.3));   // (a slow one: further ahead)
                        opening = null;
                        stretch = new Stretch();
                        place = sound.position();
                        placed = false;
                    }
                    int rate = sound.rate();
                    if (output != null && output.rate() != rate) {
                        output.close();
                        output = null;
                    }
                    if (output == null) {
                        output = platform.output(rate);
                        line = new Timeline(rate);
                        written = 0;
                        lineFrom = now();
                        gain = 0;
                        placed = false;
                    }
                    int block = rate / 50;
                    float[] data = new float[block * 2];
                    if (line.add(output.heard())) placed = false;
                    if (!line.known() || !known) {
                        if (!known && placed) {
                            // (the leader starts another song, seeks: what is written goes on)
                            int n = stretch.process(sound, data, 0, block, 1);
                            place += (double) n / rate;
                            if (n == 0 && stretch.ended()) Thread.sleep(5);
                            gain = louder(data, n, gain, rate);
                            output.write(data, n);
                            written += n;
                            continue;
                        }
                        // the output is begun with silence, until it tells when its frames are heard
                        output.write(data, block);
                        written += block;
                        if (!line.known() && now() - lineFrom > 5) {
                            tell("the output does not tell its time", 0);
                            Thread.sleep(50);
                        }
                        continue;
                    }
                    double when = Math.max(line.when(written), now());     // the next frame written: heard then
                    double off = when + offset - origin - place;
                    if (behind) off = 0;
                    int from = 0;
                    if (!placed) {
                        if (off > 3 || off < -20) {          // (too far from where it was opened)
                            platform.log(String.format(java.util.Locale.ROOT, "%+.0f ms apart: opened again there", off * 1000));
                            sound.close();
                            sound = null;
                            continue;
                        }
                        if (off >= 0) {
                            stretch.skip(off * rate);
                            place += off;
                        } else {
                            // the song begins within this block, or a later one: silence until then
                            double wait = -off * rate;
                            if (wait >= block) {
                                output.write(data, block);
                                written += block;
                                continue;
                            }
                            from = (int) Math.ceil(wait);
                            stretch.skip(from - wait);
                            place += (from - wait) / rate;
                        }
                        placed = true;
                        gain = 0;
                        step = 1;
                        off = 0;
                    } else if (Math.abs(off) > LeaderClock.APART) {
                        platform.log(String.format(java.util.Locale.ROOT, "%+.0f ms apart: started again there", off * 1000));
                        tell("starting", 0);
                        if (off < 0 || off > 1) {
                            sound.close();
                            sound = null;
                        }
                        placed = false;
                        continue;
                    } else {
                        double most = Math.abs(off) > FAR ? HURRY : SLEW;
                        step = 1 + Math.max(-most, Math.min(most, off / (Math.abs(off) > FINE ? EASE : FINE_EASE)));
                        if (Math.abs(off) < 0.0003) step = 1;
                    }
                    int n = stretch.process(sound, data, from, block - from, step);
                    place += n * step / rate;
                    if (from + n < block && stretch.ended()) {
                        // its end: the next one from there on, in the same block
                        beforeEnd = origin + place;
                        if (next != null && upcoming != null && upcoming.rate() == rate) {
                            before = ahead ? before : song.key;
                            if (!before.equals(led)) before = null;         // (the leader is in the next one already)
                            if (before == null) beforeEnd = 0;
                            sound.close();
                            sound = upcoming;
                            song = next;
                            upcoming = null;
                            next = null;
                            Stretch fresh = new Stretch();
                            place = sound.position();
                            int more = fresh.process(sound, data, from + n, block - from - n, step);
                            place += more * step / rate;
                            n += more;
                            stretch = fresh;
                            if (before == null && !song.key.equals(led)) placed = false;
                        } else if (n == 0) {
                            // nothing after it yet: silence until the leader tells
                            output.write(new float[block * 2], block);
                            written += block;
                            continue;
                        }
                    } else if (n == 0) {
                        Thread.sleep(5);                    // (its file does not come fast enough)
                        if (line.when(written) < now() + 0.02) {
                            output.write(data, block);
                            written += block;
                            placed = false;
                            tell("fetching", 0);
                        }
                        continue;
                    }
                    gain = louder(data, from + n, gain, rate);
                    output.write(data, from + n);
                    written += from + n;
                    tell(volume == 0 ? "muted" : Math.abs(off) < IN_SYNC ? "in sync" : "adjusting", off);
                    // the next one opened 15 s before its turn
                    double length = sound == null ? 0 : sound.duration();
                    if (upcoming == null && length > 0 && length - place < 15) {
                        Song wanted;
                        synchronized (this) {
                            wanted = after(song);
                        }
                        if (wanted != null && !wanted.key.equals(song.key) && now() - failed > 5) {
                            if (opening == null) {
                                opening = new Opening(wanted, 0);
                            } else if (opening.result != null && opening.song.key.equals(wanted.key)) {
                                upcoming = opening.result;
                                next = wanted;
                                opening = null;
                            } else if (opening.failure != null || !opening.song.key.equals(wanted.key)) {
                                opening.cancel();
                                opening = null;
                                failed = now();
                            }
                        }
                    } else if (upcoming != null) {
                        Song wanted;
                        synchronized (this) {
                            wanted = after(song);
                        }
                        if (wanted == null || !wanted.key.equals(next.key)) {       // (the queue changed)
                            upcoming.close();
                            upcoming = null;
                            next = null;
                        }
                    }
                } catch (OutputLost e) {
                    platform.log("the output is gone (" + e.getMessage() + ")");
                    if (output != null) output.close();
                    output = null;
                    placed = false;
                    if (now() - lostAt < 2) throw new IOException("the output does not open");
                    lostAt = now();
                    Thread.sleep(300);
                }
            }
        } catch (InterruptedException e) {
            // (stopped)
        } catch (IOException | RuntimeException e) {
            platform.log("stopped: " + e);
            platform.told(String.valueOf(e.getMessage() != null ? e.getMessage() : e), 0);
        } finally {
            stopped = true;
            nudge();
            if (output != null) output.close();
            if (sound != null) sound.close();
            if (upcoming != null) upcoming.close();
            if (opening != null) opening.cancel();
        }
    }

    // the volume, reached within 20 ms (no click at a start, at a change)
    private float louder(float[] data, int frames, float gain, int rate) {
        float wanted = volume, most = 50f / rate;
        for (int i = 0; i < frames; i++) {
            if (gain != wanted) gain = wanted > gain ? Math.min(wanted, gain + most) : Math.max(wanted, gain - most);
            data[i * 2] *= gain;
            data[i * 2 + 1] *= gain;
        }
        return gain;
    }

    private final class Opening {
        final Song song;
        final double since = now();
        volatile Sound result;
        volatile Exception failure;
        private boolean cancelled;

        Opening(Song song, double at) {
            this.song = song;
            Thread thread = new Thread(() -> {
                try {
                    Sound sound = platform.open(song, at);
                    synchronized (this) {
                        if (cancelled) sound.close();
                        else result = sound;
                    }
                } catch (IOException | RuntimeException e) {
                    failure = e;
                }
            }, "together open");
            thread.setDaemon(true);
            thread.start();
        }

        synchronized void cancel() {
            cancelled = true;
            if (result != null) result.close();
        }
    }
}
