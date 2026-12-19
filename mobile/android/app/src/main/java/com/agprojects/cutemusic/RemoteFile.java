package com.agprojects.cutemusic;

// A song on the LAN read as a file while it comes (the decoder of TogetherPlayer reads at any place of it): fetched
// by ranges into the app's cache, the part asked for first, then the rest, so that playing along begins in the middle
// of a large song at once, and what has come is there when the song is opened again (a seek, a pause). No Android in
// it: tested on a computer.

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.BitSet;
import java.util.List;

final class RemoteFile {

    private static final int BLOCK = 128 * 1024;
    private static final int NEAR = 4;              // blocks ahead of where the download is: waited for, not asked anew
    private static final long PATIENCE = 20000;     // ms a part is waited for

    final File file;
    private final List<String> urls;
    private final BitSet have = new BitSet();
    private RandomAccessFile store;
    private long size = -1;
    private int blocks;
    private int at = -1;            // the block being fetched
    private int wanted = -1;        // the block a reader waits for
    private boolean running, closed;
    private IOException failure;

    RemoteFile(File file, List<String> urls) {
        this.file = file;
        this.urls = urls;
    }

    /** Fetched from now on, in a thread of its own (again after a failure) */
    synchronized void start() {
        if (running || closed || complete()) return;
        running = true;
        failure = null;
        Thread thread = new Thread(this::run, "together file");
        thread.setDaemon(true);
        thread.start();
    }

    synchronized boolean complete() {
        return size >= 0 && have.cardinality() >= blocks;
    }

    synchronized void close() {
        closed = true;
        notifyAll();
        try {
            if (store != null) store.close();
        } catch (IOException e) {
            // (gone)
        }
        file.delete();
    }

    /** Its length (waited for) */
    synchronized long length() throws IOException {
        start();
        long until = now() + PATIENCE;
        while (size < 0) await(until);
        return size;
    }

    private static long now() {
        return System.nanoTime() / 1000000;
    }

    private void await(long until) throws IOException {
        if (closed) throw new IOException("closed");
        if (failure != null) throw failure;
        long left = until - now();
        if (left <= 0) throw new IOException("the song does not come");
        try {
            wait(left);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IOException("interrupted");
        }
    }

    /** As a file's: -1 at its end; waits until that part has come */
    synchronized int readAt(long position, byte[] buffer, int offset, int count) throws IOException {
        long length = length();
        if (position >= length) return -1;
        if (count <= 0) return 0;
        int block = (int) (position / BLOCK);
        long until = now() + PATIENCE;
        while (!have.get(block)) {
            wanted = block;
            start();
            await(until);
        }
        int end = have.nextClearBit(block);         // (as much as is there in a row)
        int n = (int) Math.min(count, Math.min(length, (long) end * BLOCK) - position);
        store.seek(position);
        int read = store.read(buffer, offset, n);
        return read;
    }

    // ---- the download

    private void run() {
        IOException last = null;
        for (String url : urls) {
            last = null;
            for (int attempt = 0; attempt < 3; attempt++) {
                try {
                    while (true) {
                        int block;
                        synchronized (this) {
                            if (closed) return;
                            block = next();
                            if (block < 0) {
                                running = false;
                                notifyAll();
                                return;
                            }
                            at = block;
                        }
                        fetch(url, block);
                        attempt = 0;
                    }
                } catch (NotThere e) {
                    last = e;
                    break;                          // (the next address)
                } catch (IOException e) {
                    last = e;
                    synchronized (this) {
                        if (closed) return;
                    }
                    try {
                        Thread.sleep(300);
                    } catch (InterruptedException i) {
                        break;
                    }
                }
            }
        }
        synchronized (this) {
            running = false;
            failure = last != null ? last : new IOException("no address");
            notifyAll();
        }
    }

    @SuppressWarnings("serial")
    private static final class NotThere extends IOException {
        NotThere(String why) {
            super(why);
        }
    }

    // the block to fetch next: the one waited for, else the first missing after where we are, else the first missing
    private int next() {
        if (size < 0) return 0;
        if (wanted >= 0 && wanted < blocks && !have.get(wanted)) return wanted;
        int from = have.nextClearBit(Math.max(0, at));
        if (from >= blocks) from = have.nextClearBit(0);
        return from < blocks ? from : -1;
    }

    private void fetch(String url, int first) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setConnectTimeout(5000);
        connection.setReadTimeout(10000);
        connection.setRequestProperty("Range", "bytes=" + (long) first * BLOCK + "-");
        connection.setRequestProperty("Accept-Encoding", "identity");
        try {
            int status = connection.getResponseCode();
            if (status != 200 && status != 206) throw new NotThere("HTTP " + status);
            int block = status == 206 ? first : 0;      // (no ranges there: from its beginning)
            long total = connection.getContentLengthLong();
            String range = connection.getHeaderField("Content-Range");
            if (status == 206 && range != null && range.indexOf('/') > 0 && !range.endsWith("*")) {
                total = Long.parseLong(range.substring(range.indexOf('/') + 1).trim());
            } else if (status == 206 && total >= 0) {
                total += (long) first * BLOCK;
            }
            if (total <= 0) throw new NotThere("no length told");
            synchronized (this) {
                if (closed) return;
                if (size < 0) {
                    file.getParentFile().mkdirs();
                    store = new RandomAccessFile(file, "rw");
                    store.setLength(total);
                    size = total;
                    blocks = (int) ((total + BLOCK - 1) / BLOCK);
                    notifyAll();
                } else if (size != total) {
                    throw new NotThere("another file there");
                }
            }
            InputStream in = connection.getInputStream();
            byte[] data = new byte[BLOCK];
            while (block < blocks) {
                int length = (int) Math.min(BLOCK, size - (long) block * BLOCK);
                int got = 0;
                while (got < length) {
                    int n = in.read(data, got, length - got);
                    if (n < 0) throw new IOException("cut");
                    got += n;
                }
                synchronized (this) {
                    if (closed) return;
                    store.seek((long) block * BLOCK);
                    store.write(data, 0, length);
                    have.set(block);
                    notifyAll();
                    block++;
                    at = block;
                    if (status == 200) continue;                                    // (no ranges there: to its end)
                    if (block < blocks && have.get(block)) return;                  // (there already: on from another)
                    if (wanted >= 0 && !have.get(wanted) && (wanted < block || wanted > block + NEAR)) return;
                }
            }
        } finally {
            connection.disconnect();
        }
    }
}
