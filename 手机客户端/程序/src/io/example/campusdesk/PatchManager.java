package io.example.campusdesk;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * 资源热补丁：只替换 assets/www 下的前端资源，不碰原生代码和权限。
 *
 * 安全边界：
 *  - 补丁清单必须由 BuildHardening.UPDATE_PUBLIC_KEY 对应的私钥签名；
 *  - 只允许从项目更新服务器 HTTPS 下载；
 *  - zip 必须是 www/ 下的普通文件，拒绝路径穿越、符号链接和超限文件；
 *  - 清单逐文件校验 SHA-256，安装到 App 私有目录，原子切换；
 *  - 连续两次启动未调用 patchReady 自动回退到上一版/内置版本。
 */
final class PatchManager {
    private static final String CURRENT = "current.json";
    private static final long MAX_ZIP = 40L * 1024 * 1024;
    private static final long MAX_UNZIP = 60L * 1024 * 1024;
    private static final int MAX_ENTRIES = 3000;
    /** 补丁 www/app.js 里的版本常量；补丁只能服务于构建它的安装包。 */
    private static final Pattern APP_CODE_RE = Pattern.compile("APP_VERSION_CODE\\s*=\\s*(\\d+)");

    private final Context ctx;
    private final File base;
    private final int appCode;
    private File activeRoot;

    PatchManager(Context context) {
        ctx = context.getApplicationContext();
        base = new File(ctx.getFilesDir(), "www_patch");
        appCode = currentVersionCode();
    }

    private int currentVersionCode() {
        try {
            PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            return Build.VERSION.SDK_INT >= 28 ? (int) pi.getLongVersionCode() : pi.versionCode;
        } catch (Exception e) {
            return 0;
        }
    }

    /** 启动时调用：处理上次未确认的补丁，并返回可用的补丁根目录。 */
    synchronized File prepare() {
        activeRoot = null;
        try {
            JSONObject cur = readJson(new File(base, CURRENT));
            if (cur == null) return null;
            File root = resolveCurrent(cur);
            // 补丁里的前端版本必须和本机安装包一致；否则说明这是 APK 升级前
            // 装的旧补丁（例如 5.1.7 的补丁盖在 5.1.8 上），继续用会把
            // 界面上报的版本号退回旧版，更新检查于是永远提示有新版。
            int assetsCode = root == null ? 0 : assetsAppCode(root);
            if (root == null || !new File(root, "index.html").isFile() ||
                    !versionAllowed(cur) || assetsCode <= 0 || assetsCode != appCode) {
                // 当前补丁文件缺失时停用它；如果还留有上一个可用补丁，
                // 本次启动直接用上一个，避免无谓地退回内置资源。
                disableCurrent();
                return activeRoot;
            }
            if (cur.optBoolean("pending", false)) {
                int attempts = cur.optInt("attempts", 0) + 1;
                cur.put("attempts", attempts);
                writeJson(new File(base, CURRENT), cur);
                if (attempts >= 2) {
                    // 连续两次没有走到 patchReady：视为坏补丁，自动回退。
                    rollbackInternal();
                    return null;
                }
            }
            activeRoot = root;
            return root;
        } catch (Throwable t) {
            return null;
        }
    }

    synchronized File activeRoot() {
        return activeRoot;
    }

    synchronized boolean isAllowedLocalUrl(String url) {
        if (url == null) return false;
        if (url.startsWith("file:///android_asset/")) return true;
        if (activeRoot == null) return false;
        try {
            Uri u = Uri.parse(url);
            if (!"file".equalsIgnoreCase(u.getScheme())) return false;
            String path = u.getPath();
            if (path == null) return false;
            File f = new File(path);
            String root = activeRoot.getCanonicalPath();
            String real = f.getCanonicalPath();
            return real.equals(root) || real.startsWith(root + File.separator);
        } catch (Throwable t) {
            return false;
        }
    }

    /** 页面正常启动后由 JS 调用，确认补丁可用。 */
    synchronized JSONObject markReady() {
        JSONObject out = new JSONObject();
        try {
            JSONObject cur = readJson(new File(base, CURRENT));
            if (cur != null) {
                cur.put("pending", false);
                cur.put("attempts", 0);
                cur.put("readyAt", System.currentTimeMillis());
                writeJson(new File(base, CURRENT), cur);
            }
            return out.put("ok", true);
        } catch (Throwable t) {
            try { return out.put("ok", false).put("msg", "补丁状态写入失败"); }
            catch (Throwable ignored) { return out; }
        }
    }

    /** 页面加载失败/用户手动回退：立即停用当前补丁。 */
    synchronized JSONObject disableCurrent() {
        try {
            JSONObject cur = readJson(new File(base, CURRENT));
            if (cur != null) {
                String prev = cur.optString("previous", "");
                // 只有当前补丁仍是为本 APK 构建时才允许回退到 previous；
                // APK 升级后 current 的 appCode 已失效，previous 也不可信。
                if (!prev.isEmpty() && cur.optInt("appCode", 0) == appCode) {
                    JSONObject next = new JSONObject();
                    next.put("assetVersion", cur.optInt("previousVersion", 0));
                    next.put("path", prev);
                    next.put("pending", false);
                    next.put("attempts", 0);
                    next.put("previous", "");
                    next.put("appCode", appCode);
                    next.put("minAppCode", cur.optInt("minAppCode", 0));
                    next.put("maxAppCode", cur.optInt("maxAppCode", 0));
                    File resolved = resolveCurrent(next);
                    if (resolved != null && versionAllowed(next) &&
                            assetsAppCode(resolved) == appCode) {
                        writeJson(new File(base, CURRENT), next);
                        activeRoot = resolved;
                        return new JSONObject().put("ok", true).put("rolledBack", true);
                    }
                }
            }
            File f = new File(base, CURRENT);
            if (f.exists()) f.delete();
            activeRoot = null;
            return new JSONObject().put("ok", true).put("rolledBack", false);
        } catch (Throwable t) {
            return new JSONObject();
        }
    }

    /** 仅本地排查：清空所有已安装补丁，让本次启动回到 APK 内置资源。 */
    synchronized void resetAll() {
        activeRoot = null;
        deleteTree(base);
    }

    synchronized JSONObject status() {
        JSONObject out = new JSONObject();
        try {
            JSONObject cur = readJson(new File(base, CURRENT));
            out.put("ok", true);
            out.put("assetVersion", cur == null ? 0 : cur.optInt("assetVersion", 0));
            out.put("sha256", cur == null ? "" : cur.optString("sha256", ""));
            out.put("pending", cur != null && cur.optBoolean("pending", false));
            out.put("attempts", cur == null ? 0 : cur.optInt("attempts", 0));
            out.put("appCode", appCode);
            out.put("active", activeRoot != null);
        } catch (Throwable t) {
            try { out.put("ok", false); } catch (Exception ignored) {}
        }
        return out;
    }

    /**
     * 安装热补丁。manifestText 与 signatureB64 必须来自服务端签名接口；
     * expectedSha/expectedVersion 是 JS 从同一份清单里读出的值，用于早失败。
     */
    JSONObject install(String manifestText, String signatureB64, String urlStr,
                       String expectedSha, String expectedVersion) {
        /* 源码开放包：热补丁下载/校验/应用实现已删除。 */
        return new JSONObject().put("ok", false)
                .put("msg", "源码开放包已删除热补丁安装能力");
    }

    private boolean verify(String text, String sigB64) {
        try {
            String key = BuildHardening.UPDATE_PUBLIC_KEY;
            if (key == null || key.length() < 80) return false;
            byte[] der = Base64.decode(key, Base64.DEFAULT);
            PublicKey pub = KeyFactory.getInstance("RSA")
                    .generatePublic(new X509EncodedKeySpec(der));
            Signature sig = Signature.getInstance("SHA256withRSA");
            sig.initVerify(pub);
            sig.update(text.getBytes(StandardCharsets.UTF_8));
            return sig.verify(Base64.decode(sigB64, Base64.DEFAULT));
        } catch (Throwable t) {
            return false;
        }
    }

    private boolean hostAllowed(String host) {
        String h = host == null ? "" : host.toLowerCase();
        return "192.0.2.20".equals(h) || "app.invalid".equals(h) ||
                "www.app.invalid".equals(h);
    }

    private static String pathOf(String u) {
        try {
            if (u == null) return "";
            if (u.startsWith("http://") || u.startsWith("https://")) {
                return new URL(u).getPath();
            }
            int q = u.indexOf('?');
            return q >= 0 ? u.substring(0, q) : u;
        } catch (Throwable t) {
            return "";
        }
    }

    private static String safeRel(String p) {
        String s = p == null ? "" : p.replace('\\', '/').trim();
        while (s.startsWith("./")) s = s.substring(2);
        if (s.isEmpty() || s.startsWith("/") || s.contains("..") ||
                s.indexOf('\u0000') >= 0 || s.length() > 240) return "";
        return s;
    }

    private String download(URL url, File dst, String expectedSha) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) url.openConnection();
            c.setConnectTimeout(20000);
            c.setReadTimeout(60000);
            if (c instanceof javax.net.ssl.HttpsURLConnection
                    && CampusPinnedTrust.isPinnedHost(url.getHost())) {
                try {
                    ((javax.net.ssl.HttpsURLConnection) c).setSSLSocketFactory(
                            CampusPinnedTrust.factory(url.getHost()));
                } catch (Throwable ignored) {}
            }
            c.setInstanceFollowRedirects(false);
            c.setRequestProperty("User-Agent", "HuaYuanStudent/Patch");
            int code = c.getResponseCode();
            if (code < 200 || code >= 300) return "补丁服务器返回 HTTP " + code;
            long total = c.getContentLengthLong();
            if (total > MAX_ZIP) return "补丁包超过 40MB";
            InputStream in = c.getInputStream();
            FileOutputStream fos = new FileOutputStream(dst);
            byte[] buf = new byte[64 * 1024];
            long got = 0;
            int n;
            while ((n = in.read(buf)) > 0) {
                got += n;
                if (got > MAX_ZIP) throw new Exception("补丁包超过 40MB");
                fos.write(buf, 0, n);
            }
            fos.flush();
            fos.close();
            in.close();
            if (got < 1024) return "补丁包不完整";
            String real = sha256(dst);
            if (!expectedSha.equals(real)) return "补丁包 SHA-256 校验失败";
            return null;
        } catch (Throwable t) {
            return "补丁下载失败：" + (t.getMessage() == null ? "网络错误" : t.getMessage());
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private String unzipSafely(File zip, File stage) {
        try (ZipFile zf = new ZipFile(zip)) {
            Enumeration<? extends ZipEntry> en = zf.entries();
            int count = 0;
            long total = 0;
            String stageReal = stage.getCanonicalPath();
            while (en.hasMoreElements()) {
                ZipEntry e = en.nextElement();
                if (e.isDirectory()) continue;
                if (++count > MAX_ENTRIES) return "补丁文件数量超限";
                String name = e.getName() == null ? "" : e.getName().replace('\\', '/');
                if (!name.startsWith("www/") || name.contains("..") ||
                        name.startsWith("/") || name.indexOf('\u0000') >= 0) {
                    return "补丁包含非法路径";
                }
                // Android 的 ZipFile 不会按 zip 的 unix 模式创建符号链接；
                // 只按普通文件写出，路径和大小限制已经足够。
                File out = new File(stage, name);
                String real = out.getCanonicalPath();
                if (!real.startsWith(stageReal + File.separator)) return "补丁路径越界";
                File parent = out.getParentFile();
                if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
                    return "无法创建补丁目录";
                }
                try (InputStream in = zf.getInputStream(e);
                     FileOutputStream fos = new FileOutputStream(out)) {
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        total += n;
                        if (total > MAX_UNZIP) return "补丁解压后超过 60MB";
                        fos.write(buf, 0, n);
                    }
                }
            }
            return null;
        } catch (Throwable t) {
            return "补丁解压失败：" + (t.getMessage() == null ? "zip 损坏" : t.getMessage());
        }
    }

    private String verifyTree(File www, Map<String, String> expected,
                              Map<String, Long> sizes) {
        try {
            if (!www.isDirectory()) return "补丁缺少 www 目录";
            Map<String, File> actual = new HashMap<>();
            collectFiles(www, "", actual, 0);
            if (actual.size() != expected.size()) return "补丁文件数量与清单不一致";
            for (Map.Entry<String, String> it : expected.entrySet()) {
                File f = actual.get(it.getKey());
                if (f == null || !f.isFile()) return "补丁缺少文件：" + it.getKey();
                Long wantSize = sizes.get(it.getKey());
                if (wantSize != null && wantSize >= 0 && f.length() != wantSize) {
                    return "补丁文件大小不一致：" + it.getKey();
                }
                if (!it.getValue().equals(sha256(f))) {
                    return "补丁文件校验失败：" + it.getKey();
                }
            }
            return null;
        } catch (Throwable t) {
            return "补丁校验失败";
        }
    }

    private void collectFiles(File dir, String prefix, Map<String, File> out, int depth) {
        if (depth > 20) return;
        File[] list = dir.listFiles();
        if (list == null) return;
        for (File f : list) {
            String rel = prefix.isEmpty() ? f.getName() : prefix + "/" + f.getName();
            if (f.isDirectory()) collectFiles(f, rel, out, depth + 1);
            else if (f.isFile()) out.put(rel, f);
        }
    }

    private static String sha256(File f) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        try (FileInputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
        }
        StringBuilder sb = new StringBuilder();
        for (byte b : md.digest()) sb.append(String.format("%02x", b & 0xff));
        return sb.toString();
    }

    private static String lower(String s) {
        return s == null ? "" : s.trim().toLowerCase();
    }

    private boolean versionAllowed(JSONObject cur) {
        // APK 升级后仍可能留着旧补丁；这里按安装时记录的 App 版本再校验一次。
        int builtFor = cur.optInt("appCode", 0);
        if (builtFor > 0 && builtFor != appCode) return false;
        int mn = cur.optInt("minAppCode", 0);
        int mx = cur.optInt("maxAppCode", 0);
        if (mn > 0 && appCode < mn) return false;
        if (mx > 0 && appCode > mx) return false;
        return cur.optInt("assetVersion", 0) > 0;
    }

    /**
     * 读取补丁 www/app.js 里声明的 APP_VERSION_CODE，也就是“这份补丁是从哪个
     * 安装包构建的”。返回 0 表示读不到/格式不对，调用方一律按不兼容处理。
     */
    private int assetsAppCode(File wwwRoot) {
        if (wwwRoot == null) return 0;
        File js = new File(wwwRoot, "app.js");
        if (!js.isFile() || js.length() <= 0) return 0;
        try (FileInputStream in = new FileInputStream(js)) {
            int limit = (int) Math.min(js.length(), 16L * 1024 * 1024);
            byte[] buf = new byte[limit];
            int off = 0;
            while (off < limit) {
                int n = in.read(buf, off, limit - off);
                if (n <= 0) break;
                off += n;
            }
            String text = new String(buf, 0, off, StandardCharsets.UTF_8);
            Matcher m = APP_CODE_RE.matcher(text);
            return m.find() ? Integer.parseInt(m.group(1)) : 0;
        } catch (Throwable t) {
            return 0;
        }
    }

    private File resolveCurrent(JSONObject cur) {
        String p = cur.optString("path", "");
        if (p.isEmpty() || p.contains("..") || p.startsWith("/")) return null;
        File f = new File(base, p);
        try {
            String root = base.getCanonicalPath();
            String real = f.getCanonicalPath();
            if (!real.startsWith(root + File.separator)) return null;
        } catch (Throwable t) {
            return null;
        }
        return f.isDirectory() ? f : null;
    }

    private void rollbackInternal() {
        try {
            JSONObject cur = readJson(new File(base, CURRENT));
            if (cur == null) return;
            String prev = cur.optString("previous", "");
            if (!prev.isEmpty() && cur.optInt("appCode", 0) == appCode) {
                JSONObject next = new JSONObject();
                next.put("assetVersion", cur.optInt("previousVersion", 0));
                next.put("path", prev);
                next.put("pending", false);
                next.put("attempts", 0);
                next.put("previous", "");
                next.put("appCode", appCode);
                next.put("minAppCode", cur.optInt("minAppCode", 0));
                next.put("maxAppCode", cur.optInt("maxAppCode", 0));
                File resolved = resolveCurrent(next);
                if (resolved != null && versionAllowed(next) &&
                        assetsAppCode(resolved) == appCode) {
                    writeJson(new File(base, CURRENT), next);
                    activeRoot = resolved;
                    return;
                }
            }
            File f = new File(base, CURRENT);
            if (f.exists()) f.delete();
            activeRoot = null;
        } catch (Throwable ignored) {}
    }

    private JSONObject readJson(File f) {
        try (FileInputStream in = new FileInputStream(f)) {
            byte[] b = new byte[(int) Math.min(f.length(), 1024 * 1024)];
            int n = in.read(b);
            return new JSONObject(new String(b, 0, Math.max(0, n), StandardCharsets.UTF_8));
        } catch (Throwable t) {
            return null;
        }
    }

    private void writeJson(File f, JSONObject o) throws Exception {
        File p = f.getParentFile();
        if (p != null && !p.isDirectory() && !p.mkdirs()) throw new Exception("目录不可写");
        File tmp = new File(f.getAbsolutePath() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(o.toString().getBytes(StandardCharsets.UTF_8));
            out.getFD().sync();
        }
        if (f.exists() && !f.delete()) throw new Exception("无法替换状态文件");
        if (!tmp.renameTo(f)) throw new Exception("无法保存状态文件");
    }

    private static void deleteTree(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] list = f.listFiles();
            if (list != null) for (File x : list) deleteTree(x);
        }
        try { f.delete(); } catch (Throwable ignored) {}
    }
}
