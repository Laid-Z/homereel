package app.homereel;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioAttributes;
import android.media.MediaFormat;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import org.json.JSONObject;

import java.util.HashMap;
import java.util.Map;

/**
 * Full-screen native video player for the TV. The picture goes to a SurfaceView, i.e. straight to the TV's video
 * plane at its own resolution (true 4K, HDR passed through), instead of being drawn into the app's 1080p window as
 * the web player is. Asks the display to switch to the video's frame rate where the TV allows it.
 * Driven by the TV page (web/tv.html) through MainActivity's JavaScript bridge; reports back with
 * window.__nativeEvent(type, data): "closed", "ended" or "failed" (the page then falls back to its web player).
 * Remote: OK/play-pause toggles, left/right seek 10 s (30 s held), up/down show the bar, Back closes.
 */
final class NativePlayer extends FrameLayout implements SurfaceHolder.Callback {
    interface Events { void event(String type, JSONObject data); }

    private final Activity activity;
    private final Handler ui;
    private final Events events;
    private SurfaceView surface;
    private MediaPlayer mp;
    private final LinearLayout osd;
    private final TextView title, time, center;
    private final ProgressBar bar, spinner;

    private String url, cookie, userAgent, videoId = "";
    private int startMs;
    private boolean prepared;
    private volatile int posMs, durMs, videoW, videoH;
    private volatile boolean paused;
    private volatile float fps;
    private float hintFps;
    private int pendingSeekMs = -1;

    private final Runnable hideOsd = this::hideOsdNow;
    private void hideOsdNow() { osd.setVisibility(GONE); }
    private final Runnable applySeek = this::applySeek;
    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (mp != null && prepared) {
                try { posMs = mp.getCurrentPosition(); paused = !mp.isPlaying(); } catch (Exception ignored) { }
                paint();
            }
            ui.postDelayed(this, 500);
        }
    };

    NativePlayer(Activity activity, Handler ui, Events events) {
        super(activity);
        this.activity = activity;
        this.ui = ui;
        this.events = events;
        setBackgroundColor(Color.BLACK);
        setVisibility(GONE);
        float dp = getResources().getDisplayMetrics().density;

        center = new TextView(activity);
        center.setTextColor(Color.WHITE);
        center.setTextSize(20);
        center.setShadowLayer(6, 0, 0, Color.BLACK);
        addView(center, new LayoutParams(-2, -2, Gravity.CENTER));

        spinner = new ProgressBar(activity);
        addView(spinner, new LayoutParams((int) (48 * dp), (int) (48 * dp), Gravity.CENTER));

        osd = new LinearLayout(activity);
        osd.setOrientation(LinearLayout.VERTICAL);
        osd.setPadding((int) (40 * dp), (int) (28 * dp), (int) (40 * dp), (int) (26 * dp));
        osd.setBackground(new GradientDrawable(GradientDrawable.Orientation.BOTTOM_TOP, new int[]{0xDD000000, 0x00000000}));
        title = new TextView(activity);
        title.setTextColor(Color.WHITE);
        title.setTextSize(17);
        title.setSingleLine(true);
        title.setEllipsize(android.text.TextUtils.TruncateAt.END);
        osd.addView(title);
        bar = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal);
        bar.setMax(1000);
        LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(-1, (int) (6 * dp));
        bp.topMargin = (int) (10 * dp);
        osd.addView(bar, bp);
        time = new TextView(activity);
        time.setTextColor(0xFFCFD8E3);
        time.setTextSize(14);
        LinearLayout.LayoutParams tp = new LinearLayout.LayoutParams(-1, -2);
        tp.topMargin = (int) (6 * dp);
        osd.addView(time, tp);
        addView(osd, new LayoutParams(-1, -2, Gravity.BOTTOM));
    }

    boolean isOpen() { return getVisibility() == VISIBLE; }

    /** {url, title, t (seconds), id} */
    void open(JSONObject j, String cookie, String userAgent) {
        if (isOpen()) release();
        ui.removeCallbacks(resetMode);
        switchMode = 0; switchAt = 0; switchSeen = 0;
        this.url = j.optString("url");
        this.videoId = j.optString("id");
        this.startMs = (int) (j.optDouble("t", 0) * 1000);
        this.hintFps = (float) j.optDouble("fps", 0);   // from the computer (ffmpeg); MediaPlayer often does not say
        this.cookie = cookie;
        this.userAgent = userAgent;
        title.setText(j.optString("title"));
        posMs = 0; durMs = 0; videoW = 0; videoH = 0; fps = hintFps; paused = false; prepared = false; pendingSeekMs = -1;
        center.setText("");
        spinner.setVisibility(VISIBLE);
        setVisibility(VISIBLE);
        bringToFront();
        surface = new SurfaceView(activity);
        surface.setKeepScreenOn(true);
        surface.getHolder().addCallback(this);
        addView(surface, 0, new LayoutParams(-1, -1, Gravity.CENTER));
        showOsd();
        requestFocus();
        ui.removeCallbacks(tick);
        ui.post(tick);
    }

    private NetSource source;
    private boolean seeking;                 // a seek is on its way; further presses wait for it
    private final Runnable seekStuck = () -> { seeking = false; if (pendingSeekMs >= 0) applySeek(); };
    private int switchMode; private long switchAt, switchSeen;   // display mode asked for (0 = none) and when

    /** Starts playing; when the TV is changing its refresh rate for this video, only after the picture is back
     *  (otherwise the first seconds play behind a black screen). Gives up waiting after 5 s. */
    private final Runnable startWhenReady = new Runnable() {
        @Override public void run() {
            if (mp == null || !prepared) return;
            long now = android.os.SystemClock.uptimeMillis();
            if (switchMode != 0 && !paused && now - switchAt < 5000) {
                boolean there = false;
                try { there = activity.getWindowManager().getDefaultDisplay().getMode().getModeId() == switchMode; } catch (Exception ignored) { }
                if (there && switchSeen == 0) switchSeen = now;
                if (!there || now - switchSeen < 1200) { ui.postDelayed(this, 100); return; }
            }
            try { if (!paused) mp.start(); } catch (Exception ignored) { }
            spinner.setVisibility(GONE);
            showOsd();
        }
    };

    @Override public void surfaceCreated(SurfaceHolder h) {
        if (mp != null) { try { mp.setDisplay(h); } catch (Exception ignored) { } return; }   // the surface came back: same player
        applyFrameRate();   // ask for the TV's mode switch now, so it happens while the video is still loading
        try {
            mp = new MediaPlayer();
            mp.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MOVIE).build());
            Map<String, String> headers = new HashMap<>();
            if (cookie != null) headers.put("Cookie", cookie);   // this TV's approval; the server also checks its MAC
            headers.put("User-Agent", userAgent);
            // Our own reader (several steady connections with read-ahead): the system's HTTP reader keeps one connection
            // and reconnects dozens of times after every seek in a large file.
            source = new NetSource(url, headers);
            mp.setDataSource(source);
            mp.setDisplay(h);
            mp.setScreenOnWhilePlaying(true);
            mp.setOnPreparedListener(p -> {
                prepared = true;
                durMs = Math.max(0, p.getDuration());
                matchFrameRate(p);
                if (startMs > 0) p.seekTo(startMs, MediaPlayer.SEEK_CLOSEST_SYNC);
                startWhenReady.run();
            });
            mp.setOnVideoSizeChangedListener((p, w, hgt) -> { videoW = w; videoH = hgt; fit(); });
            mp.setOnInfoListener((p, what, extra) -> {
                if (what == MediaPlayer.MEDIA_INFO_BUFFERING_START) spinner.setVisibility(VISIBLE);
                else if (what == MediaPlayer.MEDIA_INFO_BUFFERING_END || what == MediaPlayer.MEDIA_INFO_VIDEO_RENDERING_START) spinner.setVisibility(GONE);
                return false;
            });
            mp.setOnSeekCompleteListener(p -> {
                ui.removeCallbacks(seekStuck);
                seeking = false;
                if (pendingSeekMs >= 0) applySeek(); else spinner.setVisibility(GONE);   // presses made meanwhile
            });
            mp.setOnCompletionListener(p -> close("ended"));
            mp.setOnErrorListener((p, what, extra) -> { close("failed"); return true; });
            mp.prepareAsync();
        } catch (Exception e) {
            close("failed");
        }
    }

    @Override public void surfaceChanged(SurfaceHolder h, int f, int w, int hgt) { }
    @Override public void surfaceDestroyed(SurfaceHolder h) { if (mp != null) { try { mp.setDisplay(null); } catch (Exception ignored) { } } }

    /** The video's frame rate for the display (Android 12+: switches the TV's mode if "match frame rate" allows it). */
    private void matchFrameRate(MediaPlayer p) {
        try {
            for (MediaPlayer.TrackInfo ti : p.getTrackInfo()) {
                if (ti.getTrackType() != MediaPlayer.TrackInfo.MEDIA_TRACK_TYPE_VIDEO) continue;
                MediaFormat f = ti.getFormat();
                if (f == null || !f.containsKey(MediaFormat.KEY_FRAME_RATE)) continue;
                if (hintFps > 0) continue;   // the computer's exact value (23.976, not a rounded 24) wins
                try { fps = f.getFloat(MediaFormat.KEY_FRAME_RATE); } catch (ClassCastException e) { fps = f.getInteger(MediaFormat.KEY_FRAME_RATE); }
            }
            if (fps <= 0) fps = hintFps;
            applyFrameRate();
        } catch (Exception ignored) { }
    }

    /** Android 12+: switch the TV's output to the video's frame rate, also when that is not seamless (the TV's own
     *  "match content frame rate" setting still decides). Android 11: the seamless-only form. */
    private void applyFrameRate() {
        try {
            if (fps <= 0 || surface == null || Build.VERSION.SDK_INT < 30) return;
            Surface s = surface.getHolder().getSurface();
            if (s == null || !s.isValid()) return;
            if (Build.VERSION.SDK_INT >= 31) s.setFrameRate(fps, Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE, Surface.CHANGE_FRAME_RATE_ALWAYS);
            else s.setFrameRate(fps, Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE);
        } catch (Exception ignored) { }
        pickDisplayMode();
    }

    /** Also choose the display mode itself: same resolution, refresh rate a whole multiple of the frame rate, 48 Hz or
     *  more preferred (the bar and menus stay smooth), else the lowest: 23.976 fps -> 23.976 Hz, 25 -> 50,
     *  29.97 -> 59.94, 60 -> 60. Put back when the player closes. */
    private void pickDisplayMode() {
        try {
            if (fps <= 0) return;
            android.view.Display d = activity.getWindowManager().getDefaultDisplay();
            android.view.Display.Mode now = d.getMode();
            android.view.Display.Mode best = null; int bestK = 99, bestLow = 2; double bestErr = 1;
            for (android.view.Display.Mode m : d.getSupportedModes()) {
                if (m.getPhysicalWidth() != now.getPhysicalWidth() || m.getPhysicalHeight() != now.getPhysicalHeight()) continue;
                double r = m.getRefreshRate() / fps; int k = (int) Math.round(r); double err = Math.abs(r - k) / Math.max(1, k);
                if (k < 1 || err > 0.0015) continue;
                int low = m.getRefreshRate() >= 47.5f ? 0 : 1;
                if (low < bestLow || (low == bestLow && (k < bestK || (k == bestK && err < bestErr)))) { best = m; bestLow = low; bestK = k; bestErr = err; }
            }
            if (best == null) return;
            android.view.WindowManager.LayoutParams lp = activity.getWindow().getAttributes();
            if (lp.preferredDisplayModeId == best.getModeId()) return;
            lp.preferredDisplayModeId = best.getModeId();
            activity.getWindow().setAttributes(lp);
            if (best.getModeId() != now.getModeId()) { switchMode = best.getModeId(); switchAt = android.os.SystemClock.uptimeMillis(); switchSeen = 0; }
        } catch (Exception ignored) { }
    }

    private final Runnable resetMode = this::resetDisplayMode;

    private void resetDisplayMode() {
        try {
            android.view.WindowManager.LayoutParams lp = activity.getWindow().getAttributes();
            if (lp.preferredDisplayModeId == 0) return;
            lp.preferredDisplayModeId = 0;
            activity.getWindow().setAttributes(lp);
        } catch (Exception ignored) { }
    }

    /** Keeps the video's aspect ratio inside the screen. */
    private void fit() {
        if (surface == null || videoW == 0 || videoH == 0 || getWidth() == 0) return;
        float k = Math.min((float) getWidth() / videoW, (float) getHeight() / videoH);
        LayoutParams lp = (LayoutParams) surface.getLayoutParams();
        lp.width = Math.round(videoW * k);
        lp.height = Math.round(videoH * k);
        lp.gravity = Gravity.CENTER;
        surface.setLayoutParams(lp);
    }

    @Override protected void onSizeChanged(int w, int h, int ow, int oh) { super.onSizeChanged(w, h, ow, oh); fit(); }

    private static String fmt(int ms) {
        int s = Math.max(0, ms / 1000), h = s / 3600, m = s % 3600 / 60, x = s % 60;
        return h > 0 ? String.format("%d:%02d:%02d", h, m, x) : String.format("%d:%02d", m, x);
    }

    private void paint() {
        int t = pendingSeekMs >= 0 ? pendingSeekMs : posMs;
        bar.setProgress(durMs > 0 ? (int) ((long) t * 1000 / durMs) : 0);
        time.setText(fmt(t) + " / " + fmt(durMs) + (paused && prepared ? Lang.t("  Paused", "  已暂停") : "") + Lang.t("    OK pause · ◀ ▶ skip 10 s", "    OK 暂停 · ◀ ▶ 快退/快进 10 秒") + (videoW > 0 ? "    " + videoW + "×" + videoH : ""));
    }

    private void showOsd() {
        osd.setVisibility(VISIBLE);
        paint();
        ui.removeCallbacks(hideOsd);
        if (!paused) ui.postDelayed(hideOsd, 3500);
    }

    void toggle() {
        if (mp == null || !prepared) return;
        if (mp.isPlaying()) { mp.pause(); paused = true; center.setText("❚❚"); }
        else { mp.start(); paused = false; center.setText(""); spinner.setVisibility(GONE); ui.removeCallbacks(startWhenReady); }
        showOsd();
    }

    /** The first press seeks at once; presses made while that seek is on its way are added up and applied when it lands. */
    void seekBy(int sec) {
        if (mp == null || !prepared || durMs <= 0) return;
        int base = pendingSeekMs >= 0 ? pendingSeekMs : posMs;
        pendingSeekMs = Math.max(0, Math.min(durMs - 1000, base + sec * 1000));
        showOsd();
        if (!seeking) applySeek();
    }

    /** A position chosen on a remote bar (seconds). */
    void seekTo(int sec) {
        if (mp == null || !prepared || durMs <= 0) return;
        pendingSeekMs = Math.max(0, Math.min(durMs - 1000, sec * 1000));
        showOsd();
        if (!seeking) applySeek();
    }

    private void applySeek() {
        if (mp == null || pendingSeekMs < 0) return;
        spinner.setVisibility(VISIBLE);
        final int to = pendingSeekMs;
        // backwards: the keyframe before the target, so a short step back can never land on the same picture
        try { mp.seekTo(to, to < posMs ? MediaPlayer.SEEK_PREVIOUS_SYNC : MediaPlayer.SEEK_CLOSEST_SYNC); } catch (Exception e) { pendingSeekMs = -1; return; }
        seeking = true;
        ui.removeCallbacks(seekStuck);
        ui.postDelayed(seekStuck, 4000);   // in case the player never reports the seek as done
        posMs = to;
        pendingSeekMs = -1;
    }

    private long lastRepeat;

    /** Held key: one 30 s step every 0.25 s (key repeats arrive far faster than that). */
    private void seekKey(KeyEvent e, int dir) {
        if (e.getRepeatCount() == 0) { seekBy(dir * 10); return; }
        long now = android.os.SystemClock.uptimeMillis();
        if (now - lastRepeat < 250) return;
        lastRepeat = now;
        seekBy(dir * 30);
    }

    boolean onKey(KeyEvent e) {
        if (e.getAction() != KeyEvent.ACTION_DOWN) {
            switch (e.getKeyCode()) {   // only the keys handled below; the rest (volume...) go on to the system whole
                case KeyEvent.KEYCODE_DPAD_CENTER: case KeyEvent.KEYCODE_ENTER: case KeyEvent.KEYCODE_SPACE:
                case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE: case KeyEvent.KEYCODE_HEADSETHOOK:
                case KeyEvent.KEYCODE_MEDIA_PLAY: case KeyEvent.KEYCODE_MEDIA_PAUSE:
                case KeyEvent.KEYCODE_DPAD_RIGHT: case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD:
                case KeyEvent.KEYCODE_DPAD_LEFT: case KeyEvent.KEYCODE_MEDIA_REWIND:
                case KeyEvent.KEYCODE_DPAD_UP: case KeyEvent.KEYCODE_DPAD_DOWN: case KeyEvent.KEYCODE_INFO:
                case KeyEvent.KEYCODE_MEDIA_STOP:
                    return true;
                default: return false;
            }
        }
        switch (e.getKeyCode()) {
            case KeyEvent.KEYCODE_DPAD_CENTER: case KeyEvent.KEYCODE_ENTER: case KeyEvent.KEYCODE_SPACE:
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE: case KeyEvent.KEYCODE_HEADSETHOOK:
                if (e.getRepeatCount() == 0) toggle();
                return true;
            case KeyEvent.KEYCODE_MEDIA_PLAY: if (paused) toggle(); return true;
            case KeyEvent.KEYCODE_MEDIA_PAUSE: if (!paused) toggle(); return true;
            case KeyEvent.KEYCODE_DPAD_RIGHT: case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD:
                seekKey(e, 1); return true;
            case KeyEvent.KEYCODE_DPAD_LEFT: case KeyEvent.KEYCODE_MEDIA_REWIND:
                seekKey(e, -1); return true;
            case KeyEvent.KEYCODE_DPAD_UP: case KeyEvent.KEYCODE_DPAD_DOWN: case KeyEvent.KEYCODE_INFO:
                showOsd(); return true;
            case KeyEvent.KEYCODE_MEDIA_STOP:
                close("closed"); return true;
            default: return false;   // volume, Back, Home: the system / the activity
        }
    }

    /** For the page: position, length, paused, picture size and frame rate. */
    String state() {
        JSONObject o = new JSONObject();
        try {
            o.put("open", isOpen()).put("id", videoId).put("t", (pendingSeekMs >= 0 ? pendingSeekMs : posMs) / 1000.0).put("d", durMs / 1000.0)
                    .put("paused", paused).put("videoW", videoW).put("videoH", videoH).put("fps", fps);
        } catch (Exception ignored) { }
        return o.toString();
    }

    private void release() {
        ui.removeCallbacks(tick);
        ui.removeCallbacks(applySeek);
        ui.removeCallbacks(hideOsd);
        ui.removeCallbacks(startWhenReady);
        ui.removeCallbacks(seekStuck);
        seeking = false;
        // the reader first: a read that is waiting for data ends at once, so releasing the player cannot hang the screen
        if (source != null) { source.close(); source = null; }
        if (mp != null) { try { mp.release(); } catch (Exception ignored) { } mp = null; }
        if (surface != null) { removeView(surface); surface = null; }
        prepared = false;
    }

    /** Opening went wrong before anything showed: tell the page, so it uses its own player. */
    void fail() {
        if (isOpen()) { close("failed"); return; }
        release();
        events.event("failed", new JSONObject());
    }

    /** Stops and hides; tells the page why unless reason is null (replaced by the page itself). */
    void close(String reason) {
        if (!isOpen()) return;
        final double at = posMs / 1000.0;
        final String id = videoId;
        release();
        ui.removeCallbacks(resetMode);
        ui.postDelayed(resetMode, 1500);   // not at once: the next video may want the same mode (no double black screen)
        setVisibility(GONE);
        if (reason != null) {
            JSONObject d = new JSONObject();
            try { d.put("id", id).put("t", at); } catch (Exception ignored) { }
            events.event(reason, d);
        }
    }
}
