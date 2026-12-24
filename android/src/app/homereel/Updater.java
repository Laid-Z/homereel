package app.homereel;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.provider.Settings;
import android.webkit.CookieManager;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;

/**
 * App updates from the library server. When the computer has a newer build (android/homereel.json),
 * the app asks; on "Update" the APK is streamed from the computer straight into an Android install session
 * (PackageInstaller): no file is written into the app's own storage, the SHA-256 is checked before the session is
 * committed, and a failed or cancelled session is abandoned, which deletes what the system had staged. Android then
 * shows its own confirmation and only accepts an APK signed with the same key as the installed app.
 */
final class Updater {
    private static final String ACTION = "app.homereel.INSTALL_STATUS";
    private static final long CHECK_EVERY = 6 * 3600 * 1000L;

    private final Activity activity;
    private final Handler ui;
    private final String userAgent;
    private String server;
    private long lastCheck;
    private boolean busy, waitingForPermission;
    private AlertDialog progress;

    Updater(Activity activity, Handler ui, String userAgent) {
        this.activity = activity;
        this.ui = ui;
        this.userAgent = userAgent;
        IntentFilter f = new IntentFilter(ACTION);
        if (Build.VERSION.SDK_INT >= 33) activity.registerReceiver(status, f, Context.RECEIVER_NOT_EXPORTED);
        else activity.registerReceiver(status, f);
        // leftovers of an interrupted update (app killed mid-download): drop them
        try {
            PackageInstaller pi = activity.getPackageManager().getPackageInstaller();
            for (PackageInstaller.SessionInfo s : pi.getMySessions()) pi.abandonSession(s.getSessionId());
        } catch (Exception ignored) { }
    }

    private static final class BadPackage extends Exception { BadPackage(String m) { super(m); } }

    void release() { try { activity.unregisterReceiver(status); } catch (Exception ignored) { } }

    private int installedVersion() {
        try { return activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0).versionCode; }
        catch (PackageManager.NameNotFoundException e) { return 0; }
    }

    private String installedName() {
        try { return activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0).versionName; }
        catch (PackageManager.NameNotFoundException e) { return "?"; }
    }

    /** Asks the computer for its app version, at most every 6 hours unless forced. */
    void check(String server, boolean force) {
        if (server == null || busy) return;
        if (waitingForPermission) force = true;   // back from the "install unknown apps" setting
        if (!force && System.currentTimeMillis() - lastCheck < CHECK_EVERY) return;
        this.server = server;
        lastCheck = System.currentTimeMillis();
        final boolean resume = waitingForPermission;
        waitingForPermission = false;
        new Thread(() -> {
            try {
                JSONObject j = new JSONObject(new String(get(server + "/api/app/version"), "UTF-8"));
                int code = j.optInt("versionCode");
                if (code <= installedVersion() || j.optString("sha256").length() != 64) return;
                ui.post(() -> { if (resume) install(j); else ask(j); });
            } catch (Exception e) { lastCheck = 0; }   // the computer did not answer: ask again next time
        }).start();
    }

    private HttpURLConnection open(String url) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(4000);
        c.setReadTimeout(20000);
        c.setUseCaches(false);
        c.setRequestProperty("User-Agent", userAgent);
        String cookie = CookieManager.getInstance().getCookie(server);   // this device's approval
        if (cookie != null) c.setRequestProperty("Cookie", cookie);
        return c;
    }

    private byte[] get(String url) throws Exception {
        HttpURLConnection c = open(url);
        try (InputStream in = c.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[4096];
            for (int n; (n = in.read(buf)) > 0; ) { out.write(buf, 0, n); if (out.size() > 65536) break; }
            return out.toByteArray();
        } finally { c.disconnect(); }
    }

    private void ask(JSONObject j) {
        if (activity.isFinishing()) return;
        new AlertDialog.Builder(activity)
                .setTitle(Lang.t("HomeReel " + j.optString("versionName") + " is available", "HomeReel 有新版本 " + j.optString("versionName")))
                .setMessage(Lang.t("You have " + installedName() + ". The update takes a few seconds, comes straight from your computer and leaves no files behind.", "当前版本 " + installedName() + "。更新只要几秒，安装包直接从电脑传给系统安装，不会在这台设备上留下文件。"))
                .setPositiveButton(Lang.t("Update", "更新"), (d, w) -> install(j))
                .setNegativeButton(Lang.t("Later", "以后再说"), null)
                .show();
    }

    private void install(JSONObject j) {
        PackageManager pm = activity.getPackageManager();
        if (!pm.canRequestPackageInstalls()) {   // one-time: allow this app to install its own updates
            new AlertDialog.Builder(activity)
                    .setTitle(Lang.t("One permission needed", "需要一次授权"))
                    .setMessage(Lang.t("On the next screen, allow HomeReel to install apps (only once), then come back.", "请在接下来的设置页里，允许“HomeReel”安装应用（只需要设置一次），然后返回。"))
                    .setPositiveButton(Lang.t("Open settings", "去设置"), (d, w) -> {
                        waitingForPermission = true;
                        try {
                            activity.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + activity.getPackageName())));
                        } catch (Exception e) {
                            activity.startActivity(new Intent(Settings.ACTION_SECURITY_SETTINGS));
                        }
                    })
                    .setNegativeButton(Lang.t("Cancel", "取消"), null)
                    .show();
            return;
        }
        busy = true;
        progress = new AlertDialog.Builder(activity).setTitle(Lang.t("Updating", "正在更新")).setMessage(Lang.t("Getting the update from the computer…", "正在从电脑传送安装包…")).setCancelable(false).show();
        final long size = j.optLong("size");
        final String sha = j.optString("sha256");
        new Thread(() -> {
            PackageInstaller pi = activity.getPackageManager().getPackageInstaller();
            PackageInstaller.Session session = null;
            int id = -1;
            try {
                PackageInstaller.SessionParams p = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
                p.setAppPackageName(activity.getPackageName());
                if (size > 0) p.setSize(size);
                id = pi.createSession(p);
                session = pi.openSession(id);
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                HttpURLConnection c = open(server + "/api/app/download");
                long done = 0;
                try (InputStream in = c.getInputStream(); OutputStream out = session.openWrite("base.apk", 0, size > 0 ? size : -1)) {
                    byte[] buf = new byte[65536];
                    int lastPct = -1;
                    for (int n; (n = in.read(buf)) > 0; ) {
                        out.write(buf, 0, n);
                        md.update(buf, 0, n);
                        done += n;
                        final int pct = size > 0 ? (int) (done * 100 / size) : 0;
                        if (pct != lastPct) { lastPct = pct; ui.post(() -> { if (progress != null) progress.setMessage(Lang.t("Getting the update from the computer… ", "正在从电脑传送安装包… ") + pct + "%"); }); }
                    }
                    session.fsync(out);
                } finally { c.disconnect(); }
                if (!hex(md.digest()).equals(sha) || (size > 0 && done != size)) throw new BadPackage(Lang.t("The update did not arrive intact and was cancelled.", "安装包校验失败，已取消更新。"));
                Intent i = new Intent(ACTION).setPackage(activity.getPackageName());
                PendingIntent pend = PendingIntent.getBroadcast(activity, id, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE);
                session.commit(pend.getIntentSender());
                session.close();
                ui.post(() -> { if (progress != null) progress.setMessage(Lang.t("Confirm the installation in the window Android shows.", "请在系统弹出的窗口里确认安装。")); });
            } catch (Exception e) {
                if (session != null) { try { session.abandon(); } catch (Exception ignored) { } }
                else if (id >= 0) { try { pi.abandonSession(id); } catch (Exception ignored) { } }
                final String msg = e instanceof BadPackage ? e.getMessage() : Lang.t("The update did not finish. Check that HomeReel is running on the computer and try again later.", "更新没有完成，请确认电脑上的 HomeReel 开着，稍后再试。");
                ui.post(() -> fail(msg));
            }
        }).start();
    }

    private void fail(String msg) {
        busy = false;
        if (progress != null) { progress.dismiss(); progress = null; }
        if (!activity.isFinishing()) new AlertDialog.Builder(activity).setTitle(Lang.t("Update failed", "更新失败")).setMessage(msg).setPositiveButton(Lang.t("OK", "好"), null).show();
    }

    private static String hex(byte[] b) {
        StringBuilder s = new StringBuilder();
        for (byte x : b) s.append(String.format("%02x", x));
        return s.toString();
    }

    private final BroadcastReceiver status = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            int st = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
            if (st == PackageInstaller.STATUS_PENDING_USER_ACTION) {   // Android's own "update this app?" screen
                Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
                if (confirm != null) { confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK); activity.startActivity(confirm); }
                return;
            }
            if (st == PackageInstaller.STATUS_SUCCESS) { busy = false; if (progress != null) { progress.dismiss(); progress = null; } return; }
            String m = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
            fail(st == PackageInstaller.STATUS_FAILURE_ABORTED ? Lang.t("The update was cancelled.", "已取消更新。") : Lang.t("Android did not install the update", "系统没有安装这个更新") + (m != null ? " (" + m + ")" : "") + Lang.t(".", "。"));
        }
    };
}
