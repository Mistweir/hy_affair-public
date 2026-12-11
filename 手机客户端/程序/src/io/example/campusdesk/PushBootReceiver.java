package io.example.campusdesk;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * 开机后如果用户开着即时消息，恢复后台拉取任务。
 *
 * 不再启动前台服务，所以开机也不会出现任何常驻通知。
 */
public class PushBootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)) return;
        try { PushPollJob.schedule(context); } catch (Throwable ignored) {}
    }
}
