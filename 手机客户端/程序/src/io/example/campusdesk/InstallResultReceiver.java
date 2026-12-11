package io.example.campusdesk;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.util.Log;

/** 接收系统 PackageInstaller 的安装结果；界面本身由系统安装器负责。 */
public class InstallResultReceiver extends BroadcastReceiver {
    public static final String ACTION = "io.example.campusdesk.INSTALL_RESULT";

    @Override
    public void onReceive(Context context, Intent intent) {
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, -1);
        String msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
        Log.i("InstallResultReceiver", "status=" + status + " msg=" + msg);
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
            if (confirm != null) {
                confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                try { context.startActivity(confirm); } catch (Exception e) {
                    Log.e("InstallResultReceiver", "start confirm failed", e);
                }
            }
        }
    }
}
