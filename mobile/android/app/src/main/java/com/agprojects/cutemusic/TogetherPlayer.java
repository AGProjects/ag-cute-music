package com.agprojects.cutemusic;

// Android's side of playing together (TogetherEngine): the songs decoded (MediaExtractor, MediaCodec), each from its
// very file (the phone's, or fetched: RemoteFile), and the output (an AudioTrack: its timestamps tell when each frame
// is heard, its own delay counted).

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioTimestamp;
import android.media.AudioTrack;
import android.media.MediaCodec;
import android.media.MediaDataSource;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.util.Log;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

class TogetherPlayer implements TogetherEngine.Platform {

    private static final String TAG = "Together";

    interface Listener {
        void told(String status, double off);

        void log(String text);
    }

    private final Context context;
    private final boolean phone;                    // whether the leader is a phone (Mp3Head)
    private final Listener listener;
    private final File folder;
    private final Map<String, RemoteFile> files = new LinkedHashMap<>(8, 0.75f, true);

    // the output chosen for the phone's music (AudioOutput.kt), null: Android's choice
    private static volatile AudioDeviceInfo preferred;
    private static volatile Track current;

    TogetherPlayer(Context context, boolean phone, Listener listener) {
        this.context = context;
        this.phone = phone;
        this.listener = listener;
        folder = new File(context.getCacheDir(), "together");
        File[] old = folder.listFiles();            // (left by a run before)
        if (old != null) for (File file : old) file.delete();
    }

    static void route(AudioDeviceInfo device) {
        preferred = device;
        Track track = current;
        if (track != null) track.track.setPreferredDevice(device);
    }

    @Override
    public void told(String status, double off) {
        listener.told(status, off);
    }

    @Override
    public void log(String text) {
        listener.log(text);
    }

    private static boolean remote(TogetherEngine.Song song) {
        return !song.urls.isEmpty() && song.urls.get(0).startsWith("http");
    }

    private RemoteFile fetched(TogetherEngine.Song song) {
        synchronized (files) {
            RemoteFile file = files.get(song.key);
            if (file == null) {
                file = new RemoteFile(new File(folder, Integer.toHexString(song.key.hashCode()) + "-" + System.nanoTime()), song.urls);
                files.put(song.key, file);
                log("fetching " + song.key.substring(song.key.indexOf('\n') + 1) + " from " + song.urls.get(0).replaceAll("[?].*", ""));
            }
            file.start();
            return file;
        }
    }

    private int told;       // (which list of songs is the last)

    /** The song playing fetched, then the next one; the older ones let go */
    @Override
    public void ahead(List<TogetherEngine.Song> songs) {
        List<String> wanted = new ArrayList<>();
        List<TogetherEngine.Song> coming = new ArrayList<>();
        for (TogetherEngine.Song song : songs) {
            wanted.add(song.key);
            if (remote(song) && wanted.size() <= 2) coming.add(song);
        }
        int mine;
        synchronized (files) {
            mine = ++told;
            List<String> old = new ArrayList<>();
            for (String key : files.keySet()) if (!wanted.contains(key)) old.add(key);
            for (int i = 0; i < old.size() - 1; i++) files.remove(old.get(i)).close();
        }
        if (coming.isEmpty()) return;
        Thread thread = new Thread(() -> {
            for (TogetherEngine.Song song : coming) {
                RemoteFile file;
                synchronized (files) {
                    if (mine != told) return;
                    file = fetched(song);
                }
                for (int i = 0; i < 600 && !file.complete(); i++) {     // (one at a time)
                    try {
                        Thread.sleep(500);
                    } catch (InterruptedException e) {
                        return;
                    }
                    synchronized (files) {
                        if (mine != told) return;
                    }
                }
            }
        }, "together ahead");
        thread.setDaemon(true);
        thread.start();
    }

    void close() {
        synchronized (files) {
            told++;
            for (RemoteFile file : files.values()) file.close();
            files.clear();
        }
    }

    // ---- a song's bytes

    private static final class FetchedSource extends MediaDataSource {
        private final RemoteFile file;

        FetchedSource(RemoteFile file) {
            this.file = file;
        }

        @Override
        public int readAt(long position, byte[] buffer, int offset, int size) throws IOException {
            return file.readAt(position, buffer, offset, size);
        }

        @Override
        public long getSize() throws IOException {
            return file.length();
        }

        @Override
        public void close() {
            // (kept: another decoder of the same song may read it)
        }
    }

    private static final class LocalSource extends MediaDataSource {
        private final ParcelFileDescriptor descriptor;
        private final FileInputStream stream;

        LocalSource(ParcelFileDescriptor descriptor) {
            this.descriptor = descriptor;
            stream = new FileInputStream(descriptor.getFileDescriptor());
        }

        @Override
        public int readAt(long position, byte[] buffer, int offset, int size) throws IOException {
            return size == 0 ? 0 : stream.getChannel().read(ByteBuffer.wrap(buffer, offset, size), position);
        }

        @Override
        public long getSize() throws IOException {
            return stream.getChannel().size();
        }

        @Override
        public void close() throws IOException {
            stream.close();
            descriptor.close();
        }
    }

    private MediaDataSource source(TogetherEngine.Song song) throws IOException {
        if (song.urls.isEmpty()) throw new IOException("not known where it is");
        if (remote(song)) return new FetchedSource(fetched(song));
        String url = song.urls.get(0);
        ParcelFileDescriptor descriptor = url.startsWith("/")
            ? ParcelFileDescriptor.open(new File(url), ParcelFileDescriptor.MODE_READ_ONLY)
            : context.getContentResolver().openFileDescriptor(Uri.parse(url), "r");
        if (descriptor == null) throw new IOException("cannot open " + url);
        return new LocalSource(descriptor);
    }

    @Override
    public TogetherEngine.Sound open(TogetherEngine.Song song, double at) throws IOException {
        return new Decoder(source(song), at, phone);
    }

    // ---- the decoder

    private static final class Decoder implements TogetherEngine.Sound {
        private final MediaDataSource source;
        private final MediaExtractor extractor = new MediaExtractor();
        private MediaCodec codec;
        private Mp3Head mp3;
        private int rate, channels, encoding = AudioFormat.ENCODING_PCM_16BIT;
        private double duration;

        // decoded ahead by a thread of its own, some 2 s (a file that does not come fast enough: no gap at once)
        private final ArrayDeque<float[]> ready = new ArrayDeque<>();
        private int frames;                     // in there
        private int used;                       // of the first one
        private long next;                      // the next frame read, of the song
        private long left = Long.MAX_VALUE;     // frames to its end, when that is known
        private boolean ended, closed;
        private IOException failure;

        Decoder(MediaDataSource source, double at, boolean phone) throws IOException {
            this.source = source;
            try {
                open(at, phone);
            } catch (IOException | RuntimeException e) {
                release();
                throw e instanceof IOException ? (IOException) e : new IOException(e.toString(), e);
            }
            Thread thread = new Thread(this::decode, "together decoder");
            thread.setDaemon(true);
            thread.start();
            // begun: where it is known
            synchronized (this) {
                long until = System.nanoTime() + 25_000_000_000L;
                while (ready.isEmpty() && !ended && failure == null) {
                    if (System.nanoTime() > until) failure = new IOException("not decoded");
                    else pause(100);
                }
                if (failure != null || ready.isEmpty()) {
                    closed = true;
                    notifyAll();
                    throw failure != null ? failure : new IOException("nothing in it there");
                }
            }
        }

        private void open(double at, boolean phone) throws IOException {
            extractor.setDataSource(source);
            MediaFormat format = null;
            String mime = "";
            for (int i = 0; i < extractor.getTrackCount() && format == null; i++) {
                MediaFormat track = extractor.getTrackFormat(i);
                mime = String.valueOf(track.getString(MediaFormat.KEY_MIME));
                if (!mime.startsWith("audio/")) continue;
                extractor.selectTrack(i);
                format = track;
            }
            if (format == null) throw new IOException("no sound in it");
            rate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE);
            channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
            if (format.containsKey(MediaFormat.KEY_PCM_ENCODING)) encoding = format.getInteger(MediaFormat.KEY_PCM_ENCODING);
            if (format.containsKey(MediaFormat.KEY_DURATION)) duration = format.getLong(MediaFormat.KEY_DURATION) / 1e6;
            int shift = 0;                      // samples of Android's timeline before the song's own begins
            if (mime.equals("audio/mpeg")) {
                byte[] head = new byte[8192];
                read(0, head, 10);
                int got = read(Mp3Head.start(head), head, head.length);
                mp3 = Mp3Head.parse(head, got);
                shift = mp3.shift(phone);
                if (mp3.length(phone) > 0) duration = (double) mp3.length(phone) / rate;
            } else if (format.containsKey("encoder-delay")) {
                shift = format.getInteger("encoder-delay");
            }
            // (its beginning is cut here, by its place: Android would cut it wherever the decoding begins)
            if (format.containsKey("encoder-delay")) format.setInteger("encoder-delay", 0);
            if (format.containsKey("encoder-padding")) format.setInteger("encoder-padding", 0);
            if (mime.equals("audio/flac")) format.setInteger(MediaFormat.KEY_PCM_ENCODING, AudioFormat.ENCODING_PCM_FLOAT);
            long from = (long) ((at + (double) shift / rate) * 1e6);
            if (from > 100000) {
                if (mp3 != null) {
                    // an mp3's places are guessed by a seek: its frames counted instead, to a little before
                    while (extractor.getSampleTime() >= 0 && extractor.getSampleTime() < from - 300000) {
                        if (!extractor.advance()) break;
                    }
                } else {
                    extractor.seekTo(from, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
                }
            }
            this.shift = shift;
            this.wanted = at;
            codec = MediaCodec.createDecoderByType(mime);
            codec.configure(format, null, null, 0);
            codec.start();
        }

        private int shift;
        private double wanted;

        private int read(long position, byte[] into, int count) throws IOException {
            int got = 0;
            while (got < count) {
                int n = source.readAt(position + got, into, got, count - got);
                if (n <= 0) break;
                got += n;
            }
            return got;
        }

        private void decode() {
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            boolean fed = false, done = false, begun = false;
            int warming = mp3 != null && extractor.getSampleTime() > 0 ? 2 : 0;   // (an mp3 frame needs those before it)
            try {
                while (!done) {
                    synchronized (this) {
                        while (!closed && frames > rate * 2) pause(200);
                        if (closed) break;
                    }
                    if (!fed) {
                        int input = codec.dequeueInputBuffer(5000);
                        if (input >= 0) {
                            ByteBuffer buffer = codec.getInputBuffer(input);
                            int size = buffer == null ? -1 : extractor.readSampleData(buffer, 0);
                            if (size < 0) {
                                codec.queueInputBuffer(input, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                                fed = true;
                            } else {
                                codec.queueInputBuffer(input, 0, size, Math.max(0, extractor.getSampleTime()), 0);
                                extractor.advance();
                            }
                        }
                    }
                    int output = codec.dequeueOutputBuffer(info, 5000);
                    if (output == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                        changed(codec.getOutputFormat());
                    } else if (output >= 0) {
                        if (!begun && info.size > 0) changed(codec.getOutputFormat());
                        ByteBuffer buffer = codec.getOutputBuffer(output);
                        float[] sound = buffer == null || info.size <= 0 ? null : floats(buffer, info);
                        codec.releaseOutputBuffer(output, false);
                        done = (info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                        if (sound != null && warming > 0) {
                            warming--;
                            sound = null;
                        }
                        if (sound != null && sound.length > 0) {
                            long frame = Math.round(info.presentationTimeUs * rate / 1e6) - shift;
                            begun = add(sound, frame, begun) || begun;
                        }
                    }
                }
            } catch (RuntimeException e) {
                Log.w(TAG, "decoder", e);
                synchronized (this) {
                    if (!closed) failure = new IOException(e.toString(), e);
                }
            }
            synchronized (this) {
                ended = true;
                notifyAll();
            }
            release();
        }

        private void changed(MediaFormat format) {
            synchronized (this) {
                rate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                encoding = format.containsKey(MediaFormat.KEY_PCM_ENCODING)
                    ? format.getInteger(MediaFormat.KEY_PCM_ENCODING) : AudioFormat.ENCODING_PCM_16BIT;
            }
        }

        // true: taken; the first ones left out up to where it was asked for (and what is before the song's beginning)
        private synchronized boolean add(float[] sound, long frame, boolean begun) {
            int count = sound.length / 2, from = 0;
            if (!begun) {
                long first = Math.max(0, (long) (wanted * rate));
                if (frame + count <= first) return false;
                from = (int) Math.max(0, first - frame);
                next = frame + from;
                long length = mp3 != null && duration > 0 && mp3.frames > 0 ? Math.round(duration * rate) : 0;
                if (length > 0 && mp3.tagged) left = Math.max(0, length - next);
            }
            int taken = (int) Math.min(count - from, left);
            if (left != Long.MAX_VALUE) left -= taken;
            if (taken > 0) {
                ready.addLast(from == 0 && taken == count ? sound : java.util.Arrays.copyOfRange(sound, from * 2, (from + taken) * 2));
                frames += taken;
                notifyAll();
            }
            return true;
        }

        private float[] floats(ByteBuffer buffer, MediaCodec.BufferInfo info) {
            buffer.position(info.offset);
            buffer.limit(info.offset + info.size);
            ByteBuffer b = buffer.slice().order(ByteOrder.nativeOrder());
            int bytes = encoding == AudioFormat.ENCODING_PCM_FLOAT || encoding == 22 ? 4 : encoding == 21 ? 3
                : encoding == AudioFormat.ENCODING_PCM_8BIT ? 1 : 2;
            int count = info.size / (bytes * channels);
            float[] sound = new float[count * 2];
            for (int f = 0; f < count; f++) {
                for (int c = 0; c < channels; c++) {
                    float v;
                    if (bytes == 2) {
                        v = b.getShort() / 32768f;
                    } else if (bytes == 1) {
                        v = ((b.get() & 255) - 128) / 128f;
                    } else if (bytes == 3) {
                        int low = b.get() & 255, middle = b.get() & 255;
                        v = (b.get() << 16 | middle << 8 | low) / 8388608f;
                    } else if (encoding == 22) {
                        v = b.getInt() / 2147483648f;
                    } else {
                        v = b.getFloat();
                    }
                    if (c < 2) sound[f * 2 + c] = v;
                    if (channels == 1) sound[f * 2 + 1] = v;
                }
            }
            return sound;
        }

        private void pause(long ms) {
            try {
                wait(ms);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                closed = true;
            }
        }

        // the codec, the extractor, the file let go of, by the decoder's thread
        private void release() {
            try {
                if (codec != null) codec.release();
            } catch (RuntimeException e) {
                Log.w(TAG, "codec", e);
            }
            extractor.release();
            try {
                source.close();
            } catch (IOException e) {
                // (closed)
            }
        }

        @Override
        public synchronized int rate() {
            return rate;
        }

        @Override
        public synchronized double position() {
            return (double) next / rate;
        }

        @Override
        public double duration() {
            return duration;
        }

        @Override
        public synchronized int read(float[] into, int offset, int max) throws IOException {
            float[] first = ready.peekFirst();
            if (first == null) {
                if (failure != null) throw failure;
                return ended ? -1 : 0;
            }
            int n = Math.min(max, first.length / 2 - used);
            System.arraycopy(first, used * 2, into, offset, n * 2);
            used += n;
            next += n;
            frames -= n;
            if (used * 2 >= first.length) {
                ready.removeFirst();
                used = 0;
            }
            notifyAll();
            return n;
        }

        @Override
        public synchronized void close() {
            closed = true;
            ready.clear();
            notifyAll();
        }
    }

    // ---- the output

    @Override
    public TogetherEngine.Output output(int rate) throws IOException {
        Track track = new Track(rate);
        current = track;
        return track;
    }

    private final class Track implements TogetherEngine.Output {
        final AudioTrack track;
        private final int rate;
        private final AudioTimestamp stamp = new AudioTimestamp();
        private boolean closed;

        Track(int rate) throws IOException {
            this.rate = rate;
            int format = AudioFormat.ENCODING_PCM_FLOAT, mask = AudioFormat.CHANNEL_OUT_STEREO;
            int least = AudioTrack.getMinBufferSize(rate, mask, format);
            if (least <= 0) throw new TogetherEngine.OutputLost("no output at " + rate + " Hz");
            try {
                track = new AudioTrack.Builder()
                    .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
                    .setAudioFormat(new AudioFormat.Builder().setEncoding(format).setSampleRate(rate)
                        .setChannelMask(mask).build())
                    .setBufferSizeInBytes(Math.max(least * 2, rate / 4 * 8))
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .build();
            } catch (RuntimeException e) {
                throw new TogetherEngine.OutputLost(e.toString());
            }
            if (preferred != null) track.setPreferredDevice(preferred);
            track.play();
            log("output at " + rate + " Hz, " + track.getBufferSizeInFrames() * 1000 / rate + " ms buffer"
                + (preferred != null ? ", on " + preferred.getProductName() : ""));
        }

        @Override
        public int rate() {
            return rate;
        }

        @Override
        public void write(float[] stereo, int frames) throws IOException {
            int done = 0;
            while (done < frames * 2) {
                int n = track.write(stereo, done, frames * 2 - done, AudioTrack.WRITE_BLOCKING);
                if (n <= 0) throw new TogetherEngine.OutputLost("write: " + n);
                done += n;
            }
        }

        @Override
        public double[] heard() {
            return track.getTimestamp(stamp) ? new double[] {stamp.framePosition, stamp.nanoTime / 1e9} : null;
        }

        @Override
        public void close() {
            if (closed) return;
            closed = true;
            if (current == this) current = null;
            try {
                track.pause();
                track.flush();
            } catch (RuntimeException e) {
                // (gone)
            }
            track.release();
        }
    }
}
