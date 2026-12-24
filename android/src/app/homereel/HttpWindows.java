package app.homereel;

import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Map;

/**
 * Reads one HTTP file at several places at once, for the native player.
 *
 * The system player keeps a single connection: video and audio sit at different offsets of a large MP4, so after a
 * seek it drops the connection and reconnects dozens of times before it plays. Here a few connections stay open,
 * each reading ahead into its own window in memory, so a read near any of them is answered at once.
 * Plain Java (no Android classes), so it can be tested on a PC. Nothing is written to storage.
 */
final class HttpWindows {
    private static final int STREAMS = 3;               // video, audio, and one spare (index at the end of the file)
    private static final int CAP = 12 << 20;            // bytes held per connection
    private static final int BACK = 1 << 20;            // bytes kept behind the reader
    private static final int SKIP = 768 << 10;          // a read this far past a window waits for it instead of reconnecting

    private final String url;
    private final Map<String, String> headers;
    private final Stream[] streams = new Stream[STREAMS];
    private volatile long size = -1;
    private volatile boolean closed;
    private long clock;
    int connects;                                        // for tests and diagnostics

    HttpWindows(String url, Map<String, String> headers) { this.url = url; this.headers = headers; }

    /** Total size, known after the first connection (-1 before). */
    long size() throws IOException {
        if (size < 0) { byte[] one = new byte[1]; readAt(0, one, 0, 1); }
        return size;
    }

    int readAt(long pos, byte[] dst, int off, int len) throws IOException {
        if (closed) throw new IOException("closed");
        if (len == 0) return 0;
        if (size >= 0 && pos >= size) return -1;
        Stream s;
        synchronized (this) {
            if (closed) throw new IOException("closed");   // checked under the lock: nothing may start after close()
            s = pick(pos);
            s.used = ++clock;
        }
        return s.read(pos, dst, off, len);
    }

    /** The connection whose window holds pos (or will within SKIP bytes); otherwise the least recently used one, moved to pos. */
    private Stream pick(long pos) {
        Stream free = null, oldest = null, dead = null;
        for (int i = 0; i < STREAMS; i++) {
            Stream s = streams[i];
            if (s == null) { if (free == null) free = streams[i] = new Stream(); continue; }
            if (s.covers(pos)) return s;
            if (s.dead()) { if (dead == null) dead = s; continue; }
            if (oldest == null || s.used < oldest.used) oldest = s;
        }
        Stream s = free != null ? free : dead != null ? dead : oldest;   // a failed or finished one before a healthy one
        s.restart(pos);
        return s;
    }

    void close() {
        closed = true;
        synchronized (this) { for (Stream s : streams) if (s != null) s.stop(); }
    }

    private final class Stream {
        private final byte[] buf = new byte[CAP];
        private long start;          // file offset of the first byte held
        private int head, len;       // ring buffer: buf[head] is offset start
        private long want;           // the reader has asked for bytes up to here
        private boolean eof, active;
        private IOException error;
        private int gen;             // changes on every restart, so an old thread stops
        private HttpURLConnection conn;
        long used;

        synchronized boolean covers(long pos) {
            return active && error == null && pos >= start && pos <= start + len + SKIP && !(eof && pos >= start + len && pos < size);
        }

        synchronized boolean dead() { return !active || error != null; }

        synchronized void restart(long pos) {
            stopLocked();
            start = pos; head = 0; len = 0; want = pos; eof = false; error = null; active = true;
            final int my = ++gen;
            Thread t = new Thread(() -> fill(my, pos), "http-window");
            t.setDaemon(true); t.start();
        }

        synchronized void stop() { stopLocked(); }

        private void stopLocked() {
            gen++; active = false;
            final HttpURLConnection c = conn; conn = null;
            if (c != null) new Thread(c::disconnect).start();   // never on the caller's thread (may be the UI thread)
            notifyAll();
        }

        private void fill(int my, long from) {
            byte[] chunk = new byte[64 << 10];
            int tries = 0; long failingSince = 0;
            long at = from;
            while (true) {
                HttpURLConnection c = null;
                try {
                    c = (HttpURLConnection) new URL(url).openConnection();
                    c.setConnectTimeout(8000); c.setReadTimeout(15000);
                    for (Map.Entry<String, String> h : headers.entrySet()) c.setRequestProperty(h.getKey(), h.getValue());
                    c.setRequestProperty("Range", "bytes=" + at + "-");
                    c.setRequestProperty("Accept-Encoding", "identity");
                    synchronized (this) { if (gen != my) { c.disconnect(); return; } conn = c; }
                    synchronized (HttpWindows.this) { connects++; }
                    int code = c.getResponseCode();
                    if (code == 416) { synchronized (this) { if (gen == my) { eof = true; notifyAll(); } } return; }
                    if (code >= 400 && code < 500) {   // refused (approval withdrawn, file gone): retrying cannot help
                        synchronized (this) { if (gen == my) { error = new IOException("HTTP " + code); notifyAll(); } }
                        return;
                    }
                    if (code != 206 && !(code == 200 && at == 0)) throw new IOException("HTTP " + code);
                    String cr = c.getHeaderField("Content-Range");
                    long total = cr != null && cr.indexOf('/') > 0 ? Long.parseLong(cr.substring(cr.indexOf('/') + 1).trim()) : c.getContentLengthLong();
                    if (total > 0) size = total;
                    InputStream in = c.getInputStream();
                    while (true) {
                        synchronized (this) {
                            // room: do not run further ahead of the reader than the window allows
                            while (gen == my && (start + len) - want >= CAP - BACK) wait();
                            if (gen != my) return;
                        }
                        int n = in.read(chunk);
                        if (n < 0) { synchronized (this) { if (gen == my) { eof = true; notifyAll(); } } return; }
                        synchronized (this) {
                            if (gen != my) return;
                            append(chunk, n); at += n; tries = 0; failingSince = 0;
                            notifyAll();
                        }
                    }
                } catch (InterruptedException e) {
                    return;
                } catch (IOException | RuntimeException e) {
                    synchronized (this) {
                        if (gen != my) return;
                        // keep trying for 45 s (Wi-Fi hiccup, the PC's disk waking up, the service restarting), then give up
                        long now = System.currentTimeMillis();
                        if (failingSince == 0) failingSince = now;
                        tries++;
                        if (now - failingSince > 45000) { error = e instanceof IOException ? (IOException) e : new IOException(e); notifyAll(); return; }
                    }
                    try { Thread.sleep(Math.min(2000L, 300L * tries)); } catch (InterruptedException x) { return; }   // then reconnect where it stopped
                } finally {
                    if (c != null) c.disconnect();
                }
            }
        }

        /** Adds n bytes at the end, dropping the oldest when full (callers hold the lock). */
        private void append(byte[] src, int n) {
            int over = len + n - CAP;
            if (over > 0) { head = (head + over) % CAP; start += over; len -= over; }
            int tail = (head + len) % CAP, first = Math.min(n, CAP - tail);
            System.arraycopy(src, 0, buf, tail, first);
            if (n > first) System.arraycopy(src, first, buf, 0, n - first);
            len += n;
        }

        synchronized int read(long pos, byte[] dst, int off, int n) throws IOException {
            final int my = gen;
            if (pos + n > want) { want = pos + n; notifyAll(); }
            long deadline = System.currentTimeMillis() + 70000;   // longer than the connection's own 45 s of retries
            while (gen == my && error == null && pos >= start + len && !eof) {
                long left = deadline - System.currentTimeMillis();
                if (left <= 0) throw new IOException("timeout");
                try { wait(left); } catch (InterruptedException e) { throw new IOException("interrupted"); }
            }
            if (gen != my) throw new IOException("restarted");   // another reader took this connection: the caller asks again
            if (pos < start) throw new IOException("restarted");
            if (pos >= start + len) { if (error != null) throw error; return -1; }
            int can = (int) Math.min(n, start + len - pos), from = (int) ((head + (pos - start)) % CAP), first = Math.min(can, CAP - from);
            System.arraycopy(buf, from, dst, off, first);
            if (can > first) System.arraycopy(buf, 0, dst, off + first, can - first);
            return can;
        }
    }

    /** readAt that asks again when its connection was taken by another reader in between. */
    int readFully(long pos, byte[] dst, int off, int len) throws IOException {
        for (int i = 0; ; i++) {
            try { return readAt(pos, dst, off, len); }
            catch (IOException e) { if (i >= 4 || !"restarted".equals(e.getMessage())) throw e; }
        }
    }
}
