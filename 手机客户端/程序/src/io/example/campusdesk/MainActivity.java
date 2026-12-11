package io.example.campusdesk;

import android.Manifest;
import android.app.Activity;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.hardware.ConsumerIrManager;
import android.util.Log;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothManager;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.provider.CalendarContract;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Environment;
import android.provider.MediaStore;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JsResult;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.PublicKey;
import java.security.spec.X509EncodedKeySpec;

import javax.crypto.Cipher;
import javax.crypto.spec.SecretKeySpec;

import org.json.JSONArray;
import org.json.JSONObject;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.EncodeHintType;
import com.google.zxing.MultiFormatReader;
import com.google.zxing.RGBLuminanceSource;
import com.google.zxing.Result;
import com.google.zxing.common.BitMatrix;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeWriter;
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel;

import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtSession;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.net.UnknownHostException;
import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLSession;
import javax.net.ssl.SSLSocketFactory;
import java.nio.FloatBuffer;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.cert.Certificate;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.Mac;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * 独立版主界面。
 *
 * 页面放在 assets/www，所有请求走 Java 桥：
 *  - HttpURLConnection + CookieManager，绕开 WebView 的 CORS；
 *  - 手动跟 302，每跳一次都把 Set-Cookie 写回 CookieManager，
 *    这样教务、缴费、学工的会话都能留在本机；
 *  - 密码用 Android Keystore（AES/GCM）加密，SharedPreferences 里只有密文。
 *
 * 不再需要电脑、不再需要局域网链接。
 */
public class MainActivity extends Activity {
    static final String UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";
    private static final int REQ_NOTIFY = 77;
    private static final int REQ_CALL = 78;
    private static final int REQ_QR = 79;
    private static final int REQ_LOCATION = 80;
    private static final int REQ_AVATAR = 82;
    private static final int REQ_PROFILE = 83;
    private static final int REQ_FILE = 85;
    private static final int REQ_CALENDAR = 87;
    private volatile String calPendingBridgeId;
    private volatile JSONArray calPendingItems;
    /** WebView 非敏感本机数据的 SQLite 持久层；密码/令牌仍走 save/load。 */
    private HyStoreDb storeDb;
    private android.webkit.ValueCallback<Uri[]> pendingFileChooser;
    private static final AtomicInteger NOTIFY_ID = new AtomicInteger(200);
    private WebView web;
    private final long bootT0 = android.os.SystemClock.elapsedRealtime();
    private final JSONObject bootMarks = new JSONObject();
    private boolean pageFinishedMarked = false;
    private Bridge bridge;
    private PatchManager patchManager;
    private FrameLayout rootView;
    private android.widget.ImageView bootSnapshotView;
    private volatile boolean bootSnapshotDismissed = false;
    private android.net.ConnectivityManager.NetworkCallback networkCallback;
    private volatile String lastNetworkJson = "";
    private HyWriteQueue writeQueue;
    private static final String NATIVE_BOOT_PREF = "hy_native_boot_v1";
    private static final String K_BOOT_CONFIG = "server_config";
    private static final String K_SNAP_SCOPE = "snapshot_scope";
    private static final java.util.concurrent.ConcurrentHashMap<String, Long> INFLIGHT_WRITES =
            new java.util.concurrent.ConcurrentHashMap<>();
    private PsychPrefetcher psychPrefetcher;
    private String pendingPage = "";
    // 仅本地排查：`am start --es page bath --ez hy_diag_bath true`
    // 打开洗浴页后自动跑一次只读设备探测，把结果写到应用外部私有目录。
    // 不写蓝牙、不开阀、不下单；正常启动不会触发。
    private volatile boolean diagBath = false;
    private volatile boolean recoverBath = false;
    private volatile boolean settleBath = false;
    private volatile boolean rescueBath = false;
    private volatile boolean stateBath = false;
    private volatile boolean forceCloseBath = false;
    private volatile boolean leaseProbeBath = false;
    // 只读二维码探测：`--es page bath --ez hy_qr_probe_bath true
    //                    --es hy_bath_qr https://www.thirdparty.invalid/ad/xxxx`
    // 只查设备/订单信息并写诊断文件，不连接蓝牙、不开阀、不下单。
    private volatile boolean qrProbeBath = false;
    // 只读/只显示：把服务端进行中的扫码订单接回页面，不结算、不开阀。
    private volatile boolean cloudResumeBath = false;
    private volatile String bathQrProbeText = "";
    private volatile String bathOrderId = "";
    private volatile boolean diagWriteAllowed = false;
    // WebView 尚未加载完成时收到推送，不能直接 evaluate，否则事件会丢；
    // 此时 PushService 改发系统通知。JS 启动后调用 pushReady 打开这个开关。
    private volatile boolean webReady = false;
    private volatile String pendingPushPage = "";
    private volatile String pendingAvatarId;
    private volatile String pendingProfileId;
    private CountDownLatch qrLatch;
    private volatile String qrText = "";
    private volatile String qrError = "";
    // 全局扫码互斥：同一时间只允许一个扫码页，避免双击/多模块同时调用覆盖 latch。
    private static final Object SCAN_LOCK = new Object();
    private static boolean scanQrBusy = false;
    private volatile Uri qrUri;
    private OrtEnvironment ortEnv;
    private OrtSession ortSession;
    private static java.lang.ref.WeakReference<MainActivity> sRunning;
    private static volatile boolean sForeground = false;

    public static MainActivity getRunning() {
        return sRunning == null ? null : sRunning.get();
    }

    public static boolean isAppForeground() {
        return sForeground;
    }

    public boolean deliverPushEvent(String json) {
        try {
            if (web == null || json == null || !webReady) return false;
            web.post(() -> {
                try {
                    web.evaluateJavascript(
                            "window.__pushEvent&&window.__pushEvent(" + json + ")", null);
                } catch (Throwable ignored) {}
            });
            return true;
        } catch (Throwable e) {
            return false;
        }
    }

    public void performBackgroundSync() {
        if (web == null) return;
        web.post(() -> web.evaluateJavascript(
                "(window.__bgSync && window.__bgSync()) || true", null));
    }

    // ddddocr common_old.onnx 的字符集索引：只保留验证码会用到的数字/字母，
    // 其它索引（汉字等）识别到也忽略，避免把噪声当成字符。
    private static final Map<Integer, Character> OCR_CHARS = new HashMap<>();
    static {
        int[] ids = {
            6749, 4410, 78, 7721, 5806, 6977, 5961, 409, 6979, 2879,
            7198, 1066, 1107, 5726, 6257, 1638, 8119, 8196, 2041, 6185,
            3072, 2089, 4617, 4050, 6939, 5027, 7405, 806, 3466, 7723,
            2663, 1769, 7136, 6736, 6612, 4730,
            4771, 2203, 761, 687, 2525, 357, 4488, 5554, 1614, 1583,
            4666, 6672, 747, 6216, 5418, 3930, 6601, 7262, 6386, 5046,
            7284, 5734, 4810, 5225, 821, 3963
        };
        String chars = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
        for (int i = 0; i < ids.length && i < chars.length(); i++) {
            OCR_CHARS.put(ids[i], chars.charAt(i));
        }
    }

    private void createNotificationChannels() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return;
        // _v2：旧通道一旦创建，系统不允许再调高重要性。
        // 新通道用 HIGH，授权通知后才会真正弹出横幅（heads-up）。
        String[][] defs = {
            {"student_center_class_v2", "上课提醒", "课前 30 / 15 分钟", "HIGH"},
            {"student_center_xg_v2", "学工通知", "待办、通知与公示", "HIGH"},
            {"student_center_edu_v2", "教务提醒", "课表、考试与成绩", "HIGH"},
            {"student_center_pay_v2", "缴费提醒", "缴费订单与到账状态", "HIGH"},
            {"student_center_sys_v2", "系统提醒", "更新、反馈回复与本机提醒", "DEFAULT"}
        };
        for (String[] d : defs) {
            int imp = "HIGH".equals(d[3])
                ? NotificationManager.IMPORTANCE_HIGH
                : ("LOW".equals(d[3]) ? NotificationManager.IMPORTANCE_LOW
                    : NotificationManager.IMPORTANCE_DEFAULT);
            NotificationChannel ch = new NotificationChannel(d[0], d[1], imp);
            ch.setDescription("校园事务台 · " + d[2]);
            ch.setShowBadge(!"LOW".equals(d[3]));
            ch.enableVibration(!"LOW".equals(d[3]));
            nm.createNotificationChannel(ch);
        }
    }

    /**
     * 记录原生崩溃堆栈，下一次启动由前端读走并上报。
     * 只在崩溃时写文件，不改变系统默认的崩溃处理；最多 180KB。
     */
    private void installCrashHandler() {
        final Thread.UncaughtExceptionHandler prev = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((thread, err) -> {
            try {
                java.io.StringWriter sw = new java.io.StringWriter();
                err.printStackTrace(new java.io.PrintWriter(sw));
                String marks;
                synchronized (bootMarks) { marks = bootMarks.toString(); }
                String text = "thread=" + thread.getName()
                        + " page=" + HyAnrWatchdog.currentPage()
                        + " boot=" + marks + "\n" + sw;
                if (text.length() > 180000) text = text.substring(0, 180000);
                File dir = getFilesDir();
                File tmp = new File(dir, "last_crash.tmp");
                File f = new File(dir, "last_crash.txt");
                try (FileOutputStream out = new FileOutputStream(tmp)) {
                    out.write(text.getBytes(StandardCharsets.UTF_8));
                    out.getFD().sync();
                }
                if (f.exists()) f.delete();
                tmp.renameTo(f);
            } catch (Throwable ignored) {}
            if (prev != null) prev.uncaughtException(thread, err);
        });
    }

    /** 读取并清空上一次原生崩溃记录；没有就返回空串。 */
    private void recordBootMark(String name) {
        if (name == null || name.length() == 0 || name.length() > 40) return;
        try {
            long ms = android.os.SystemClock.elapsedRealtime() - bootT0;
            synchronized (bootMarks) {
                bootMarks.put(name, ms);
            }
            android.util.Log.i("HyBoot", name + "=" + ms + "ms");
        } catch (Throwable ignored) {}
    }

    private JSONObject readCrashLog() {
        JSONObject out = new JSONObject();
        try {
            File f = new File(getFilesDir(), "last_crash.txt");
            if (!f.isFile()) return out.put("ok", true).put("text", "");
            int len = (int) Math.min(f.length(), 200L * 1024);
            byte[] b = new byte[len];
            int n;
            try (FileInputStream in = new FileInputStream(f)) {
                n = in.read(b);
            }
            f.delete();
            return out.put("ok", true).put("text",
                    n > 0 ? new String(b, 0, n, StandardCharsets.UTF_8) : "");
        } catch (Throwable t) {
            try { return out.put("ok", false).put("msg", String.valueOf(t.getMessage())); }
            catch (Throwable ignored) { return out; }
        }
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        recordBootMark("onCreate");
        installCrashHandler();
        HyAnrWatchdog.start(this);
        // 发布包完整性校验：签名不符或挂着调试器时直接拒绝启动，避免被改包后继续使用。
        if (!ReleaseGuard.verify(this)) {
            blockUntrustedInstall();
            return;
        }
        // 环境风险检测只在后台做一次并缓存到“隐私与安全”页；不打断启动。
        new Thread(() -> EnvironmentGuard.prefetch(getApplicationContext()),
                "env-guard").start();
        createNotificationChannels();
        // 资源热补丁：只替换 assets/www，不涉及原生代码/权限。
        // 上次未确认的补丁在这里计数；连续两次没有 patchReady 会自动回退。
        patchManager = new PatchManager(this);
        // 仅本地排查：清除旧补丁，避免旧补丁覆盖新 APK 内置的饮水协议。
        // adb shell am start -n io.example.campusdesk/.MainActivity --ez hy_patch_reset true
        if (BuildHardening.ALLOW_DEBUG_INTENTS &&
                getIntent() != null && getIntent().getBooleanExtra("hy_patch_reset", false)) {
            try { patchManager.resetAll(); } catch (Throwable ignored) {}
            getIntent().removeExtra("hy_patch_reset");
        }
        File bootPatchRoot = null;
        try { bootPatchRoot = patchManager.prepare(); } catch (Throwable ignored) {}
        // 旧版本用 activity-alias 换图标，升级后把偏好重新落到新的启动器 Activity。
        try { restoreAppIcon(); } catch (Throwable ignored) {}
        sRunning = new java.lang.ref.WeakReference<>(this);
        FrameLayout root = new FrameLayout(this);
        rootView = root;
        // 首帧之前用深海底色垫底，避免 WebView 初始化时闪白/闪灰。
        root.setBackgroundColor(Color.parseColor("#0B1D3A"));

        web = new WebView(this);
        // 正式包不开放 WebView 远程调试；仅 debuggable 构建可用 chrome://inspect。
        boolean debuggable = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        WebView.setWebContentsDebuggingEnabled(debuggable);
        // 关闭系统 WebView 的边缘拉伸/光晕：课表横滑到边界时不再整页回弹，
        // 下拉刷新和转场都由页面自己的动效负责。
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        // 热补丁从应用私有目录以 file:// 加载，必须保留 FileAccess；
        // 越权读取由 shouldInterceptRequest/isAppLocalUrl 的白名单另行拦截。
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setSaveFormData(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        // 手机版页面固定布局，不允许双指/双击缩放，避免一放大就串版。
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setTextZoom(100);
        s.setLoadWithOverviewMode(false);
        s.setUseWideViewPort(false);
        s.setGeolocationEnabled(true);
        s.setUserAgentString(UA);
        web.setBackgroundColor(Color.parseColor("#0B1D3A"));
        // WebView 首帧可能先画出未上样式的米色页面。先隐藏，等页面加载完成再淡入；
        // 这段时间由根布局的深海底色托底，看不到空白页/米色闪屏。
        web.setVisibility(View.INVISIBLE);
        final Runnable revealWeb = new Runnable() {
            @Override
            public void run() {
                if (web == null || web.getVisibility() == View.VISIBLE) return;
                web.setAlpha(0f);
                web.setVisibility(View.VISIBLE);
                web.animate().alpha(1f).setDuration(160).start();
            }
        };
        // 页面底色已是深海色、正文在启动页结束前隐藏，可以尽早显示 WebView，
        // 避免等到 onPageFinished 才一次性栅格化造成长帧。
        web.postDelayed(revealWeb, 250);
        // 保留 WebView 原生的长按选择/复制/粘贴/全选。公告正文和登录引导里的
        // 账号、地址需要能长按复制；页面 CSS 只限制非文本控件，不能再从原生层
        // 把 ActionMode 整个吃掉（4.0.11 的 setLongClickable(false) 已移除）。
        web.setLongClickable(true);
        web.setHapticFeedbackEnabled(false);
        // 主界面只允许本地页面；远程页面永远不进入带桥的 WebView。
        // 支付最后一步用系统浏览器/微信打开，不把桥暴露给校方页面。
        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                // 页面重载期间 JS 上下文已失效，推送先改走系统通知。
                webReady = false;
                // 主界面桥只挂在本机页面；异常跳到远程页时立即摘掉。
                syncWebBridge(view, url);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (!pageFinishedMarked) {
                    pageFinishedMarked = true;
                    recordBootMark("pageFinished");
                }
                syncWebBridge(view, url);
                view.post(revealWeb);
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view,
                                                               WebResourceRequest req) {
                if (req == null || req.getUrl() == null) return null;
                String u = req.getUrl().toString();
                // 主框架只允许内置资源/已验签补丁；远程主页面交给 WebViewActivity。
                if ((req.isForMainFrame() && !isAppLocalUrl(u) &&
                        !"about:blank".equals(u)) || isForbiddenLocalRead(u)) {
                    return blockedResource();
                }
                return null;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return url == null || !isAppLocalUrl(url);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                if (req == null || req.getUrl() == null) return true;
                return !isAppLocalUrl(req.getUrl().toString());
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req,
                                        android.webkit.WebResourceError err) {
                // 补丁主页面加载失败（文件损坏/被系统清理）立即回退内置资源，
                // 不让用户看到白屏，也不把坏补丁继续留在启动路径上。
                try {
                    if (req != null && req.isForMainFrame() && patchManager != null) {
                        String u = req.getUrl().toString();
                        if (!u.startsWith("file:///android_asset/") &&
                                patchManager.isAllowedLocalUrl(u)) {
                            patchManager.disableCurrent();
                            // disableCurrent 可能回退到上一个补丁，也可能清空；
                            // 优先加载回退后的补丁，没有再回到内置资源。
                            File prevRoot = patchManager.activeRoot();
                            if (prevRoot != null) {
                                view.loadUrl(Uri.fromFile(
                                        new File(prevRoot, "index.html")).toString());
                            } else {
                                view.loadUrl("file:///android_asset/www/index.html");
                            }
                        }
                    }
                } catch (Throwable ignored) {}
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onJsAlert(WebView view, String url, String message,
                                     final JsResult result) {
                new android.app.AlertDialog.Builder(MainActivity.this)
                    .setTitle("提示")
                    .setMessage(message)
                    .setPositiveButton("知道了", (d, w) -> result.confirm())
                    .setOnCancelListener(d -> result.cancel())
                    .show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message,
                                       final JsResult result) {
                // WebView 默认不显示 window.confirm：控制台的发布、删除、强制更新
                // 等按钮都会直接变成“点了没反应”。这里统一接管成系统确认框。
                new android.app.AlertDialog.Builder(MainActivity.this)
                    .setTitle("确认")
                    .setMessage(message)
                    .setPositiveButton("确定", (d, w) -> result.confirm())
                    .setNegativeButton("取消", (d, w) -> result.cancel())
                    .setOnCancelListener(d -> result.cancel())
                    .show();
                return true;
            }

            @Override
            public void onGeolocationPermissionsShowPrompt(String origin,
                                                           GeolocationPermissions.Callback callback) {
                // 定位只给本机页面，远程页面一律拒绝。
                boolean allow = origin != null && origin.startsWith("file://");
                callback.invoke(origin, allow, false);
            }

            @Override
            public void onPermissionRequest(android.webkit.PermissionRequest request) {
                // 摄像头/麦克风不走 WebView；扫码、拍照均使用原生页面。
                if (request != null) request.deny();
            }

            @Override
            public boolean onShowFileChooser(WebView view,
                                             android.webkit.ValueCallback<Uri[]> callback,
                                             WebChromeClient.FileChooserParams params) {
                // 开机画面“选择照片”使用系统文件选择器；不申请整个相册权限。
                if (pendingFileChooser != null) {
                    pendingFileChooser.onReceiveValue(null);
                    pendingFileChooser = null;
                }
                pendingFileChooser = callback;
                try {
                    Intent it = new Intent(Intent.ACTION_GET_CONTENT);
                    it.addCategory(Intent.CATEGORY_OPENABLE);
                    it.setType("image/*");
                    startActivityForResult(Intent.createChooser(it, "选择开机画面"), REQ_FILE);
                    return true;
                } catch (Throwable e) {
                    pendingFileChooser = null;
                    return false;
                }
            }
        });
        CookieManager.getInstance().setAcceptCookie(true);
        // 主界面只加载本机页面，不需要第三方 Cookie；避免远程图片/脚本
        // 借 WebView 的 Cookie 容器带到业务会话。
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        bridge = new Bridge();
        web.addJavascriptInterface(bridge, "Android");

        root.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
        bootSnapshotDismissed = false;
        // 原生能力初始化：预连接、网络监听、安全写队列。都不改 H5 页面结构。
        startPreconnect();
        registerNetworkMonitor();
        try {
            final java.lang.ref.WeakReference<MainActivity> self =
                    new java.lang.ref.WeakReference<>(this);
            writeQueue = HyWriteQueue.start(this, (m, u, h, b) -> {
                MainActivity a = self.get();
                if (a == null) throw new IOException("activity gone");
                return a.httpRetry(m, u, h, b, false);
            });
        } catch (Throwable t) {
            Log.w("HyNative", "write queue start failed", t);
        }
        // 快照只是占位，H5 没来得及隐藏时 8 秒兜底移除。
        try { web.postDelayed(() -> hideBootSnapshot(), 8000L); } catch (Throwable ignored) {}
        // 只有真正冷启动才处理启动 Intent；Activity 重建/从最近任务恢复时
        // 不再重放 page，避免用户已经切到别的页面却被拉回洗浴页。
        if (state == null) handleShortcut(getIntent());
        // 有已验证的 www 热补丁时从私有目录加载，否则回退 APK 内置资源。
        String startUrl = "file:///android_asset/www/index.html";
        if (bootPatchRoot != null) {
            try {
                startUrl = Uri.fromFile(new File(bootPatchRoot, "index.html")).toString();
            } catch (Throwable ignored) {}
        }
        recordBootMark("webLoad");
        web.loadUrl(startUrl);
        web.postDelayed(new Runnable() {
            @Override
            public void run() { openPendingPage(); }
        }, 900);
    }

    /** 主界面只允许内置 resources/assets 与已验签热补丁。 */
    private boolean isAppLocalUrl(String url) {
        if (url == null) return false;
        if (url.startsWith("file:///android_asset/")) return true;
        if (url.startsWith("file:///android_res/")) return true;
        try {
            return patchManager != null && patchManager.isAllowedLocalUrl(url);
        } catch (Throwable ignored) {
            return false;
        }
    }

    /** 本地 XSS 也不能用 file:// 读应用私有目录或 content:// 读其它 Provider。 */
    private boolean isForbiddenLocalRead(String url) {
        if (url == null) return false;
        String u = url.toLowerCase(java.util.Locale.ROOT);
        if (u.startsWith("content://")) return true;
        if (u.startsWith("file://")) return !isAppLocalUrl(url);
        return false;
    }

    private WebResourceResponse blockedResource() {
        try {
            return new WebResourceResponse("text/plain", "utf-8", 403,
                    "Forbidden", Collections.<String, String>emptyMap(),
                    new ByteArrayInputStream(new byte[0]));
        } catch (Throwable ignored) {
            return null;
        }
    }

    private void syncWebBridge(WebView view, String url) {
        if (view == null) return;
        try {
            if (!isAppLocalUrl(url)) {
                view.removeJavascriptInterface("Android");
                return;
            }
            if (bridge == null) bridge = new Bridge();
            view.addJavascriptInterface(bridge, "Android");
        } catch (Throwable ignored) {}
    }

    /** 安装包被改过 / 被重新签名 / 挂着调试器：给出提示并退出，不加载任何数据。 */
    private void blockUntrustedInstall() {
        boolean shown = false;
        try {
            new android.app.AlertDialog.Builder(this)
                    .setTitle("无法启动")
                    .setMessage("安装包校验未通过。请从官方渠道重新下载安装，不要使用被修改过的版本。")
                    .setCancelable(false)
                    .setPositiveButton("退出", (d, w) -> finish())
                    .show();
            shown = true;
        } catch (Throwable ignored) {}
        if (!shown) finish();
    }

    @Override
    protected void onResume() {
        super.onResume();
        sForeground = true;
        HyAnrWatchdog.setForeground(true);
        try { stopService(new Intent(this, BackgroundSyncService.class)); } catch (Exception ignored) {}
        // 即时消息：应用可见时用 SSE 长连接（不产生任何常驻通知），
        // 退到后台改成 60 秒轮询，并由 15 分钟 JobScheduler 兜底。
        PushService.start(this);
        PushService.setAppForeground(this, true);
        try { PushPollJob.cancel(this); } catch (Throwable ignored) {}
        handlePushIntent(getIntent());
    }

    @Override
    protected void onPause() {
        super.onPause();
        sForeground = false;
        HyAnrWatchdog.setForeground(false);
        try { stopService(new Intent(this, BackgroundSyncService.class)); } catch (Exception ignored) {}
        PushService.setAppForeground(this, false);
        try { PushPollJob.schedule(this); } catch (Throwable ignored) {}
    }

    @Override
    protected void onStop() {
        super.onStop();
        try { PushPollJob.schedule(this); } catch (Throwable ignored) {}
    }

    private static boolean allowedNotifyPage(String page) {
        if (page == null) return false;
        switch (page) {
            case "home": case "notif": case "bath": case "pay": case "drink":
            case "tt": case "me": case "me-about-sub": case "me-announce":
            case "me-feedback": case "me-menu": case "me-school-info":
            case "bottle": case "console-b":
                return true;
            default:
                return false;
        }
    }

    private void handlePushIntent(Intent intent) {
        if (intent == null) return;
        String page = intent.getStringExtra("push_page");
        if (page == null || page.isEmpty()) page = intent.getStringExtra("hy_page");
        if (page == null || page.isEmpty()) return;
        intent.removeExtra("push_page");
        intent.removeExtra("hy_page");
        // 只接受固定页面名，不把通知里的任意字符串拼进 JS。
        pendingPushPage = allowedNotifyPage(page) ? page : "notif";
        flushPendingPushPage();
    }

    private void flushPendingPushPage() {
        if (web == null || !webReady || pendingPushPage.isEmpty()) return;
        final String target = pendingPushPage;
        pendingPushPage = "";
        web.postDelayed(() -> {
            try {
                web.evaluateJavascript("try{openPage('" + target + "')}catch(e){}", null);
            } catch (Throwable ignored) {}
        }, 600);
    }

    @Override
    protected void onDestroy() {
        if (networkCallback != null) {
            try {
                android.net.ConnectivityManager cm = (android.net.ConnectivityManager)
                        getSystemService(CONNECTIVITY_SERVICE);
                if (cm != null) cm.unregisterNetworkCallback(networkCallback);
            } catch (Throwable ignored) {}
            networkCallback = null;
        }
        try {
            if (bootSnapshotView != null && rootView != null) {
                rootView.removeView(bootSnapshotView);
            }
        } catch (Throwable ignored) {}
        bootSnapshotView = null;
        if (psychPrefetcher != null) {
            try { psychPrefetcher.destroy(); } catch (Throwable ignored) {}
            psychPrefetcher = null;
        }
        if (sRunning != null && sRunning.get() == this) sRunning = null;
        super.onDestroy();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        // 上一个 Intent 没来得及打开的页面不能带到这次；只处理本次快捷入口。
        pendingPage = "";
        handleShortcut(intent);
        handlePushIntent(intent);
        openPendingPage();
    }

    private void handleShortcut(Intent intent) {
        if (intent == null) return;
        String p = intent.getStringExtra("page");
        if (p == null) return;
        // 导出启动 Activity 接受外部 Intent；发布包禁止任何调试/结算/关阀探针，
        // 只保留正常页面跳转。DevBuild 才允许 ADB 诊断参数。
        boolean debugIntent = BuildHardening.ALLOW_DEBUG_INTENTS;
        boolean diag = debugIntent && "bath".equals(p) && intent.getBooleanExtra("hy_diag_bath", false);
        boolean recover = debugIntent && "bath".equals(p) && intent.getBooleanExtra("hy_recover_bath", false);
        boolean settle = debugIntent && "bath".equals(p) && intent.getBooleanExtra("hy_settle_bath", false);
        boolean rescue = debugIntent && "bath".equals(p) && intent.getBooleanExtra("hy_rescue_bath", false);
        boolean state = debugIntent && "bath".equals(p) && intent.getBooleanExtra("hy_bath_state", false);
        boolean forceClose = debugIntent && "bath".equals(p) &&
                intent.getBooleanExtra("hy_force_close_bath", false);
        boolean leaseProbe = debugIntent && "bath".equals(p) &&
                intent.getBooleanExtra("hy_bath_lease_probe", false);
        boolean qrProbe = debugIntent && "bath".equals(p) &&
                intent.getBooleanExtra("hy_qr_probe_bath", false);
        boolean cloudResume = debugIntent && "bath".equals(p) &&
                intent.getBooleanExtra("hy_bath_cloud_resume", false);
        String qrProbeText = qrProbe ? intent.getStringExtra("hy_bath_qr") : null;
        String oid = debugIntent ? intent.getStringExtra("hy_order_id") : null;
        // 先消费掉页面参数，再处理。Activity 因内存回收/返回键重建时会复用
        // 启动 Intent；如果不清掉，用户已经切到别的页面后还可能被重新打开
        // 洗浴页（或其它快捷页），表现为“自己跳到洗浴中”。
        intent.removeExtra("page");
        intent.removeExtra("hy_diag_bath");
        intent.removeExtra("hy_recover_bath");
        intent.removeExtra("hy_settle_bath");
        intent.removeExtra("hy_rescue_bath");
        intent.removeExtra("hy_bath_state");
        intent.removeExtra("hy_force_close_bath");
        intent.removeExtra("hy_bath_lease_probe");
        intent.removeExtra("hy_order_id");
        intent.removeExtra("hy_qr_probe_bath");
        intent.removeExtra("hy_bath_cloud_resume");
        intent.removeExtra("hy_bath_qr");
        // 只接受本地页面名，不把任意字符串拼进 JS。
        if ("tt".equals(p) || "xgxt".equals(p) || "pay".equals(p)
                || "grades".equals(p) || "me".equals(p) || "notif".equals(p)
                || "ac".equals(p) || "campus-map".equals(p) || "bath".equals(p)) {
            pendingPage = p;
            diagBath = diag;
            recoverBath = recover;
            settleBath = settle;
            rescueBath = rescue;
            stateBath = state;
            forceCloseBath = forceClose;
            leaseProbeBath = leaseProbe;
            qrProbeBath = qrProbe;
            cloudResumeBath = cloudResume;
            bathQrProbeText = qrProbeText == null ? "" : qrProbeText;
            if (oid != null && oid.matches("[0-9]{1,20}")) bathOrderId = oid;
            if (diag || recover || settle || rescue || state || forceClose || leaseProbe ||
                    qrProbe || cloudResume) {
                diagWriteAllowed = true;
            }
        }
    }

    private void openPendingPage() {
        if (web == null || pendingPage.length() == 0) return;
        final String p = pendingPage;
        pendingPage = "";
        final boolean bathDiag = diagBath;
        final boolean bathRecover = recoverBath;
        final boolean bathSettle = settleBath;
        final boolean bathRescue = rescueBath;
        final boolean bathState = stateBath;
        final boolean forceClose = forceCloseBath;
        final boolean leaseProbe = leaseProbeBath;
        final boolean qrProbe = qrProbeBath;
        final boolean cloudResume = cloudResumeBath;
        final String bathQrText = bathQrProbeText == null ? "" : bathQrProbeText;
        final String bathOrderIdArg = bathOrderId;
        bathOrderId = "";
        diagBath = false;
        recoverBath = false;
        settleBath = false;
        rescueBath = false;
        stateBath = false;
        forceCloseBath = false;
        leaseProbeBath = false;
        qrProbeBath = false;
        cloudResumeBath = false;
        bathQrProbeText = "";
        web.evaluateJavascript("openPage('" + p + "')", null);
        if ((bathDiag || bathRecover || bathSettle || bathRescue || bathState ||
                forceClose || leaseProbe || qrProbe || cloudResume) &&
                "bath".equals(p)) {
            web.postDelayed(new Runnable() {
                @Override
                public void run() {
                    if (web == null) return;
                    if (cloudResume) {
                        // 冷启动时 JS 桥/示例洗浴会话可能还没加载完；最多重试 4 次，
                        // 只读恢复订单，不结算、不开阀。
                        web.evaluateJavascript(
                                "(function(){var t=0;function go(){t++;var f=window.bathAutoResumeUnsettled;" +
                                        "if(typeof f!=='function'){if(t<4)setTimeout(go,2000);return;}" +
                                        "Promise.resolve(f()).then(function(r){" +
                                        "if(!r&&t<4)setTimeout(go,2500);},function(){" +
                                        "if(t<4)setTimeout(go,2500);});}go();})()",
                                null);
                    } else if (qrProbe) {
                        web.evaluateJavascript(
                                "(window.hyBathQrProbe&&window.hyBathQrProbe(" +
                                        org.json.JSONObject.quote(bathQrText) + "))||null", null);
                    } else if (leaseProbe) {
                        web.evaluateJavascript(
                                "(window.hyBathLeaseProbe&&window.hyBathLeaseProbe())||null", null);
                    } else if (forceClose) {
                        web.evaluateJavascript(
                                "(window.hyForceCloseBath&&window.hyForceCloseBath())||null", null);
                    } else if (bathState) {
                        String arg = bathOrderIdArg.length() > 0 ? "'" + bathOrderIdArg + "'" : "";
                        web.evaluateJavascript(
                                "(window.hyBathState&&window.hyBathState(" + arg + "))||null", null);
                    } else if (bathSettle) {
                        web.evaluateJavascript(
                                "(window.hySettleBath&&window.hySettleBath())||null", null);
                    } else if (bathRescue) {
                        String arg = bathOrderIdArg.length() > 0 ? "'" + bathOrderIdArg + "'" : "";
                        web.evaluateJavascript(
                                "(window.hyRescueBath&&window.hyRescueBath(" + arg + "))||null", null);
                    } else if (bathRecover) {
                        web.evaluateJavascript(
                                "(window.hyRecoverBath&&window.hyRecoverBath())||null", null);
                    } else {
                        web.evaluateJavascript(
                                "(window.hyDiagBath&&window.hyDiagBath())||null", null);
                    }
                }
            }, 2500);
        }
    }

    @Override
    public void onBackPressed() {
        if (web == null) { super.onBackPressed(); return; }
        // 页面切换是 JS 做的，WebView 自己的 canGoBack 永远是 false。
        // 交给前端先处理（关闭弹层 / 回到上一级 / 回首页），它返回 false 再退出。
        web.evaluateJavascript("(window.nativeBack ? window.nativeBack() : false)", value -> {
            if (!"true".equals(value)) finish();
        });
    }

    /** 打开应用内的实时扫码页（相机预览连续识别，微信式扫一扫）。
     *  不拍照、不写相册、不上传画面；二维码原文原样交给前端。
     */
    private JSONObject scanQrFromCamera() throws Exception {
        synchronized (SCAN_LOCK) {
            if (scanQrBusy) throw new Exception("正在扫码，请完成当前扫码");
            scanQrBusy = true;
        }
        try {
            qrText = "";
            qrError = "";
            final CountDownLatch latch = new CountDownLatch(1);
            qrLatch = latch;
            runOnUiThread(() -> {
                try {
                    startActivityForResult(new Intent(this, QrScanActivity.class), REQ_QR);
                } catch (Exception e) {
                    qrError = e.getMessage() == null ? "无法打开扫码页" : e.getMessage();
                    latch.countDown();
                }
            });
            if (!latch.await(120, TimeUnit.SECONDS)) {
                throw new Exception("扫码超时，请重试");
            }
            if (qrError != null && !qrError.isEmpty()) throw new Exception(qrError);
            if (qrText == null || qrText.trim().isEmpty()) throw new Exception("没有识别到二维码");
            return new JSONObject().put("ok", true).put("text", qrText.trim());
        } finally {
            qrLatch = null;
            synchronized (SCAN_LOCK) {
                scanQrBusy = false;
            }
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_QR) {
            if (resultCode == RESULT_OK && data != null) {
                String text = data.getStringExtra(QrScanActivity.EXTRA_TEXT);
                if (text != null && !text.trim().isEmpty()) qrText = text.trim();
                else qrError = "没有识别到二维码";
            } else {
                qrError = "已取消扫码";
            }
            if (qrLatch != null) qrLatch.countDown();
            return;
        }
        if (requestCode == REQ_FILE) {
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
            }
            if (pendingFileChooser != null) {
                pendingFileChooser.onReceiveValue(results);
                pendingFileChooser = null;
            }
            return;
        }
        if (requestCode == REQ_AVATAR) {
            final String pid = pendingAvatarId;
            pendingAvatarId = null;
            if (pid == null) return;
            if (resultCode != RESULT_OK || data == null || data.getData() == null) {
                resolveBridgeError(pid, "已取消选择头像");
                return;
            }
            final Uri uri = data.getData();
            new Thread(new Runnable() {
                @Override public void run() {
                    try {
                        Bitmap bmp = decodeAvatar(uri);
                        if (bmp == null) throw new Exception("图片无法解码");
                        int max = 320;
                        int w = bmp.getWidth(), h = bmp.getHeight();
                        if (w > max || h > max) {
                            float s = Math.min(max / (float) w, max / (float) h);
                            Bitmap scaled = Bitmap.createScaledBitmap(bmp,
                                    Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s)), true);
                            if (scaled != bmp) bmp.recycle();
                            bmp = scaled;
                        }
                        ByteArrayOutputStream out = new ByteArrayOutputStream();
                        bmp.compress(Bitmap.CompressFormat.JPEG, 88, out);
                        bmp.recycle();
                        String b64 = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);
                        resolveBridge(pid, new JSONObject().put("ok", true)
                                .put("b64", b64).put("type", "image/jpeg"));
                    } catch (Throwable e) {
                        String msg = e.getMessage() == null ? "读取头像失败" : e.getMessage();
                        try { resolveBridge(pid, new JSONObject().put("ok", false).put("msg", msg)); }
                        catch (Exception ignored) {}
                    }
                }
            }).start();
            return;
        }
        if (requestCode == REQ_PROFILE) {
            final String pid = pendingProfileId;
            pendingProfileId = null;
            if (pid == null) return;
            if (resultCode == RESULT_OK && data != null) {
                String v = data.getStringExtra("profile");
                if (v != null && v.trim().length() > 2) {
                    resolveBridgeValue(pid, v);
                    return;
                }
            }
            resolveBridgeError(pid, "没有读取到头像昵称，可手动填写");
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    /**
     * 直接把订单交给示例银行银行 App，不再经过校方确认页/微信中间页。
     * extinfo 来自示例银行 bank-entry 页面里的 wx-open-launch-app 标签；
     * 如果拿不到，就退回用同一个收银台 URL 显式启动示例银行包。
     */
    private JSONObject openBank(String extinfo, String appid, String fallbackUrl) throws Exception {
        /* 源码展示版：银行 App 拉起/安装器实现已删除。 */
        return new JSONObject().put("ok", false)
                .put("msg", "源码展示版已删除该原生支付/安装能力");
    }

    /**
     * 把示例银行缴费项目二维码的原文交给银行 App。项目本身只允许银行 App渠道打开，
     * 普通 WebView 会被示例银行拒绝，所以这里只负责把银行 App叫起来；
     * 打不开时前端会显示官方二维码作为兜底。
     */
    private JSONObject openBankQr(String url, String imageUri, String imagePath) throws Exception {
        /* 源码展示版：银行 App 拉起/安装器实现已删除。 */
        return new JSONObject().put("ok", false)
                .put("msg", "源码展示版已删除该原生支付/安装能力");
    }

    private void launchBankProbe(String pkg, String cls, String data, String qr,
                                 boolean wxExtras) throws Exception {
        /* 源码展示版：银行 App 拉起实现已删除。 */
    }

    /**
     * 调试用：逐个尝试示例银行银行 App可能接受的外部深链，找出能直接在银行 App内
     * 打开指定缴费项目的入口。正式版本只保留验证成功的那一条。
     */
    private JSONObject openBankProbe(int idx, String url) throws Exception {
        /* 源码展示版：银行 App 拉起/安装器实现已删除。 */
        return new JSONObject().put("ok", false)
                .put("msg", "源码展示版已删除该原生支付/安装能力");
    }

    /**
     * 生成带个人信息的缴费二维码并保存到相册。二维码原文里带 userInput，
     * 示例银行扫相册后会自动把姓名、学工号、校园卡号填进缴费页。
     */
    private JSONObject makeQr(String text, String name) throws Exception {
        /* 源码展示版：缴费二维码生成实现已删除。 */
        return new JSONObject().put("ok", false)
                .put("msg", "源码展示版已删除缴费二维码生成");
    }

    /**
     * 微信个人收款码原文（wxp://...）：先尝试直接交给微信处理。
     * 微信不同版本对 wxp 的暴露方式不同；失败时再尝试 LauncherUI 的扫码结果字段。
     * 若微信版本彻底不开放，会返回 ok=false，由前端明确提示改用支付宝。
     */
    private JSONObject openWeChatPay(String code) throws Exception {
        /* 源码展示版：微信收款码拉起实现已删除。 */
        return new JSONObject().put("ok", false)
                .put("msg", "源码展示版已删除微信收款码拉起");
    }

    /**
     * 支付宝个人收款码 / 商户码：不经过扫码，直接打开支付宝付款页。
     * 这是支付宝官方扫码协议，qrcode 参数就是二维码里的 URL 原文。
     */
    private JSONObject openAlipayQr(String qr) throws Exception {
        /* 源码展示版：支付宝收款码拉起实现已删除。 */
        return new JSONObject().put("ok", false)
                .put("msg", "源码展示版已删除支付宝收款码拉起");
    }

    private JSONObject saveAssetImage(String path, String name) throws Exception {
        String p = path == null ? "" : path.trim();
        if (p.isEmpty()) return new JSONObject().put("ok", false).put("msg", "缺少图片路径");
        java.io.InputStream is = null;
        try {
            is = getAssets().open(p);
            java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
            String b64 = Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
            return saveImageToGallery(b64, name);
        } catch (Throwable e) {
            return new JSONObject().put("ok", false)
                    .put("msg", e.getMessage() == null ? "读取图片失败" : e.getMessage());
        } finally {
            try { if (is != null) is.close(); } catch (Throwable ignored) {}
        }
    }

    /** 只允许读取/写入本校域名和本应用服务器的 Cookie，降低桥被滥用后的泄露面。 */
    private boolean cookieHostAllowed(String url) {
        try {
            String h = Uri.parse(String.valueOf(url == null ? "" : url)).getHost();
            if (h == null) return false;
            h = h.toLowerCase();
            return h.equals("campus.invalid") || h.endsWith(".campus.invalid")
                    || h.equals("app.invalid") || h.endsWith(".app.invalid")
                    || h.equals("192.0.2.20") || h.equals("192.0.2.10")
                    // 校园洗浴二 / 第三方饮水服务的 Cookie 快照读写（只允许这两个精确域名）
                    || h.equals("v3-api.bathvendor.thirdparty.invalid") || h.equals("drink.thirdparty.invalid");
        } catch (Throwable e) {
            return false;
        }
    }

    private JSONObject saveImageToGallery(String b64, String name) throws Exception {
        if (b64 == null || b64.isEmpty()) {
            return new JSONObject().put("ok", false).put("msg", "没有图片数据");
        }
        String display = (name == null || name.trim().isEmpty()) ? "hy_qr" : name.trim();
        display = display.replaceAll("[^0-9A-Za-z._-]", "_");
        if (display.length() > 64) display = display.substring(0, 64);
        display = display.replaceAll("^\\.+", "_");
        if (display.isEmpty()) display = "hy_qr";
        if (!display.toLowerCase().endsWith(".png")) display += ".png";
        try {
            byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
            String uriStr = "";
            String pathStr = "";
            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues cv = new ContentValues();
                cv.put(MediaStore.Images.Media.DISPLAY_NAME, display);
                cv.put(MediaStore.Images.Media.MIME_TYPE, "image/png");
                cv.put(MediaStore.Images.Media.RELATIVE_PATH,
                        Environment.DIRECTORY_PICTURES + "/校园学生中心");
                cv.put(MediaStore.Images.Media.IS_PENDING, 1);
                Uri uri = getContentResolver().insert(
                        MediaStore.Images.Media.EXTERNAL_CONTENT_URI, cv);
                if (uri == null) return new JSONObject().put("ok", false).put("msg", "无法创建相册文件");
                OutputStream os = getContentResolver().openOutputStream(uri);
                if (os == null) return new JSONObject().put("ok", false).put("msg", "无法写入相册");
                os.write(bytes);
                os.close();
                cv.clear();
                cv.put(MediaStore.Images.Media.IS_PENDING, 0);
                getContentResolver().update(uri, cv, null, null);
                uriStr = uri.toString();
                pathStr = Environment.getExternalStorageDirectory().getAbsolutePath() +
                        "/" + Environment.DIRECTORY_PICTURES + "/校园学生中心/" + display;
            } else {
                File dir = new File(Environment.getExternalStoragePublicDirectory(
                        Environment.DIRECTORY_PICTURES), "校园学生中心");
                if (!dir.exists() && !dir.mkdirs()) {
                    return new JSONObject().put("ok", false).put("msg", "无法创建相册目录");
                }
                File f = new File(dir, display);
                FileOutputStream fos = new FileOutputStream(f);
                fos.write(bytes);
                fos.close();
                MediaScannerConnection.scanFile(this,
                        new String[]{f.getAbsolutePath()}, null, null);
                pathStr = f.getAbsolutePath();
                uriStr = Uri.fromFile(f).toString();
            }
            return new JSONObject().put("ok", true)
                    .put("uri", uriStr).put("path", pathStr);
        } catch (Throwable e) {
            return new JSONObject().put("ok", false)
                    .put("msg", e.getMessage() == null ? "保存失败" : e.getMessage());
        }
    }

    private JSONObject openAppSettings() throws Exception {
        runOnUiThread(() -> {
            try {
                Intent it = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:" + getPackageName()));
                startActivity(it);
            } catch (Exception ignored) {}
        });
        return new JSONObject().put("ok", true);
    }

    /**
     * 直接打开厂商的“自启动 / 后台运行”管理页。
     * 不同 ROM 的类名差异很大，逐个尝试，全部失败再回退应用详情页。
     */
    private JSONObject openAutoStartSettings() throws Exception {
        runOnUiThread(() -> {
            String[][] targets = {
                    {"com.coloros.safecenter",
                     "com.coloros.safecenter.permission.startup.StartupAppListActivity"},
                    {"com.coloros.safecenter",
                     "com.coloros.safecenter.permission.startup.FakeActivity"},
                    {"com.oplus.safecenter",
                     "com.oplus.safecenter.startupapp.StartupAppListActivity"},
                    {"com.oneplus.security",
                     "com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity"},
                    {"com.huawei.systemmanager",
                     "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"},
                    {"com.huawei.systemmanager",
                     "com.huawei.systemmanager.optimize.process.ProtectActivity"},
                    {"com.miui.securitycenter",
                     "com.miui.permcenter.autostart.AutoStartManagementActivity"},
                    {"com.vivo.permissionmanager",
                     "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"},
                    {"com.iqoo.secure",
                     "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"},
                    {"com.meizu.safe",
                     "com.meizu.safe.permission.SmartBGActivity"},
                    {"com.samsung.android.lool",
                     "com.samsung.android.sm.ui.battery.BatteryActivity"},
            };
            for (String[] t : targets) {
                try {
                    Intent it = new Intent();
                    it.setComponent(new ComponentName(t[0], t[1]));
                    it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(it);
                    return;
                } catch (Throwable ignored) {}
            }
            try {
                startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:" + getPackageName())));
            } catch (Exception ignored) {}
        });
        return new JSONObject().put("ok", true);
    }

    /** 四种桌面图标对应的启动器 Activity，顺序与设置页下标一致。 */
    private static final String[] ICON_ACTIVITIES = {
            ".MainActivity", ".IconJadeActivity", ".IconNavyActivity", ".IconWarmActivity"
    };

    /**
     * 当前启用的桌面入口。
     *
     * 换了非默认图标后主 Activity 会被禁用，通知点击等场景不能再硬编码
     * MainActivity.class，否则会 ActivityNotFoundException。这里按偏好选，
     * 并回退到实际处于启用状态的那个。
     */
    public static ComponentName launcherComponent(Context ctx) {
        int index = 0;
        try {
            index = ctx.getSharedPreferences("hy_secure", Context.MODE_PRIVATE)
                    .getInt("app_icon", 0);
        } catch (Throwable ignored) {}
        if (index < 0 || index > ICON_ACTIVITIES.length - 1) index = 0;
        PackageManager pm = ctx.getPackageManager();
        int[] order = {index, 0};
        for (int i : order) {
            ComponentName cn = new ComponentName(ctx.getPackageName(),
                    ctx.getPackageName() + ICON_ACTIVITIES[i]);
            try {
                ActivityInfo ai = pm.getActivityInfo(cn, 0);
                if (ai.enabled) return cn;
            } catch (Throwable ignored) {}
        }
        return new ComponentName(ctx, MainActivity.class);
    }

    /** 打开本应用主界面的 Intent；所有通知/提醒都用它，避免图标切换后点不开。 */
    public static Intent openAppIntent(Context ctx) {
        Intent i = new Intent();
        i.setComponent(launcherComponent(ctx));
        i.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return i;
    }

    private JSONObject setAppIcon(int index) throws Exception {
        if (index < 0 || index > ICON_ACTIVITIES.length - 1) index = 0;
        applyAppIcon(index);
        getSharedPreferences("hy_secure", MODE_PRIVATE).edit()
                .putInt("app_icon", index).apply();
        return new JSONObject().put("ok", true).put("index", index)
                .put("msg", "桌面图标可能需要几秒刷新");
    }

    /** 只启用指下标的启动器 Activity，其余全部禁用。 */
    private void applyAppIcon(int index) {
        if (index < 0 || index > ICON_ACTIVITIES.length - 1) index = 0;
        PackageManager pm = getPackageManager();
        // 先启用目标，再关闭其它，避免桌面上短暂出现两个图标或一个都没有。
        try {
            pm.setComponentEnabledSetting(
                    new ComponentName(this, getPackageName() + ICON_ACTIVITIES[index]),
                    PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
                    PackageManager.DONT_KILL_APP);
        } catch (Throwable ignored) {}
        for (int i = 0; i < ICON_ACTIVITIES.length; i++) {
            if (i == index) continue;
            try {
                pm.setComponentEnabledSetting(
                        new ComponentName(this, getPackageName() + ICON_ACTIVITIES[i]),
                        PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                        PackageManager.DONT_KILL_APP);
            } catch (Throwable ignored) {}
        }
    }

    /** 升级后把旧版 alias 的图标偏好重新落到新的启动器 Activity 上。 */
    private void restoreAppIcon() {
        int index = getSharedPreferences("hy_secure", MODE_PRIVATE).getInt("app_icon", 0);
        if (index <= 0) return;
        try { applyAppIcon(index); } catch (Throwable ignored) {}
    }

    // 图书馆借阅系统只在内网 192.0.2.10 开放；先用短超时探测，
    // 避免在 5G/外网下让页面一直转圈到 20 秒才报错。
    private JSONObject probeCampus(String host, int port, int timeoutMs) throws Exception {
        if (!"192.0.2.10".equals(host)) throw new Exception("host not allowed");
        JSONObject out = new JSONObject();
        boolean reachable = false;
        String msg = "";
        try (Socket s = new Socket()) {
            s.connect(new InetSocketAddress(host, port),
                    Math.max(300, Math.min(3000, timeoutMs)));
            reachable = true;
        } catch (Exception e) {
            msg = e.getMessage() == null ? "无法连接校园网" : e.getMessage();
        }
        out.put("ok", true);
        out.put("reachable", reachable);
        if (!msg.isEmpty()) out.put("msg", msg);
        return out;
    }

    private JSONObject openNotificationSettings() throws Exception {
        runOnUiThread(() -> {
            try {
                Intent it;
                if (Build.VERSION.SDK_INT >= 26) {
                    it = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                    it.putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
                } else {
                    it = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:" + getPackageName()));
                }
                startActivity(it);
            } catch (Exception e) {
                try {
                    startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:" + getPackageName())));
                } catch (Exception ignored) {}
            }
        });
        return new JSONObject().put("ok", true);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode == REQ_NOTIFY) {
            boolean granted = Build.VERSION.SDK_INT < 33
                    || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    == PackageManager.PERMISSION_GRANTED;
            // 用户同意通知后，立即确保 5 个分类通道都已创建；
            // 上课提醒默认走 HIGH 通道，锁屏/横幅/铃声/振动由系统按通道展示。
            if (granted) createNotificationChannels();
            if (web != null) {
                web.evaluateJavascript("window.onNativeNotifyPermission && window.onNativeNotifyPermission("
                        + granted + ")", null);
            }
        } else if (requestCode == REQ_CALL) {
            boolean granted = checkSelfPermission(Manifest.permission.CALL_PHONE)
                    == PackageManager.PERMISSION_GRANTED;
            if (web != null) {
                web.evaluateJavascript("window.onNativeCallPermission && window.onNativeCallPermission("
                        + granted + ")", null);
            }
        } else if (requestCode == REQ_LOCATION) {
            boolean granted = checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
                    == PackageManager.PERMISSION_GRANTED;
            if (web != null) {
                web.evaluateJavascript("window.onNativeLocationPermission && window.onNativeLocationPermission("
                        + granted + ")", null);
            }
        } else if (requestCode == REQ_CALENDAR) {
            final String pid = calPendingBridgeId;
            final JSONArray items = calPendingItems;
            calPendingBridgeId = null;
            calPendingItems = null;
            if (pid == null) return;
            boolean granted = checkSelfPermission(Manifest.permission.WRITE_CALENDAR)
                    == PackageManager.PERMISSION_GRANTED;
            if (granted) {
                startCalendarSyncAsync(pid, items);
            } else {
                try {
                    resolveBridge(pid, new JSONObject().put("ok", false)
                            .put("msg", "没有日历权限，请在系统设置里允许日历权限"));
                } catch (Exception ignored) {}
            }
        }
    }

    // ---------------- 本机日程写入系统日历 ----------------
    private void startCalendarSync(final String id, final JSONArray items) {
        boolean granted = checkSelfPermission(Manifest.permission.READ_CALENDAR)
                == PackageManager.PERMISSION_GRANTED
                && checkSelfPermission(Manifest.permission.WRITE_CALENDAR)
                == PackageManager.PERMISSION_GRANTED;
        if (granted) {
            startCalendarSyncAsync(id, items);
            return;
        }
        calPendingBridgeId = id;
        calPendingItems = items;
        runOnUiThread(() -> requestPermissions(new String[]{
                Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR}, REQ_CALENDAR));
    }

    private void startCalendarSyncAsync(final String id, final JSONArray items) {
        new Thread(() -> {
            JSONObject res;
            try {
                res = calendarSync(items);
            } catch (Throwable e) {
                String msg = e.getMessage();
                if (msg == null || msg.length() == 0) msg = e.getClass().getSimpleName();
                try {
                    res = new JSONObject().put("ok", false).put("msg", msg);
                } catch (Throwable ignored) {
                    res = new JSONObject();
                }
            }
            resolveBridge(id, res);
        }).start();
    }

    private long writableCalendarId() {
        Cursor c = null;
        try {
            c = getContentResolver().query(CalendarContract.Calendars.CONTENT_URI,
                    new String[]{CalendarContract.Calendars._ID,
                            CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL},
                    CalendarContract.Calendars.VISIBLE + "=1", null,
                    CalendarContract.Calendars.IS_PRIMARY + " DESC");
            while (c != null && c.moveToNext()) {
                int level = c.getInt(1);
                if (level >= CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR) return c.getLong(0);
            }
        } catch (Throwable ignored) {
        } finally {
            if (c != null) try { c.close(); } catch (Throwable ignored) {}
        }
        return 0;
    }

    private JSONObject calendarSync(JSONArray items) throws Exception {
        if (checkSelfPermission(Manifest.permission.WRITE_CALENDAR)
                != PackageManager.PERMISSION_GRANTED) {
            return new JSONObject().put("ok", false).put("msg", "没有日历写入权限");
        }
        long calId = writableCalendarId();
        if (calId <= 0) {
            return new JSONObject().put("ok", false)
                    .put("msg", "没有找到可写的系统日历，请先在日历 App 里登录或新建本机日历");
        }
        JSONArray out = new JSONArray();
        int inserted = 0, updated = 0, failed = 0;
        int n = items == null ? 0 : items.length();
        for (int i = 0; i < n; i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null) continue;
            String uid = it.optString("id", "");
            long eventId = it.optLong("calId", 0);
            long start = it.optLong("startMs", 0);
            long end = it.optLong("endMs", 0);
            String title = it.optString("title", "").trim();
            if (title.length() > 200) title = title.substring(0, 200);
            if (title.length() == 0 || start <= 0 || end <= start) {
                failed++;
                continue;
            }
            ContentValues cv = new ContentValues();
            cv.put(CalendarContract.Events.TITLE, title);
            cv.put(CalendarContract.Events.DTSTART, start);
            cv.put(CalendarContract.Events.DTEND, end);
            cv.put(CalendarContract.Events.EVENT_TIMEZONE, TimeZone.getDefault().getID());
            cv.put(CalendarContract.Events.DESCRIPTION,
                    it.optString("desc", "校园事务台 · 本机日程"));
            String place = it.optString("place", "").trim();
            if (place.length() > 0) cv.put(CalendarContract.Events.EVENT_LOCATION,
                    place.length() > 300 ? place.substring(0, 300) : place);
            try {
                if (eventId > 0) {
                    Uri eu = ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, eventId);
                    int changed = getContentResolver().update(eu, cv, null, null);
                    if (changed > 0) {
                        updated++;
                        out.put(new JSONObject().put("id", uid).put("calId", eventId));
                        continue;
                    }
                }
                cv.put(CalendarContract.Events.CALENDAR_ID, calId);
                cv.put(CalendarContract.Events.HAS_ALARM, 1);
                Uri uri = getContentResolver().insert(CalendarContract.Events.CONTENT_URI, cv);
                if (uri == null) {
                    failed++;
                    continue;
                }
                long newId = ContentUris.parseId(uri);
                try {
                    ContentValues rv = new ContentValues();
                    rv.put(CalendarContract.Reminders.EVENT_ID, newId);
                    rv.put(CalendarContract.Reminders.MINUTES, 0);
                    rv.put(CalendarContract.Reminders.METHOD, CalendarContract.Reminders.METHOD_ALERT);
                    getContentResolver().insert(CalendarContract.Reminders.CONTENT_URI, rv);
                } catch (Throwable ignored) {}
                inserted++;
                out.put(new JSONObject().put("id", uid).put("calId", newId));
            } catch (Throwable e) {
                failed++;
            }
        }
        return new JSONObject().put("ok", true).put("inserted", inserted)
                .put("updated", updated).put("failed", failed).put("items", out);
    }

    private JSONObject calendarDelete(JSONArray ids) throws Exception {
        if (checkSelfPermission(Manifest.permission.WRITE_CALENDAR)
                != PackageManager.PERMISSION_GRANTED) {
            return new JSONObject().put("ok", false).put("msg", "没有日历写入权限");
        }
        int deleted = 0, failed = 0;
        for (int i = 0; ids != null && i < ids.length(); i++) {
            long id = ids.optLong(i, 0);
            if (id <= 0) continue;
            try {
                Uri eu = ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, id);
                deleted += getContentResolver().delete(eu, null, null);
            } catch (Throwable e) {
                failed++;
            }
        }
        return new JSONObject().put("ok", true).put("deleted", deleted).put("failed", failed);
    }

    // ---------------- 应用内更新 ----------------
    private File updateApkFile() {
        return UpdateStore.findApk(this);
    }

    private void updateDownloadUi(int pct, String text) {
        if (web == null) return;
        final String js = "window.onUpdateProgress&&window.onUpdateProgress(" + pct + ","
                + JSONObject.quote(text == null ? "" : text) + ")";
        runOnUiThread(() -> web.evaluateJavascript(js, null));
    }

    private static String sha256File(File f) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        FileInputStream in = new FileInputStream(f);
        try {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
        } finally {
            try { in.close(); } catch (Exception ignored) {}
        }
        StringBuilder sb = new StringBuilder();
        for (byte b : md.digest()) sb.append(String.format("%02x", b & 0xff));
        return sb.toString();
    }

    /**
     * 读取待安装 APK 的签名证书指纹。
     * 服务端 SHA-256 只能证明“下载到的字节没变”；这里再要求签名证书必须是本项目发布证书，
     * 防止服务器/链接被替换成另一个自签名的同名应用后，安装界面仍然照常弹出。
     */
    private String apkCertSha256(File f) {
        try {
            int flags = Build.VERSION.SDK_INT >= 28
                    ? PackageManager.GET_SIGNING_CERTIFICATES
                    : PackageManager.GET_SIGNATURES;
            PackageInfo pi = getPackageManager().getPackageArchiveInfo(f.getAbsolutePath(), flags);
            if (pi == null) return null;
            Signature[] sigs;
            if (Build.VERSION.SDK_INT >= 28) {
                if (pi.signingInfo == null) return null;
                sigs = pi.signingInfo.hasMultipleSigners()
                        ? pi.signingInfo.getApkContentsSigners()
                        : pi.signingInfo.getSigningCertificateHistory();
            } else {
                sigs = pi.signatures;
            }
            if (sigs == null || sigs.length == 0) return null;
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] d = md.digest(sigs[0].toByteArray());
            StringBuilder sb = new StringBuilder(d.length * 2);
            for (byte b : d) {
                sb.append(Character.forDigit((b >>> 4) & 0xf, 16));
                sb.append(Character.forDigit(b & 0xf, 16));
            }
            return sb.toString();
        } catch (Throwable ignored) {
            return null;
        }
    }

    /**
     * 校验下载/待安装包的签名。未配置发布证书（-NoHardening 调试构建）时跳过。
     * 返回 null 表示通过，否则返回给用户看的错误文案。
     */
    private String checkUpdateSignature(File f) {
        String expect = BuildHardening.CERT_SHA256;
        if (expect == null || expect.length() != 64) return null;
        String real = apkCertSha256(f);
        if (real == null || !expect.equalsIgnoreCase(real)) {
            return "安装包签名与官方版本不一致，已停止安装";
        }
        return null;
    }

    /**
     * 校验服务端签名的控制文档。控制面走系统信任链，但命令仍必须验签；
     * 这样即使网络层被代理或证书链异常，也不会执行伪造的停用/强制更新指令。
     */
    private JSONObject verifyControlDoc(String doc, String signatureB64) {
        JSONObject out = new JSONObject();
        try {
            String key = BuildHardening.UPDATE_PUBLIC_KEY;
            if (key == null || key.length() < 80) {
                return out.put("ok", false).put("msg", "未配置控制面公钥");
            }
            if (doc == null || doc.length() == 0 || doc.length() > 512 * 1024) {
                return out.put("ok", false).put("msg", "控制文档为空或过大");
            }
            byte[] der = Base64.decode(key, Base64.DEFAULT);
            java.security.PublicKey pub = java.security.KeyFactory.getInstance("RSA")
                    .generatePublic(new java.security.spec.X509EncodedKeySpec(der));
            java.security.Signature sig =
                    java.security.Signature.getInstance("SHA256withRSA");
            sig.initVerify(pub);
            sig.update(doc.getBytes(StandardCharsets.UTF_8));
            if (!sig.verify(Base64.decode(String.valueOf(signatureB64), Base64.DEFAULT))) {
                return out.put("ok", false).put("msg", "控制文档签名校验失败");
            }
            JSONObject d = new JSONObject(doc);
            if (d.optInt("schema", 0) != 1
                    || !"control".equals(d.optString("kind", ""))) {
                return out.put("ok", false).put("msg", "控制文档类型不正确");
            }
            long now = System.currentTimeMillis() / 1000L;
            long expiresAt = d.optLong("expiresAt", 0L);
            if (expiresAt <= 0 || expiresAt < now) {
                return out.put("ok", false).put("msg", "控制文档已过期");
            }
            long issuedAt = d.optLong("issuedAt", 0L);
            if (issuedAt > now + 600L) {
                return out.put("ok", false).put("msg", "控制文档时间异常");
            }
            if (d.optString("nonce", "").length() < 16) {
                return out.put("ok", false).put("msg", "控制文档缺少 nonce");
            }
            out.put("ok", true).put("expiresAt", expiresAt)
                    .put("latestVersion", d.optString("latestVersion", ""));
        } catch (Throwable t) {
            try {
                out.put("ok", false).put("msg",
                        t.getMessage() == null ? "控制文档校验失败" : t.getMessage());
            } catch (Throwable ignored) {}
        }
        return out;
    }

    /**
     * 校验服务端签名的更新清单。公钥由构建注入，私钥只在服务端；
     * 这样即使服务器配置或下载链接被改，客户端也会拒绝安装。
     */
    private JSONObject verifyUpdateManifest(String manifest, String signatureB64) {
        JSONObject out = new JSONObject();
        try {
            String key = BuildHardening.UPDATE_PUBLIC_KEY;
            if (key == null || key.length() < 80) {
                return out.put("ok", false).put("msg", "未配置更新清单公钥");
            }
            byte[] der = Base64.decode(key, Base64.DEFAULT);
            PublicKey pub = KeyFactory.getInstance("RSA")
                    .generatePublic(new X509EncodedKeySpec(der));
            java.security.Signature sig =
                    java.security.Signature.getInstance("SHA256withRSA");
            sig.initVerify(pub);
            sig.update(String.valueOf(manifest).getBytes(StandardCharsets.UTF_8));
            boolean ok = sig.verify(Base64.decode(String.valueOf(signatureB64), Base64.DEFAULT));
            if (!ok) return out.put("ok", false).put("msg", "更新清单签名校验失败");
            // 签名之外再做语义校验：防止合法签名的清单被拼进错误包名、
            // 过期时间、异常大小或非 SHA-256 字段。
            JSONObject mf = new JSONObject(manifest);
            String pkg = mf.optString("packageName", mf.optString("package", ""));
            if (pkg.length() > 0 && !getPackageName().equals(pkg)) {
                return out.put("ok", false).put("msg", "更新清单包名与本应用不一致");
            }
            int code = mf.optInt("versionCode", 0);
            if (code <= 0) return out.put("ok", false).put("msg", "更新清单缺少有效版本号");
            long expiresAt = mf.optLong("expiresAt", 0L);
            if (expiresAt > 0 && expiresAt < System.currentTimeMillis() / 1000L) {
                return out.put("ok", false).put("msg", "更新清单已过期");
            }
            String sha = String.valueOf(mf.optString("sha256", "")).toLowerCase(Locale.ROOT);
            if (!sha.matches("[0-9a-f]{64}")) {
                return out.put("ok", false).put("msg", "更新清单缺少有效 SHA-256");
            }
            long size = mf.optLong("size", 0L);
            if (size < 0 || size > 300L * 1024 * 1024) {
                return out.put("ok", false).put("msg", "更新清单包体大小异常");
            }
            return out.put("ok", true).put("msg", "").put("versionCode", code);
        } catch (Throwable t) {
            try {
                return new JSONObject().put("ok", false).put("msg", "更新清单验签失败");
            } catch (Exception ignored) {
                return new JSONObject();
            }
        }
    }

    /** 返回当前“已安装包”的版本信息；用于更新页识别“包已装但页面还是旧进程”。 */
    private JSONObject appVersionInfo() {
        JSONObject out = new JSONObject();
        try {
            PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
            long code = Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
            return out.put("ok", true)
                    .put("versionCode", code)
                    .put("versionName", pi.versionName == null ? "" : pi.versionName)
                    .put("lastUpdateTime", pi.lastUpdateTime);
        } catch (Throwable t) {
            try { return out.put("ok", false).put("msg", "读取安装包版本失败"); }
            catch (Throwable ignored) { return out; }
        }
    }

    /* 更新包下载的单飞锁：页面重载、重复点击都可能再发一次下载请求，
       两条连接同时拉 56MB 会互相抢带宽、双倍耗流量。后到的请求等前一个
       结束后直接复用结果。 */
    private static final Object UPDATE_DL_LOCK = new Object();
    private static boolean UPDATE_DL_BUSY = false;
    private static String UPDATE_DL_DONE_KEY = "";
    private static long UPDATE_DL_DONE_AT = 0L;
    private static JSONObject UPDATE_DL_DONE_RESULT = null;

    private JSONObject downloadApk(String urlStr, boolean allowDowngrade, String expectedSha) {
        String key = String.valueOf(urlStr) + "#" + String.valueOf(expectedSha);
        synchronized (UPDATE_DL_LOCK) {
            while (UPDATE_DL_BUSY) {
                try {
                    UPDATE_DL_LOCK.wait(15000L);
                } catch (InterruptedException ignored) {
                    break;
                }
            }
            if (UPDATE_DL_DONE_KEY.equals(key)
                    && System.currentTimeMillis() - UPDATE_DL_DONE_AT < 20000L) {
                return UPDATE_DL_DONE_RESULT != null ? UPDATE_DL_DONE_RESULT : new JSONObject();
            }
            UPDATE_DL_BUSY = true;
        }
        JSONObject result = null;
        try {
            result = downloadApkInner(urlStr, allowDowngrade, expectedSha);
            return result;
        } finally {
            synchronized (UPDATE_DL_LOCK) {
                UPDATE_DL_BUSY = false;
                UPDATE_DL_DONE_KEY = key;
                UPDATE_DL_DONE_AT = System.currentTimeMillis();
                UPDATE_DL_DONE_RESULT = result;
                UPDATE_DL_LOCK.notifyAll();
            }
        }
    }

    /** 全量下载：支持断点续传，并在重试时复用已经下好的同一个安装包。 */
    private JSONObject downloadApkInner(String urlStr, boolean allowDowngrade, String expectedSha) {
        JSONObject out = new JSONObject();
        File dir = UpdateStore.dirForWrite(this);
        File dst = new File(dir, "app-update.apk");
        File part = new File(dir, "app-update.apk.part");
        File meta = new File(dir, "app-update.apk.part.json");
        HttpURLConnection c = null;
        String wantSha = expectedSha == null ? "" : expectedSha.trim().toLowerCase();
        try {
            if (urlStr == null || !urlStr.startsWith("https://")) {
                return out.put("ok", false).put("msg", "更新地址必须是 HTTPS");
            }
            URL url = new URL(urlStr);
            // 只允许从项目自己的更新服务器下载；页面脚本即使被注入也换不了下载源。
            String dlHost = String.valueOf(url.getHost()).toLowerCase();
            if (!("192.0.2.20".equals(dlHost) || "app.invalid".equals(dlHost)
                    || "www.app.invalid".equals(dlHost))) {
                return out.put("ok", false).put("msg", "更新地址不在允许的服务器范围内");
            }
            // 1) 同一个包上次已经完整下好（例如安装前失败后点重试）：直接复用。
            if (wantSha.length() == 64 && dst.isFile() && wantSha.equals(sha256File(dst))) {
                updateDownloadUi(84, "安装包已在手机上，正在校验…");
                verifyUpdateApk(dst, allowDowngrade);
                return out.put("ok", true).put("path", dst.getAbsolutePath())
                        .put("size", dst.length());
            }
            // 2) 读取断点：只有 URL 与 SHA 都一致的未完成文件才允许续传。
            long have = part.isFile() ? part.length() : 0L;
            long knownTotal = 0L;
            if (have > 0) {
                boolean samePkg = false;
                try {
                    if (meta.isFile()) {
                        byte[] mb = new byte[(int) Math.min(meta.length(), 4096)];
                        FileInputStream mf = new FileInputStream(meta);
                        int mn = mf.read(mb);
                        mf.close();
                        JSONObject m = new JSONObject(
                                new String(mb, 0, Math.max(0, mn), StandardCharsets.UTF_8));
                        samePkg = urlStr.equals(m.optString("url", ""))
                                && (wantSha.isEmpty() || wantSha.equals(m.optString("sha", "")));
                        if (samePkg) knownTotal = m.optLong("total", 0L);
                    }
                } catch (Throwable ignored) {
                    samePkg = false;
                }
                if (!samePkg) {
                    try { part.delete(); } catch (Exception ignored) {}
                    try { meta.delete(); } catch (Exception ignored) {}
                    have = 0L;
                }
            }
            // 2b) 上次其实已经下完、只是没来得及切换成正式文件：本地校验后直接交付，
            //     不再向服务器要一遍（常见于安装前失败后点重试）。
            if (have > 0 && knownTotal > 0 && have == knownTotal) {
                boolean shaOk = wantSha.length() != 64 || wantSha.equals(sha256File(part));
                if (shaOk) {
                    updateDownloadUi(80, "安装包已下载，正在校验…");
                    verifyUpdateApk(part, allowDowngrade);
                    if (dst.exists() && !dst.delete()) throw new Exception("无法替换旧安装包");
                    if (!part.renameTo(dst)) throw new Exception("无法保存安装包");
                    try { meta.delete(); } catch (Exception ignored) {}
                    return out.put("ok", true).put("path", dst.getAbsolutePath())
                            .put("size", dst.length());
                }
                try { part.delete(); } catch (Exception ignored) {}
                try { meta.delete(); } catch (Exception ignored) {}
                have = 0L;
            }
            if (have > 120L * 1024 * 1024) {
                try { part.delete(); } catch (Exception ignored) {}
                try { meta.delete(); } catch (Exception ignored) {}
                have = 0L;
            }
            updateDownloadUi(2, have > 0 ? "继续上次未完成的下载…" : "正在连接服务器…");
            c = (HttpURLConnection) url.openConnection();
            c.setConnectTimeout(20000);
            c.setReadTimeout(60000);
            if (c instanceof HttpsURLConnection
                    && CampusPinnedTrust.isPinnedHost(url.getHost())) {
                try {
                    ((HttpsURLConnection) c).setSSLSocketFactory(
                            CampusPinnedTrust.factory(url.getHost()));
                } catch (Throwable ignored) {}
            }
            // 不跟随跳转：避免被引到其它域名或降级到明文 HTTP。
            c.setInstanceFollowRedirects(false);
            c.setRequestProperty("User-Agent", "HuaYuanStudent/4.0.1");
            c.setRequestProperty("Accept", "application/vnd.android.package-archive,*/*");
            if (have > 0) c.setRequestProperty("Range", "bytes=" + have + "-");
            int code = c.getResponseCode();
            if (code == 416 && have > 0) {
                // 服务器不认这个断点，清掉后让用户重试，下次从头下。
                try { part.delete(); } catch (Exception ignored) {}
                try { meta.delete(); } catch (Exception ignored) {}
                return out.put("ok", false).put("msg", "断点已失效，请重试下载");
            }
            if (code < 200 || code >= 300) {
                return out.put("ok", false).put("msg", "连接成功但服务器返回 HTTP " + code);
            }
            boolean resumed = code == 206 && have > 0;
            long bodyLen = c.getContentLengthLong();
            long total = resumed ? have + bodyLen : bodyLen;
            updateDownloadUi(8, resumed ? "继续下载安装包…" : "连接成功，开始下载…");
            // 目录可能在下载期间被系统清理，写文件前再确认一次。
            if (!dir.isDirectory() && !dir.mkdirs()) {
                throw new Exception("无法创建更新目录，请检查存储空间");
            }
            if (!resumed) {
                // 服务器返回完整包：旧断点作废，从头写。
                try { part.delete(); } catch (Exception ignored) {}
            }
            writePartMeta(meta, urlStr, wantSha, total);
            FileOutputStream fos = new FileOutputStream(part, resumed);
            InputStream in = c.getInputStream();
            byte[] buf = new byte[64 * 1024];
            long got = resumed ? have : 0L;
            int n;
            int lastPct = -1;
            try {
                while ((n = in.read(buf)) > 0) {
                    fos.write(buf, 0, n);
                    got += n;
                    if (got > 120L * 1024 * 1024) {
                        throw new Exception("安装包超过 120MB");
                    }
                    int pct = total > 0 ? 8 + (int) (got * 70 / total) : 12;
                    if (pct != lastPct && pct % 2 == 0) {
                        lastPct = pct;
                        updateDownloadUi(Math.min(78, pct), "正在下载安装包… " +
                                (total > 0 ? (got * 100 / total) + "%" : (got / 1048576) + " MB"));
                    }
                }
                fos.flush();
                fos.getFD().sync();
            } finally {
                try { fos.close(); } catch (Exception ignored) {}
                try { in.close(); } catch (Exception ignored) {}
            }
            if (got < 1024 * 1024) throw new Exception("下载的安装包不完整");
            if (total > 0 && got != total) throw new Exception("下载不完整，请重试");
            if (wantSha.length() == 64) {
                updateDownloadUi(80, "正在校验安装包…");
                String realSha = sha256File(part);
                if (!wantSha.equals(realSha)) {
                    try { part.delete(); } catch (Exception ignored) {}
                    try { meta.delete(); } catch (Exception ignored) {}
                    throw new Exception("安装包校验失败：内容与服务器公布的不一致，已停止安装");
                }
            }
            verifyUpdateApk(part, allowDowngrade);
            if (dst.exists() && !dst.delete()) throw new Exception("无法替换旧安装包");
            if (!part.renameTo(dst)) throw new Exception("无法保存安装包");
            try { meta.delete(); } catch (Exception ignored) {}
            return out.put("ok", true).put("path", dst.getAbsolutePath()).put("size", got);
        } catch (Exception e) {
            // 网络中断保留 .part，下次从断点继续；校验失败等明确损坏才由上面删掉。
            try {
                String msg = e.getMessage() == null ? "下载失败" : e.getMessage();
                if (e instanceof java.io.FileNotFoundException
                        && msg.indexOf("ENOENT") >= 0) {
                    msg = "本机存储不可写（目录不存在或空间不足），请重试或检查存储空间";
                }
                return out.put("ok", false).put("msg", msg);
            } catch (Exception ignored) {
                return new JSONObject();
            }
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /** 写断点元信息；写不进去只影响续传，不影响本次下载。 */
    private void writePartMeta(File meta, String url, String sha, long total) {
        try {
            JSONObject m = new JSONObject();
            m.put("url", url);
            m.put("sha", sha);
            m.put("total", total);
            FileOutputStream out = new FileOutputStream(meta);
            try {
                out.write(m.toString().getBytes(StandardCharsets.UTF_8));
                out.flush();
                out.getFD().sync();
            } finally {
                out.close();
            }
        } catch (Throwable ignored) {}
    }

    /** 安装前校验：包名、发布签名、versionCode。失败抛异常。 */
    private void verifyUpdateApk(File f, boolean allowDowngrade) throws Exception {
        PackageInfo pi = getPackageManager().getPackageArchiveInfo(f.getAbsolutePath(), 0);
        if (pi == null || !getPackageName().equals(pi.packageName)) {
            throw new Exception("下载文件不是本应用安装包");
        }
        String sigErr = checkUpdateSignature(f);
        if (sigErr != null) throw new Exception(sigErr);
        PackageInfo cur = getPackageManager().getPackageInfo(getPackageName(), 0);
        long newCode = Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
        long curCode = Build.VERSION.SDK_INT >= 28 ? cur.getLongVersionCode() : cur.versionCode;
        if (newCode == curCode) throw new Exception(
                "已安装同一版本（versionCode " + newCode +
                        "），如果刚完成安装，请彻底关闭应用后重新打开");
        if (newCode < curCode && !allowDowngrade) throw new Exception("服务器安装包版本低于当前版本");
    }

    /**
     * 增量 APK：用当前已安装 APK + 服务端 64KB 块差分包重建目标 APK。
     * manifest/sig 必须由服务端签名；重建后仍然校验目标 SHA、包名、签名和 versionCode，
     * 任何一步失败都由 JS 回退到全量下载。
     */
    private JSONObject downloadDeltaApk(String manifestText, String sigB64,
                                        String fullUrl, String expectedSha) {
        JSONObject out = new JSONObject();
        File deltaTmp = null;
        File apkTmp = null;
        HttpURLConnection c = null;
        try {
            JSONObject vf = verifyUpdateManifest(manifestText, sigB64);
            if (vf.optBoolean("ok", false) != true) {
                return out.put("ok", false).put("msg", vf.optString("msg", "清单验签失败"));
            }
            JSONObject mf = new JSONObject(manifestText);
            JSONObject delta = mf.optJSONObject("delta");
            if (delta == null) return out.put("ok", false).put("msg", "没有增量信息");
            int targetCode = mf.optInt("versionCode", 0);
            String targetSha = String.valueOf(mf.optString("sha256", "")).toLowerCase();
            String baseSha = String.valueOf(delta.optString("baseSha256", "")).toLowerCase();
            int baseCode = delta.optInt("baseVersionCode", 0);
            JSONArray ops = delta.optJSONArray("ops");
            String deltaSha = String.valueOf(delta.optString("sha256", "")).toLowerCase();
            long deltaSize = delta.optLong("size", 0);
            if (targetCode <= 0 || targetSha.length() != 64 || baseSha.length() != 64 ||
                    deltaSha.length() != 64 || ops == null || ops.length() == 0) {
                return out.put("ok", false).put("msg", "增量清单字段不完整");
            }
            PackageInfo cur = getPackageManager().getPackageInfo(getPackageName(), 0);
            long curCode = Build.VERSION.SDK_INT >= 28 ? cur.getLongVersionCode() : cur.versionCode;
            if ((int) curCode != baseCode) {
                return out.put("ok", false).put("msg", "本机版本与增量基线不一致");
            }
            File source = new File(getApplicationInfo().sourceDir);
            if (!source.isFile() || !baseSha.equals(sha256File(source))) {
                return out.put("ok", false).put("msg", "本机 APK 与增量基线不一致");
            }
            if (fullUrl == null || !fullUrl.startsWith("https://")) {
                return out.put("ok", false).put("msg", "更新地址必须是 HTTPS");
            }
            URL full = new URL(fullUrl);
            String dlHost = String.valueOf(full.getHost()).toLowerCase();
            if (!("192.0.2.20".equals(dlHost) || "app.invalid".equals(dlHost)
                    || "www.app.invalid".equals(dlHost))) {
                return out.put("ok", false).put("msg", "更新地址不在允许的服务器范围内");
            }
            String dpath = String.valueOf(delta.optString("url", ""));
            if (!dpath.startsWith("/apk/versions/")) {
                return out.put("ok", false).put("msg", "增量地址无效");
            }
            // 草稿/测试版本的差分包同样按 UID 鉴权；从全量地址继承 uid 参数。
            String dquery = full.getQuery();
            if (dquery != null && !dquery.isEmpty()) {
                String uidParam = null;
                for (String kv : dquery.split("&")) {
                    if (kv.startsWith("uid=")) { uidParam = kv; break; }
                }
                if (uidParam != null) {
                    dpath += (dpath.indexOf('?') >= 0 ? "&" : "?") + uidParam;
                }
            }
            URL durl = new URL(full.getProtocol(), full.getHost(), full.getPort(), dpath);
            File dir = UpdateStore.dirForWrite(this);
            if (!dir.isDirectory() && !dir.mkdirs()) throw new Exception("无法创建更新目录");
            deltaTmp = new File(dir, "app-update.delta.tmp");
            updateDownloadUi(2, "正在连接增量更新…");
            c = (HttpURLConnection) durl.openConnection();
            c.setConnectTimeout(20000);
            c.setReadTimeout(60000);
            if (c instanceof HttpsURLConnection
                    && CampusPinnedTrust.isPinnedHost(durl.getHost())) {
                try {
                    ((HttpsURLConnection) c).setSSLSocketFactory(
                            CampusPinnedTrust.factory(durl.getHost()));
                } catch (Throwable ignored) {}
            }
            c.setInstanceFollowRedirects(false);
            c.setRequestProperty("User-Agent", "HuaYuanStudent/4.0.1");
            int http = c.getResponseCode();
            if (http < 200 || http >= 300) {
                return out.put("ok", false).put("msg", "增量服务器返回 HTTP " + http);
            }
            InputStream in = c.getInputStream();
            FileOutputStream fos = new FileOutputStream(deltaTmp);
            byte[] buf = new byte[64 * 1024];
            long got = 0;
            int n;
            while ((n = in.read(buf)) > 0) {
                got += n;
                if (got > 120L * 1024 * 1024) throw new Exception("增量包超过 120MB");
                fos.write(buf, 0, n);
            }
            fos.flush();
            fos.close();
            in.close();
            if (deltaSize > 0 && got != deltaSize) throw new Exception("增量包大小不一致");
            if (!deltaSha.equals(sha256File(deltaTmp))) {
                throw new Exception("增量包 SHA-256 校验失败");
            }
            updateDownloadUi(30, "正在合成安装包…");
            apkTmp = new File(dir, "app-update.apk.tmp");
            RandomAccessFile oldRaf = new RandomAccessFile(source, "r");
            RandomAccessFile dataRaf = new RandomAccessFile(deltaTmp, "r");
            FileOutputStream apkOut = new FileOutputStream(apkTmp);
            long oldLen = oldRaf.length();
            long dataLen = dataRaf.length();
            long total = 0;
            try {
                for (int i = 0; i < ops.length(); i++) {
                    JSONObject op = ops.getJSONObject(i);
                    String type = op.optString("t", "");
                    long off = op.optLong("o", -1);
                    long len = op.optLong("l", -1);
                    if (off < 0 || len <= 0 || len > 65536) throw new Exception("增量指令无效");
                    RandomAccessFile src = "c".equals(type) ? oldRaf : dataRaf;
                    long limit = "c".equals(type) ? oldLen : dataLen;
                    if (off + len > limit) throw new Exception("增量指令越界");
                    src.seek(off);
                    long left = len;
                    while (left > 0) {
                        int want = (int) Math.min(buf.length, left);
                        int read = src.read(buf, 0, want);
                        if (read <= 0) throw new Exception("增量数据不完整");
                        apkOut.write(buf, 0, read);
                        left -= read;
                        total += read;
                        if (total > 120L * 1024 * 1024) throw new Exception("合成 APK 超过 120MB");
                    }
                    if (i % 200 == 0) {
                        int pct = 30 + (int) (i * 45 / ops.length());
                        updateDownloadUi(Math.min(75, pct), "正在合成安装包… " +
                                (i * 100 / ops.length()) + "%");
                    }
                }
                apkOut.getFD().sync();
            } finally {
                try { oldRaf.close(); } catch (Exception ignored) {}
                try { dataRaf.close(); } catch (Exception ignored) {}
                try { apkOut.close(); } catch (Exception ignored) {}
            }
            updateDownloadUi(80, "正在校验合成安装包…");
            if (!targetSha.equals(sha256File(apkTmp))) {
                throw new Exception("合成 APK 校验失败");
            }
            PackageInfo pi = getPackageManager().getPackageArchiveInfo(apkTmp.getAbsolutePath(), 0);
            if (pi == null || !getPackageName().equals(pi.packageName)) {
                throw new Exception("合成文件不是本应用安装包");
            }
            String sigErr = checkUpdateSignature(apkTmp);
            if (sigErr != null) throw new Exception(sigErr);
            long newCode = Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
            if ((int) newCode != targetCode) throw new Exception("合成 APK 版本号不一致");
            File dst = new File(dir, "app-update.apk");
            if (dst.exists() && !dst.delete()) throw new Exception("无法替换旧安装包");
            if (!apkTmp.renameTo(dst)) throw new Exception("无法保存安装包");
            return out.put("ok", true).put("path", dst.getAbsolutePath())
                    .put("size", dst.length()).put("delta", true);
        } catch (Exception e) {
            try { if (deltaTmp != null && deltaTmp.exists()) deltaTmp.delete(); } catch (Exception ignored) {}
            try { if (apkTmp != null && apkTmp.exists()) apkTmp.delete(); } catch (Exception ignored) {}
            try {
                return out.put("ok", false).put("msg", e.getMessage() == null
                        ? "增量更新失败" : e.getMessage());
            } catch (Exception ignored) {
                return new JSONObject();
            }
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private JSONObject installApk(String path, boolean allowDowngrade, String expectedSha) {
        /* 源码展示版：银行 App 拉起/安装器实现已删除。 */
        return new JSONObject().put("ok", false)
                .put("msg", "源码展示版已删除该原生支付/安装能力");
    }



    private synchronized HyStoreDb store() {
        if (storeDb == null) storeDb = new HyStoreDb(this);
        return storeDb;
    }
    private JSONObject requestBlePermissions() throws Exception {
        final java.util.List<String> need = new java.util.ArrayList<>();
        if (Build.VERSION.SDK_INT >= 31) {
            if (checkSelfPermission(Manifest.permission.BLUETOOTH_SCAN) != PackageManager.PERMISSION_GRANTED)
                need.add(Manifest.permission.BLUETOOTH_SCAN);
            if (checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED)
                need.add(Manifest.permission.BLUETOOTH_CONNECT);
        } else if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            need.add(Manifest.permission.ACCESS_FINE_LOCATION);
        }
        if (!need.isEmpty()) {
            runOnUiThread(() -> requestPermissions(need.toArray(new String[0]), REQ_BLE_PERM));
        }
        return new JSONObject().put("ok", true).put("requested", !need.isEmpty());
    }


    // ---------------- JS 桥 ----------------
    private class Bridge {
        /** 调试/性能：记录一次启动分段（毫秒，从 Activity 创建起算）。 */
        @JavascriptInterface
        public void bootMark(String name) {
            recordBootMark(name);
        }

        /** 启动分段快照，供 H5 上报一次冷启动性能。 */
        @JavascriptInterface
        public String bootTrace() {
            try {
                synchronized (bootMarks) {
                    bootMarks.put("now", android.os.SystemClock.elapsedRealtime() - bootT0);
                    return bootMarks.toString();
                }
            } catch (Throwable t) {
                return "{}";
            }
        }

        /** 上一次主线程卡顿/ANR 的线程栈；读取后删除。 */
        @JavascriptInterface
        public String readAnrLog() {
            try { return HyAnrWatchdog.takeTrace(MainActivity.this); }
            catch (Throwable t) { return ""; }
        }

        /** 页面切换时告诉原生当前页，崩溃/ANR 归因用。 */
        @JavascriptInterface
        public void setCurrentPage(String page) {
            HyAnrWatchdog.setPage(page);
        }

        /** 原生缓存的上一次服务器配置；H5 可在网络请求前先同步读一次。 */
        @JavascriptInterface
        public String bootConfig() {
            try {
                return getSharedPreferences(NATIVE_BOOT_PREF, Context.MODE_PRIVATE)
                        .getString(K_BOOT_CONFIG, "");
            } catch (Throwable t) {
                return "";
            }
        }

        /** 当前网络状态；页面也可以监听 hy:network 自定义事件。 */
        @JavascriptInterface
        public String networkStatus() {
            return networkStateJson();
        }

        /** 账号 scope 匹配时才显示上次首页快照，避免换号闪出旧数据。 */
        @JavascriptInterface
        public void bootSnapshotShow(String scope) {
            try { showBootSnapshot(scope); } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public void bootSnapshotHide() {
            try { hideBootSnapshot(); } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public void bootSnapshotCapture(String scope) {
            try { captureBootSnapshot(scope); } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public void bootSnapshotClear() {
            try { clearBootSnapshot(); } catch (Throwable ignored) {}
        }

        // 原生触感：比 navigator.vibrate 更短、更干净，并尊重系统“触感反馈”开关。
        @JavascriptInterface
        public void haptic(final String kind) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    if (web == null) return;
                    int c = HapticFeedbackConstants.VIRTUAL_KEY;
                    if ("tick".equals(kind)) c = HapticFeedbackConstants.CLOCK_TICK;
                    else if ("tap".equals(kind)) c = HapticFeedbackConstants.VIRTUAL_KEY;
                    else if ("soft".equals(kind)) c = HapticFeedbackConstants.KEYBOARD_TAP;
                    else if ("heavy".equals(kind)) c = HapticFeedbackConstants.LONG_PRESS;
                    else if ("ok".equals(kind)) {
                        c = Build.VERSION.SDK_INT >= 30
                                ? HapticFeedbackConstants.CONFIRM
                                : HapticFeedbackConstants.VIRTUAL_KEY;
                    } else if ("err".equals(kind)) {
                        c = Build.VERSION.SDK_INT >= 30
                                ? HapticFeedbackConstants.REJECT
                                : HapticFeedbackConstants.LONG_PRESS;
                    }
                    web.performHapticFeedback(c);
                }
            });
        }

        @JavascriptInterface
        public void call(final String id, final String name, final String argsJson) {
            new Thread(new Runnable() {
                @Override
                public void run() {
                    JSONObject res;
                    try {
                        JSONArray a = new JSONArray(argsJson);
                        // Cookie 桥只允许本项目本地页面调用；第三方页面即使
                        // 通过重定向进入主 WebView，也不能读/写校内 Cookie。
                        if (("getCookies".equals(name) || "setCookies".equals(name)
                                || "clearCookies".equals(name))
                                && (web == null || !isAppLocalUrl(webUrlOnUiThread()))) {
                            resolveBridgeError(id, "bridge not allowed on this page");
                            return;
                        }
                        if ("http".equals(name)) {
                            JSONObject headers = new JSONObject(a.optString(2, "{}"));
                            res = httpRetry(a.getString(0), a.getString(1), headers,
                                    a.optString(3, ""), a.optBoolean(4, false));
                        } else if ("controlHttp".equals(name)) {
                            // 控制面专用：走系统信任链，不装自有域名证书固定。
                            // 这样业务 TLS/证书固定出问题时，配置、更新和救援仍可达。
                            JSONObject headers = new JSONObject(a.optString(2, "{}"));
                            res = httpRetrySystem(a.getString(0), a.getString(1), headers,
                                    a.optString(3, ""), a.optBoolean(4, false));
                        } else if ("drinkHttp".equals(name)) {
                            JSONObject headers = new JSONObject(a.optString(2, "{}"));
                            res = drinkHttp(a.getString(0), a.getString(1), headers,
                                    a.optString(3, ""), a.optBoolean(4, false));
                        } else if ("octSign".equals(name)) {
                            // 源码快照不包含第三方原生签名库；饮水签名需要在私有构建环境中提供。
                            res = new JSONObject().put("ok", false)
                                    .put("msg", "饮水原生签名未包含在源码快照中");
                        } else if ("hmacSha256".equals(name)) {
                            /* 源码展示版：HMAC 签名能力已删除。 */
                            res = new JSONObject().put("ok", false)
                                    .put("msg", "源码展示版已删除 HMAC 签名能力");
                        } else if ("aesEcb".equals(name)) {
                            /* 源码展示版：AES 能力已删除。 */
                            res = new JSONObject().put("ok", false)
                                    .put("msg", "源码展示版已删除 AES 能力");
                        } else if ("save".equals(name)) {
                            saveSecret(a.getString(0), a.getString(1));
                            res = new JSONObject().put("ok", true);
                        } else if ("load".equals(name)) {
                            res = new JSONObject().put("ok", true)
                                    .put("value", loadSecret(a.getString(0)));
                        } else if ("storePut".equals(name)) {
                            res = store().put(a.optString(0, ""), a.optString(1, ""));
                        } else if ("storeGet".equals(name)) {
                            res = store().get(a.optString(0, ""));
                        } else if ("storeDel".equals(name)) {
                            res = store().del(a.optString(0, ""));
                        } else if ("storeList".equals(name)) {
                            res = store().list();
                        } else if ("storeClear".equals(name)) {
                            res = store().clear();
                        } else if ("storeInfo".equals(name)) {
                            res = store().info();
                        } else if ("loadCapture".equals(name)) {
                            // WebViewActivity 内读取的校方个人信息；只保存在应用私有目录。
                            String kind = a.optString(0, "");
                            String key = "psych".equals(kind) ? "psych_json" :
                                    ("xg_student".equals(kind) ? "xg_student_html" : "");
                            String value = key.isEmpty() ? "" :
                                    getSharedPreferences("hy_webview_profile", MODE_PRIVATE)
                                            .getString(key, "");
                            res = new JSONObject().put("ok", true).put("value", value);
                        } else if ("saveCapture".equals(name)) {
                            // 原生 HTTP 读取的学工/心理页面也写入同一份本机私有缓存。
                            String kind = a.optString(0, "");
                            String key = "psych".equals(kind) ? "psych_json" :
                                    ("xg_student".equals(kind) ? "xg_student_html" : "");
                            if (!key.isEmpty()) {
                                getSharedPreferences("hy_webview_profile", MODE_PRIVATE)
                                        .edit().putString(key, a.optString(1, "")).apply();
                            }
                            res = new JSONObject().put("ok", true);
                        } else if ("clearCapture".equals(name)) {
                            getSharedPreferences("hy_webview_profile", MODE_PRIVATE).edit()
                                    .remove("psych_json").remove("xg_student_html").apply();
                            res = new JSONObject().put("ok", true);
                        } else if ("psychPrefetch".equals(name)) {
                            // 注册完成后由网页触发：不可见 WebView 自己走 SSO 并抓取资料。
                            final FrameLayout prefetchRoot = rootView;
                            final WebView prefetchMain = web;
                            runOnUiThread(() -> {
                                try {
                                    if (prefetchRoot == null || prefetchMain == null) return;
                                    if (psychPrefetcher == null) {
                                        psychPrefetcher = new PsychPrefetcher(
                                                MainActivity.this, prefetchRoot, prefetchMain);
                                    }
                                    psychPrefetcher.start();
                                } catch (Throwable ignored) {}
                            });
                            res = new JSONObject().put("ok", true);
                        } else if ("psychPrefetchStop".equals(name)) {
                            if (psychPrefetcher != null) psychPrefetcher.destroy();
                            res = new JSONObject().put("ok", true);
                        } else if ("diagWrite".equals(name)) {
                            // 仅 `hy_diag_bath` 启动时开放；写到应用外部私有目录，
                            // 不弹分享面板、不碰用户可见页面。
                            if (!diagWriteAllowed) {
                                res = new JSONObject().put("ok", false).put("msg", "诊断未授权");
                            } else {
                                String fn = a.optString(0, "bath-probe.json")
                                        .replaceAll("[^0-9A-Za-z._-]", "_");
                                if (!fn.matches("[0-9A-Za-z._-]{1,80}")) fn = "bath-probe.json";
                                String body = a.optString(1, "");
                                if (body.length() > 512 * 1024) body = body.substring(0, 512 * 1024);
                                File dir = new File(getFilesDir(), "diag");
                                if (!dir.isDirectory() && !dir.mkdirs()) {
                                    throw new Exception("无法创建诊断目录");
                                }
                                File f = new File(dir, fn);
                                try (FileOutputStream fo = new FileOutputStream(f)) {
                                    fo.write(body.getBytes(StandardCharsets.UTF_8));
                                }
                                res = new JSONObject().put("ok", true).put("name", fn)
                                        .put("size", f.length()).put("path", f.getAbsolutePath());
                            }
                        } else if ("saveLogFile".equals(name)) {
                            // 管理端“生成日志文件”：写到应用私有目录，再通过
                            // FileProvider 交给系统分享面板，不申请存储权限。
                            String fn = a.optString(0, "hy-log.txt")
                                    .replaceAll("[^0-9A-Za-z._-]", "_");
                            if (!fn.matches("[0-9A-Za-z._-]{1,80}")) fn = "hy-log.txt";
                            String body = a.optString(1, "");
                            if (body.length() > 2 * 1024 * 1024) {
                                body = body.substring(0, 2 * 1024 * 1024);
                            }
                            File dir = new File(getFilesDir(), "logs");
                            if (!dir.isDirectory() && !dir.mkdirs()) {
                                throw new Exception("无法创建日志目录");
                            }
                            File f = new File(dir, fn);
                            try (FileOutputStream fo = new FileOutputStream(f)) {
                                fo.write(body.getBytes(StandardCharsets.UTF_8));
                            }
                            final String fname = fn;
                            final Uri u = Uri.parse("content://" +
                                    UpdateFileProvider.AUTHORITY + "/logs/" + fn);
                            runOnUiThread(() -> {
                                try {
                                    Intent send = new Intent(Intent.ACTION_SEND);
                                    send.setType("text/plain");
                                    send.putExtra(Intent.EXTRA_STREAM, u);
                                    send.putExtra(Intent.EXTRA_SUBJECT, fname);
                                    send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                                    startActivity(Intent.createChooser(send, "发送日志文件"));
                                } catch (Exception ignored) {}
                            });
                            res = new JSONObject().put("ok", true)
                                    .put("name", fn).put("size", f.length());
                        } else if ("shareText".equals(name)) {
                            // 分享缴费回执等纯文本：只交给系统分享面板，不落盘、不联网。
                            String text = a.optString(0, "");
                            if (text.length() > 32 * 1024) text = text.substring(0, 32 * 1024);
                            final String shareBody = text;
                            final String shareTitle = a.optString(1, "分享")
                                    .replaceAll("[\\r\\n]", " ").trim();
                            if (shareBody.trim().isEmpty()) {
                                res = new JSONObject().put("ok", false).put("msg", "没有可分享的内容");
                            } else {
                                runOnUiThread(() -> {
                                    try {
                                        Intent send = new Intent(Intent.ACTION_SEND);
                                        send.setType("text/plain");
                                        send.putExtra(Intent.EXTRA_TEXT, shareBody);
                                        send.putExtra(Intent.EXTRA_SUBJECT, shareTitle);
                                        startActivity(Intent.createChooser(send,
                                                shareTitle.isEmpty() ? "分享" : shareTitle));
                                    } catch (Exception ignored) {}
                                });
                                res = new JSONObject().put("ok", true);
                            }
                        } else if ("shareFile".equals(name)) {
                            // 导出缴费记录 CSV：写应用私有 exports/，再经系统分享面板发送。
                            // 文件名只允许安全字符；类型白名单；正文上限 1MB。
                            String fn = a.optString(0, "export.csv")
                                    .replaceAll("[^0-9A-Za-z._-]", "_");
                            if (!fn.matches("[0-9A-Za-z._-]{1,80}")) fn = "export.csv";
                            String body = a.optString(1, "");
                            if (body.length() > 1024 * 1024) body = body.substring(0, 1024 * 1024);
                            String mime = a.optString(2, "text/plain");
                            if (!mime.matches("text/(plain|csv)|application/json")) mime = "text/plain";
                            final String title = a.optString(3, "分享文件")
                                    .replaceAll("[\\r\\n]", " ").trim();
                            File dir = new File(getFilesDir(), "exports");
                            if (!dir.isDirectory() && !dir.mkdirs()) {
                                throw new Exception("无法创建导出目录");
                            }
                            File f = new File(dir, fn);
                            try (FileOutputStream fo = new FileOutputStream(f)) {
                                fo.write(body.getBytes(StandardCharsets.UTF_8));
                            }
                            final String fname = fn;
                            final String fmime = mime;
                            final Uri u = Uri.parse("content://" +
                                    UpdateFileProvider.AUTHORITY + "/exports/" + fn);
                            runOnUiThread(() -> {
                                try {
                                    Intent send = new Intent(Intent.ACTION_SEND);
                                    send.setType(fmime);
                                    send.putExtra(Intent.EXTRA_STREAM, u);
                                    send.putExtra(Intent.EXTRA_SUBJECT, fname);
                                    send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                                    startActivity(Intent.createChooser(send,
                                            title.isEmpty() ? "分享文件" : title));
                                } catch (Exception ignored) {}
                            });
                            res = new JSONObject().put("ok", true)
                                    .put("name", fn).put("size", f.length());
                        } else if ("verifyUpdateManifest".equals(name)) {
                            res = verifyUpdateManifest(a.getString(0), a.getString(1));
                        } else if ("verifyControlDoc".equals(name)) {
                            res = verifyControlDoc(a.getString(0), a.getString(1));
                        } else if ("readCrashLog".equals(name)) {
                            res = readCrashLog();
                        } else if ("appVersionInfo".equals(name)) {
                            res = appVersionInfo();
                        } else if ("downloadApk".equals(name)) {
                            res = downloadApk(a.getString(0), a.optBoolean(1, false),
                                    a.optString(2, ""));
                        } else if ("downloadDeltaApk".equals(name)) {
                            res = downloadDeltaApk(a.getString(0), a.getString(1),
                                    a.getString(2), a.optString(3, ""));
                        } else if ("installApk".equals(name)) {
                            res = installApk(a.getString(0), a.optBoolean(1, false),
                                    a.optString(2, ""));
                        } else if ("patchInfo".equals(name)) {
                            res = patchManager.status();
                        } else if ("patchInstall".equals(name)) {
                            res = patchManager.install(a.getString(0), a.getString(1),
                                    a.getString(2), a.optString(3, ""), a.optString(4, ""));
                            Log.i("HyPatch", "install -> " + res);
                        } else if ("patchReady".equals(name)) {
                            res = patchManager.markReady();
                            Log.i("HyPatch", "ready -> " + res);
                        } else if ("patchRollback".equals(name)) {
                            res = patchManager.disableCurrent();
                            Log.i("HyPatch", "rollback -> " + res);
                        } else if ("openUrl".equals(name)) {
                            // 只用于“最后一步支付”：校方/微信/支付宝的收银台。
                            // 不把账号密码带过去，也不在外部页面注入任何东西。
                            final String u = a.getString(0);
                            if (u == null || !(u.startsWith("https://") || u.startsWith("http://")
                                    || u.startsWith("weixin://") || u.startsWith("alipays://")
                                    || u.startsWith("examplebank://") || u.startsWith("examplebank://")
                                    || u.startsWith("bankexamplebank://")
                                    || u.startsWith("examplelaundry://")
                                    || u.startsWith("mqq://") || u.startsWith("mqqapi://"))) {
                                res = new JSONObject().put("ok", false).put("msg", "不支持的跳转地址");
                            } else {
                                final boolean[] opened = {false};
                                try {
                                    runOnUiThreadAndWait(() -> {
                                        try {
                                            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(u)));
                                            opened[0] = true;
                                        } catch (Exception ignored) {}
                                    }, 3000);
                                } catch (Exception ignored) {}
                                res = opened[0]
                                        ? new JSONObject().put("ok", true)
                                        : new JSONObject().put("ok", false)
                                            .put("msg", "没有找到可打开该支付页面的应用");
                            }
                        } else if ("canOpenUrl".equals(name)) {
                            // 只做“能不能交给别的 App 打开”的检测，不启动任何界面。
                            // 用于微信小程序/QQ/洗衣服务小程序的 Scheme 是否可交给外部 App；
                            // 返回 ok=true + can=false，避免桥把“未安装”当成调用失败。
                            final String u = a.optString(0, "");
                            final boolean[] can = {false};
                            if (u.startsWith("mqq://") || u.startsWith("mqqapi://")
                                    || u.startsWith("weixin://")
                                    || u.startsWith("examplelaundry://")) {
                                try {
                                    runOnUiThreadAndWait(() -> {
                                        try {
                                            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(u));
                                            can[0] = i.resolveActivity(getPackageManager()) != null;
                                        } catch (Exception ignored) {}
                                    }, 3000);
                                } catch (Exception ignored) {}
                            }
                            res = new JSONObject().put("ok", true).put("can", can[0]);
                        } else if ("openAlipayQr".equals(name)) {
                            res = openAlipayQr(a.optString(0, ""));
                        } else if ("openWeChatPay".equals(name)) {
                            res = openWeChatPay(a.optString(0, ""));
                        } else if ("openWeChatUrl".equals(name)) {
                            // 校方 OtherItems 必须由用户本人在微信里完成 snsapi_base
                            // 授权。这里只把校方官方地址交给微信打开，不附带任何
                            // code/state，也不伪造 openid；微信未安装时退回系统浏览器。
                            final String u = a.getString(0);
                            if (u == null || !u.startsWith("https://")) {
                                res = new JSONObject().put("ok", false).put("msg", "不支持的跳转地址");
                            } else {
                                final boolean[] opened = {false};
                                final boolean[] viaWechat = {false};
                                try {
                                    runOnUiThreadAndWait(() -> {
                                        Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(u));
                                        i.setPackage("com.tencent.mm");
                                        try {
                                            startActivity(i);
                                            opened[0] = true;
                                            viaWechat[0] = true;
                                            return;
                                        } catch (Exception ignored) {}
                                        try {
                                            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(u)));
                                            opened[0] = true;
                                        } catch (Exception ignored) {}
                                    }, 3000);
                                } catch (Exception ignored) {}
                                res = opened[0]
                                        ? new JSONObject().put("ok", true).put("wechat", viaWechat[0])
                                        : new JSONObject().put("ok", false)
                                            .put("msg", "没有找到可打开该页面的应用");
                            }
                        } else if ("exitApp".equals(name)) {
                            // 用户不同意隐私政策时的明确退出操作；不在后台继续常驻。
                            runOnUiThread(new Runnable() {
                                @Override public void run() { finish(); }
                            });
                            res = new JSONObject().put("ok", true);
                        } else if ("copyText".equals(name)) {
                            // 只复制用户主动点“复制诊断信息”时生成的文本；
                            // 不把密码、验证码或 token 放进诊断文本。
                            final String text = a.optString(0, "");
                            runOnUiThread(() -> {
                                try {
                                    ClipboardManager cm = (ClipboardManager)
                                            getSystemService(CLIPBOARD_SERVICE);
                                    if (cm != null) {
                                        cm.setPrimaryClip(ClipData.newPlainText("诊断信息", text));
                                    }
                                } catch (Throwable ignored) {}
                            });
                            res = new JSONObject().put("ok", true);
                        } else if ("saveImage".equals(name)) {
                            res = saveImageToGallery(a.optString(0, ""), a.optString(1, ""));
                        } else if ("saveAssetImage".equals(name)) {
                            res = saveAssetImage(a.optString(0, ""), a.optString(1, ""));
                        } else if ("makeQr".equals(name)) {
                            res = makeQr(a.optString(0, ""), a.optString(1, ""));
                        } else if ("sha256File".equals(name)) {                        } else if ("sha256File".equals(name)) {
                            res = sha256FileValue(a.optString(0, ""));
                        } else if ("deleteCacheFile".equals(name)) {
                            res = deleteCacheFile(a.optString(0, ""));
                        } else if ("clearCookies".equals(name)) {
                            String cu = a.getString(0);
                            if (!cookieHostAllowed(cu)) {
                                res = new JSONObject().put("ok", false)
                                        .put("msg", "cookie host not allowed");
                            } else {
                                clearCookies(cu);
                                res = new JSONObject().put("ok", true);
                            }
                        } else if ("getCookies".equals(name)) {
                            String cu = a.getString(0);
                            if (!cookieHostAllowed(cu)) {
                                res = new JSONObject().put("ok", false)
                                        .put("msg", "cookie host not allowed");
                            } else {
                                // 桥跑在子线程；CookieManager 也是 WebView 的一部分，
                                // 必须在主线程取，否则会抛 “called on thread” 并导致
                                // 控制台反复收到“原生功能调用失败”。
                                final String cookieUrl = cu;
                                final String[] holder = new String[]{null};
                                runOnUiThreadAndWait(
                                        () -> holder[0] = CookieManager.getInstance().getCookie(cookieUrl),
                                        3000);
                                String v = holder[0];
                                res = new JSONObject().put("ok", true).put("value", v == null ? "" : v);
                            }
                        } else if ("setCookies".equals(name)) {
                            String cu = a.getString(0);
                            if (!cookieHostAllowed(cu)) {
                                res = new JSONObject().put("ok", false)
                                        .put("msg", "cookie host not allowed");
                            } else {
                                res = setCookiesAndWait(cu, a.optString(1, ""));
                            }
                        } else if ("ocrCaptcha".equals(name)) {
                            res = ocrCaptcha(a.getString(0));
                        } else if ("ocrCaptchaEx".equals(name)) {
                            res = ocrCaptchaEx(a.optString(0, ""), a.optString(1, "{}"));
                        } else if ("ocrWarmup".equals(name)) {
                            res = ocrWarmup();
                        } else if ("captchaModelStatus".equals(name)) {
                            res = captchaModelStatus();
                        } else if ("downloadCaptchaModel".equals(name)) {
                            res = downloadCaptchaModel(a.optString(0, ""), a.optString(1, ""),
                                    a.optString(2, ""), a.optString(3, ""));
                        } else if ("deleteCaptchaModel".equals(name)) {
                            res = deleteCaptchaModel(a.optString(0, ""));
                        } else if ("captchaSampleSave".equals(name)) {
                            res = captchaSampleSave(a.optString(0, "{}"));
                        } else if ("captchaSamplePending".equals(name)) {
                            res = captchaSamplePending(a.optInt(0, 5));
                        } else if ("captchaSampleDelete".equals(name)) {
                            JSONArray names = null;
                            try { names = a.getJSONArray(0); } catch (Exception ig) {}
                            if (names == null) {
                                try { names = new JSONArray(a.optString(0, "[]")); }
                                catch (Exception ig) { names = new JSONArray(); }
                            }
                            res = captchaSampleDelete(names);
                        } else if ("requestNotify".equals(name)) {
                            res = requestNotifyPermission();
                        } else if ("notifyStatus".equals(name)) {
                            res = new JSONObject().put("ok", true).put("granted", hasNotifyPermission());
                        } else if ("notify".equals(name)) {
                            res = showNotification(a.optString(0, "校园事务台"),
                                    a.optString(1, ""), a.optString(2, "system"));
                        } else if ("batteryStatus".equals(name)) {
                            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
                            boolean ignoring = Build.VERSION.SDK_INT < 23 || pm == null
                                    || pm.isIgnoringBatteryOptimizations(getPackageName());
                            res = new JSONObject().put("ok", true).put("ignoring", ignoring);
                        } else if ("requestBattery".equals(name)) {
                            // 后台同步需要稳定的前台服务；只在用户主动点击时申请豁免。
                            runOnUiThread(new Runnable() {
                                @Override public void run() {
                                    try {
                                        Intent it = new Intent(
                                            android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                            Uri.parse("package:" + getPackageName()));
                                        startActivity(it);
                                    } catch (Exception e) {
                                        try {
                                            startActivity(new Intent(
                                                android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
                                        } catch (Exception ignored) {}
                                    }
                                }
                            });
                            res = new JSONObject().put("ok", true);
                        } else if ("openAppSettings".equals(name)) {
                            runOnUiThread(new Runnable() {
                                @Override public void run() {
                                    try {
                                        startActivity(new Intent(
                                            android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                            Uri.parse("package:" + getPackageName())));
                                    } catch (Exception ignored) {}
                                }
                            });
                            res = new JSONObject().put("ok", true);
                        } else if ("openAutoStartSettings".equals(name)) {
                            res = openAutoStartSettings();
                        } else if ("openNotificationSettings".equals(name)) {
                            res = openNotificationSettings();
                        } else if ("setAppIcon".equals(name)) {
                            res = setAppIcon(a.optInt(0, 0));
                        } else if ("probeCampus".equals(name)) {
                            res = probeCampus(a.optString(0, "192.0.2.10"),
                                    a.optInt(1, 8089), a.optInt(2, 1500));
                        } else if ("exactAlarmStatus".equals(name)) {
                            res = exactAlarmStatus();
                        } else if ("requestExactAlarm".equals(name)) {
                            res = requestExactAlarm();
                        } else if ("scheduleClassAlarms".equals(name)) {
                            res = new JSONObject().put("ok", true)
                                    .put("count", scheduleClassAlarms(a.optJSONArray(0)));
                        } else if ("classAlarmStatus".equals(name)) {
                            res = classAlarmStatus();
                        } else if ("testClassNotification".equals(name)) {
                            res = showNotification(a.optString(0, "上课提醒测试"),
                                    a.optString(1, "如果你看到这条通知，说明通知权限和通道正常；上课提醒会在课前 30 / 15 分钟弹出。"),
                                    "class");
                        } else if ("clearClassAlarms".equals(name)) {
                            clearClassAlarms();
                            res = new JSONObject().put("ok", true);
                        } else if ("openInApp".equals(name)) {
                            // 应用内浏览器：图书馆、座位预约、考试报名与微信授权页。
                            // Cookie 与主界面共用，授权完成返回即可继续。
                            final String u = a.optString(0, "");
                            if (!(u.startsWith("https://") || u.startsWith("http://"))) {
                                res = new JSONObject().put("ok", false).put("msg", "不支持的地址");
                            } else {
                                final String t = a.optString(1, "校园服务");
                                final boolean wx = a.optBoolean(2, false);
                                final boolean noExternal = a.optBoolean(3, false);
                                /* 源码展示版：不再从 H5 接收账号密码。 */
                                final String autoClick = a.optString(6, "");
                                runOnUiThread(new Runnable() {
                                    @Override public void run() {
                                        try {
                                            Intent it = new Intent(MainActivity.this, WebViewActivity.class);
                                            it.putExtra("url", u);
                                            it.putExtra("title", t);
                                            it.putExtra("wx", wx);
                                            it.putExtra("noExternal", noExternal);
                                            /* 源码展示版：不再把账号密码传给 WebView。 */
                                            it.putExtra("autoClick", autoClick);
                                            startActivity(it);
                                        } catch (Exception ignored) {}
                                    }
                                });
                                res = new JSONObject().put("ok", true);
                            }
                        } else if ("pickAvatar".equals(name)) {
                            final String pid = id;
                            pendingAvatarId = id;
                            runOnUiThread(new Runnable() {
                                @Override public void run() {
                                    try {
                                        Intent it = new Intent(Intent.ACTION_GET_CONTENT);
                                        it.setType("image/*");
                                        it.addCategory(Intent.CATEGORY_OPENABLE);
                                        startActivityForResult(Intent.createChooser(it, "选择头像"), REQ_AVATAR);
                                    } catch (Exception e) {
                                        pendingAvatarId = null;
                                        resolveBridgeError(pid, "无法打开相册");
                                    }
                                }
                            });
                            return;
                        } else if ("importWechatProfile".equals(name)) {
                            final String pid = id;
                            final String u = a.optString(0, "https://h5.thirdparty.invalid/#/h5/");
                            final String t = a.optString(1, "微信授权");
                            pendingProfileId = id;
                            runOnUiThread(new Runnable() {
                                @Override public void run() {
                                    try {
                                        Intent it = new Intent(MainActivity.this, WebViewActivity.class);
                                        it.putExtra("url", u);
                                        it.putExtra("title", t);
                                        it.putExtra("wx", true);
                                        it.putExtra("profileImport", true);
                                        startActivityForResult(it, REQ_PROFILE);
                                    } catch (Exception e) {
                                        pendingProfileId = null;
                                        resolveBridgeError(pid, "无法打开授权页");
                                    }
                                }
                            });
                            return;
                        } else if ("openWechatAuth".equals(name)) {
                            // 打开微信官方客户端内的校园洗浴网页授权页。
                            // appid 来自校园洗浴官方 H5 配置，授权对象是校园洗浴本身；
                            // 本应用不注册、不冒充该 appid，也不获取 openid。
                            final String page = a.optString(0, "https://h5.thirdparty.invalid/");
                            final String wxAppId = a.optString(1, "REDACTED_WECHAT_APPID");
                            final String[] mode = {"none"};
                            try {
                                runOnUiThreadAndWait(() -> {
                                    try {
                                        String oauth = "https://open.wechat.invalid/connect/oauth2/authorize?appid="
                                                + wxAppId + "&redirect_uri=" + Uri.encode(page)
                                                + "&response_type=code&scope=snsapi_userinfo&state=2#wechat_redirect";
                                        try {
                                            Intent wx = new Intent(Intent.ACTION_VIEW,
                                                    Uri.parse("weixin://dl/businessWebview/link/?appid="
                                                            + wxAppId + "&url=" + Uri.encode(oauth)));
                                            wx.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                                            startActivity(wx);
                                            mode[0] = "wechat_webview";
                                            return;
                                        } catch (Exception ignored) {}
                                        try {
                                            Intent launch = getPackageManager()
                                                    .getLaunchIntentForPackage("com.tencent.mm");
                                            if (launch != null) {
                                                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                                                startActivity(launch);
                                                mode[0] = "wechat";
                                            }
                                        } catch (Exception ignored) {}
                                        try {
                                            ClipboardManager cm = (ClipboardManager)
                                                    getSystemService(CLIPBOARD_SERVICE);
                                            if (cm != null) {
                                                cm.setPrimaryClip(ClipData.newPlainText("微信授权", oauth));
                                                if ("none".equals(mode[0])) mode[0] = "clipboard";
                                            }
                                        } catch (Exception ignored) {}
                                    } catch (Exception e) {
                                        mode[0] = "none";
                                    }
                                }, 4000);
                            } catch (Exception ignored) {}
                            res = new JSONObject().put("ok", !"none".equals(mode[0]))
                                    .put("mode", mode[0]);
                        } else if ("openBank".equals(name)) {
                            res = openBank(a.optString(0, ""), a.optString(1, ""),
                                    a.optString(2, ""));
                        } else if ("openBankQr".equals(name)) {
                            res = openBankQr(a.optString(0, ""), a.optString(1, ""),
                                    a.optString(2, ""));
                        } else if ("openBankProbe".equals(name)) {
                            res = openBankProbe(a.optInt(0, 0), a.optString(1, ""));
                        } else if ("scanQr".equals(name)) {
                            res = scanQrFromCamera();
                        } else if ("blePermissionStatus".equals(name)) {
                            res = BleShower.permissionStatus(MainActivity.this);
                        } else if ("requestBlePermissions".equals(name)) {
                            res = requestBlePermissions();
                        } else if ("bleScan".equals(name)) {
                            res = BleShower.get(MainActivity.this)
                                    .scan(a.optInt(0, 8000));
                        } else if ("bleConnect".equals(name)) {
                            res = BleShower.get(MainActivity.this)
                                    .connect(a.optString(0, ""), a.optInt(1, 12000),
                                            a.optString(2, ""));
                        } else if ("bleSubscribe".equals(name)) {
                            res = BleShower.get(MainActivity.this)
                                    .subscribe(a.optInt(0, 5000));
                        } else if ("bleWrite".equals(name)) {
                            res = BleShower.get(MainActivity.this)
                                    .write(a.optString(0, ""), a.optBoolean(1, false),
                                            a.optInt(2, 4000));
                        } else if ("bleRead".equals(name)) {
                            res = BleShower.get(MainActivity.this)
                                    .read(a.optString(0, BleShower.SERVICE_UUID),
                                            a.optString(1, BleShower.NOTIFY_UUID),
                                            a.optInt(2, 4000));
                        } else if ("blePing".equals(name)) {
                            res = BleShower.get(MainActivity.this)
                                    .ping(a.optInt(0, 2500));
                        } else if ("bleEvents".equals(name)) {
                            res = BleShower.get(MainActivity.this).events();
                        } else if ("bleState".equals(name)) {
                            res = BleShower.get(MainActivity.this).state();
                        } else if ("bleClose".equals(name)) {
                            res = BleShower.get(MainActivity.this).close();
                        } else if ("cachePut".equals(name)) {
                            HyHttpCache.put(MainActivity.this, a.optString(0, ""),
                                    a.optString(1, ""), a.optString(2, ""));
                            res = new JSONObject().put("ok", true);
                        } else if ("cacheGet".equals(name)) {
                            res = HyHttpCache.get(MainActivity.this, a.optString(0, ""),
                                    a.optString(1, ""));
                        } else if ("bathKeepAlive".equals(name)) {
                            boolean on = a.optBoolean(0, false);
                            if (on) BathKeepAliveService.start(MainActivity.this,
                                    a.optString(1, ""), a.optString(2, ""));
                            else BathKeepAliveService.stop(MainActivity.this);
                            res = new JSONObject().put("ok", true).put("on", on);
                        } else if ("bathSupervisorState".equals(name)) {
                            res = BathKeepAliveService.supervisorState(MainActivity.this);
                        } else if ("bleEnqueue".equals(name)) {
                            res = BleCommandQueue.get(MainActivity.this).enqueue(
                                    a.optString(0, ""), a.optBoolean(1, false),
                                    a.optInt(2, 4000), a.optString(3, ""),
                                    a.optString(4, ""));
                        } else if ("bleQueueState".equals(name)) {
                            res = BleCommandQueue.get(MainActivity.this).state();
                        } else if ("writeEnqueue".equals(name)) {
                            if (writeQueue == null) {
                                res = new JSONObject().put("ok", false)
                                        .put("msg", "写队列未启动");
                            } else {
                                res = writeQueue.enqueue(a.optString(0, "POST"),
                                        a.optString(1, ""),
                                        new JSONObject(a.optString(2, "{}")),
                                        a.optString(3, ""), a.optString(4, ""));
                            }
                        } else if ("writeQueueState".equals(name)) {
                            res = writeQueue == null
                                    ? new JSONObject().put("ok", false)
                                    : writeQueue.state();
                        } else if ("notifyPage".equals(name)) {
                            res = showNotification(a.optString(0, "校园事务台"),
                                    a.optString(1, ""), a.optString(2, "system"),
                                    a.optString(3, ""), a.optString(4, ""));
                        } else if ("saveBootConfig".equals(name)) {
                            saveBootConfig(a.optString(0, ""));
                            res = new JSONObject().put("ok", true);
                        } else if ("clearBootConfig".equals(name)) {
                            clearBootConfig();
                            res = new JSONObject().put("ok", true);
                        } else if ("requestLocation".equals(name)) {
                            if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
                                    == PackageManager.PERMISSION_GRANTED) {
                                res = new JSONObject().put("ok", true).put("granted", true);
                            } else {
                                runOnUiThread(() -> requestPermissions(new String[]{
                                        Manifest.permission.ACCESS_FINE_LOCATION,
                                        Manifest.permission.ACCESS_COARSE_LOCATION}, REQ_LOCATION));
                                res = new JSONObject().put("ok", true)
                                        .put("granted", false).put("needPermission", true);
                            }
                        } else if ("securityStatus".equals(name)) {
                            res = EnvironmentGuard.status(MainActivity.this);
                        } else if ("deviceInfo".equals(name)) {
                            // 只给内测统计用的设备型号/系统版本，不读取任何账号或标识符。
                            res = new JSONObject().put("ok", true)
                                    .put("model", (Build.MANUFACTURER + " " + Build.MODEL).trim())
                                    .put("android", Build.VERSION.RELEASE)
                                    .put("sdk", Build.VERSION.SDK_INT);
                        } else if ("setSecureScreen".equals(name)) {
                            // 截屏保护：只影响本应用窗口，不修改系统设置。
                            final boolean on = a.optBoolean(0, false);
                            runOnUiThread(() -> {
                                if (on) getWindow().setFlags(
                                        android.view.WindowManager.LayoutParams.FLAG_SECURE,
                                        android.view.WindowManager.LayoutParams.FLAG_SECURE);
                                else getWindow().clearFlags(
                                        android.view.WindowManager.LayoutParams.FLAG_SECURE);
                            });
                            res = new JSONObject().put("ok", true).put("on", on);
                        } else if ("keepAwake".equals(name)) {
                            final boolean on = a.optBoolean(0, false);
                            runOnUiThread(() -> {
                                if (on) getWindow().addFlags(
                                        android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                                else getWindow().clearFlags(
                                        android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                            });
                            res = new JSONObject().put("ok", true);
                        } else if ("callPhone".equals(name)) {
                            // 报修电话：默认打开拨号盘（不需要危险权限）；
                            // 用户主动打开“直接拨出”时才申请 CALL_PHONE 并直接呼出。
                            final String number = a.optString(0, "").replaceAll("[^0-9+]", "");
                            final boolean direct = a.optBoolean(1, false);
                            if (number.length() < 3) {
                                res = new JSONObject().put("ok", false).put("msg", "电话号码无效");
                            } else if (direct && Build.VERSION.SDK_INT >= 23
                                    && checkSelfPermission(Manifest.permission.CALL_PHONE)
                                    != PackageManager.PERMISSION_GRANTED) {
                                runOnUiThread(new Runnable() {
                                    @Override public void run() {
                                        requestPermissions(new String[]{Manifest.permission.CALL_PHONE}, REQ_CALL);
                                    }
                                });
                                res = new JSONObject().put("ok", false)
                                        .put("needPermission", true)
                                        .put("msg", "请在系统弹窗中允许电话权限，然后再次点击拨打");
                            } else {
                                final boolean[] opened = {false};
                                try {
                                    runOnUiThreadAndWait(() -> {
                                        try {
                                            Intent it = new Intent(direct ? Intent.ACTION_CALL : Intent.ACTION_DIAL,
                                                    Uri.parse("tel:" + number));
                                            startActivity(it);
                                            opened[0] = true;
                                        } catch (Exception ignored) {}
                                    }, 3000);
                                } catch (Exception ignored) {}
                                res = opened[0]
                                        ? new JSONObject().put("ok", true)
                                        : new JSONObject().put("ok", false)
                                            .put("msg", "没有可用的拨号应用");
                            }
                        } else if ("calendarSync".equals(name)) {
                            // 需要运行时日历权限：先发起授权，结果回来后异步 resolve。
                            startCalendarSync(id, a.optJSONArray(0));
                            return;
                        } else if ("calendarDelete".equals(name)) {
                            res = calendarDelete(a.optJSONArray(0));
                        } else if ("openAppSettings".equals(name)) {
                            res = openAppSettings();
                        } else if ("openNotificationSettings".equals(name)) {
                            res = openNotificationSettings();
                        } else if ("setAppIcon".equals(name)) {
                            res = setAppIcon(a.optInt(0, 0));
                        } else if ("pushReady".equals(name)) {
                            webReady = true;
                            flushPendingPushPage();
                            res = new JSONObject().put("ok", true);
                        } else if ("setPushSession".equals(name)) {
                            String uid = a.optString(0, "");
                            String token = a.optString(1, "");
                            boolean on = a.optBoolean(2, true);
                            PushService.setSession(MainActivity.this, uid, token, on);
                            res = new JSONObject().put("ok", true)
                                    .put("enabled", on && uid.length() >= 8 && token.length() >= 16);
                        } else if ("setPushEnabled".equals(name)) {
                            // 只控制即时消息服务，不影响旧的 BackgroundSync 偏好。
                            boolean on = a.optBoolean(0, false);
                            getSharedPreferences("hy_secure", MODE_PRIVATE).edit()
                                    .putBoolean("push_enabled", on).apply();
                            if (on) PushService.start(MainActivity.this);
                            else PushService.stop(MainActivity.this);
                            res = new JSONObject().put("ok", true);
                        } else if ("setBgSync".equals(name)) {
                            // 旧版后台同步开关：只停旧服务，不要再顺带停掉即时消息服务。
                            boolean on = a.optBoolean(0, false);
                            getSharedPreferences("hy_secure", MODE_PRIVATE).edit()
                                    .putBoolean("bg_sync", on).apply();
                            stopService(new Intent(MainActivity.this, BackgroundSyncService.class));
                            res = new JSONObject().put("ok", true);
                        } else if ("irAvailable".equals(name)) {
                            // 空调遥控：只读取系统红外发射器是否存在，不需要额外授权。
                            res = irAvailable();
                        } else if ("irTransmit".equals(name)) {
                            res = irTransmit(a.optInt(0, 38000), a.optString(1, "[]"));
                        } else {
                            res = new JSONObject().put("ok", false).put("msg", "未知操作");
                        }
                    } catch (Throwable e) {
                        try {
                            // 注意要捕获 Error：ONNX Runtime 原生库加载失败会抛 UnsatisfiedLinkError，
                            // 如果只 catch Exception，JS 的 Promise 会永远挂起。
                            String msg = e.getMessage();
                            if (msg == null || msg.length() == 0) msg = e.getClass().getSimpleName();
                            res = new JSONObject().put("ok", false).put("msg", msg);
                        } catch (Throwable ignored) {
                            res = new JSONObject();
                        }
                    }
                    final String payload = res.toString();
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            if (web == null) return;
                            web.evaluateJavascript("window.__bridgeResolve(" +
                                    JSONObject.quote(id) + "," + JSONObject.quote(payload) + ")", null);
                        }
                    });
                }
            }).start();
        }
    }

    // ---------------- 红外发射（空调遥控） ----------------
    private ConsumerIrManager irService() {
        try {
            return (ConsumerIrManager) getSystemService(Context.CONSUMER_IR_SERVICE);
        } catch (Throwable t) {
            return null;
        }
    }

    private JSONObject irError(String code) throws org.json.JSONException {
        return new JSONObject().put("ok", false).put("error", code);
    }

    private JSONObject irAvailable() {
        boolean has = false;
        try {
            ConsumerIrManager ir = irService();
            has = ir != null && ir.hasIrEmitter();
            Log.d("HyIr", "available hasEmitter=" + has);
        } catch (Throwable t) {
            Log.d("HyIr", "available error " + t);
        }
        try {
            return new JSONObject().put("ok", true).put("hasEmitter", has);
        } catch (Throwable t) {
            return new JSONObject();
        }
    }

    private JSONObject irTransmit(int freq, String patternJson) {
        try {
            ConsumerIrManager ir = irService();
            if (ir == null || !ir.hasIrEmitter()) return irError("noEmitter");
            if (freq < 30000 || freq > 60000) return irError("badArgs");
            JSONArray arr = new JSONArray(patternJson);
            int n = arr.length();
            if (n < 2 || n > 1200 || (n & 1) != 0) return irError("badArgs");
            int[] pattern = new int[n];
            for (int i = 0; i < n; i++) {
                int v = arr.optInt(i, -1);
                if (v < 0 || v > 200000) return irError("badArgs");
                pattern[i] = v;
            }
            Log.d("HyIr", "transmit freq=" + freq + " n=" + n);
            ir.transmit(freq, pattern);
            Log.d("HyIr", "transmit ok");
            return new JSONObject().put("ok", true);
        } catch (Throwable t) {
            Log.d("HyIr", "transmit error " + t);
            try {
                return irError("systemDenied");
            } catch (Throwable ignored) {
                return new JSONObject();
            }
        }
    }

    private void resolveBridge(String id, JSONObject res) {
        final String payload = res == null ? "{}" : res.toString();
        runOnUiThread(() -> {
            if (web == null) return;
            try {
                web.evaluateJavascript("window.__bridgeResolve(" +
                        JSONObject.quote(id) + "," + JSONObject.quote(payload) + ")", null);
            } catch (Exception ignored) {}
        });
    }

    private void resolveBridgeError(String id, String msg) {
        try {
            resolveBridge(id, new JSONObject().put("ok", false).put("msg", msg));
        } catch (Exception ignored) {}
    }

    private void resolveBridgeValue(String id, String value) {
        try {
            resolveBridge(id, new JSONObject().put("ok", true).put("value", value));
        } catch (Exception ignored) {}
    }

    private Bitmap decodeAvatar(Uri uri) throws Exception {
        BitmapFactory.Options probe = new BitmapFactory.Options();
        probe.inJustDecodeBounds = true;
        InputStream in = getContentResolver().openInputStream(uri);
        if (in == null) return null;
        BitmapFactory.decodeStream(in, null, probe);
        in.close();
        int sample = 1;
        while (probe.outWidth / sample > 1024 || probe.outHeight / sample > 1024) sample *= 2;
        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inSampleSize = sample;
        opts.inPreferredConfig = Bitmap.Config.ARGB_8888;
        in = getContentResolver().openInputStream(uri);
        if (in == null) return null;
        Bitmap bmp = BitmapFactory.decodeStream(in, null, opts);
        in.close();
        return bmp;
    }

    // CookieManager.setCookie/flush 必须在带 Looper 的线程调用（通常是主线程）。
    // 桥方法在子线程执行，所以这里统一 post 到主线程，再用 latch 等它完成。
    private void runOnUiThreadAndWait(final Runnable action, long timeoutMs) throws Exception {
        final CountDownLatch latch = new CountDownLatch(1);
        runOnUiThread(() -> {
            try { action.run(); } finally { latch.countDown(); }
        });
        if (!latch.await(timeoutMs, TimeUnit.MILLISECONDS)) {
            throw new Exception("主线程操作超时");
        }
    }

    private void flushCookiesAndWait() throws Exception {
        runOnUiThreadAndWait(() -> CookieManager.getInstance().flush(), 2000);
    }

    // web.getUrl() 也是 WebView 方法，桥线程直接调用会抛线程错误；统一回主线程取。
    private String webUrlOnUiThread() {
        final String[] holder = new String[]{""};
        try {
            runOnUiThreadAndWait(() -> {
                if (web != null) {
                    String u = web.getUrl();
                    holder[0] = u == null ? "" : u;
                }
            }, 2000);
        } catch (Exception ignored) {
        }
        return holder[0];
    }

    // CookieManager.setCookie 是异步的。恢复会话时必须等所有回调完成，
    // 否则 boot() 里的 checkSession 会在 Cookie 真正写入前发请求，误判为“登录过期”。
    private JSONObject setCookiesAndWait(String url, String value) throws Exception {
        final String cookieUrl = url;
        final String[] parts = value == null ? new String[0] : value.split(";");
        final CountDownLatch latch = new CountDownLatch(parts.length);
        runOnUiThread(() -> {
            for (String part : parts) {
                String one = part.trim();
                if (one.length() == 0) {
                    latch.countDown();
                    continue;
                }
                CookieManager.getInstance().setCookie(cookieUrl, one, ok -> latch.countDown());
            }
        });
        if (!latch.await(3, TimeUnit.SECONDS)) {
            throw new Exception("恢复 Cookie 超时");
        }
        flushCookiesAndWait();
        return new JSONObject().put("ok", true);
    }

    // ---------------- 本地验证码 OCR ----------------
    /* 模型按文件名排序加载：assets/captcha 与 filesDir/captcha-*.onnx 都会加载。
     * 两个模型时对 logits 做平均，再统一做 CTC 束搜索。 */
    private static class OcrModel {
        final String name;
        final OrtSession session;
        OcrModel(String name, OrtSession session) { this.name = name; this.session = session; }
    }
    private final List<OcrModel> ocrModels = new ArrayList<>();
    private volatile boolean ocrReady = false;

    private File ocrModelFile(String name) {
        return new File(getFilesDir(), "captcha-" + name);
    }

    private synchronized void ensureOcr() throws Exception {
        if (ocrReady) return;
        ortEnv = OrtEnvironment.getEnvironment();
        ocrModels.clear();
        Set<String> names = new HashSet<>();
        try {
            String[] ls = getAssets().list("captcha");
            if (ls != null) for (String n : ls) {
                if (n != null && n.endsWith(".onnx")) names.add(n);
            }
        } catch (Exception ignored) {}
        File[] local = getFilesDir().listFiles();
        if (local != null) for (File f : local) {
            String n = f.getName();
            if (f.isFile() && n.startsWith("captcha-") && n.endsWith(".onnx")) {
                names.add(n.substring("captcha-".length()));
            }
        }
        if (names.isEmpty()) names.add("common_old.onnx");
        List<String> ordered = new ArrayList<>(names);
        Collections.sort(ordered);
        for (String name : ordered) {
            File model = ocrModelFile(name);
            if (!model.exists() || model.length() < 1024) {
                try {
                    InputStream in = getAssets().open("captcha/" + name);
                    FileOutputStream out = new FileOutputStream(model);
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    in.close();
                    out.close();
                } catch (Exception ignored) {
                    continue;
                }
            }
            if (!model.exists() || model.length() < 1024) continue;
            try {
                OrtSession.SessionOptions opts = new OrtSession.SessionOptions();
                opts.setIntraOpNumThreads(1);
                opts.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT);
                ocrModels.add(new OcrModel(name, ortEnv.createSession(model.getAbsolutePath(), opts)));
            } catch (Exception ignored) {}
            if (ocrModels.size() >= 2) break;
        }
        if (ocrModels.isEmpty()) throw new Exception("OCR 模型加载失败");
        ocrReady = true;
    }

    private float[][] ocrRunLogits(OrtSession session, float[] input, int w, int h) throws Exception {
        OnnxTensor tensor = OnnxTensor.createTensor(ortEnv, FloatBuffer.wrap(input),
                new long[]{1, 1, h, w});
        OrtSession.Result result = null;
        try {
            result = session.run(Collections.singletonMap("input1", tensor));
            Object value = result.get(0).getValue();
            float[][][] out = (float[][][]) value;
            if (out.length == 1 && out[0].length > 1) return out[0];
            float[][] rows = new float[out.length][];
            for (int i = 0; i < out.length; i++) rows[i] = out[i][0];
            return rows;
        } finally {
            if (result != null) result.close();
            tensor.close();
        }
    }

    private static float[] ocrMedian(float[] gray, int w, int h) {
        float[] out = new float[w * h];
        int[] win = new int[9];
        for (int y = 0; y < h; y++) {
            for (int x = 0; x < w; x++) {
                int k = 0;
                for (int dy = -1; dy <= 1; dy++) {
                    int yy = Math.min(h - 1, Math.max(0, y + dy));
                    for (int dx = -1; dx <= 1; dx++) {
                        int xx = Math.min(w - 1, Math.max(0, x + dx));
                        win[k++] = Math.round(gray[yy * w + xx] * 255f);
                    }
                }
                for (int a = 1; a < 9; a++) {
                    int v = win[a], b = a - 1;
                    while (b >= 0 && win[b] > v) { win[b + 1] = win[b]; b--; }
                    win[b + 1] = v;
                }
                out[y * w + x] = win[4] / 255f;
            }
        }
        return out;
    }

    private static float[] ocrOtsu(float[] gray, int w, int h) {
        int[] hist = new int[256];
        int n = w * h;
        for (int i = 0; i < n; i++) hist[Math.min(255, Math.max(0, Math.round(gray[i] * 255f)))]++;
        double total = n, sum = 0;
        for (int i = 0; i < 256; i++) sum += i * hist[i];
        double sumB = 0, wB = 0, best = -1;
        int threshold = 128;
        for (int t = 0; t < 256; t++) {
            wB += hist[t];
            if (wB == 0) continue;
            double wF = total - wB;
            if (wF == 0) break;
            sumB += t * hist[t];
            double mB = sumB / wB, mF = (sum - sumB) / wF;
            double between = wB * wF * (mB - mF) * (mB - mF);
            if (between > best) { best = between; threshold = t; }
        }
        float[] out = new float[n];
        int dark = 0;
        for (int i = 0; i < n; i++) {
            boolean d = Math.round(gray[i] * 255f) <= threshold;
            if (d) dark++;
            out[i] = d ? 1f : 0f;
        }
        if (dark > n * 0.6f) for (int i = 0; i < n; i++) out[i] = 1f - out[i];
        return out;
    }

    private static float[] ocrAdaptive(float[] gray, int w, int h) {
        long[] integral = new long[(w + 1) * (h + 1)];
        for (int y = 1; y <= h; y++) {
            long row = 0;
            for (int x = 1; x <= w; x++) {
                row += Math.round(gray[(y - 1) * w + (x - 1)] * 255f);
                integral[y * (w + 1) + x] = integral[(y - 1) * (w + 1) + x] + row;
            }
        }
        float[] out = new float[w * h];
        int dark = 0;
        int r = 7;
        for (int y = 0; y < h; y++) {
            int y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
            for (int x = 0; x < w; x++) {
                int x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r);
                long area = (long) (y1 - y0 + 1) * (x1 - x0 + 1);
                long sum = integral[(y1 + 1) * (w + 1) + (x1 + 1)]
                        - integral[y0 * (w + 1) + (x1 + 1)]
                        - integral[(y1 + 1) * (w + 1) + x0]
                        + integral[y0 * (w + 1) + x0];
                double mean = sum / (double) area;
                boolean d = Math.round(gray[y * w + x] * 255f) < mean - 8;
                if (d) dark++;
                out[y * w + x] = d ? 1f : 0f;
            }
        }
        if (dark > w * h * 0.6f) for (int i = 0; i < out.length; i++) out[i] = 1f - out[i];
        return out;
    }

    private static List<float[]> ocrVariants(float[] gray, int w, int h, int count) {
        List<float[]> list = new ArrayList<>();
        list.add(gray);
        if (count >= 2) list.add(ocrOtsu(gray, w, h));
        if (count >= 3) list.add(ocrMedian(gray, w, h));
        if (count >= 4) list.add(ocrAdaptive(gray, w, h));
        return list;
    }

    private static double ocrLogSumExp(double a, double b) {
        if (a < -1e30) return b;
        if (b < -1e30) return a;
        double m = Math.max(a, b);
        return m + Math.log(Math.exp(a - m) + Math.exp(b - m));
    }

    private JSONObject ocrBeam(float[][] rows, JSONArray lengths, int topK) throws Exception {
        int T = rows.length;
        int C = rows[0].length;
        // 通用 ddddocr 模型输出 6625 类，用固定索引表；
        // 专用微调模型输出 63 类（blank + 62 字符），直接用紧凑映射。
        String alnum = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
        int ai;
        int[] ids;
        char[] chars;
        Map<Character, Integer> charIndex = new HashMap<>();
        if (C == 63) {
            ai = alnum.length();
            ids = new int[ai];
            chars = new char[ai];
            for (int i = 0; i < ai; i++) {
                ids[i] = i + 1;
                chars[i] = alnum.charAt(i);
                charIndex.put(chars[i], ids[i]);
            }
        } else {
            ai = OCR_CHARS.size();
            ids = new int[ai];
            chars = new char[ai];
            int k = 0;
            for (Map.Entry<Integer, Character> e : OCR_CHARS.entrySet()) {
                if (e.getKey() >= C) continue;
                ids[k] = e.getKey();
                chars[k] = e.getValue();
                charIndex.put(chars[k], ids[k]);
                k++;
            }
            ai = k;
        }
        int topChars = 6;
        int[][] topIdx = new int[T][topChars];
        double[][] topLog = new double[T][topChars];
        double[] logZ = new double[T];
        double[] blankLog = new double[T];
        for (int t = 0; t < T; t++) {
            float[] row = rows[t];
            float max = row[0];
            for (int c = 1; c < C; c++) if (row[c] > max) max = row[c];
            double sum = 0;
            for (int c = 0; c < C; c++) sum += Math.exp(row[c] - max);
            logZ[t] = max + Math.log(sum);
            blankLog[t] = row[0] - logZ[t];
            for (int k = 0; k < topChars; k++) { topIdx[t][k] = -1; topLog[t][k] = -1e30; }
            for (int i = 0; i < ai; i++) {
                double lp = row[ids[i]] - logZ[t];
                for (int k = 0; k < topChars; k++) {
                    if (lp > topLog[t][k]) {
                        for (int j = topChars - 1; j > k; j--) {
                            topLog[t][j] = topLog[t][j - 1];
                            topIdx[t][j] = topIdx[t][j - 1];
                        }
                        topLog[t][k] = lp;
                        topIdx[t][k] = i;
                        break;
                    }
                }
            }
        }
        Set<Integer> allowedLen = new HashSet<>();
        if (lengths != null) for (int i = 0; i < lengths.length(); i++) {
            int L = lengths.optInt(i, 0);
            if (L >= 3 && L <= 8) allowedLen.add(L);
        }
        if (allowedLen.isEmpty()) { allowedLen.add(4); allowedLen.add(5); allowedLen.add(6); }
        int beamSize = Math.max(8, Math.min(32, topK * 8));
        List<Object[]> cand = new ArrayList<>();
        Set<String> seenText = new HashSet<>();
        // 先跑不约束长度的全局束搜索，保留自然解码结果。
        Map<String, double[]> beams = ocrBeamRun(topIdx, topLog, blankLog, chars, T,
                0, beamSize, topChars);
        ocrCollectCandidates(beams, allowedLen, 0, seenText, cand);
        // 再对每个允许长度各跑一次约束束搜索，确保 4/5/6 位都至少有一个候选，
        // 避免“模型其实认识、但因为多/少一个字符被全局候选丢掉”。
        for (Integer L : allowedLen) {
            Map<String, double[]> one = ocrBeamRun(topIdx, topLog, blankLog, chars, T,
                    L, Math.max(8, Math.min(24, topK * 6)), topChars);
            ocrCollectCandidates(one, allowedLen, L, seenText, cand);
        }
        cand.sort((a, b) -> Double.compare((Double) b[1], (Double) a[1]));
        JSONArray out = new JSONArray();
        for (int i = 0; i < Math.min(Math.max(1, topK), cand.size()); i++) {
            String text = (String) cand.get(i)[0];
            double score = (Double) cand.get(i)[1];
            double raw = (Double) cand.get(i)[2];
            double margin = i + 1 < cand.size() ? score - (Double) cand.get(i + 1)[1] : 1.0;
            double meanConf = Math.exp(raw / Math.max(1, text.length()));
            double minConf = meanConf;
            JSONArray charConf = new JSONArray();
            try {
                double[] conf = ocrCharsConfidence(rows, text, logZ, charIndex);
                if (conf.length > 0) {
                    minConf = 1;
                    for (double c : conf) {
                        charConf.put(Math.round(c * 10000) / 10000.0);
                        minConf = Math.min(minConf, c);
                    }
                }
            } catch (Exception ignored) {}
            JSONObject c = new JSONObject();
            c.put("text", text);
            c.put("score", Math.round(score * 10000) / 10000.0);
            c.put("rawScore", Math.round(raw * 10000) / 10000.0);
            c.put("meanConf", Math.round(meanConf * 10000) / 10000.0);
            c.put("minConf", Math.round(minConf * 10000) / 10000.0);
            c.put("margin", Math.round(margin * 10000) / 10000.0);
            c.put("length", text.length());
            c.put("chars", charConf);
            out.put(c);
        }
        return new JSONObject().put("ok", out.length() > 0).put("candidates", out);
    }

    private Map<String, double[]> ocrBeamRun(int[][] topIdx, double[][] topLog,
                                             double[] blankLog, char[] chars, int T,
                                             int targetLen, int beamSize, int topChars) {
        int maxLen = targetLen > 0 ? targetLen : 8;
        Map<String, double[]> beams = new HashMap<>();
        beams.put("", new double[]{0, -1e30});
        for (int t = 0; t < T; t++) {
            Map<String, double[]> next = new HashMap<>();
            for (Map.Entry<String, double[]> e : beams.entrySet()) {
                String prefix = e.getKey();
                double pb = e.getValue()[0], pnb = e.getValue()[1];
                double[] v = next.get(prefix);
                if (v == null) { v = new double[]{-1e30, -1e30}; next.put(prefix, v); }
                v[0] = ocrLogSumExp(v[0], ocrLogSumExp(pb, pnb) + blankLog[t]);
                char last = prefix.isEmpty() ? 0 : prefix.charAt(prefix.length() - 1);
                for (int k = 0; k < topChars; k++) {
                    int ci = topIdx[t][k];
                    if (ci < 0) continue;
                    char ch = chars[ci];
                    double lp = topLog[t][k];
                    if (ch == last) {
                        v[1] = ocrLogSumExp(v[1], pnb + lp);
                    } else if (prefix.length() < maxLen) {
                        String np = prefix + ch;
                        double[] w = next.get(np);
                        if (w == null) { w = new double[]{-1e30, -1e30}; next.put(np, w); }
                        w[1] = ocrLogSumExp(w[1], ocrLogSumExp(pb, pnb) + lp);
                    }
                }
            }
            List<Map.Entry<String, double[]>> arr = new ArrayList<>(next.entrySet());
            arr.sort((a, b) -> Double.compare(
                    ocrLogSumExp(b.getValue()[0], b.getValue()[1]),
                    ocrLogSumExp(a.getValue()[0], a.getValue()[1])));
            beams = new HashMap<>();
            int remain = T - t - 1;
            for (int i = 0; i < arr.size() && beams.size() < beamSize; i++) {
                String p = arr.get(i).getKey();
                if (targetLen > 0 && (p.length() > targetLen
                        || p.length() + remain < targetLen)) continue;
                beams.put(p, arr.get(i).getValue());
            }
        }
        if (targetLen > 0) {
            Map<String, double[]> exact = new HashMap<>();
            for (Map.Entry<String, double[]> e : beams.entrySet()) {
                if (e.getKey().length() == targetLen) exact.put(e.getKey(), e.getValue());
            }
            return exact;
        }
        return beams;
    }

    private void ocrCollectCandidates(Map<String, double[]> beams, Set<Integer> allowedLen,
                                      int targetLen, Set<String> seen, List<Object[]> cand) {
        for (Map.Entry<String, double[]> e : beams.entrySet()) {
            String text = e.getKey();
            if (text.isEmpty()) continue;
            if (targetLen > 0 && text.length() != targetLen) continue;
            if (!seen.add(text)) continue;
            double raw = ocrLogSumExp(e.getValue()[0], e.getValue()[1]);
            double bonus = allowedLen.contains(text.length()) ? 0.35 : -0.9;
            if (targetLen > 0) bonus += 0.15;
            if (text.length() > 6) bonus -= 0.6;
            cand.add(new Object[]{text, raw + bonus, raw});
        }
    }

    private double[] ocrCharsConfidence(float[][] rows, String text, double[] logZ,
                                        Map<Character, Integer> charIndex) {
        int T = rows.length, L = text.length();
        if (L <= 0) return new double[0];
        int S = 2 * L + 1;
        double[][] dp = new double[T][S];
        int[][] back = new int[T][S];
        for (int t = 0; t < T; t++) Arrays.fill(dp[t], -1e30);
        int first = charIndex.containsKey(text.charAt(0)) ? charIndex.get(text.charAt(0)) : 0;
        dp[0][0] = -logZ[0];
        dp[0][1] = rows[0][first] - logZ[0];
        back[0][1] = 0;
        for (int t = 1; t < T; t++) {
            for (int s = 0; s < S; s++) {
                double best = dp[t - 1][s];
                int from = s;
                if (s > 0 && dp[t - 1][s - 1] > best) { best = dp[t - 1][s - 1]; from = s - 1; }
                if (s > 1 && s % 2 == 0 && text.charAt(s / 2 - 1) == text.charAt(s / 2)
                        && dp[t - 1][s - 2] > best) {
                    best = dp[t - 1][s - 2]; from = s - 2;
                }
                if (best < -1e29) continue;
                double emit;
                if (s == 0 || s == S - 1 || s % 2 == 0) emit = -logZ[t];
                else {
                    int id = charIndex.containsKey(text.charAt(s / 2)) ? charIndex.get(text.charAt(s / 2)) : 0;
                    emit = rows[t][id] - logZ[t];
                }
                dp[t][s] = best + emit;
                back[t][s] = from;
            }
        }
        int state = dp[T - 1][S - 1] > dp[T - 1][S - 2] ? S - 1 : S - 2;
        double[] conf = new double[L];
        int pos = L - 1;
        for (int t = T - 1; t >= 0; t--) {
            if (state > 0 && state < S - 1 && state % 2 == 1) {
                int id = charIndex.containsKey(text.charAt(state / 2)) ? charIndex.get(text.charAt(state / 2)) : 0;
                conf[pos--] = Math.exp(rows[t][id] - logZ[t]);
            }
            state = back[t][state];
            if (state < 0 || pos < 0) break;
        }
        return conf;
    }

    private synchronized JSONObject ocrCaptchaEx(String b64, String optsJson) throws Exception {
        long started = System.currentTimeMillis();
        JSONObject opts = new JSONObject(optsJson == null || optsJson.isEmpty() ? "{}" : optsJson);
        JSONArray lengths = opts.optJSONArray("lengths");
        int topK = Math.max(1, Math.min(5, opts.optInt("topK", 3)));
        int wanted = Math.max(1, Math.min(4, opts.optInt("variants", 3)));
        int maxMs = Math.max(800, Math.min(12000, opts.optInt("maxMs", 4200)));
        ensureOcr();
        byte[] raw = Base64.decode(b64, Base64.DEFAULT);
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inPreferredConfig = Bitmap.Config.ARGB_8888;
        Bitmap src = BitmapFactory.decodeByteArray(raw, 0, raw.length, options);
        if (src == null) throw new Exception("验证码图片解码失败");
        int h = 64;
        int w = Math.max(8, Math.round(src.getWidth() * (h / (float) src.getHeight())));
        Bitmap scaled = Bitmap.createScaledBitmap(src, w, h, true);
        float[] gray = new float[h * w];
        int p = 0;
        for (int y = 0; y < h; y++) {
            for (int x = 0; x < w; x++) {
                int c = scaled.getPixel(x, y);
                int r = (c >> 16) & 0xff, g = (c >> 8) & 0xff, b = c & 0xff;
                gray[p++] = ((r * 299 + g * 587 + b * 114) / 1000) / 255.0f;
            }
        }
        scaled.recycle();
        src.recycle();
        List<float[]> variants = ocrVariants(gray, w, h, wanted);
        float[][] avg = null;
        int runs = 0;
        double weightSum = 0;
        JSONArray usedModels = new JSONArray();
        int T = -1, C = -1;
        for (OcrModel model : ocrModels) {
            usedModels.put(model.name);
            int vi = 0;
            for (float[] input : variants) {
                if (runs > 0 && System.currentTimeMillis() - started > maxMs) break;
                float[][] rows;
                try { rows = ocrRunLogits(model.session, input, w, h); }
                catch (Exception e) { vi++; continue; }
                if (rows.length == 0) { vi++; continue; }
                if (T < 0) { T = rows.length; C = rows[0].length; avg = new float[T][C]; }
                if (rows.length != T || rows[0].length != C) { vi++; continue; }
                // 原图权重更高：二值化/去噪只作为补充，避免预处理反而盖过原图。
                float weight = vi == 0 ? 2f : 1f;
                for (int t = 0; t < T; t++)
                    for (int c = 0; c < C; c++) avg[t][c] += rows[t][c] * weight;
                weightSum += weight;
                runs++;
                vi++;
            }
        }
        if (avg == null || runs == 0) throw new Exception("验证码识别失败");
        for (int t = 0; t < T; t++) for (int c = 0; c < C; c++) avg[t][c] /= weightSum;
        JSONObject beam = ocrBeam(avg, lengths, topK);
        beam.put("models", usedModels);
        beam.put("runs", runs);
        beam.put("variants", variants.size());
        beam.put("ms", System.currentTimeMillis() - started);
        beam.put("modelVersion", usedModels.length() > 0 ? usedModels.optString(0, "") : "");
        return beam;
    }

    private synchronized JSONObject ocrCaptcha(String b64) throws Exception {
        JSONObject ex = ocrCaptchaEx(b64, "{\"topK\":1,\"lengths\":[4,5,6]}");
        JSONArray cs = ex.optJSONArray("candidates");
        if (cs == null || cs.length() == 0) throw new Exception("验证码识别失败");
        JSONObject c = cs.getJSONObject(0);
        return new JSONObject().put("ok", true)
                .put("text", c.optString("text", ""))
                .put("confidence", c.optDouble("meanConf", 0))
                .put("score", c.optDouble("score", 0))
                .put("minConf", c.optDouble("minConf", 0));
    }

    private synchronized JSONObject ocrWarmup() throws Exception {
        ensureOcr();
        float[] dummy = new float[64 * 64];
        Arrays.fill(dummy, 0.5f);
        int ok = 0;
        for (OcrModel model : ocrModels) {
            try { ocrRunLogits(model.session, dummy, 64, 64); ok++; }
            catch (Exception ignored) {}
        }
        JSONArray names = new JSONArray();
        for (OcrModel model : ocrModels) names.put(model.name);
        return new JSONObject().put("ok", ok > 0).put("models", names).put("count", ok);
    }

    /* 训练样本只在校方接受验证码后保存；图片与成功码都只留在本机，
     * 不含账号、Cookie、会话。超过 200MB 或 5000 条停止保存。 */
    private static String readSmallText(File f, int limit) throws Exception {
        FileInputStream in = new FileInputStream(f);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) > 0 && out.size() < limit) out.write(buf, 0, Math.min(n, limit - out.size()));
        in.close();
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private synchronized void resetOcr() {
        for (OcrModel m : ocrModels) {
            try { m.session.close(); } catch (Exception ignored) {}
        }
        ocrModels.clear();
        ocrReady = false;
    }

    private synchronized JSONObject captchaModelStatus() throws Exception {
        JSONArray installed = new JSONArray();
        File[] files = getFilesDir().listFiles();
        if (files != null) for (File f : files) {
            String n = f.getName();
            if (f.isFile() && n.startsWith("captcha-") && n.endsWith(".onnx")) {
                installed.put(new JSONObject()
                        .put("name", n.substring("captcha-".length()))
                        .put("bytes", f.length()));
            }
        }
        JSONArray bundled = new JSONArray();
        try {
            String[] ls = getAssets().list("captcha");
            if (ls != null) for (String n : ls) if (n.endsWith(".onnx")) bundled.put(n);
        } catch (Exception ignored) {}
        return new JSONObject().put("ok", true)
                .put("installed", installed).put("bundled", bundled)
                .put("loaded", ocrModels.size());
    }

    /* 可选的大模型下载：只允许本应用服务端 HTTPS 地址；流式写入临时文件，
     * 校验大小与 SHA-256 后才替换正式文件，失败不会留下半截模型。 */
    private synchronized JSONObject downloadCaptchaModel(String url, String name,
                                                         String sha, String token) throws Exception {
        String n = String.valueOf(name == null ? "" : name).trim();
        if (!n.matches("[0-9A-Za-z_.-]{1,64}") || !n.endsWith(".onnx")) {
            return new JSONObject().put("ok", false).put("msg", "模型名不合法");
        }
        String u = String.valueOf(url == null ? "" : url).trim();
        if (!(u.startsWith("https://app.invalid/") || u.startsWith("https://www.app.invalid/"))) {
            return new JSONObject().put("ok", false).put("msg", "模型地址不受信任");
        }
        String wantSha = String.valueOf(sha == null ? "" : sha).trim().toLowerCase(Locale.ROOT);
        if (!wantSha.matches("[0-9a-f]{64}")) {
            return new JSONObject().put("ok", false).put("msg", "模型校验值不合法");
        }
        File dest = new File(getFilesDir(), "captcha-" + n);
        File temp = new File(getFilesDir(), "captcha-" + n + ".part");
        if (temp.exists()) temp.delete();
        HttpsURLConnection c = null;
        FileOutputStream out = null;
        try {
            c = (HttpsURLConnection) new URL(u).openConnection();
            c.setConnectTimeout(20000);
            c.setReadTimeout(120000);
            c.setInstanceFollowRedirects(true);
            c.setRequestProperty("User-Agent", UA);
            if (token != null && !token.isEmpty()) {
                c.setRequestProperty("X-Device-Token", token);
            }
            int code = c.getResponseCode();
            if (code != 200) {
                return new JSONObject().put("ok", false).put("msg", "下载失败 HTTP " + code);
            }
            long total = c.getContentLength();
            if (total > 120L * 1024 * 1024) {
                return new JSONObject().put("ok", false).put("msg", "模型过大");
            }
            InputStream in = c.getInputStream();
            out = new FileOutputStream(temp);
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[65536];
            long got = 0;
            int lastPct = -1;
            int r;
            while ((r = in.read(buf)) > 0) {
                out.write(buf, 0, r);
                md.update(buf, 0, r);
                got += r;
                if (got > 120L * 1024 * 1024) throw new Exception("模型过大");
                if (total > 0) {
                    int pct = (int) (got * 100 / total);
                    if (pct >= lastPct + 2) {
                        lastPct = pct;
                        final int fpct = pct;
                        final String fname = n;
                        runOnUiThread(new Runnable() {
                            @Override public void run() {
                                try {
                                    if (web != null) web.evaluateJavascript(
                                            "window.__hyModelProgress&&window.__hyModelProgress("
                                            + fpct + ",'" + fname + "')", null);
                                } catch (Exception ignored) {}
                            }
                        });
                    }
                }
            }
            in.close();
            out.close();
            out = null;
            if (total > 0 && got != total) throw new Exception("模型大小不完整");
            String gotSha = "";
            byte[] digest = md.digest();
            StringBuilder sb = new StringBuilder();
            for (byte b : digest) sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
            gotSha = sb.toString();
            if (!gotSha.equals(wantSha)) {
                temp.delete();
                return new JSONObject().put("ok", false).put("msg", "模型校验失败");
            }
            if (dest.exists()) dest.delete();
            if (!temp.renameTo(dest)) {
                throw new Exception("模型保存失败");
            }
            resetOcr();
            return new JSONObject().put("ok", true).put("name", n)
                    .put("bytes", got).put("sha256", gotSha);
        } finally {
            if (out != null) try { out.close(); } catch (Exception ignored) {}
            if (c != null) c.disconnect();
            if (temp.exists() && (!dest.exists() || dest.length() != temp.length())) {
                try { temp.delete(); } catch (Exception ignored) {}
            }
        }
    }

    private synchronized JSONObject deleteCaptchaModel(String name) throws Exception {
        String n = String.valueOf(name == null ? "" : name).trim();
        if (!n.matches("[0-9A-Za-z_.-]{1,64}")) {
            return new JSONObject().put("ok", false).put("msg", "模型名不合法");
        }
        File f = new File(getFilesDir(), "captcha-" + n);
        boolean deleted = !f.exists() || f.delete();
        resetOcr();
        return new JSONObject().put("ok", deleted).put("name", n);
    }

    private synchronized JSONObject captchaSamplePending(int limit) throws Exception {
        File dir = new File(getFilesDir(), "captcha_samples");
        File idx = new File(dir, "index.jsonl");
        JSONArray out = new JSONArray();
        if (!idx.exists()) return new JSONObject().put("ok", true).put("items", out);
        String[] lines = readSmallText(idx, 4 * 1024 * 1024).split("\n");
        int max = Math.max(1, Math.min(8, limit));
        long bytes = 0;
        for (String line : lines) {
            if (out.length() >= max || bytes > 1200 * 1024) break;
            line = line.trim();
            if (line.isEmpty()) continue;
            JSONObject r;
            try { r = new JSONObject(line); } catch (Exception e) { continue; }
            String name = r.optString("file", "");
            if (!name.matches("[0-9A-Za-z_.-]{1,96}")) continue;
            File img = new File(dir, name);
            if (!img.isFile() || img.length() < 64 || img.length() > 256 * 1024) continue;
            byte[] raw = new byte[(int) img.length()];
            FileInputStream in = new FileInputStream(img);
            int off = 0;
            while (off < raw.length) {
                int n = in.read(raw, off, raw.length - off);
                if (n <= 0) break;
                off += n;
            }
            in.close();
            bytes += raw.length;
            out.put(new JSONObject()
                    .put("file", name)
                    .put("system", r.optString("system", ""))
                    .put("text", r.optString("text", ""))
                    .put("image", Base64.encodeToString(raw, Base64.NO_WRAP)));
        }
        return new JSONObject().put("ok", true).put("items", out);
    }

    private synchronized JSONObject captchaSampleDelete(JSONArray names) throws Exception {
        File dir = new File(getFilesDir(), "captcha_samples");
        int n = 0;
        for (int i = 0; i < names.length(); i++) {
            String name = names.optString(i, "");
            if (!name.matches("[0-9A-Za-z_.-]{1,96}")) continue;
            File f = new File(dir, name);
            if (f.isFile() && f.delete()) n++;
        }
        return new JSONObject().put("ok", true).put("deleted", n);
    }

    private synchronized JSONObject captchaSampleSave(String json) throws Exception {
        JSONObject o = new JSONObject(json == null ? "{}" : json);
        String system = o.optString("system", "").replaceAll("[^0-9A-Za-z]", "");
        String text = o.optString("text", "").replaceAll("[^0-9A-Za-z]", "");
        String image = o.optString("image", "");
        if (system.isEmpty() || text.isEmpty() || text.length() > 12 || image.isEmpty()) {
            return new JSONObject().put("ok", false).put("msg", "bad sample");
        }
        byte[] raw;
        try { raw = Base64.decode(image, Base64.DEFAULT); }
        catch (Exception e) { return new JSONObject().put("ok", false).put("msg", "bad image"); }
        if (raw.length < 64 || raw.length > 256 * 1024) {
            return new JSONObject().put("ok", false).put("msg", "image size");
        }
        File dir = new File(getFilesDir(), "captcha_samples");
        if (!dir.exists() && !dir.mkdirs()) {
            return new JSONObject().put("ok", false).put("msg", "mkdir failed");
        }
        File[] files = dir.listFiles();
        int count = 0;
        long size = 0;
        if (files != null) for (File f : files) {
            if (f.isFile()) { count++; size += f.length(); }
        }
        if (count >= 5000 || size > 200L * 1024 * 1024) {
            return new JSONObject().put("ok", false).put("msg", "sample quota");
        }
        String name = system + "_" + System.currentTimeMillis() + "_"
                + Integer.toHexString((int) (Math.random() * 0x7fffffff)) + ".img";
        FileOutputStream out = new FileOutputStream(new File(dir, name));
        out.write(raw);
        out.close();
        JSONObject line = new JSONObject().put("file", name).put("system", system)
                .put("text", text).put("at", System.currentTimeMillis() / 1000L);
        FileOutputStream idx = new FileOutputStream(new File(dir, "index.jsonl"), true);
        idx.write((line.toString() + "\n").getBytes(StandardCharsets.UTF_8));
        idx.close();
        return new JSONObject().put("ok", true).put("file", name).put("count", count + 1);
    }

    // ---------------- HTTP ----------------
    private static boolean isSensitiveRedirectHeader(String k) {
        if (k == null) return false;
        String n = k.toLowerCase();
        return n.equals("authorization") || n.equals("cookie") || n.equals("host")
                || n.equals("referer") || n.startsWith("x-admin-token")
                || n.equals("x-sign") || n.equals("x-timestamp") || n.equals("x-nonce");
    }

    private static boolean isLearningHost(String host) {
        if (host == null) return false;
        String h = host.toLowerCase();
        return h.equals("learning.invalid") || h.endsWith(".learning.invalid");
    }

    /**
     * 课程平台在未带齐会话时会把 https 页面 302 到 http://i.learning.invalid，
     * 应用禁止明文 HTTP，于是首次进入报 “Cleartext HTTP traffic ... not permitted”。
     * 只对课程平台域名把重定向升级回 HTTPS；其他校方系统的 HTTP 页面不受影响。
     */
    private static URL upgradeLearningUrl(URL u) throws Exception {
        if (u != null && "http".equalsIgnoreCase(u.getProtocol())
                && isLearningHost(u.getHost())) {
            int port = u.getPort();
            return new URL("https", u.getHost(), port == 80 ? -1 : port, u.getFile());
        }
        return u;
    }

    private JSONObject sha256FileValue(String path) throws Exception {
        File f = new File(String.valueOf(path));
        if (!f.isFile()) return new JSONObject().put("ok", false).put("msg", "文件不存在");
        return new JSONObject().put("ok", true).put("value", sha256File(f));
    }

    /** 只允许删除应用缓存目录内的临时文件。 */
    private JSONObject deleteCacheFile(String path) throws Exception {
        File cache = getCacheDir().getCanonicalFile();
        File target = new File(String.valueOf(path)).getCanonicalFile();
        if (!target.getPath().startsWith(cache.getPath() + File.separator)) {
            return new JSONObject().put("ok", false).put("msg", "只允许删除缓存文件");
        }
        boolean ok = !target.exists() || target.delete();
        return new JSONObject().put("ok", ok);
    }

    /** 调用系统相机拍一张人脸核验照片，写入应用缓存，返回路径与字节数。 */

    /* ---------------- 原生弱网：重试 / 网络状态 ---------------- */

    private JSONObject httpRetry(String method, String urlStr, JSONObject headers,
                                 String body, boolean wantB64) throws Exception {
        return httpRetry(method, urlStr, headers, body, wantB64, false);
    }

    private JSONObject httpRetrySystem(String method, String urlStr, JSONObject headers,
                                       String body, boolean wantB64) throws Exception {
        return httpRetry(method, urlStr, headers, body, wantB64, true);
    }

    private JSONObject httpRetry(String method, String urlStr, JSONObject headers,
                                 String body, boolean wantB64, boolean noPin) throws Exception {
        String m = method == null ? "GET" : method.toUpperCase();
        boolean idem = "GET".equals(m) || "HEAD".equals(m)
                || (headers != null && headers.optBoolean("X-Hy-Idempotent", false));
        String key = headers == null ? "" : headers.optString("X-Idempotency-Key", "");
        boolean lockWrite = key.length() >= 8 && !"GET".equals(m) && !"HEAD".equals(m);
        if (lockWrite) {
            Long prev = INFLIGHT_WRITES.putIfAbsent(key, System.currentTimeMillis());
            if (prev != null) throw new IOException("同一写请求仍在进行中");
        }
        try {
            int attempts = idem ? 2 : 1;
            Exception last = null;
            for (int i = 0; i < attempts; i++) {
                try {
                    JSONObject r = http(method, urlStr, headers, body, wantB64, noPin);
                    int st = r == null ? 0 : r.optInt("status", 0);
                    if (idem && i + 1 < attempts
                            && (st == 502 || st == 503 || st == 504)) {
                        try { Thread.sleep(350L * (i + 1)); } catch (InterruptedException e) {
                            Thread.currentThread().interrupt();
                            return r;
                        }
                        continue;
                    }
                    return r;
                } catch (java.net.SocketTimeoutException e) {
                    // 读超时不重试：很可能请求已经到达服务器，尤其不能对写重放。
                    throw e;
                } catch (javax.net.ssl.SSLException e) {
                    // 证书固定失败/握手失败不重试。
                    throw e;
                } catch (IOException e) {
                    last = e;
                    if (idem && i + 1 < attempts) {
                        try { Thread.sleep(350L * (i + 1)); } catch (InterruptedException ie) {
                            Thread.currentThread().interrupt();
                            throw e;
                        }
                        continue;
                    }
                    throw e;
                }
            }
            if (last != null) throw last;
            throw new IOException("请求失败");
        } finally {
            if (lockWrite) INFLIGHT_WRITES.remove(key);
        }
    }

    private void registerNetworkMonitor() {
        try {
            android.net.ConnectivityManager cm = (android.net.ConnectivityManager)
                    getSystemService(CONNECTIVITY_SERVICE);
            if (cm == null) return;
            networkCallback = new android.net.ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(android.net.Network n) {
                    dispatchNetworkState();
                }
                @Override public void onLost(android.net.Network n) {
                    dispatchNetworkState();
                }
                @Override public void onCapabilitiesChanged(
                        android.net.Network n, android.net.NetworkCapabilities c) {
                    dispatchNetworkState();
                }
            };
            if (Build.VERSION.SDK_INT >= 24) {
                cm.registerDefaultNetworkCallback(networkCallback);
            } else {
                android.net.NetworkRequest req = new android.net.NetworkRequest.Builder()
                        .addCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET)
                        .build();
                cm.registerNetworkCallback(req, networkCallback);
            }
            dispatchNetworkState();
        } catch (Throwable t) {
            Log.w("HyNative", "network monitor failed", t);
        }
    }

    private String networkStateJson() {
        JSONObject out = new JSONObject();
        try {
            android.net.ConnectivityManager cm = (android.net.ConnectivityManager)
                    getSystemService(CONNECTIVITY_SERVICE);
            boolean online = false, validated = false, metered = false;
            String type = "none";
            if (cm != null) {
                android.net.Network n = cm.getActiveNetwork();
                android.net.NetworkCapabilities c = n == null ? null
                        : cm.getNetworkCapabilities(n);
                if (c != null) {
                    online = c.hasCapability(
                            android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET);
                    validated = Build.VERSION.SDK_INT < 23
                            || c.hasCapability(
                            android.net.NetworkCapabilities.NET_CAPABILITY_VALIDATED);
                    if (c.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI)) {
                        type = "wifi";
                    } else if (c.hasTransport(
                            android.net.NetworkCapabilities.TRANSPORT_CELLULAR)) {
                        type = "cellular";
                    } else if (c.hasTransport(
                            android.net.NetworkCapabilities.TRANSPORT_ETHERNET)) {
                        type = "ethernet";
                    } else if (c.hasTransport(
                            android.net.NetworkCapabilities.TRANSPORT_VPN)) {
                        type = "vpn";
                    } else {
                        type = "other";
                    }
                    metered = !c.hasCapability(
                            android.net.NetworkCapabilities.NET_CAPABILITY_NOT_METERED);
                }
            }
            out.put("ok", true).put("online", online).put("validated", validated)
                    .put("metered", metered).put("type", type)
                    .put("at", System.currentTimeMillis());
        } catch (Throwable t) {
            try {
                out.put("ok", false).put("online", false).put("type", "unknown");
            } catch (Throwable ignored) {}
        }
        return out.toString();
    }

    private void dispatchNetworkState() {
        final String json = networkStateJson();
        lastNetworkJson = json;
        try {
            runOnUiThread(() -> {
                try {
                    if (web != null) {
                        web.evaluateJavascript(
                                "try{window.dispatchEvent(new CustomEvent('hy:network',{detail:"
                                        + json + "}))}catch(e){}", null);
                    }
                } catch (Throwable ignored) {}
            });
        } catch (Throwable ignored) {}
    }

    /* ---------------- 原生首屏：预连接 / 配置缓存 / 快照 ---------------- */

    private void startPreconnect() {
        new Thread(new Runnable() {
            @Override public void run() {
                Socket raw = null;
                javax.net.ssl.SSLSocket ss = null;
                try {
                    String base = serverBaseFromAssets();
                    if (base == null || !base.startsWith("https://")) return;
                    URL u = new URL(base);
                    String host = u.getHost();
                    if (host == null || host.isEmpty()) return;
                    raw = new Socket();
                    raw.connect(new InetSocketAddress(host, 443), 2500);
                    SSLSocketFactory f = (SSLSocketFactory) SSLSocketFactory.getDefault();
                    ss = (javax.net.ssl.SSLSocket) f.createSocket(raw, host, 443, true);
                    ss.startHandshake();
                } catch (Throwable ignored) {
                } finally {
                    try { if (ss != null) ss.close(); else if (raw != null) raw.close(); }
                    catch (Throwable ignored) {}
                }
            }
        }, "hy-preconnect").start();
    }

    private String serverBaseFromAssets() {
        try {
            InputStream in = getAssets().open("www/app.js");
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n, total = 0;
            while ((n = in.read(buf)) > 0 && total < 4 * 1024 * 1024) {
                bos.write(buf, 0, n);
                total += n;
                if (total > 60 * 1024 && total % 16384 == 0) {
                    String s = bos.toString("UTF-8");
                    java.util.regex.Matcher mm = java.util.regex.Pattern
                            .compile("APP_SERVER_BASE\\s*=\\s*\"([^\"]*)\"")
                            .matcher(s);
                    if (mm.find()) {
                        in.close();
                        return mm.group(1);
                    }
                }
            }
            in.close();
            java.util.regex.Matcher mm = java.util.regex.Pattern
                    .compile("APP_SERVER_BASE\\s*=\\s*\"([^\"]*)\"")
                    .matcher(bos.toString("UTF-8"));
            return mm.find() ? mm.group(1) : "";
        } catch (Throwable t) {
            return "";
        }
    }

    private void saveBootConfig(String json) {
        try {
            if (json == null || json.length() == 0 || json.length() > 1024 * 1024) return;
            getSharedPreferences(NATIVE_BOOT_PREF, MODE_PRIVATE).edit()
                    .putString(K_BOOT_CONFIG, json).apply();
        } catch (Throwable ignored) {}
    }

    private void clearBootConfig() {
        try {
            getSharedPreferences(NATIVE_BOOT_PREF, MODE_PRIVATE).edit()
                    .remove(K_BOOT_CONFIG).apply();
        } catch (Throwable ignored) {}
    }

    private File bootSnapshotFile() {
        return new File(getCacheDir(), "hy-boot-snapshot.png");
    }

    private static String hashScope(String scope) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] d = md.digest(String.valueOf(scope == null ? "" : scope)
                    .getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < 12 && i < d.length; i++) {
                int v = d[i] & 0xff;
                if (v < 16) sb.append('0');
                sb.append(Integer.toHexString(v));
            }
            return sb.toString();
        } catch (Throwable t) {
            return "";
        }
    }

    private void captureBootSnapshot(final String scope) {
        if (scope == null || scope.length() == 0) return;
        runOnUiThread(() -> {
            Bitmap src = null, dst = null;
            try {
                if (web == null || !webReady || web.getWidth() <= 0 || web.getHeight() <= 0) return;
                src = Bitmap.createBitmap(web.getWidth(), web.getHeight(),
                        Bitmap.Config.ARGB_8888);
                android.graphics.Canvas canvas = new android.graphics.Canvas(src);
                web.draw(canvas);
                int w = src.getWidth(), h = src.getHeight();
                int maxW = 720;
                if (w > maxW) {
                    int nh = Math.max(1, Math.round(h * (maxW / (float) w)));
                    dst = Bitmap.createScaledBitmap(src, maxW, nh, true);
                } else {
                    dst = src;
                }
                File f = bootSnapshotFile();
                File tmp = new File(f.getAbsolutePath() + ".tmp");
                FileOutputStream out = new FileOutputStream(tmp);
                try {
                    dst.compress(Bitmap.CompressFormat.JPEG, 62, out);
                } finally {
                    out.close();
                }
                if (f.exists()) f.delete();
                if (tmp.renameTo(f)) {
                    getSharedPreferences(NATIVE_BOOT_PREF, MODE_PRIVATE).edit()
                            .putString(K_SNAP_SCOPE, hashScope(scope)).apply();
                } else {
                    tmp.delete();
                }
            } catch (Throwable ignored) {
            } finally {
                if (dst != null && dst != src) dst.recycle();
                if (src != null) src.recycle();
            }
        });
    }

    private void showBootSnapshot(final String scope) {
        if (scope == null || scope.length() == 0) return;
        runOnUiThread(() -> {
            try {
                if (bootSnapshotDismissed) return;
                if (rootView == null || bootSnapshotView != null) return;
                String want = hashScope(scope);
                String got = getSharedPreferences(NATIVE_BOOT_PREF, MODE_PRIVATE)
                        .getString(K_SNAP_SCOPE, "");
                if (want.length() == 0 || !want.equals(got)) return;
                File f = bootSnapshotFile();
                if (!f.isFile() || f.length() <= 0) return;
                Bitmap bmp = BitmapFactory.decodeFile(f.getAbsolutePath());
                if (bmp == null) return;
                android.widget.ImageView iv = new android.widget.ImageView(this);
                iv.setScaleType(android.widget.ImageView.ScaleType.CENTER_CROP);
                iv.setBackgroundColor(Color.parseColor("#0B1D3A"));
                iv.setImageBitmap(bmp);
                iv.setAlpha(0f);
                rootView.addView(iv, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT));
                bootSnapshotView = iv;
                iv.animate().alpha(1f).setDuration(120L).start();
            } catch (Throwable ignored) {}
        });
    }

    private void hideBootSnapshot() {
        bootSnapshotDismissed = true;
        runOnUiThread(() -> {
            final android.widget.ImageView iv = bootSnapshotView;
            bootSnapshotView = null;
            if (iv == null) return;
            try {
                iv.animate().alpha(0f).setDuration(160L)
                        .withEndAction(() -> {
                            try {
                                if (rootView != null) rootView.removeView(iv);
                                if (iv.getDrawable() instanceof android.graphics.drawable.BitmapDrawable) {
                                    Bitmap b = ((android.graphics.drawable.BitmapDrawable)
                                            iv.getDrawable()).getBitmap();
                                    if (b != null && !b.isRecycled()) b.recycle();
                                }
                            } catch (Throwable ignored) {}
                        }).start();
            } catch (Throwable t) {
                try { if (rootView != null) rootView.removeView(iv); } catch (Throwable ignored) {}
            }
        });
    }

    private void clearBootSnapshot() {
        hideBootSnapshot();
        try {
            File f = bootSnapshotFile();
            if (f.exists()) f.delete();
            getSharedPreferences(NATIVE_BOOT_PREF, MODE_PRIVATE).edit()
                    .remove(K_SNAP_SCOPE).apply();
        } catch (Throwable ignored) {}
    }

    private JSONObject http(String method, String urlStr, JSONObject headers,
                            String body, boolean wantB64) throws Exception {
        return http(method, urlStr, headers, body, wantB64, false);
    }

    private JSONObject http(String method, String urlStr, JSONObject headers,
                            String body, boolean wantB64, boolean noPin) throws Exception {
        URL first = upgradeLearningUrl(new URL(urlStr));
        String current = first.toString();
        String originHost = first.getHost();
        String m = method == null ? "GET" : method.toUpperCase();
        String hyScope = headers == null ? "" : headers.optString("X-Hy-Scope", "");
        boolean hyCache = headers != null && "GET".equals(m)
                && "1".equals(headers.optString("X-Hy-Cache", ""))
                && hyScope.length() > 0;
        String hyKey = headers == null ? "" : headers.optString("X-Hy-Cache-Key", "");
        if (hyKey.length() == 0) hyKey = first.toString();
        JSONObject hyMeta = null;
        String hyEtag = "", hyLastMod = "";
        if (hyCache) {
            hyMeta = HyHttpCache.getMeta(this, hyScope, hyKey);
            if (hyMeta.optBoolean("ok", false)) {
                hyEtag = hyMeta.optString("etag", "");
                hyLastMod = hyMeta.optString("lastModified", "");
            }
        }
        // 内部标记：这一次请求按“无 Cookie”发出，并且不要把标记本身发给服务端。
        boolean noCookie = headers != null &&
                (headers.optBoolean("X-No-Cookie", false)
                 || "1".equals(headers.optString("X-No-Cookie", ""))
                 || "true".equalsIgnoreCase(headers.optString("X-No-Cookie", "")));
        JSONArray hops = new JSONArray();
        for (int hop = 0; hop < 8; hop++) {
            URL hopUrl = new URL(current);
            boolean crossHost = !hopUrl.getHost().equalsIgnoreCase(originHost);
            HttpURLConnection c = (HttpURLConnection) hopUrl.openConnection();
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(20000);
            if (c instanceof HttpsURLConnection) {
                HttpsURLConnection hc = (HttpsURLConnection) c;
                if (!noPin && CampusPinnedTrust.isPinnedHost(hopUrl.getHost())) {
                    // 自有域名固定证书链；控制面请求显式跳过这一步。
                    try {
                        hc.setSSLSocketFactory(CampusPinnedTrust.factory(hopUrl.getHost()));
                    } catch (Throwable ignored) {}
                }
            }
            int readTimeoutMs = 35000;
            c.setReadTimeout(readTimeoutMs);
            c.setRequestMethod(m);
            c.setRequestProperty("User-Agent", UA);
            c.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9");

            if (!noCookie) {
                String cookie = CookieManager.getInstance().getCookie(current);
                if (cookie != null && cookie.length() > 0) c.setRequestProperty("Cookie", cookie);
            }
            Iterator<String> ks = headers.keys();
            while (ks.hasNext()) {
                String k = ks.next();
                if ("X-No-Cookie".equalsIgnoreCase(k)) continue;
                // 原生内部标记不发给服务器。
                if ("X-Hy-Cache".equalsIgnoreCase(k)
                        || "X-Hy-Scope".equalsIgnoreCase(k)
                        || "X-Hy-Cache-Key".equalsIgnoreCase(k)
                        || "X-Hy-Idempotent".equalsIgnoreCase(k)) continue;
                // 跨域跳转不能把 Authorization / 管理令牌 / 签名带到第三方主机。
                if (crossHost && isSensitiveRedirectHeader(k)) continue;
                c.setRequestProperty(k, headers.optString(k, ""));
            }
            // 条件 GET：只在首跳带上缓存校验头；有 304 时直接回本地正文。
            if (hyCache && hop == 0) {
                if (hyEtag.length() > 0) c.setRequestProperty("If-None-Match", hyEtag);
                if (hyLastMod.length() > 0) {
                    c.setRequestProperty("If-Modified-Since", hyLastMod);
                }
            }
            if (!"GET".equals(m) && !"HEAD".equals(m)) {
                c.setDoOutput(true);
                byte[] data = body == null ? new byte[0] : body.getBytes(StandardCharsets.UTF_8);
                c.setFixedLengthStreamingMode(data.length);
                OutputStream os = c.getOutputStream();
                os.write(data);
                os.close();
            }

            int code = c.getResponseCode();
            hops.put(new JSONObject().put("status", code).put("url", current));
            String respEtag = c.getHeaderField("ETag");
            String respLastMod = c.getHeaderField("Last-Modified");
            if (code == 304 && hyMeta != null && hyMeta.optBoolean("ok", false)) {
                JSONObject hit = HyHttpCache.get(this, hyScope, hyKey);
                if (hit.optBoolean("ok", false)
                        && hit.optString("body", "").length() > 0) {
                    c.disconnect();
                    return new JSONObject()
                            .put("ok", true).put("status", 200)
                            .put("url", current).put("history", hops)
                            .put("type", hyMeta.optString("type", ""))
                            .put("body", hit.optString("body", ""))
                            .put("cached", true);
                }
            }
            Map<String, List<String>> hf = c.getHeaderFields();
            List<String> setCookies = new ArrayList<>();
            for (String key : hf.keySet()) {
                if (key != null && "Set-Cookie".equalsIgnoreCase(key)) {
                    List<String> vals = hf.get(key);
                    if (vals != null) setCookies.addAll(vals);
                }
            }
            // setCookie 是异步的；必须等回调完成，下一步（尤其是保存 Cookie 快照）才能看到新会话。
            // X-No-Cookie 请求按 credentials:'omit' 语义处理：不写 Cookie、也不要在主线程 flush，
            // 否则控制台并发接口会把主线程的 CookieManager.flush() 排满并各自 2 秒超时。
            if (!noCookie && !setCookies.isEmpty()) {
                final String cookieUrl = current;
                final CountDownLatch cookieLatch = new CountDownLatch(setCookies.size());
                runOnUiThread(() -> {
                    for (String v : setCookies) {
                        CookieManager.getInstance().setCookie(cookieUrl, v, ok -> cookieLatch.countDown());
                    }
                });
                cookieLatch.await(2, TimeUnit.SECONDS);
            }
            if (code >= 300 && code < 400) {
                String loc = c.getHeaderField("Location");
                if (loc != null && loc.length() > 0) {
                    URL next = upgradeLearningUrl(new URL(new URL(current), loc));
                    String scheme = next.getProtocol() == null ? "" : next.getProtocol().toLowerCase();
                    if (!"http".equals(scheme) && !"https".equals(scheme)) {
                        throw new Exception("不安全的跳转地址");
                    }
                    current = next.toString();
                    // 302/303 按浏览器规则改成 GET，否则登录后的跳转会被重复 POST
                    if (code == 301 || code == 302 || code == 303) {
                        m = "GET";
                        body = "";
                    }
                    c.disconnect();
                    continue;
                }
            }

            InputStream is = code >= 400 ? c.getErrorStream() : c.getInputStream();
            byte[] data = readAll(is);
            String type = c.getContentType();
            JSONObject r = new JSONObject();
            r.put("ok", true);
            r.put("status", code);
            r.put("url", current);
            r.put("history", hops);
            r.put("type", type == null ? "" : type);
            if (wantB64) {
                r.put("b64", Base64.encodeToString(data, Base64.NO_WRAP));
            } else {
                r.put("body", decode(data, type));
            }
            // 单跳 200 才回写条件缓存；有跳转时 URL/内容可能变化，不缓存。
            if (hyCache && !wantB64 && code == 200 && hops.length() == 1
                    && ((respEtag != null && respEtag.length() > 0)
                        || (respLastMod != null && respLastMod.length() > 0))) {
                String ts = type == null ? "" : type.toLowerCase();
                if (ts.length() == 0 || ts.contains("json") || ts.contains("text")
                        || ts.contains("javascript") || ts.contains("xml")) {
                    String bodyText = r.optString("body", "");
                    if (bodyText.length() > 0) {
                        HyHttpCache.put(this, hyScope, hyKey, bodyText);
                        HyHttpCache.putMeta(this, hyScope, hyKey,
                                respEtag == null ? "" : respEtag,
                                respLastMod == null ? "" : respLastMod,
                                type == null ? "" : type);
                    }
                }
            }
            // 只有本次真的写入了 Cookie 才 flush。普通 GET/POST 没有 Set-Cookie 时
            // 不需要让主线程白白排队；控制台批量请求曾因此出现“主线程操作超时”。
            if (!noCookie && !setCookies.isEmpty()) flushCookiesAndWait();
            c.disconnect();
            return r;
        }
        throw new Exception("重定向次数过多");
    }

    // 第三方饮水服务域名在部分校园网/DNS 环境下会解析失败；失败时改用固定 IP，
    // 只对这几个固定 IP 放宽证书主机名匹配，Cookie 仍记在原域名下。
    private static final String[] DRINK_HOST_FALLBACKS = {
            "drink.thirdparty.invalid", "192.0.2.41", "192.0.2.42", "192.0.2.43"
    };

    private JSONObject drinkHttp(String method, String urlStr, JSONObject headers,
                                 String body, boolean wantB64) throws Exception {
        URL original = new URL(urlStr);
        String originalHost = original.getHost();
        if (!"drink.thirdparty.invalid".equalsIgnoreCase(originalHost)) {
            return http(method, urlStr, headers, body, wantB64);
        }
        Exception last = null;
        for (String host : DRINK_HOST_FALLBACKS) {
            try {
                URL target = host.equalsIgnoreCase(originalHost) ? original :
                        new URL(original.getProtocol(), host, original.getPort(), original.getFile());
                return drinkHttpOnce(method, target, original, headers, body, wantB64);
            } catch (Exception e) {
                last = e;
            }
        }
        throw last != null ? last : new Exception("饮水服务连接失败");
    }

    /**
     * 固定 IP 回退时仍然要求证书属于原域名 drink.thirdparty.invalid。
     * 不能直接 return true：否则同网段攻击者用任意合法证书即可冒充第三方饮水服务。
     */
    private static boolean drinkCertAllowsHost(SSLSession session, String host) {
        try {
            Certificate[] certs = session.getPeerCertificates();
            if (certs == null || certs.length == 0 || !(certs[0] instanceof X509Certificate)) return false;
            X509Certificate x = (X509Certificate) certs[0];
            x.checkValidity();
            String want = host == null ? "" : host.toLowerCase();
            if (want.isEmpty()) return false;
            Collection<List<?>> sans = x.getSubjectAlternativeNames();
            if (sans != null) {
                for (List<?> san : sans) {
                    if (san == null || san.size() < 2 || !(san.get(0) instanceof Integer)) continue;
                    if (((Integer) san.get(0)) != 2) continue;
                    String dns = String.valueOf(san.get(1)).toLowerCase();
                    if (dns.equals(want)) return true;
                    if (dns.startsWith("*.")) {
                        String suffix = dns.substring(1);
                        if (want.endsWith(suffix)) {
                            String prefix = want.substring(0, want.length() - suffix.length());
                            if (prefix.length() > 0 && prefix.indexOf('.') < 0) return true;
                        }
                    }
                }
                return false;
            }
            String dn = x.getSubjectX500Principal().getName().toLowerCase();
            return dn.contains("cn=" + want);
        } catch (Exception e) {
            return false;
        }
    }

    private JSONObject drinkHttpOnce(String method, URL target, URL original,
                                     JSONObject headers, String body, boolean wantB64) throws Exception {
        String m = method == null ? "GET" : method.toUpperCase();
        HttpURLConnection c = (HttpURLConnection) target.openConnection();
        if (c instanceof HttpsURLConnection &&
                !target.getHost().equalsIgnoreCase(original.getHost())) {
            // 连接的是固定 IP，但证书必须证明自己属于原域名。
            ((HttpsURLConnection) c).setHostnameVerifier(
                    (hostname, session) -> drinkCertAllowsHost(session, original.getHost()));
        }
        c.setInstanceFollowRedirects(false);
        c.setConnectTimeout(12000);
        c.setReadTimeout(30000);
        c.setRequestMethod(m);
        c.setRequestProperty("User-Agent", UA);
        c.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9");
        String cookie = CookieManager.getInstance().getCookie("https://" + original.getHost());
        if (cookie != null && cookie.length() > 0) c.setRequestProperty("Cookie", cookie);
        if (headers != null) {
            Iterator<String> ks = headers.keys();
            while (ks.hasNext()) {
                String k = ks.next();
                // HttpURLConnection 会按 URL 生成 Host；不要覆盖成受限请求头。
                if ("Host".equalsIgnoreCase(k)) continue;
                c.setRequestProperty(k, headers.optString(k, ""));
            }
        }
        if (!"GET".equals(m) && !"HEAD".equals(m)) {
            c.setDoOutput(true);
            byte[] data = body == null ? new byte[0] : body.getBytes(StandardCharsets.UTF_8);
            c.setFixedLengthStreamingMode(data.length);
            OutputStream os = c.getOutputStream();
            os.write(data);
            os.close();
        }
        int code = c.getResponseCode();
        Map<String, List<String>> hf = c.getHeaderFields();
        List<String> setCookies = new ArrayList<>();
        for (String key : hf.keySet()) {
            if (key != null && "Set-Cookie".equalsIgnoreCase(key)) {
                List<String> vals = hf.get(key);
                if (vals != null) setCookies.addAll(vals);
            }
        }
        if (!setCookies.isEmpty()) {
            final String cookieUrl = "https://" + original.getHost();
            final CountDownLatch cookieLatch = new CountDownLatch(setCookies.size());
            runOnUiThread(() -> {
                for (String v : setCookies) {
                    CookieManager.getInstance().setCookie(cookieUrl, v, ok -> cookieLatch.countDown());
                }
            });
            cookieLatch.await(2, TimeUnit.SECONDS);
        }
        InputStream is = code >= 400 ? c.getErrorStream() : c.getInputStream();
        byte[] data = readAll(is);
        String type = c.getContentType();
        JSONObject r = new JSONObject();
        r.put("ok", true);
        r.put("status", code);
        r.put("url", original.toString());
        r.put("type", type == null ? "" : type);
        if (wantB64) {
            r.put("b64", Base64.encodeToString(data, Base64.NO_WRAP));
        } else {
            r.put("body", decode(data, type));
        }
        if (!setCookies.isEmpty()) flushCookiesAndWait();
        c.disconnect();
        return r;
    }

    private static byte[] readAll(InputStream in) throws Exception {
        if (in == null) return new byte[0];
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        in.close();
        return out.toByteArray();
    }

    private static String decode(byte[] data, String type) {
        String cs = "UTF-8";
        if (type != null) {
            Matcher m = Pattern.compile("charset=([\\w-]+)", Pattern.CASE_INSENSITIVE).matcher(type);
            if (m.find()) cs = m.group(1);
        }
        String s;
        try {
            s = new String(data, cs);
        } catch (Exception e) {
            s = new String(data, StandardCharsets.UTF_8);
            cs = "UTF-8";
        }
        // 有些老页面不声明编码，UTF-8 解出替换符时按 GBK 再试一次
        if (s.indexOf('�') >= 0 && !cs.equalsIgnoreCase("GBK") && !cs.equalsIgnoreCase("GB2312")) {
            try {
                String gbk = new String(data, "GBK");
                if (gbk.indexOf('�') < 0) return gbk;
            } catch (Exception ignored) {
            }
        }
        return s;
    }

    // ---------------- 通知 ----------------
    private boolean hasNotifyPermission() {
        boolean granted = Build.VERSION.SDK_INT < 33
                || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
        if (!granted) return false;
        // Android 13 以后即使权限还在，用户也可能在系统设置里整体关闭通知；
        // 这种状态下不能再报告“已开启”，否则开关看起来是开的却永远收不到。
        try {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null && !nm.areNotificationsEnabled()) return false;
        } catch (Exception ignored) {}
        return true;
    }

    private JSONObject requestNotifyPermission() throws Exception {
        if (hasNotifyPermission()) {
            return new JSONObject().put("ok", true).put("granted", true);
        }
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (Build.VERSION.SDK_INT >= 33) {
                    requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFY);
                }
            }
        });
        return new JSONObject().put("ok", true).put("granted", false).put("asked", true);
    }

    private JSONObject showNotification(String title, String body, String category) throws Exception {
        return showNotification(title, body, category, "", "");
    }

    private JSONObject showNotification(String title, String body, String category,
                                        String page, String tag) throws Exception {
        JSONObject out = new JSONObject();
        if (!hasNotifyPermission()) {
            return out.put("ok", false).put("msg", "通知权限未开启");
        }
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return out.put("ok", false).put("msg", "系统不支持通知");
        String cat = category == null ? "system" : category;
        String channelId = "student_center_sys_v2";
        String channelName = "学生事务提醒";
        int importance = NotificationManager.IMPORTANCE_DEFAULT;
        if ("xg".equals(cat)) {
            channelId = "student_center_xg_v2"; channelName = "学工通知";
            importance = NotificationManager.IMPORTANCE_HIGH;
        } else if ("edu".equals(cat)) {
            channelId = "student_center_edu_v2"; channelName = "教务提醒";
            importance = NotificationManager.IMPORTANCE_HIGH;
        } else if ("pay".equals(cat)) {
            channelId = "student_center_pay_v2"; channelName = "缴费提醒";
            importance = NotificationManager.IMPORTANCE_HIGH;
        } else if ("class".equals(cat)) {
            channelId = ClassAlarmReceiver.CHANNEL_ID; channelName = "上课提醒";
            importance = NotificationManager.IMPORTANCE_HIGH;
        } else {
            channelId = "student_center_sys_v2"; channelName = "系统提醒";
            importance = NotificationManager.IMPORTANCE_DEFAULT;
        }
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(channelId, channelName, importance);
            ch.setDescription("校园事务台 · " + channelName);
            ch.setShowBadge(true);
            nm.createNotificationChannel(ch);
        }
        Intent open = openAppIntent(this);
        String safePage = allowedNotifyPage(page) ? page : "";
        if (safePage.length() > 0) open.putExtra("hy_page", safePage);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) piFlags |= PendingIntent.FLAG_IMMUTABLE;
        int requestCode = safePage.length() == 0 ? 1
                : Math.abs((safePage + "|" + String.valueOf(tag)).hashCode() % 100000);
        PendingIntent pi = PendingIntent.getActivity(this, requestCode, open, piFlags);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, channelId)
                : new Notification.Builder(this);
        String group = "hy_" + channelId;
        b.setGroup(group)
                .setSmallIcon(R.drawable.ic_stat_app)
                .setColor(0xFFA64135)
                .setContentTitle(title == null ? "校园事务台" : title)
                .setContentText(body == null ? "" : body)
                .setContentIntent(pi)
                .setAutoCancel(true)
                .setOnlyAlertOnce(tag != null && tag.length() > 0)
                .setVisibility(Notification.VISIBILITY_PRIVATE);
        if (Build.VERSION.SDK_INT >= 26) {
            b.setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN);
        }
        if (Build.VERSION.SDK_INT < 26) {
            b.setPriority(("system".equalsIgnoreCase(cat) || "console".equalsIgnoreCase(cat))
                    ? Notification.PRIORITY_DEFAULT : Notification.PRIORITY_HIGH);
        }
        int notifyId = (tag != null && tag.length() > 0)
                ? 7000 + Math.abs(tag.hashCode() % 100000)
                : NOTIFY_ID.incrementAndGet();
        nm.notify(notifyId, b.build());
        return out.put("ok", true);
    }

    // ---------------- 上课通知 ----------------
    // 只使用普通（非精确）AlarmManager 定时发本地通知：不申请
    // SCHEDULE_EXACT_ALARM，也不会跳到系统“闹钟和提醒”页面。
    // 系统省电策略下可能晚几分钟，这是普通通知的正常取舍。
    private int scheduleClassAlarms(JSONArray list) {
        AlarmManager am = (AlarmManager) getSystemService(ALARM_SERVICE);
        clearClassAlarms();
        if (am == null || list == null) return 0;
        if (!hasNotifyPermission()) {
            prefs().edit().putLong("class_alarm_synced_at", System.currentTimeMillis())
                    .putString("class_alarm_last_error", "notify_disabled").apply();
            return 0;
        }
        // 有“闹钟和提醒”权限时用精确闹钟，课前 15/30 分钟不会被省电策略顺延；
        // 没有时退回 setAndAllowWhileIdle，仍能收到，只是可能晚几分钟。
        boolean exact = true;
        if (Build.VERSION.SDK_INT >= 31) {
            try { exact = am.canScheduleExactAlarms(); } catch (Throwable t) { exact = false; }
        }
        long now = System.currentTimeMillis();
        Set<String> ids = new HashSet<>();
        int count = 0;
        long nextAt = 0L;
        String nextTitle = "";
        String lastError = "";
        for (int i = 0; i < list.length() && count < 240; i++) {
            JSONObject o = list.optJSONObject(i);
            if (o == null) continue;
            long at = o.optLong("at", 0L);
            if (at < now + 60_000L || at > now + 8L * 24 * 3600 * 1000) continue;
            int code = 4300 + count;
            String title = o.optString("title", "15 分钟后上课");
            Intent it = new Intent(this, ClassAlarmReceiver.class);
            it.putExtra("title", title);
            it.putExtra("body", o.optString("body", ""));
            it.putExtra("id", code);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pi = PendingIntent.getBroadcast(this, code, it, flags);
            try {
                if (exact) {
                    am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
                } else {
                    am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
                }
                ids.add(String.valueOf(code));
                if (nextAt == 0L || at < nextAt) { nextAt = at; nextTitle = title; }
                count++;
            } catch (Exception e) {
                // 某些 ROM 会声称允许精确闹钟，真正调用时又抛 SecurityException。
                // 这时必须退回非精确闹钟，不能把这条提醒直接丢掉。
                try {
                    am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
                    ids.add(String.valueOf(code));
                    if (nextAt == 0L || at < nextAt) { nextAt = at; nextTitle = title; }
                    count++;
                } catch (Exception e2) {
                    lastError = "schedule_failed";
                }
            }
        }
        prefs().edit().putStringSet("class_alarm_ids", ids)
                .putLong("class_alarm_synced_at", now)
                .putLong("class_alarm_next_at", nextAt)
                .putString("class_alarm_next_title", nextTitle)
                .putInt("class_alarm_count", count)
                .putBoolean("class_alarm_exact", exact)
                .putString("class_alarm_last_error", lastError)
                .apply();
        return count;
    }

    /** 上课提醒自检：权限、通道、精确闹钟、已排数量和下一条时间。 */
    private JSONObject classAlarmStatus() throws Exception {
        boolean notify = hasNotifyPermission();
        boolean exactSupported = Build.VERSION.SDK_INT >= 31;
        boolean exactAllowed = true;
        if (exactSupported) {
            try {
                AlarmManager am = (AlarmManager) getSystemService(ALARM_SERVICE);
                exactAllowed = am != null && am.canScheduleExactAlarms();
            } catch (Throwable t) {
                exactAllowed = false;
            }
        }
        int importance = -1;
        try {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null && Build.VERSION.SDK_INT >= 26) {
                NotificationChannel ch = nm.getNotificationChannel(ClassAlarmReceiver.CHANNEL_ID);
                if (ch != null) importance = ch.getImportance();
            }
        } catch (Exception ignored) {}
        boolean battery = true;
        try {
            android.os.PowerManager pm = (android.os.PowerManager) getSystemService(POWER_SERVICE);
            battery = Build.VERSION.SDK_INT < 23 || pm == null
                    || pm.isIgnoringBatteryOptimizations(getPackageName());
        } catch (Exception ignored) {}
        return new JSONObject().put("ok", true)
                .put("notify", notify)
                .put("exactSupported", exactSupported)
                .put("exactAllowed", exactAllowed)
                .put("channelImportance", importance)
                .put("battery", battery)
                .put("count", prefs().getInt("class_alarm_count", 0))
                .put("nextAt", prefs().getLong("class_alarm_next_at", 0L))
                .put("nextTitle", prefs().getString("class_alarm_next_title", ""))
                .put("syncedAt", prefs().getLong("class_alarm_synced_at", 0L))
                .put("exactUsed", prefs().getBoolean("class_alarm_exact", false))
                .put("lastError", prefs().getString("class_alarm_last_error", ""));
    }

    /** 是否允许使用精确闹钟；Android 12/13 默认允许，Android 14 起要用户手动打开。 */
    private JSONObject exactAlarmStatus() {
        boolean supported = Build.VERSION.SDK_INT >= 31;
        boolean allowed = true;
        if (supported) {
            try {
                AlarmManager am = (AlarmManager) getSystemService(ALARM_SERVICE);
                allowed = am != null && am.canScheduleExactAlarms();
            } catch (Throwable t) {
                allowed = false;
            }
        }
        try {
            return new JSONObject().put("ok", true).put("supported", supported)
                    .put("allowed", allowed);
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private JSONObject requestExactAlarm() {
        if (Build.VERSION.SDK_INT >= 31) {
            runOnUiThread(() -> {
                try {
                    startActivity(new Intent(
                            Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM,
                            Uri.parse("package:" + getPackageName())));
                } catch (Throwable ignored) {}
            });
        }
        try {
            return new JSONObject().put("ok", true);
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private void clearClassAlarms() {
        AlarmManager am = (AlarmManager) getSystemService(ALARM_SERVICE);
        Set<String> ids = prefs().getStringSet("class_alarm_ids", new HashSet<String>());
        if (am != null) {
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
            for (String s : ids) {
                try {
                    int code = Integer.parseInt(s);
                    PendingIntent pi = PendingIntent.getBroadcast(this, code,
                            new Intent(this, ClassAlarmReceiver.class), flags);
                    am.cancel(pi);
                    pi.cancel();
                } catch (Exception ignored) {
                }
            }
        }
        prefs().edit().remove("class_alarm_ids").apply();
    }

    private void clearCookies(final String url) {
        try {
            runOnUiThreadAndWait(() -> {
                String c = CookieManager.getInstance().getCookie(url);
                if (c != null) {
                    for (String part : c.split(";")) {
                        String name = part.split("=")[0].trim();
                        if (name.length() == 0) continue;
                        String[] paths = {"/", "/REDACTED_API_PATH", "/REDACTED_API_PATH", "/REDACTED_API_PATH", "/REDACTED_API_PATH"};
                        for (String p : paths) {
                            CookieManager.getInstance().setCookie(url,
                                    name + "=; Max-Age=0; Path=" + p);
                        }
                    }
                }
                CookieManager.getInstance().flush();
            }, 3000);
        } catch (Exception ignored) {
        }
    }

    // ---------------- 加密存储 ----------------
    private SharedPreferences prefs() {
        return getSharedPreferences("hy_secure", MODE_PRIVATE);
    }

    private SecretKey secretKey() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (!ks.containsAlias("hy_key")) {
            KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            kg.init(new KeyGenParameterSpec.Builder("hy_key",
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .build());
            kg.generateKey();
        }
        return ((KeyStore.SecretKeyEntry) ks.getEntry("hy_key", null)).getSecretKey();
    }

    private void saveSecret(String key, String value) throws Exception {
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, secretKey());
        byte[] iv = c.getIV();
        byte[] ct = c.doFinal(value.getBytes(StandardCharsets.UTF_8));
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(iv);
        out.write(ct);
        prefs().edit().putString(key, Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)).apply();
    }

    private String loadSecret(String key) {
        String s = prefs().getString(key, null);
        if (s == null) return "";
        try {
            byte[] all = Base64.decode(s, Base64.NO_WRAP);
            byte[] iv = Arrays.copyOfRange(all, 0, 12);
            byte[] ct = Arrays.copyOfRange(all, 12, all.length);
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, secretKey(), new GCMParameterSpec(128, iv));
            return new String(c.doFinal(ct), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "";
        }
    }
}
