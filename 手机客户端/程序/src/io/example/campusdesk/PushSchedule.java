package io.example.campusdesk;

import java.util.Calendar;

/**
 * 后台轮询的夜间窗口：本地时间 02:00（含）到 05:00（不含）暂停。
 * 纯 Java、无 Android 依赖，方便在桌面 JDK 上直接测试。
 */
public final class PushSchedule {

    public static final int NIGHT_START_HOUR = 2;
    public static final int NIGHT_END_HOUR = 5;

    private PushSchedule() {}

    public static boolean isNightAt(long epochMillis) {
        Calendar c = Calendar.getInstance();
        c.setTimeInMillis(epochMillis);
        int hour = c.get(Calendar.HOUR_OF_DAY);
        return hour >= NIGHT_START_HOUR && hour < NIGHT_END_HOUR;
    }

    /** 距离下一个本地 05:00 的毫秒数；不在夜间也返回下一个 05:00。 */
    public static long millisUntilNightEnd(long epochMillis) {
        Calendar c = Calendar.getInstance();
        c.setTimeInMillis(epochMillis);
        Calendar end = (Calendar) c.clone();
        end.set(Calendar.HOUR_OF_DAY, NIGHT_END_HOUR);
        end.set(Calendar.MINUTE, 0);
        end.set(Calendar.SECOND, 0);
        end.set(Calendar.MILLISECOND, 0);
        if (!end.after(c)) {
            end.add(Calendar.DAY_OF_YEAR, 1);
        }
        return Math.max(0L, end.getTimeInMillis() - epochMillis);
    }

    /** 距离下一个 02:00 或 05:00 的毫秒数，用于跨边界时按时醒来。 */
    public static long millisUntilNextBoundary(long epochMillis) {
        Calendar c = Calendar.getInstance();
        c.setTimeInMillis(epochMillis);
        long best = Long.MAX_VALUE;
        int[] hours = new int[]{NIGHT_START_HOUR, NIGHT_END_HOUR};
        for (int hour : hours) {
            Calendar t = (Calendar) c.clone();
            t.set(Calendar.HOUR_OF_DAY, hour);
            t.set(Calendar.MINUTE, 0);
            t.set(Calendar.SECOND, 0);
            t.set(Calendar.MILLISECOND, 0);
            if (!t.after(c)) {
                t.add(Calendar.DAY_OF_YEAR, 1);
            }
            long delta = t.getTimeInMillis() - epochMillis;
            if (delta >= 0 && delta < best) {
                best = delta;
            }
        }
        return best == Long.MAX_VALUE ? 0L : best;
    }
}
