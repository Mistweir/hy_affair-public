package io.example.campusdesk;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.Map;

/**
 * 主线程卡顿/ANR 归因。
 *
 * 只做观测：主线程每 2 秒打一次心跳；后台线程超过 10 秒没看到心跳时，
 * 把所有线程栈写到私有文件，下次启动由 JS 取走并上报。不会杀进程、不会重启。
 */
final class HyAnrWatchdog {
    private static final String TAG = "HyAnrWatchdog";
    private static final long BEAT_MS = 2000L;
    private static final long STALL_MS = 10000L;
    private static final long DUMP_GAP_MS = 5L * 60L * 1000L;
    private static final Object LOCK = new Object();

    private static volatile long lastBeat = SystemClock.elapsedRealtime();
    private static volatile long lastDumpAt = 0;
    private static volatile String currentPage = "";
    private static volatile boolean started = false;
    // 只有前台才判定主线程卡顿。应用退到后台后，系统可能冻结进程/暂停
    // Looper，心跳自然停住；这不是 ANR，不能把后台停留时间写成卡顿。
    private static volatile boolean foreground = true;

    private HyAnrWatchdog() {}

    static void start(final Context ctx) {
        if (started) return;
        started = true;
        final Context app = ctx.getApplicationContext();
        final Handler h = new Handler(Looper.getMainLooper());
        h.post(new Runnable() {
            @Override public void run() {
                lastBeat = SystemClock.elapsedRealtime();
                h.postDelayed(this, BEAT_MS);
            }
        });
        Thread t = new Thread(new Runnable() {
            @Override public void run() {
                while (true) {
                    try {
                        Thread.sleep(5000L);
                        if (!foreground) {
                            // 后台不判定；顺便把心跳推到现在，回到前台重新计时。
                            lastBeat = SystemClock.elapsedRealtime();
                            continue;
                        }
                        long beat = lastBeat;
                        long now = SystemClock.elapsedRealtime();
                        if (now - beat > STALL_MS) {
                            if (now - lastDumpAt > DUMP_GAP_MS) {
                                lastDumpAt = now;
                                dump(app, now - beat);
                            }
                        }
                    } catch (InterruptedException e) {
                        return;
                    } catch (Throwable t) {
                        Log.w(TAG, "watchdog", t);
                    }
                }
            }
        }, "hy-anr-watchdog");
        t.setDaemon(true);
        t.start();
    }

    static void setForeground(boolean fg) {
        foreground = fg;
        // 回到前台时重置心跳，避免把后台冻结的时间算成一次卡顿。
        lastBeat = SystemClock.elapsedRealtime();
    }

    static void setPage(String page) {
        currentPage = page == null ? "" : page;
    }

    static String currentPage() {
        return currentPage;
    }

    static String takeTrace(Context ctx) {
        synchronized (LOCK) {
            try {
                File f = new File(ctx.getFilesDir(), "last_anr.txt");
                if (!f.isFile() || f.length() <= 0) return "";
                int len = (int) Math.min(f.length(), 200L * 1024);
                byte[] b = new byte[len];
                FileInputStream in = new FileInputStream(f);
                int n;
                try { n = in.read(b); } finally { in.close(); }
                f.delete();
                return n > 0 ? new String(b, 0, n, StandardCharsets.UTF_8) : "";
            } catch (Throwable t) {
                return "";
            }
        }
    }

    private static void dump(Context ctx, long stalledMs) {
        synchronized (LOCK) {
            try {
                StringBuilder sb = new StringBuilder(64 * 1024);
                sb.append("type=anr stalled_ms=").append(stalledMs)
                        .append(" page=").append(currentPage)
                        .append(" at=")
                        .append(new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US)
                                .format(new Date()))
                        .append('\n');
                for (Map.Entry<Thread, StackTraceElement[]> e
                        : Thread.getAllStackTraces().entrySet()) {
                    Thread th = e.getKey();
                    if (th == null) continue;
                    sb.append("\n\"").append(th.getName()).append("\" state=")
                            .append(th.getState()).append('\n');
                    StackTraceElement[] st = e.getValue();
                    if (st != null) {
                        int max = Math.min(st.length, 40);
                        for (int i = 0; i < max; i++) {
                            sb.append("    at ").append(st[i]).append('\n');
                        }
                    }
                    if (sb.length() > 180000) break;
                }
                File dir = ctx.getFilesDir();
                File tmp = new File(dir, "last_anr.tmp");
                File f = new File(dir, "last_anr.txt");
                FileOutputStream out = new FileOutputStream(tmp);
                try {
                    out.write(sb.toString().getBytes(StandardCharsets.UTF_8));
                    out.getFD().sync();
                } finally {
                    out.close();
                }
                if (f.exists()) f.delete();
                tmp.renameTo(f);
            } catch (Throwable t) {
                Log.w(TAG, "dump failed", t);
            }
        }
    }
}
