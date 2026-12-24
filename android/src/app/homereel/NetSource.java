package app.homereel;

import android.media.MediaDataSource;

import java.io.IOException;
import java.util.Map;

/** Hands the native player its data through HttpWindows (several steady connections instead of one that keeps reconnecting). */
final class NetSource extends MediaDataSource {
    private final HttpWindows http;

    NetSource(String url, Map<String, String> headers) { http = new HttpWindows(url, headers); }

    @Override public int readAt(long position, byte[] buffer, int offset, int size) throws IOException {
        return http.readFully(position, buffer, offset, size);
    }

    @Override public long getSize() throws IOException { return http.size(); }

    @Override public void close() { http.close(); }

    int connects() { return http.connects; }
}
