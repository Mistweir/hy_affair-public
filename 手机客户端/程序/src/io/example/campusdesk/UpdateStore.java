package io.example.campusdesk;

import android.content.Context;

import java.io.File;

/**
 * 更新包存放位置。
 *
 * 以前只使用外部私有目录（getExternalFilesDir/updates）。部分机型/分身环境下
 * 这个目录不可写或会被系统清理，下载时直接 open failed: ENOENT。这里统一做
 * 外部 → 内部的回退，下载与安装器读取共用同一套路径。
 */
public final class UpdateStore {
    private UpdateStore() {}

    /** 下载用目录：只写应用私有目录，避免共享存储被替换更新包。 */
    public static File dirForWrite(Context ctx) {
        File in = new File(ctx.getFilesDir(), "updates");
        if (!in.isDirectory()) in.mkdirs();
        return in;
    }

    /** 安装时读取：只读应用私有目录。 */
    public static File findApk(Context ctx) {
        File in = new File(new File(ctx.getFilesDir(), "updates"), "app-update.apk");
        if (in.isFile()) return in;
        return new File(dirForWrite(ctx), "app-update.apk");
    }
}
