package io.example.campusdesk;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;

/**
 * 即时消息的后台兜底。
 *
 * 应用不在前台时没有常驻服务（作者要求通知栏不能有“消息服务运行中”），
 * 所以用 JobScheduler 每 15 分钟拉一次。代价是后台消息最多延迟 15 分钟；
 * 应用打开时的长轮询仍然是即时的。
 */
public class PushPollJob extends JobService {

    private static final int JOB_ID = 4310;
    /** JobScheduler 的周期下限就是 15 分钟，比这更小会被系统改成 15 分钟。 */
    private static final long INTERVAL_MS = 15 * 60 * 1000L;

    public static void schedule(Context ctx) {
        try {
            if (!PushService.enabled(ctx)) return;
            JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js == null) return;
            JobInfo job = new JobInfo.Builder(JOB_ID, new ComponentName(ctx, PushPollJob.class))
                    .setPeriodic(INTERVAL_MS)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    // 重启后仍然有效；部分国产 ROM 需要用户允许“自启动/后台运行”。
                    .setPersisted(true)
                    .build();
            js.schedule(job);
        } catch (Throwable ignored) {}
    }

    public static void cancel(Context ctx) {
        try {
            JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js != null) js.cancel(JOB_ID);
        } catch (Throwable ignored) {}
    }

    @Override
    public boolean onStartJob(final JobParameters params) {
        // 02:00–05:00 连后台兜底也不拉；服务还活着时由 PushService 的
        // 夜间暂停逻辑负责，进程被清理时这段代码负责。
        if (PushSchedule.isNightAt(System.currentTimeMillis())) {
            jobFinished(params, false);
            return false;
        }
        final Context ctx = getApplicationContext();
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    PushService.runOnce(ctx);
                } catch (Throwable ignored) {
                } finally {
                    jobFinished(params, false);
                }
            }
        }, "hy-push-job").start();
        // 已经切到后台线程，这里返回 true，完成后再调 jobFinished。
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        // 被系统打断时保留任务，下次周期继续。
        return true;
    }
}
