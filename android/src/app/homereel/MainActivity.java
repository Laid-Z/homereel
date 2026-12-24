package app.homereel;

import android.app.Activity;
import android.app.UiModeManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioManager;
import android.provider.Settings;
import android.net.DhcpInfo;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import org.json.JSONObject;

import java.io.InputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * The video library on a phone or an Android TV box: finds the computer on the home network (UDP broadcast to the
 * library server, port 8461), then shows the library page in a WebView. Access is granted per device on the
 * computer's device manager page; the WebView keeps the cookie it gets. Video fullscreen turns the phone sideways
 * and keeps the screen on while something plays; Back closes the player, then steps back through the pages.
 */
public class MainActivity extends Activity {
    private static final int DISCOVERY_PORT = 8461;
    private static final String PREFS = "library";

    private final Handler ui = new Handler(Looper.getMainLooper());
    private SharedPreferences prefs;
    private boolean tv;
    private String server;          // e.g. http://192.168.1.20:8460, null until connected

    private FrameLayout root;
    private WebView web;
    private View fullscreenView;
    private WebChromeClient.CustomViewCallback fullscreenCallback;

    private LinearLayout panel;     // the connect screen
    private TextView status;
    private ProgressBar spinner;
    private EditText address;
    private Button connectButton, searchButton, backButton;
    private int attempt;            // ignores results of a connect attempt that was superseded
    private Updater updater;
    private NativePlayer nativePlayer;   // TV only: true-4K playback on the video plane (see NativePlayer)
    private boolean clearHistoryOnFinish;
    private String userAgent;

    /** Marks requests as coming from this app (the computer serves only the app, see lan-server.cjs). */
    private String appTag() {
        String v = "1";
        try { v = getPackageManager().getPackageInfo(getPackageName(), 0).versionName; } catch (Exception ignored) { }
        return "HomeReelApp/" + v + " " + (tv ? "tv" : "phone");
    }

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        UiModeManager mode = (UiModeManager) getSystemService(Context.UI_MODE_SERVICE);
        tv = (mode != null && mode.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION)
                || getPackageManager().hasSystemFeature(PackageManager.FEATURE_LEANBACK);

        root = new FrameLayout(this);
        root.setBackgroundColor(0xFF090A0C);
        buildWebView();
        userAgent = web.getSettings().getUserAgentString();   // also for requests made off the UI thread
        updater = new Updater(this, ui, userAgent);
        Lang.read(prefs.getString("server", null));
        buildPanel();
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        root.addView(panel, new FrameLayout.LayoutParams(-1, -1));
        if (tv) {
            nativePlayer = new NativePlayer(this, ui, (type, data) -> {
                if (web != null) web.evaluateJavascript("window.__nativeEvent&&window.__nativeEvent(" + JSONObject.quote(type) + "," + data + ")", null);
            });
            root.addView(nativePlayer, new FrameLayout.LayoutParams(-1, -1));
        }
        setContentView(root);
        connect(false);
    }

    // ---------------------------------------------------------------- web view
    private void buildWebView() {
        web = new WebView(this);
        web.setBackgroundColor(0xFF090A0C);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportMultipleWindows(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        web.clearCache(true);   // nothing kept from an earlier run (see onStop)
        s.setUserAgentString(s.getUserAgentString() + " " + appTag());
        CookieManager.getInstance().setAcceptCookie(true);
        web.addJavascriptInterface(new Bridge(), "LibraryApp");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (server != null && sameOrigin(u, Uri.parse(server))) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) { }
                return true;    // other sites open outside the app
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                // a real page load of the library (not a step inside it): forget the request/approval pages before it
                Lang.read(server);
                Uri u = Uri.parse(url);
                clearHistoryOnFinish = server != null && sameOrigin(u, Uri.parse(server)) && home().equals(u.getPath());
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                // Only once per real load: WebView also reports in-page steps (opening a movie, the player) here, and
                // clearing the history on those made Back leave the app.
                if (clearHistoryOnFinish) { clearHistoryOnFinish = false; view.clearHistory(); }
                // links that open a new tab on the PC open in place here (Back returns), playing keeps the screen on
                view.evaluateJavascript("(function(){if(window.__libApp)return;window.__libApp=1;"
                        + "window.LIBRARY_APP={tv:" + tv + "};document.documentElement.classList.add('in-app'" + (tv ? ",'tv'" : "") + ");"
                        + "window.open=function(u){if(u){location.href=new URL(u,location.href).href;}return null;};"
                        + "var n=function(){var p=false;document.querySelectorAll('video').forEach(function(v){if(!v.paused&&!v.ended)p=true;});LibraryApp.playing(p);};"
                        + "['play','playing','pause','ended','emptied'].forEach(function(t){document.addEventListener(t,n,true);});})()", null);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showPanel(Lang.t("Cannot reach the computer (" + error.getDescription() + ").\nCheck that HomeReel is running on it and that both are on the same network.", "连不上电脑（" + error.getDescription() + "）。\n请确认电脑上的 HomeReel 开着，并且连的是同一个路由器。"), false);
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {   // element fullscreen (the player)
                if (fullscreenView != null) { callback.onCustomViewHidden(); return; }
                fullscreenView = view;
                fullscreenCallback = callback;
                root.addView(view, new FrameLayout.LayoutParams(-1, -1));
                web.setVisibility(View.INVISIBLE);
                immersive(true);
                if (!tv) setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
            }

            @Override
            public void onHideCustomView() {
                if (fullscreenView == null) return;
                root.removeView(fullscreenView);
                fullscreenView = null;
                web.setVisibility(View.VISIBLE);
                immersive(false);
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                if (fullscreenCallback != null) fullscreenCallback.onCustomViewHidden();
                fullscreenCallback = null;
            }

            @Override
            public Bitmap getDefaultVideoPoster() {   // no grey "play" placeholder before a video starts
                return Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888);
            }
        });
    }

    private static boolean sameOrigin(Uri a, Uri b) {
        return a.getScheme() != null && a.getScheme().equals(b.getScheme())
                && a.getHost() != null && a.getHost().equals(b.getHost()) && a.getPort() == b.getPort();
    }

    private void immersive(boolean on) {
        View d = getWindow().getDecorView();
        d.setSystemUiVisibility(on ? View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_STABLE : 0);
    }

    /** Called from the page. */
    private class Bridge {
        @JavascriptInterface
        public void playing(final boolean on) {
            ui.post(() -> {
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        /** Media volume of the phone, 0..1 (the swipe on the right half of the picture). */
        @JavascriptInterface
        public float getVolume() {
            AudioManager a = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            int max = a.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
            return max > 0 ? (float) a.getStreamVolume(AudioManager.STREAM_MUSIC) / max : 0;
        }

        @JavascriptInterface
        public void setVolume(float v) {
            AudioManager a = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            int max = a.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
            a.setStreamVolume(AudioManager.STREAM_MUSIC, Math.round(Math.max(0, Math.min(1, v)) * max), 0);
        }

        /** Screen brightness of this app's window, 0..1 (the swipe on the left half); -1 hands it back to the system. */
        private volatile float brightness = -1;

        @JavascriptInterface
        public float getBrightness() {
            if (brightness >= 0) return brightness;
            try { return Settings.System.getInt(getContentResolver(), Settings.System.SCREEN_BRIGHTNESS) / 255f; }
            catch (Exception e) { return 0.5f; }
        }

        @JavascriptInterface
        public void setBrightness(final float v) {
            brightness = v < 0 ? -1 : Math.max(0.02f, Math.min(1, v));
            final float b = brightness;
            ui.post(() -> {
                WindowManager.LayoutParams lp = getWindow().getAttributes();
                lp.screenBrightness = b < 0 ? WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE : b;
                getWindow().setAttributes(lp);
            });
        }

        /** For the 4K check on the TV page: the real output mode, this app's window, HDR and the hardware decoders. */
        @JavascriptInterface
        public String displayInfo() {
            try {
                JSONObject o = new JSONObject();
                android.view.Display d = getWindowManager().getDefaultDisplay();
                android.view.Display.Mode m = d.getMode();
                o.put("modeW", m.getPhysicalWidth()).put("modeH", m.getPhysicalHeight()).put("hz", String.format(java.util.Locale.US, "%.3f", m.getRefreshRate()))
                        .put("wantedMode", getWindow().getAttributes().preferredDisplayModeId).put("modeId", m.getModeId());
                org.json.JSONArray modes = new org.json.JSONArray();
                for (android.view.Display.Mode x : d.getSupportedModes()) modes.put(x.getModeId() + ":" + x.getPhysicalWidth() + "x" + x.getPhysicalHeight() + "@" + String.format(java.util.Locale.US, "%.3f", x.getRefreshRate()));
                o.put("modes", modes);
                View w = getWindow().getDecorView();
                o.put("windowW", w.getWidth()).put("windowH", w.getHeight());
                org.json.JSONArray hdr = new org.json.JSONArray();
                if (d.getHdrCapabilities() != null) for (int h : d.getHdrCapabilities().getSupportedHdrTypes()) hdr.put(h == 1 ? "DolbyVision" : h == 2 ? "HDR10" : h == 3 ? "HLG" : h == 4 ? "HDR10+" : String.valueOf(h));
                o.put("hdr", hdr);
                JSONObject dec = new JSONObject();
                for (android.media.MediaCodecInfo c : new android.media.MediaCodecList(android.media.MediaCodecList.REGULAR_CODECS).getCodecInfos()) {
                    if (c.isEncoder()) continue;
                    if (android.os.Build.VERSION.SDK_INT >= 29 && !c.isHardwareAccelerated()) continue;
                    for (String type : c.getSupportedTypes()) {
                        if (!type.startsWith("video/") || dec.has(type)) continue;
                        android.media.MediaCodecInfo.VideoCapabilities v = c.getCapabilitiesForType(type).getVideoCapabilities();
                        dec.put(type, v != null && v.isSizeSupported(3840, 2160) ? "4K" : "below 4K");
                    }
                }
                o.put("hwDecoders", dec);
                o.put("device", android.os.Build.MANUFACTURER + " " + android.os.Build.MODEL + " / Android " + android.os.Build.VERSION.RELEASE);
                return o.toString();
            } catch (Exception e) {
                return "{\"error\":\"" + e.getClass().getSimpleName() + "\"}";
            }
        }

        /** TV page: play {url, title, t, id} with the native player. False if there is none (phone). */
        @JavascriptInterface
        public boolean nativePlay(final String json) {
            if (nativePlayer == null || server == null) return false;
            final String cookie = CookieManager.getInstance().getCookie(server);
            ui.post(() -> {
                try { nativePlayer.open(new JSONObject(json), cookie, userAgent); } catch (Exception e) { nativePlayer.fail(); }   // the page falls back to its own player
            });
            return true;
        }

        /** TV page: "toggle", "seek" (arg = seconds from here), "seekTo" (arg = second in the film), "close" (no event back). */
        @JavascriptInterface
        public void nativeControl(final String cmd, final int arg) {
            if (nativePlayer == null) return;
            ui.post(() -> {
                if ("toggle".equals(cmd)) nativePlayer.toggle();
                else if ("seek".equals(cmd)) nativePlayer.seekBy(arg);
                else if ("seekTo".equals(cmd)) nativePlayer.seekTo(arg);
                else if ("close".equals(cmd)) nativePlayer.close(null);
            });
        }

        @JavascriptInterface
        public String nativeState() { return nativePlayer == null ? "{}" : nativePlayer.state(); }

        @JavascriptInterface
        public void changeServer() { ui.post(() -> showPanel(Lang.t("Enter the address of the computer, or search again.", "输入电脑的地址，或者重新搜索。"), false)); }
    }

    // ---------------------------------------------------------------- connect screen
    private int dp(float v) { return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()); }

    private Button button(String text, boolean primary) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextSize(17);
        b.setTextColor(Color.WHITE);
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(8));
        bg.setColor(primary ? 0xFF2F6FC7 : 0xFF1C2635);
        bg.setStroke(dp(2), 0x00000000);
        b.setBackground(bg);
        b.setOnFocusChangeListener((v, has) -> bg.setStroke(dp(2), has ? 0xFFFFFFFF : 0x00000000)); // visible on a TV
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, dp(50));
        lp.topMargin = dp(10);
        b.setLayoutParams(lp);
        return b;
    }

    private void buildPanel() {
        panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setGravity(Gravity.CENTER);
        panel.setBackgroundColor(0xFF090A0C);
        panel.setClickable(true);

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setGravity(Gravity.CENTER_HORIZONTAL);
        card.setPadding(dp(26), dp(26), dp(26), dp(22));
        GradientDrawable cardBg = new GradientDrawable();
        cardBg.setCornerRadius(dp(14));
        cardBg.setColor(0xFF141820);
        cardBg.setStroke(dp(1), 0xFF303843);
        card.setBackground(cardBg);

        TextView title = new TextView(this);
        title.setText("HomeReel");
        title.setTextColor(0xFFE8E8E8);
        title.setTextSize(24);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        card.addView(title);

        spinner = new ProgressBar(this);
        LinearLayout.LayoutParams sp = new LinearLayout.LayoutParams(dp(40), dp(40));
        sp.topMargin = dp(16);
        card.addView(spinner, sp);

        status = new TextView(this);
        status.setTextColor(0xFF9FB0C3);
        status.setTextSize(15);
        status.setGravity(Gravity.CENTER);
        status.setLineSpacing(0, 1.25f);
        LinearLayout.LayoutParams st = new LinearLayout.LayoutParams(-1, -2);
        st.topMargin = dp(14);
        card.addView(status, st);

        address = new EditText(this);
        address.setSingleLine(true);
        address.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        address.setImeOptions(EditorInfo.IME_ACTION_GO);
        address.setTextColor(Color.WHITE);
        address.setHintTextColor(0xFF6F8296);
        address.setTextSize(17);
        LinearLayout.LayoutParams ad = new LinearLayout.LayoutParams(-1, -2);
        ad.topMargin = dp(16);
        card.addView(address, ad);
        address.setOnEditorActionListener((v, id, e) -> { manualConnect(); return true; });

        connectButton = button("", true);
        connectButton.setOnClickListener(v -> manualConnect());
        card.addView(connectButton);
        searchButton = button("", false);
        searchButton.setOnClickListener(v -> connect(true));
        card.addView(searchButton);
        backButton = button("", false);
        backButton.setOnClickListener(v -> hidePanel());
        card.addView(backButton);

        int w = Math.min(getResources().getDisplayMetrics().widthPixels - dp(40), dp(420));
        panel.addView(card, new LinearLayout.LayoutParams(w, -2));
    }

    private void showPanel(String message, boolean busy) {
        panel.setVisibility(View.VISIBLE);
        status.setText(message);
        address.setHint(Lang.t("Address, for example 192.168.1.20", "电脑地址，例如 192.168.1.20"));
        connectButton.setText(Lang.t("Connect", "连接这个地址"));
        searchButton.setText(Lang.t("Search again", "重新自动搜索"));
        backButton.setText(Lang.t("Back to the library", "返回影片库"));
        spinner.setVisibility(busy ? View.VISIBLE : View.GONE);
        int controls = busy ? View.GONE : View.VISIBLE;
        address.setVisibility(controls);
        connectButton.setVisibility(controls);
        searchButton.setVisibility(controls);
        backButton.setVisibility(!busy && web.getUrl() != null && server != null ? View.VISIBLE : View.GONE);
        if (!busy) {
            if (address.getText().length() == 0) {
                String last = prefs.getString("server", null);
                address.setText(last != null ? Uri.parse(last).getHost() : "");
            }
            (tv ? searchButton : connectButton).requestFocus();
        }
    }

    private void hidePanel() {
        panel.setVisibility(View.GONE);
        web.requestFocus();
    }

    private void manualConnect() {
        String a = address.getText().toString().trim();
        if (a.isEmpty()) return;
        if (!a.contains("://")) a = "http://" + a;
        Uri u = Uri.parse(a);
        if (u.getHost() == null) { status.setText(Lang.t("This is not a valid address.", "地址格式不对。")); return; }
        final String url = "http://" + u.getHost() + ":" + (u.getPort() > 0 ? u.getPort() : 8460);
        final int me = ++attempt;
        showPanel(Lang.t("Connecting to " + url + " …", "正在连接 " + url + " …"), true);
        new Thread(() -> {
            boolean ok = reachable(url);
            ui.post(() -> {
                if (me != attempt) return;
                if (ok) open(url);
                else showPanel(Lang.t("Cannot reach " + url + ".\nCheck that HomeReel is running on the computer.", "连不上 " + url + "。\n请确认电脑上的 HomeReel 开着。"), false);
            });
        }).start();
    }

    /** Last address first, then a broadcast search; the connect screen if both fail. */
    private void connect(boolean searchOnly) {
        final int me = ++attempt;
        showPanel(Lang.t("Looking for your computer…", "正在寻找家里的电脑…"), true);
        final String last = searchOnly ? null : prefs.getString("server", null);
        new Thread(() -> {
            String found = last != null && reachable(last) ? last : null;
            if (found == null) found = discover();
            final String f = found;
            ui.post(() -> {
                if (me != attempt) return;
                if (f != null) open(f);
                else showPanel(Lang.t("No computer found on this network.\nStart HomeReel on the computer, and check that this "
                        + (tv ? "TV" : "phone") + " is on your home network.", "没有在家里的网络中找到电脑。\n请在电脑上启动 HomeReel，并确认这台"
                        + (tv ? "电视" : "手机") + "连的是家里的路由器。"), false);
            });
        }).start();
    }

    private void open(String url) {
        boolean same = url.equals(server) && web.getUrl() != null;
        server = url;
        prefs.edit().putString("server", url).apply();
        hidePanel();
        if (!same) web.loadUrl(url + home());
        else web.reload();
        updater.check(url, false);
    }

    /** The TV gets the light remote-control page, phones the full library page. */
    private String home() { return tv ? "/tv" : "/"; }

    private boolean reachable(String base) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(base + "/status").openConnection();
            c.setConnectTimeout(1500);
            c.setReadTimeout(2000);
            c.setRequestProperty("User-Agent", userAgent);
            if (c.getResponseCode() != 200) return false;
            try (InputStream in = c.getInputStream()) {
                byte[] buf = new byte[512];
                int n = in.read(buf);
                return n > 0 && new String(buf, 0, n, StandardCharsets.UTF_8).contains("\"status\"");
            }
        } catch (Exception e) {
            return false;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /** Broadcasts HOMEREEL_DISCOVER and returns the first library server's address, or null. */
    private String discover() {
        WifiManager wifi = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        WifiManager.MulticastLock lock = null;
        DatagramSocket socket = null;
        try {
            if (wifi != null) { lock = wifi.createMulticastLock("library-discovery"); lock.acquire(); }
            socket = new DatagramSocket();
            socket.setBroadcast(true);
            socket.setSoTimeout(700);
            byte[] ask = "HOMEREEL_DISCOVER".getBytes(StandardCharsets.US_ASCII);
            InetAddress subnet = null;
            DhcpInfo dhcp = wifi != null ? wifi.getDhcpInfo() : null;
            if (dhcp != null && dhcp.ipAddress != 0 && dhcp.netmask != 0) {
                int b = (dhcp.ipAddress & dhcp.netmask) | ~dhcp.netmask;   // little-endian int from Android
                subnet = InetAddress.getByAddress(new byte[]{(byte) b, (byte) (b >> 8), (byte) (b >> 16), (byte) (b >> 24)});
            }
            byte[] buf = new byte[1024];
            for (int round = 0; round < 4; round++) {
                socket.send(new DatagramPacket(ask, ask.length, InetAddress.getByName("255.255.255.255"), DISCOVERY_PORT));
                if (subnet != null) socket.send(new DatagramPacket(ask, ask.length, subnet, DISCOVERY_PORT));
                try {
                    DatagramPacket p = new DatagramPacket(buf, buf.length);
                    socket.receive(p);
                    JSONObject j = new JSONObject(new String(p.getData(), 0, p.getLength(), StandardCharsets.UTF_8));
                    if ("homereel".equals(j.optString("app")) && j.optString("url").startsWith("http://")) return j.getString("url");
                } catch (SocketTimeoutException ignored) { }
            }
        } catch (Exception ignored) {
        } finally {
            if (socket != null) socket.close();
            if (lock != null && lock.isHeld()) lock.release();
        }
        return null;
    }

    // ---------------------------------------------------------------- keys and lifecycle
    @Override
    public void onBackPressed() {
        if (nativePlayer != null && nativePlayer.isOpen()) { nativePlayer.close("closed"); return; }   // the page then pops its player layer
        if (fullscreenView != null) { web.evaluateJavascript("document.exitFullscreen&&document.exitFullscreen()", null); return; }
        if (panel.getVisibility() == View.VISIBLE) {
            if (web.getUrl() != null && server != null) hidePanel(); else finish();
            return;
        }
        // The page goes back one step itself if it can (TV page: closes the top layer); otherwise an open dialog
        // closes, then the WebView history (phone page: player, movie, earlier views), and only then the app leaves.
        web.evaluateJavascript("(function(){var d=document.querySelector('dialog[open]:not(#browserPlayer)');if(d){d.close();return 'h';}"
                + "if(window.__libBack)return window.__libBack()?'h':'x';return 'g';})()", r -> {
            String s = r == null ? "" : r.replace("\"", "");
            if (s.equals("h")) return;
            if (s.equals("g") && web.canGoBack()) web.goBack(); else moveTaskToBack(true);
        });
    }

    @Override
    public boolean onKeyUp(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_MENU && panel.getVisibility() != View.VISIBLE) {   // remote's menu key: change computer
            showPanel(Lang.t("Enter the address of the computer, or search again.", "输入电脑的地址，或者重新搜索。"), false);
            return true;
        }
        return super.onKeyUp(keyCode, event);
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent e) {
        // while the native player is up, the remote drives it (the page underneath gets nothing)
        if (nativePlayer != null && nativePlayer.isOpen() && e.getKeyCode() != KeyEvent.KEYCODE_BACK && nativePlayer.onKey(e)) return true;
        return super.dispatchKeyEvent(e);
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (updater != null && server != null) updater.check(server, false);
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (nativePlayer != null) nativePlayer.close("closed");   // Home / TV off: stop, nothing left running
        // Covers and pages are cached only while the app is in use: leaving it deletes the WebView's disk cache.
        // What stays is tiny: the access cookie, the computer's address and the page's own settings.
        if (web != null) web.clearCache(true);
    }

    @Override
    protected void onDestroy() {
        if (updater != null) updater.release();
        if (web != null) { ((ViewGroup) web.getParent()).removeView(web); web.destroy(); }
        super.onDestroy();
    }
}
