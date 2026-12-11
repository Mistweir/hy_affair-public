package io.example.campusdesk;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Bundle;
import android.os.Message;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * 应用内浏览器。
 *
 * 图书馆、座位预约、移动图书馆和校方微信授权页都在这里打开：
 * 会话 Cookie 与主界面共用，用户授权完按返回就回到本系统，
 * 不再整段流程甩到微信或外部浏览器。
 */
public class WebViewActivity extends Activity {
    private static final int REQ_FILE_CHOOSER = 93;
    // 学校找回密码/激活页启动时会先拉语言列表；该接口目前长期无响应，
    // 页面会一直白屏。这里只对这一条校方接口返回中文默认值，其余请求不动。
    private static final String RETRIEVE_LANG_PATH =
            "/REDACTED_API_PATH";
    private WebView web;
    private TextView titleView;
    private String startUrl = "";
    private LinearLayout errorPanel;
    private TextView errorText;
    private String blankCheckedUrl = "";
    // 学工首次激活/信息完善可能出现证件照或材料上传；无 WebChromeClient 文件选择时
    // 页面点“上传”没有任何反应。这里接系统文件选择器，返校方页面。
    private ValueCallback<Uri[]> filePathCallback;
    private int bankTries;
    private boolean profileImport;
    private int profileTries;
    private String autoClickText = "";
    private long autoClickUntil = 0L;
    private int authTries;
    private long psychCaptureAt = 0L;
    private long xgCaptureAt = 0L;
    private String cleartextRetryUrl = "";
    private boolean wxMode;
    private static final String CAPTURE_PREFS = "hy_webview_profile";

    private static final String WX_UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A.240205.004) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Version/4.0 Chrome/124.0.0.0 Mobile Safari/537.36 " +
            "MicroMessenger/8.0.49.2600(0x2800313D) WeChat/arm64 Weixin NetType/WIFI Language/zh_CN ABI/arm64";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        final String url = getIntent().getStringExtra("url");
        String title = getIntent().getStringExtra("title");
        wxMode = getIntent().getBooleanExtra("wx", false);
        boolean noExternal = getIntent().getBooleanExtra("noExternal", false);
        /* 源码展示版：不再接收 WebView 自动填充账号密码。 */
        autoClickText = getIntent().getStringExtra("autoClick");
        if (autoClickText == null) autoClickText = "";
        profileImport = getIntent().getBooleanExtra("profileImport", false);
        if (url == null || !(url.startsWith("https://") || url.startsWith("http://"))) {
            finish();
            return;
        }
        if (title == null || title.length() == 0) title = "校园服务";
        // 学工这些壳页打开后默认停在带校徽的首页，左侧入口不会自动展开。
        // 页面加载后替用户点一次对应入口。
        if (autoClickText.length() == 0) {
            String hint = (url + " " + title).toLowerCase(Locale.ROOT);
            if (hint.contains("app_studentinfo") || hint.contains("学生信息")) {
                autoClickText = "个人信息";
            } else if (hint.contains("tempsubsidy") || hint.contains("临时困难") ||
                    hint.contains("补助")) {
                autoClickText = "临时困难补助,困难补助,补助";
            } else if (hint.contains("REDACTED") || hint.contains("leave") ||
                    hint.contains("graduate") || hint.contains("离校")) {
                autoClickText = "离校办理,离校申请,离校";
            }
        }
        if (autoClickText.length() > 0) {
            // 只处理首次进入后的页面加载，避免用户在个人信息页里继续操作时
            // 反复点到同名标题或按钮。
            autoClickUntil = System.currentTimeMillis() + 30_000L;
        }

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.WHITE);

        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(6), dp(6), dp(6), dp(6));
        bar.setBackgroundColor(Color.rgb(23, 36, 59));

        Button back = barButton("‹ 返回");
        back.setOnClickListener(v -> finish());
        bar.addView(back, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        titleView = new TextView(this);
        titleView.setText(title);
        titleView.setTextColor(Color.WHITE);
        titleView.setTextSize(14);
        titleView.setSingleLine(true);
        titleView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams tp = new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        bar.addView(titleView, tp);

        Button refresh = barButton("刷新");
        refresh.setOnClickListener(v -> { if (web != null) web.reload(); });
        bar.addView(refresh, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        if (!noExternal) {
            Button external = barButton("在浏览器中打开");
            external.setOnClickListener(v -> {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(web == null ? url : web.getUrl())));
                } catch (Exception ignored) {}
            });
            bar.addView(external, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        }

        if (profileImport) {
            Button grab = barButton("读取资料");
            grab.setOnClickListener(v -> readProfileFromPage(false));
            bar.addView(grab, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        }

        root.addView(bar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        ProgressBar progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        root.addView(progress, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(2)));

        // 主页面加载失败/空白时，明确给出原因和“重试 / 在浏览器中打开”，
        // 不再让用户对着一整片白屏猜。
        errorPanel = new LinearLayout(this);
        errorPanel.setOrientation(LinearLayout.VERTICAL);
        errorPanel.setGravity(Gravity.CENTER);
        errorPanel.setPadding(dp(26), dp(26), dp(26), dp(26));
        errorPanel.setBackgroundColor(Color.WHITE);
        errorPanel.setVisibility(View.GONE);
        errorText = new TextView(this);
        errorText.setTextColor(Color.rgb(60, 66, 78));
        errorText.setTextSize(13);
        errorText.setLineSpacing(dp(4), 1f);
        errorText.setGravity(Gravity.CENTER);
        errorPanel.addView(errorText, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        LinearLayout actions = new LinearLayout(this);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams actionLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        actionLp.topMargin = dp(18);
        Button retry = new Button(this);
        retry.setText("重试");
        retry.setAllCaps(false);
        retry.setOnClickListener(v -> {
            hideError();
            if (web != null) web.reload();
        });
        Button outer = new Button(this);
        outer.setText("在浏览器中打开");
        outer.setAllCaps(false);
        outer.setOnClickListener(v -> openExternally());
        actions.addView(retry, actionLp);
        LinearLayout.LayoutParams outerLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        outerLp.topMargin = dp(18);
        outerLp.leftMargin = dp(10);
        actions.addView(outer, outerLp);
        errorPanel.addView(actions, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(errorPanel, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        // 原始页面按课程平台/校方自己的布局显示；保留双指缩放，电脑版页面可以放大阅读。
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        s.setTextZoom(100);
        // 不少校方/H5 页面用 window.open 或 target=_blank 进入登录、支付子流程。
        // 之前关掉多窗口后这些按钮点了没有反应，表现为“一直加载”。
        s.setSupportMultipleWindows(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        // 外部页面只允许联网，不能读本地文件/ContentProvider；混合内容默认拒绝，
        // 只有精确白名单内的校方 HTTPS 页面才兼容旧资源。
        s.setAllowContentAccess(false);
        s.setAllowFileAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setSaveFormData(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        if (wxMode) s.setUserAgentString(WX_UA);
        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(web, true);
        // HYCapture 只在进入校方/项目 HTTPS 域名时挂载，见 onPageStarted；
        // 第三方页面拿不到这个本地写入桥。

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                progress.setProgress(newProgress);
                progress.setVisibility(newProgress >= 100 ? View.GONE : View.VISIBLE);
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb,
                                             FileChooserParams params) {
                if (filePathCallback != null) filePathCallback.onReceiveValue(null);
                filePathCallback = cb;
                Intent pick;
                try {
                    pick = params != null ? params.createIntent()
                            : new Intent(Intent.ACTION_GET_CONTENT);
                } catch (Exception e) {
                    pick = new Intent(Intent.ACTION_GET_CONTENT);
                }
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                if (pick.getType() == null) pick.setType("image/*");
                try {
                    startActivityForResult(Intent.createChooser(pick, "选择照片或文件"),
                            REQ_FILE_CHOOSER);
                    return true;
                } catch (Exception e) {
                    filePathCallback = null;
                    cb.onReceiveValue(null);
                    return false;
                }
            }

            @Override
            public void onPermissionRequest(android.webkit.PermissionRequest request) {
                // 校方页面不需要摄像头/麦克风；需要扫码时走原生扫码页。
                if (request != null) request.deny();
            }

            /** 页面 window.open 出来的地址仍在当前应用内浏览器打开，不再静默丢弃。 */
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog,
                                          boolean isUserGesture, Message resultMsg) {
                if (resultMsg == null) return false;
                final WebView probe = new WebView(WebViewActivity.this);
                probe.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                        if (req != null && req.isForMainFrame()) {
                            String target = req.getUrl() == null ? "" : req.getUrl().toString();
                            String fixed = upgradeHttpForWebView(target);
                            v.destroy();
                            if (web != null && isWebUrl(fixed)) web.loadUrl(fixed);
                        }
                        return true;
                    }

                    @SuppressWarnings("deprecation")
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, String u) {
                        String fixed = upgradeHttpForWebView(u);
                        v.destroy();
                        if (web != null && isWebUrl(fixed)) web.loadUrl(fixed);
                        return true;
                    }
                });
                WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                transport.setWebView(probe);
                resultMsg.sendToTarget();
                return true;
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                return handleUrl(req.getUrl());
            }

            @SuppressWarnings("deprecation")
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleUrl(Uri.parse(url));
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view,
                                                               WebResourceRequest req) {
                if (req == null || req.getUrl() == null) return null;
                String scheme = req.getUrl().getScheme() == null ? ""
                        : req.getUrl().getScheme().toLowerCase(Locale.ROOT);
                // 远程页面不能通过子资源读取本机文件/其它 Provider。
                if ("file".equals(scheme) || "content".equals(scheme)) {
                    return new WebResourceResponse("text/plain", "utf-8", 403,
                            "Forbidden", java.util.Collections.<String, String>emptyMap(),
                            new java.io.ByteArrayInputStream(new byte[0]));
                }
                if (isRetrieveLanguageApi(req.getUrl())) {
                    return defaultRetrieveLanguage();
                }
                return null;
            }

            private boolean handleUrl(Uri u) {
                String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase();
                if (scheme.equals("http") || scheme.equals("https")) {
                    // 课程平台/课程平台在会话不完整时会把 HTTPS 跳回 http://*.learning.invalid。
                    // 应用全局禁止明文 HTTP，WebView 会直接报 Cleartext；这里先升级到 https。
                    String raw = u.toString();
                    String fixed = upgradeHttpForWebView(raw);
                    if (!fixed.equals(raw)) {
                        if (web != null) web.loadUrl(fixed);
                        return true;
                    }
                    // 源码展示版：银行页面处理已删除。
                    return false;
                }
                // 网页只能拉起已知支付/拨号类深链；禁止 intent:// 间接启动任意
                // 组件，也禁止 file/content/javascript 读取本地数据。
                if (!safeExternalScheme(scheme)) return true;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, u));
                } catch (Exception ignored) {}
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req == null || !req.isForMainFrame()) return;
                String desc = err == null ? "网络错误" : String.valueOf(err.getDescription());
                // 有些站点用 302 跳到 http，WebView 不一定再走 shouldOverrideUrlLoading。
                // 命中 Cleartext 时把同一地址升级成 https 再试一次，仍失败才显示错误。
                String failing = req.getUrl() == null ? "" : req.getUrl().toString();
                String fixed = upgradeHttpForWebView(failing);
                String low = desc.toLowerCase(Locale.ROOT);
                if (!fixed.equals(failing) &&
                        (low.contains("cleartext") || low.contains("not permitted")) &&
                        !failing.equals(cleartextRetryUrl)) {
                    cleartextRetryUrl = failing;
                    showError("正在改用安全连接", "校方页面跳到了明文 HTTP，已自动改用 HTTPS 重新打开。");
                    view.loadUrl(fixed);
                    return;
                }
                showError("页面加载失败", "应用内浏览器没能打开这个页面：" + desc +
                        "\n\n可以重试；如果只在校园网可用，请确认已连校园网。");
            }

            @SuppressWarnings("deprecation")
            @Override
            public void onReceivedError(WebView view, int errorCode, String description,
                                        String failingUrl) {
                // Android 6 以下才会走到这里；新回调已经覆盖主框架错误。
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest req,
                                            android.webkit.WebResourceResponse resp) {
                if (req == null || !req.isForMainFrame() || resp == null) return;
                int code = resp.getStatusCode();
                if (code < 400) return;
                showError("页面返回 " + code, "校方页面拒绝了这次访问（HTTP " + code +
                        "），可能是登录已过期、没有权限，或地址已变更。");
            }

            @Override
            public void onReceivedSslError(WebView view, android.webkit.SslErrorHandler handler,
                                           SslError error) {
                // 不跳过证书校验：遇到不受信任的证书就明确停下，避免把账号密码交给中间人。
                if (handler != null) handler.cancel();
                String host = "";
                try { host = error.getUrl(); } catch (Exception ignored) {}
                showError("证书不受信任", "应用内浏览器无法安全打开 " + host +
                        "。可以重试，或用系统浏览器打开（由系统判断证书）。");
            }

            @Override
            public void onPageStarted(WebView view, String u, android.graphics.Bitmap favicon) {
                super.onPageStarted(view, u, favicon);
                hideError();
                blankCheckedUrl = "";
                cleartextRetryUrl = "";
                // 只有精确白名单内的校方 HTTPS 页面允许加载旧 HTTP 资源；
                // 其他第三方页面一律拒绝混合内容。
                try {
                    view.getSettings().setMixedContentMode(trustedSchoolUrl(u)
                            ? WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
                            : WebSettings.MIXED_CONTENT_NEVER_ALLOW);
                } catch (Throwable ignored) {}
                // 本地资料抓取桥只对校方/项目 HTTPS 域名开放，离开即摘掉。
                try {
                    if (captureAllowedUrl(u)) {
                        view.addJavascriptInterface(new HYCaptureBridge(), "HYCapture");
                    } else {
                        view.removeJavascriptInterface("HYCapture");
                    }
                } catch (Throwable ignored) {}
            }

            @Override
            public void onPageFinished(WebView view, String u) {
                CookieManager.getInstance().flush();
                scheduleBlankCheck(view);
                maybeAutoLogin(view, u);
                if (autoClickText.length() > 0 && u != null &&
                        System.currentTimeMillis() < autoClickUntil &&
                        !u.contains("/REDACTED_API_PATH") && !u.equals("about:blank")) {
                    injectAutoClick(view, autoClickText);
                }
                if (captureAllowedUrl(u) && u.contains("counsel.campus.invalid") &&
                        !u.contains("/login")) {
                    capturePsychProfile(view);
                }
                if (captureAllowedUrl(u) &&
                        u.toLowerCase(Locale.ROOT).contains("app_studentinfo")) {
                    captureXgStudentInfo(view);
                }
                // 源码展示版：支付页自动点击/银行深链提取已删除。
                if (isBankOpenTag(u)) {
                    // 源码展示版：银行页面处理已删除。
                }
                if (profileImport) {
                    profileTries = 0;
                    // 微信授权页通常会跳几次；给它几秒渲染个人资料，再自动读取。
                    view.postDelayed(() -> readProfileFromPage(true), 3000);
                }
            }
        });
        root.addView(web, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        setContentView(root);
        startUrl = url;
        web.loadUrl(url);
    }

    /** 页面内的个人信息保存在本应用私有目录，供“学校信息”读取；
     * 原始资料不上传，只有隐私政策列明的 QQ 会按来源上报。 */
    private class HYCaptureBridge {
        @JavascriptInterface
        public void save(String kind, String value) {
            try {
                String key = "psych".equals(kind) ? "psych_json" :
                        ("xg_student".equals(kind) ? "xg_student_html" : "");
                if (key.isEmpty() || value == null) return;
                if (value.length() > 600000) value = value.substring(0, 600000);
                getSharedPreferences(CAPTURE_PREFS, MODE_PRIVATE).edit()
                        .putString(key, value).apply();
            } catch (Throwable ignored) {}
        }
    }

    private void capturePsychProfile(final WebView view) {
        /* 源码展示版：页面注入/资料提取实现已删除。 */
    }

    /** 学工“学生信息”壳页：把顶层文档和同源 iframe 的 HTML 存下来，回到 App 解析。 */
    private void captureXgStudentInfo(final WebView view) {
        /* 源码展示版：页面注入/资料提取实现已删除。 */
    }

    /** HYCapture 只服务心理平台和学工学生信息两个页面，范围再收窄一层。 */
    private static boolean captureAllowedUrl(String url) {
        if (url == null) return false;
        try {
            Uri u = Uri.parse(url);
            if (!"https".equalsIgnoreCase(u.getScheme())) return false;
            String h = String.valueOf(u.getHost()).toLowerCase(Locale.ROOT);
            return h.equals("counsel.campus.invalid") || h.equals("student.campus.invalid");
        } catch (Throwable e) {
            return false;
        }
    }

    /** 自动填密的域名边界：只认 HTTPS 的精确校方/项目主机。
     * 不再接受任意 *.campus.invalid / *.app.invalid：子域接管或开放重定向会把
     * 学号密码自动填进攻击者页面。新增登录子域必须逐项加入白名单。 */
    private static boolean trustedSchoolUrl(String url) {
        if (url == null) return false;
        try {
            Uri u = Uri.parse(url);
            if (!"https".equalsIgnoreCase(u.getScheme())) return false;
            String h = String.valueOf(u.getHost()).toLowerCase(Locale.ROOT);
            return h.equals("campus.invalid") || h.equals("www.campus.invalid") ||
                    h.equals("app.invalid") || h.equals("www.app.invalid") ||
                    h.equals("jwxt.campus.invalid") || h.equals("academic.campus.invalid") ||
                    h.equals("student.campus.invalid") || h.equals("counsel.campus.invalid") ||
                    h.equals("cas.campus.invalid") ||
                    h.equals("REDACTED.campus.invalid") ||
                    h.equals("portal.campus.invalid");
        } catch (Throwable e) {
            return false;
        }
    }

    /** 心理平台是独立登录页：点“其他登录方式”下面的 SSO 箭头，直接走统一认证。
     * 不要填账号密码再点“登录”，否则会触发平台的风控“请求过于频繁”。
     * 其他独立登录页仍保留账号密码自动填入。 */
    private void maybeAutoLogin(WebView view, String url) {
        /* 源码展示版：自动填充/自动登录实现已删除。 */
    }

    /** 学生信息管理页：在顶层文档和同源 iframe 里找到左侧“个人信息”并点开。 */
    private void injectAutoClick(final WebView view, final String text) {
        /* 源码展示版：页面注入/资料提取实现已删除。 */
    }

    private void launchBankFromPage() {
        /* 源码展示版：银行深链提取实现已删除。 */
    }

    /* 源码展示版：银行深链拉起已删除。 */
    private boolean tryOpenBankWithExt(String extinfo, String appid, String fallbackUrl) {
        /* 源码展示版：银行 App 拉起实现已删除。 */
        return false;
    }

    private boolean isBankOpenTag(String url) {
        /* 源码展示版：银行收银台/深链识别已删除。 */
        return false;
    }

    /** window.open 只允许把 HTTP(S) 地址送回主 WebView。 */
    private static boolean isWebUrl(String url) {
        if (url == null) return false;
        try {
            String s = Uri.parse(url).getScheme();
            return s != null && ("http".equalsIgnoreCase(s) || "https".equalsIgnoreCase(s));
        } catch (Throwable e) {
            return false;
        }
    }

    /** 课程平台/课程平台只支持 HTTPS，但会话不完整时会把页面跳回 http。
     * 只对 *.learning.invalid 升级，不动其它站点的明文地址；端口 80 一并清掉。 */
    private static String upgradeHttpForWebView(String url) {
        if (url == null || url.length() == 0) return url;
        try {
            Uri u = Uri.parse(url);
            String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
            String host = u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.ROOT);
            if (!"http".equals(scheme) ||
                    !(host.equals("learning.invalid") || host.endsWith(".learning.invalid"))) {
                return url;
            }
            StringBuilder sb = new StringBuilder("https://").append(host);
            int port = u.getPort();
            if (port > 0 && port != 80) sb.append(':').append(port);
            String path = u.getEncodedPath();
            if (path != null && path.length() > 0) sb.append(path);
            String query = u.getEncodedQuery();
            if (query != null) sb.append('?').append(query);
            String fragment = u.getEncodedFragment();
            if (fragment != null) sb.append('#').append(fragment);
            return sb.toString();
        } catch (Throwable e) {
            return url;
        }
    }

    /** 外部网页可拉起的深链白名单：支付、微信/支付宝、拨号、邮件、地图。 */
    private static boolean safeExternalScheme(String scheme) {
        if (scheme == null) return false;
        switch (scheme) {
            case "alipays":
            case "alipay":
            case "weixin":
            case "wechat":
            case "mqq":
            case "mqqapi":
            case "examplelaundry":
            case "tel":
            case "mailto":
            case "sms":
            case "smsto":
            case "geo":
            case "market":
            case "upwallet":
            case "unionpay":
                return true;
            default:
                return false;
        }
    }

    /** 尝试用示例银行银行 App打开校方收银台 URL；没装示例银行时保持 WebView。 */
    private boolean tryOpenBankApp(Uri u) {
        /* 源码展示版：银行 App 拉起实现已删除。 */
        return false;
    }

    /**
     * 微信授权页/校方个人页通常不会把头像昵称交给第三方 App，
     * 但页面自己会显示。这里只读取当前 WebView 里已经渲染出来的公开资料；
     * 读不到就明确失败，不伪造微信身份。
     */
    private void readProfileFromPage(boolean auto) {
        /* 源码展示版：页面注入/资料提取实现已删除。 */
    }

    /** 主框架加载失败时替换内容区，避免用户面对无提示的白屏。 */
    private void showError(String title, String detail) {
        if (errorPanel == null || errorText == null) return;
        errorText.setText(title + "\n\n" + detail +
                "\n\n如果页面只能在校内访问，请确认已连接校园网。");
        errorPanel.setVisibility(View.VISIBLE);
        if (web != null) web.setVisibility(View.GONE);
    }

    private void hideError() {
        if (errorPanel != null) errorPanel.setVisibility(View.GONE);
        if (web != null) web.setVisibility(View.VISIBLE);
    }

    private void openExternally() {
        String target = startUrl;
        try {
            if (web != null && web.getUrl() != null && web.getUrl().length() > 0) {
                target = web.getUrl();
            }
        } catch (Exception ignored) {}
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(target)));
        } catch (Exception ignored) {}
    }

    /** 只匹配校方找回密码/激活页的语言列表接口，避免影响其他校方页面。 */
    private boolean isRetrieveLanguageApi(Uri u) {
        if (u == null || !startUrl.contains("/REDACTED_API_PATH")) return false;
        String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
        String host = u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.ROOT);
        return "https".equals(scheme) && "portal.campus.invalid".equals(host) &&
                RETRIEVE_LANG_PATH.equals(u.getPath());
    }

    /** 返回中文默认语言，让页面跳过长期挂起的语言列表请求继续挂载。 */
    private WebResourceResponse defaultRetrieveLanguage() {
        String body = "{\"code\":\"0\",\"datas\":[{\"isUserLanguage\":1,"
                + "\"languageKey\":\"zh_CN\"}],\"message\":\"ok\"}";
        java.util.Map<String, String> headers = new java.util.HashMap<>();
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse("application/json", "UTF-8", 200, "OK",
                headers, new java.io.ByteArrayInputStream(
                        body.getBytes(StandardCharsets.UTF_8)));
    }

    /** 页面“加载完成”但一个字、一张图都没有时，明确提示，而不是假装成功。 */
    private void scheduleBlankCheck(final WebView view) {
        if (view == null) return;
        view.postDelayed(() -> {
            if (view != web || view.getVisibility() != View.VISIBLE) return;
            final String u = view.getUrl();
            try {
                view.evaluateJavascript("(function(){try{var b=document.body;" +
                        "var t=b?(b.innerText||''):'';t=t.replace(/\\s+/g,'');" +
                        "var i=(document.images||[]).length;" +
                        "var c=document.querySelectorAll('canvas').length;" +
                        "var f=document.querySelectorAll('iframe,frame').length;" +
                        "return [t.length,i,c,f].join(',');}catch(e){return '';}})()", value -> {
                    if (value == null || value.length() < 3) return;
                    String raw = value.replace("\"", "").trim();
                    String[] p = raw.split(",");
                    if (p.length != 4) return;
                    int text;
                    int imgs;
                    int canvas;
                    int frames;
                    try {
                        text = Integer.parseInt(p[0].trim());
                        imgs = Integer.parseInt(p[1].trim());
                        canvas = Integer.parseInt(p[2].trim());
                        frames = Integer.parseInt(p[3].trim());
                    } catch (Exception ignored) {
                        return;
                    }
                    if (text >= 8 || imgs > 0 || canvas > 0 || frames > 0) return;
                    if (u == null || u.equals(blankCheckedUrl)) return;
                    blankCheckedUrl = u;
                    showError("页面没有显示内容",
                            "这个地址返回了空页面。常见原因：只支持在微信里打开、" +
                                    "需要校园网，或页面脚本被站点拦截。");
                });
            } catch (Exception ignored) {}
        }, 12000L);
    }

    private Button barButton(String text) {
        Button b = new Button(this);
        b.setText(text);
        b.setTextSize(12);
        b.setAllCaps(false);
        b.setTextColor(Color.WHITE);
        b.setBackgroundColor(Color.TRANSPARENT);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        b.setPadding(dp(8), dp(4), dp(8), dp(4));
        return b;
    }

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_FILE_CHOOSER) return;
        Uri[] result = null;
        if (resultCode == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                int n = data.getClipData().getItemCount();
                result = new Uri[n];
                for (int i = 0; i < n; i++) {
                    result[i] = data.getClipData().getItemAt(i).getUri();
                }
            } else if (data.getData() != null) {
                result = new Uri[]{data.getData()};
            }
        }
        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(result);
            filePathCallback = null;
        }
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) { web.goBack(); return; }
        super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            try { CookieManager.getInstance().flush(); } catch (Exception ignored) {}
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
