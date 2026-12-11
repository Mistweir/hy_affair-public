package io.example.campusdesk;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.hardware.Camera;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.MultiFormatReader;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.Result;
import com.google.zxing.common.HybridBinarizer;

import java.util.Collections;
import java.util.Comparator;
import java.util.EnumMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

/**
 * 微信式“扫一扫”：实时相机预览 + 连续解码，不是拍照后再识别。
 *
 * 只用系统 Camera API（API 23 起可用）和本地 zxing-core，不依赖 CameraX、
 * 不申请存储权限，也不把画面传到任何服务器。识别到二维码后立即返回文本。
 */
public class QrScanActivity extends Activity implements SurfaceHolder.Callback,
        Camera.PreviewCallback {

    public static final String EXTRA_TEXT = "text";
    private static final int REQ_CAMERA = 91;

    private FrameLayout root;
    private SurfaceView surfaceView;
    private SurfaceHolder holder;
    private ScannerOverlay overlay;
    private Camera camera;
    private Camera.Size previewSize;
    /** 相机画面在屏幕上被旋转的角度（0/90/180/270），用于算显示比例。 */
    private int displayOrientation = 0;
    private byte[] previewBuffer;
    private MultiFormatReader reader;
    private final ExecutorService decodePool = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile boolean decoding = false;
    private volatile boolean finished = false;
    private boolean torch = false;
    private boolean opened = false;
    private boolean macroSupported = false;
    private String baseFocusMode = null;
    private boolean nearTrial = false;
    private long lastAutoFocusAt = 0;
    private long lastNearTrialAt = 0;
    private FrameLayout torchBtn;
    private TorchIconView torchIcon;

    private static final int C_BG = Color.rgb(10, 13, 16);
    private static final int C_ACCENT = Color.rgb(243, 209, 139);
    private static final int C_TEXT = Color.rgb(255, 255, 255);
    private static final int C_MUTED = Color.rgb(184, 192, 199);
    private static final int C_ACCENT_INK = Color.rgb(26, 18, 8);

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (Build.VERSION.SDK_INT >= 21) {
            getWindow().setStatusBarColor(Color.BLACK);
            getWindow().setNavigationBarColor(Color.BLACK);
        }

        root = new FrameLayout(this);
        root.setBackgroundColor(C_BG);

        surfaceView = new SurfaceView(this);
        root.addView(surfaceView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        overlay = new ScannerOverlay(this);
        root.addView(overlay, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        buildTopBar();
        buildBottomPanel();

        // 轻点画面重新对焦：近距离、反光或刚打开相机时很有用。
        surfaceView.setOnTouchListener((v, event) -> {
            if (event.getAction() == android.view.MotionEvent.ACTION_UP) refocus();
            return true;
        });

        setContentView(root);
        holder = surfaceView.getHolder();
        holder.addCallback(this);

        reader = new MultiFormatReader();
        Map<DecodeHintType, Object> hints = new EnumMap<>(DecodeHintType.class);
        hints.put(DecodeHintType.POSSIBLE_FORMATS,
                Collections.singletonList(com.google.zxing.BarcodeFormat.QR_CODE));
        hints.put(DecodeHintType.TRY_HARDER, Boolean.TRUE);
        reader.setHints(hints);

        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_CAMERA);
        }
    }

    private int dp(int v) {
        return Math.round(getResources().getDisplayMetrics().density * v);
    }

    private int sp(int v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, v,
                getResources().getDisplayMetrics()));
    }

    private TextView label(String text, int sizeSp, int color, boolean bold) {
        TextView v = new TextView(this);
        v.setText(text);
        v.setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp);
        v.setTextColor(color);
        v.setIncludeFontPadding(false);
        v.setGravity(Gravity.CENTER);
        if (bold) v.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        return v;
    }

    private GradientDrawable roundBg(int fill, int stroke, int radiusDp) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setColor(fill);
        d.setCornerRadius(dp(radiusDp));
        if (stroke != 0) d.setStroke(dp(1), stroke);
        return d;
    }

    private GradientDrawable circleBg(int fill) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.OVAL);
        d.setColor(fill);
        return d;
    }

    private TextView circleButton(String text, int sizeSp) {
        TextView v = label(text, sizeSp, C_TEXT, false);
        v.setBackground(circleBg(0x33FFFFFF));
        v.setMinWidth(0);
        v.setMinHeight(0);
        v.setPadding(0, 0, 0, 0);
        return v;
    }

    /** 顶部：关闭、标题、手电筒；半透明渐变让文字在明亮画面也清楚。 */
    private void buildTopBar() {
        FrameLayout top = new FrameLayout(this);
        top.setPadding(dp(14), dp(10), dp(14), dp(20));
        GradientDrawable bg = new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
                new int[]{0xD9000000, 0x00000000});
        top.setBackground(bg);

        TextView close = circleButton("×", 23);
        close.setOnClickListener(v -> cancel());
        FrameLayout.LayoutParams closeLp = new FrameLayout.LayoutParams(
                dp(40), dp(40), Gravity.START | Gravity.CENTER_VERTICAL);
        top.addView(close, closeLp);

        LinearLayout titleBox = new LinearLayout(this);
        titleBox.setOrientation(LinearLayout.VERTICAL);
        titleBox.setGravity(Gravity.CENTER);
        TextView title = label("扫一扫", 17, C_TEXT, true);
        title.setLetterSpacing(0.08f);
        TextView sub = label("将二维码对准取景框", 11, C_MUTED, false);
        sub.setPadding(0, dp(4), 0, 0);
        titleBox.addView(title);
        titleBox.addView(sub);
        FrameLayout.LayoutParams titleLp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.CENTER);
        top.addView(titleBox, titleLp);

        torchBtn = new FrameLayout(this);
        torchBtn.setContentDescription("手电筒");
        torchBtn.setOnClickListener(v -> toggleTorch());
        torchIcon = new TorchIconView(this);
        torchBtn.addView(torchIcon, new FrameLayout.LayoutParams(
                dp(21), dp(21), Gravity.CENTER));
        FrameLayout.LayoutParams torchLp = new FrameLayout.LayoutParams(
                dp(40), dp(40), Gravity.END | Gravity.CENTER_VERTICAL);
        top.addView(torchBtn, torchLp);
        updateTorchButton();

        FrameLayout.LayoutParams topLp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.TOP);
        root.addView(top, topLp);
    }

    /** 底部：提示 + 近距对焦/取消 + 本机识别说明。 */
    private void buildBottomPanel() {
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(18), dp(16), dp(18), dp(18));
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(0xE60B0F14);
        float r = dp(24);
        bg.setCornerRadii(new float[]{r, r, r, r, 0, 0, 0, 0});
        panel.setBackground(bg);
        panel.setElevation(dp(18));

        TextView hint = label("将二维码放入框内，即可自动识别", 13, C_TEXT, false);
        hint.setLetterSpacing(0.04f);
        panel.addView(hint);

        TextView hint2 = label("自动对焦 · 近距优先，轻点画面可重新对焦", 11, C_MUTED, false);
        hint2.setPadding(0, dp(6), 0, 0);
        panel.addView(hint2);

        TextView cancelBtn = label("取消", 12, C_TEXT, false);
        cancelBtn.setBackground(roundBg(0x14FFFFFF, 0, 22));
        cancelBtn.setOnClickListener(v -> cancel());
        LinearLayout.LayoutParams cancelLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(44));
        cancelLp.setMargins(0, dp(14), 0, 0);
        panel.addView(cancelBtn, cancelLp);

        TextView privacy = label("仅在本机识别 · 不保存、不上传画面", 10, 0x99B8C0C7, false);
        privacy.setPadding(0, dp(12), 0, 0);
        panel.addView(privacy);

        FrameLayout.LayoutParams panelLp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM);
        root.addView(panel, panelLp);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode == REQ_CAMERA) {
            if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
                if (holder != null && holder.getSurface().isValid()) openCamera();
            } else {
                Toast.makeText(this, "需要相机权限才能扫码，可改用手动输入", Toast.LENGTH_LONG).show();
                cancel();
            }
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        // 切后台/权限弹窗时立即释放相机，避免占着摄像头和耗电。
        releaseCamera();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (holder != null && holder.getSurface().isValid() &&
                checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            openCamera();
        }
    }

    @Override
    public void surfaceCreated(SurfaceHolder h) {
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            openCamera();
        }
    }

    @Override
    public void surfaceChanged(SurfaceHolder h, int format, int width, int height) {
        if (camera != null) {
            try {
                camera.stopPreview();
                camera.setPreviewDisplay(h);
                camera.startPreview();
            } catch (Exception ignored) {}
        }
        layoutPreview();
    }

    /**
     * 预览画面按相机比例铺满屏幕。
     *
     * SurfaceView 默认会被拉伸到控件大小，而相机帧有自己的比例（通常 4:3 或 16:9），
     * 直接铺满就会把画面压扁。这里按「等比放大到刚好盖住屏幕」来设置控件尺寸，
     * 多出来的部分由父布局裁掉，看起来就是正常比例的全屏预览。
     */
    private void layoutPreview() {
        if (previewSize == null || root == null || surfaceView == null) return;
        int vw = root.getWidth(), vh = root.getHeight();
        if (vw <= 0 || vh <= 0) {
            root.post(this::layoutPreview);
            return;
        }
        boolean swap = (displayOrientation % 180) != 0;
        int dispW = swap ? previewSize.height : previewSize.width;
        int dispH = swap ? previewSize.width : previewSize.height;
        if (dispW <= 0 || dispH <= 0) return;
        float scale = Math.max((float) vw / dispW, (float) vh / dispH);
        int w = Math.round(dispW * scale);
        int h = Math.round(dispH * scale);
        FrameLayout.LayoutParams lp =
                (FrameLayout.LayoutParams) surfaceView.getLayoutParams();
        if (lp.width == w && lp.height == h) return;
        lp.width = w;
        lp.height = h;
        lp.gravity = Gravity.CENTER;
        surfaceView.setLayoutParams(lp);
    }

    @Override
    public void surfaceDestroyed(SurfaceHolder h) {
        releaseCamera();
    }

    private synchronized void openCamera() {
        if (opened || isFinishing()) return;
        opened = true;
        try {
            camera = Camera.open();
            if (camera == null) throw new Exception("没有可用相机");
            camera.setErrorCallback((error, cam) -> main.post(() -> {
                if (finished) return;
                Toast.makeText(this, "相机异常，请重试", Toast.LENGTH_LONG).show();
                cancel();
            }));
            camera.setPreviewDisplay(holder);

            Camera.Parameters p = camera.getParameters();
            previewSize = REDACTEDPreviewSize(p.getSupportedPreviewSizes());
            if (previewSize != null) p.setPreviewSize(previewSize.width, previewSize.height);
            macroSupported = false;
            baseFocusMode = null;
            nearTrial = false;
            try {
                List<String> focus = p.getSupportedFocusModes();
                if (focus != null) {
                    macroSupported = focus.contains(Camera.Parameters.FOCUS_MODE_MACRO);
                    // 全自动：优先连续对焦，其次单次自动对焦，最后才用固定的微距模式。
                    if (focus.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE)) {
                        baseFocusMode = Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE;
                    } else if (focus.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_VIDEO)) {
                        baseFocusMode = Camera.Parameters.FOCUS_MODE_CONTINUOUS_VIDEO;
                    } else if (focus.contains(Camera.Parameters.FOCUS_MODE_AUTO)) {
                        baseFocusMode = Camera.Parameters.FOCUS_MODE_AUTO;
                    } else if (macroSupported) {
                        baseFocusMode = Camera.Parameters.FOCUS_MODE_MACRO;
                    }
                    if (baseFocusMode != null) p.setFocusMode(baseFocusMode);
                }
            } catch (Exception ignored) {}
            if (torch) {
                try { p.setFlashMode(Camera.Parameters.FLASH_MODE_TORCH); } catch (Exception ignored) {}
            }
            camera.setParameters(p);
            applyDisplayOrientation();
            previewSize = camera.getParameters().getPreviewSize();

            int size = previewSize.width * previewSize.height * 3 / 2;
            previewBuffer = new byte[size];
            camera.addCallbackBuffer(previewBuffer);
            camera.setPreviewCallbackWithBuffer(this);
            camera.startPreview();
            lastNearTrialAt = System.currentTimeMillis();
            try { camera.autoFocus(null); } catch (Exception ignored) {}
            layoutPreview();
        } catch (Exception e) {
            Toast.makeText(this, "无法打开相机：" + (e.getMessage() == null ? "未知错误" : e.getMessage()),
                    Toast.LENGTH_LONG).show();
            releaseCamera();
            cancel();
        }
    }

    private Camera.Size REDACTEDPreviewSize(List<Camera.Size> sizes) {
        if (sizes == null || sizes.isEmpty()) return null;
        Camera.Size best = null;
        for (Camera.Size s : sizes) {
            int longSide = Math.max(s.width, s.height);
            int shortSide = Math.min(s.width, s.height);
            if (longSide > 1600 || shortSide < 480) continue;
            if (best == null) { best = s; continue; }
            int bestLong = Math.max(best.width, best.height);
            // 优先 1280 左右，其次面积更大但不超过 1600。
            if (longSide <= 1280 && longSide > bestLong) best = s;
            else if (bestLong > 1280 && longSide < bestLong) best = s;
        }
        if (best == null) {
            best = Collections.min(sizes, new Comparator<Camera.Size>() {
                public int compare(Camera.Size a, Camera.Size b) {
                    return Math.abs(a.width * a.height - 640 * 480) -
                            Math.abs(b.width * b.height - 640 * 480);
                }
            });
        }
        return best;
    }

    private void applyDisplayOrientation() {
        try {
            Camera.CameraInfo info = new Camera.CameraInfo();
            Camera.getCameraInfo(0, info);
            int rotation = getWindowManager().getDefaultDisplay().getRotation();
            int degrees = 0;
            if (rotation == Surface.ROTATION_90) degrees = 90;
            else if (rotation == Surface.ROTATION_180) degrees = 180;
            else if (rotation == Surface.ROTATION_270) degrees = 270;
            int result;
            if (info.facing == Camera.CameraInfo.CAMERA_FACING_FRONT) {
                result = (info.orientation + degrees) % 360;
                result = (360 - result) % 360;
            } else {
                result = (info.orientation - degrees + 360) % 360;
            }
            displayOrientation = result;
            camera.setDisplayOrientation(result);
        } catch (Exception ignored) {}
    }

    private void toggleTorch() {
        if (camera == null) return;
        try {
            Camera.Parameters p = camera.getParameters();
            torch = !torch;
            p.setFlashMode(torch ? Camera.Parameters.FLASH_MODE_TORCH : Camera.Parameters.FLASH_MODE_OFF);
            camera.setParameters(p);
            updateTorchButton();
        } catch (Exception e) {
            Toast.makeText(this, "这台设备不支持手电筒", Toast.LENGTH_SHORT).show();
        }
    }

    private void updateTorchButton() {
        if (torchBtn == null) return;
        torchBtn.setBackground(circleBg(torch ? C_ACCENT : 0x33FFFFFF));
        if (torchIcon != null) torchIcon.setTint(torch ? C_ACCENT_INK : C_TEXT);
    }

    /** 顶部手电筒：画一个小手电图形，不用文字“灯”。 */
    private static class TorchIconView extends View {
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path shade = new Path();

        TorchIconView(Activity context) {
            super(context);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(context.getResources().getDisplayMetrics().density * 1.6f);
            paint.setStrokeCap(Paint.Cap.ROUND);
            paint.setStrokeJoin(Paint.Join.ROUND);
        }

        void setTint(int color) {
            paint.setColor(color);
            invalidate();
        }

        @Override
        protected void onDraw(Canvas c) {
            super.onDraw(c);
            int w = getWidth(), h = getHeight();
            if (w <= 0 || h <= 0) return;
            float s = Math.min(w, h) / 24f;
            float cx = (w - 24f * s) / 2f, cy = (h - 24f * s) / 2f;
            c.save();
            c.translate(cx, cy);
            // 手柄
            shade.reset();
            shade.moveTo(3 * s, 9 * s);
            shade.lineTo(12 * s, 9 * s);
            shade.lineTo(15 * s, 6.5f * s);
            shade.lineTo(15 * s, 17.5f * s);
            shade.lineTo(12 * s, 15 * s);
            shade.lineTo(3 * s, 15 * s);
            shade.close();
            c.drawPath(shade, paint);
            c.drawLine(7 * s, 12 * s, 12 * s, 12 * s, paint);
            // 光柱
            c.drawLine(17 * s, 8 * s, 21 * s, 6 * s, paint);
            c.drawLine(17 * s, 12 * s, 21.5f * s, 12 * s, paint);
            c.drawLine(17 * s, 16 * s, 21 * s, 18 * s, paint);
            c.restore();
        }
    }

    /** 轻点画面：立即重新对焦，并优先尝试一次近距焦点。 */
    private void refocus() {
        if (camera == null || finished) return;
        lastAutoFocusAt = System.currentTimeMillis();
        if (macroSupported && !nearTrial) {
            enterNearTrial();
            return;
        }
        try {
            camera.autoFocus(null);
        } catch (Exception ignored) {}
    }

    /**
     * 自动对焦，近点优先。
     *
     * 不提供手动切换：相机始终自动对焦；普通对焦连续两秒找不到清晰点 /
     * 没有识别结果时，自动切到设备的微距对焦范围试一次，1.5 秒后自动恢复。
     * 微距只改变本机镜头的对焦行程，不上传画面，也不需要任何额外权限。
     */
    private void enterNearTrial() {
        if (nearTrial || finished || camera == null || baseFocusMode == null) return;
        if (!macroSupported || Camera.Parameters.FOCUS_MODE_MACRO.equals(baseFocusMode)) return;
        nearTrial = true;
        lastNearTrialAt = System.currentTimeMillis();
        if (!applyFocusMode(Camera.Parameters.FOCUS_MODE_MACRO)) {
            nearTrial = false;
            return;
        }
        try { camera.autoFocus(null); } catch (Exception ignored) {}
        main.postDelayed(() -> {
            nearTrial = false;
            if (finished || camera == null) return;
            applyFocusMode(baseFocusMode);
            try { camera.autoFocus(null); } catch (Exception ignored) {}
        }, 1500);
    }

    /** 切换对焦模式；失败时保持原模式，不影响扫码。 */
    private boolean applyFocusMode(String mode) {
        if (camera == null || mode == null) return false;
        try {
            Camera.Parameters p = camera.getParameters();
            List<String> modes = p.getSupportedFocusModes();
            if (modes == null || !modes.contains(mode)) return false;
            p.setFocusMode(mode);
            camera.setParameters(p);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    @Override
    public void onPreviewFrame(byte[] data, Camera cam) {
        if (data == null || previewSize == null || finished) {
            if (cam != null && data != null) cam.addCallbackBuffer(data);
            return;
        }
        if (decoding) {
            cam.addCallbackBuffer(data);
            return;
        }
        // 全自动对焦：连续对焦在近距离容易“卡”在远处，周期性轻推一次重新找焦点。
        long now = System.currentTimeMillis();
        if (cam != null && !finished && now - lastAutoFocusAt > 1200) {
            lastAutoFocusAt = now;
            main.post(() -> {
                if (finished || camera != cam) return;
                try { cam.autoFocus(null); } catch (Exception ignored) {}
            });
            // 2.6 秒仍没有识别结果时自动切到近距对焦试一次，再自动恢复普通对焦。
            if (macroSupported && !nearTrial && now - lastNearTrialAt > 2600) {
                main.post(this::enterNearTrial);
            }
        }
        decoding = true;
        final byte[] copy = data.clone();
        final int w = previewSize.width, h = previewSize.height;
        // 整帧解码：二维码离得近时会占满画面，若只裁中心 70% 会把二维码边缘裁掉，
        // 表现就是“离近扫不到、退远一点才行”。整帧能覆盖扫描框内的大二维码。
        try {
            decodePool.execute(() -> {
                String text = null;
                try {
                    PlanarYUVLuminanceSource source = new PlanarYUVLuminanceSource(
                            copy, w, h, 0, 0, w, h, false);
                    BinaryBitmap bitmap = new BinaryBitmap(new HybridBinarizer(source));
                    Result r = reader.decodeWithState(bitmap);
                    if (r != null && r.getText() != null && !r.getText().trim().isEmpty()) {
                        text = r.getText().trim();
                    }
                } catch (Exception ignored) {
                } finally {
                    reader.reset();
                    decoding = false;
                    if (cam != null) {
                        try { cam.addCallbackBuffer(data); } catch (Exception ignored) {}
                    }
                }
                if (text != null) {
                    final String found = text;
                    main.post(() -> finishWith(found));
                }
            });
        } catch (RejectedExecutionException e) {
            decoding = false;
            try { cam.addCallbackBuffer(data); } catch (Exception ignored) {}
        }
    }

    private void finishWith(String text) {
        if (finished) return;
        finished = true;
        try {
            if (camera != null) {
                camera.setPreviewCallbackWithBuffer(null);
                camera.stopPreview();
            }
        } catch (Exception ignored) {}
        Intent out = new Intent();
        out.putExtra(EXTRA_TEXT, text);
        setResult(RESULT_OK, out);
        finish();
        overridePendingTransition(0, 0);
    }

    private void cancel() {
        if (finished) return;
        finished = true;
        setResult(RESULT_CANCELED);
        finish();
        overridePendingTransition(0, 0);
    }

    @Override
    public void onBackPressed() {
        cancel();
    }

    private synchronized void releaseCamera() {
        if (camera != null) {
            try {
                camera.setPreviewCallbackWithBuffer(null);
                camera.stopPreview();
            } catch (Exception ignored) {}
            try { camera.release(); } catch (Exception ignored) {}
            camera = null;
        }
        opened = false;
    }

    @Override
    protected void onDestroy() {
        // 先阻止新的解码任务落进即将关闭的线程池，再释放相机。
        finished = true;
        releaseCamera();
        decodePool.shutdownNow();
        super.onDestroy();
    }

    /**
     * 暗色遮罩 + 圆角取景框 + 呼吸扫描线。
     *
     * 取景框固定在底部操作面板上方，不画文字：提示文案统一放在原生面板里，
     * 避免中文字体在不同机型上基线不一致、和面板文字重复。
     */
    private static class ScannerOverlay extends View {
        private static final int SCAN_PERIOD = 2400;
        private final Paint dim = new Paint();
        private final Paint border = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint frame = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint beam = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path hole = new Path();
        private final RectF box = new RectF();
        private final float density;

        ScannerOverlay(Activity context) {
            super(context);
            density = context.getResources().getDisplayMetrics().density;
            dim.setColor(Color.argb(168, 6, 9, 12));
            dim.setAntiAlias(true);

            border.setStyle(Paint.Style.STROKE);
            border.setStrokeWidth(dp(1f));
            border.setColor(0x33FFFFFF);

            frame.setStyle(Paint.Style.STROKE);
            frame.setStrokeWidth(dp(3.5f));
            frame.setStrokeCap(Paint.Cap.ROUND);
            frame.setColor(C_ACCENT);

            beam.setColor(C_ACCENT);
            hole.setFillType(Path.FillType.EVEN_ODD);
        }

        private float dp(float v) {
            return v * density;
        }

        @Override
        protected void onDraw(Canvas c) {
            super.onDraw(c);
            int w = getWidth(), h = getHeight();
            if (w <= 0 || h <= 0) return;

            int size = (int) Math.min(w * 0.68f, Math.min(w, h) * 0.46f);
            size = Math.max(size, (int) dp(190));
            int left = (w - size) / 2;
            // 底部面板大约占 175dp，取景框整体留在它上面，避免提示被挡住。
            int bottomLimit = h - (int) dp(200);
            int top = (int) (h * 0.38f - size / 2f);
            top = Math.max((int) dp(92), top);
            if (top + size > bottomLimit) top = bottomLimit - size;
            if (top < 0) top = 0;
            int right = left + size, bottom = top + size;
            float radius = dp(18f);

            // 挖空圆角取景框：遮罩只压暗框外区域。
            box.set(left, top, right, bottom);
            hole.reset();
            hole.addRect(0, 0, w, h, Path.Direction.CW);
            hole.addRoundRect(box, radius, radius, Path.Direction.CW);
            c.drawPath(hole, dim);

            // 细边框，让取景框在亮背景上也完整可见。
            c.drawRoundRect(box, radius, radius, border);

            // 四角括号。
            float corner = size * 0.16f;
            c.drawLine(left + radius, top, left + radius + corner, top, frame);
            c.drawLine(left, top + radius, left, top + radius + corner, frame);
            c.drawLine(right - radius - corner, top, right - radius, top, frame);
            c.drawLine(right, top + radius, right, top + radius + corner, frame);
            c.drawLine(left + radius, bottom, left + radius + corner, bottom, frame);
            c.drawLine(left, bottom - radius - corner, left, bottom - radius, frame);
            c.drawLine(right - radius - corner, bottom, right - radius, bottom, frame);
            c.drawLine(right, bottom - radius - corner, right, bottom - radius, frame);

            // 扫描线：上下往复，两端淡出，只在框内移动。
            float phase = (SystemClock.uptimeMillis() % SCAN_PERIOD) / (float) SCAN_PERIOD;
            float travel = phase < 0.5f ? phase * 2f : (1f - phase) * 2f;
            float pad = dp(10f);
            float y = top + pad + (size - pad * 2f) * travel;
            float inset = dp(12f);
            beam.setShader(new LinearGradient(left + inset, 0, right - inset, 0,
                    new int[]{0x00F3D18B, 0xE6F3D18B, 0x00F3D18B},
                    new float[]{0f, 0.5f, 1f}, Shader.TileMode.CLAMP));
            beam.setStrokeWidth(dp(2f));
            c.drawLine(left + inset, y, right - inset, y, beam);
            beam.setShader(null);

            if (isShown()) postInvalidateOnAnimation();
        }
    }
}
