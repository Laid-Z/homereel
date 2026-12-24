package app.homereel;

import android.webkit.CookieManager;

/** The app's own texts: English, or Chinese once that is chosen on the page (cookie hr_lang, see web/lang.js). */
final class Lang {
    private static volatile boolean zh;

    static String t(String en, String zhText) { return zh ? zhText : en; }

    static void read(String server) {
        if (server == null) return;
        String c = CookieManager.getInstance().getCookie(server);
        zh = c != null && c.contains("hr_lang=zh");
    }
}
