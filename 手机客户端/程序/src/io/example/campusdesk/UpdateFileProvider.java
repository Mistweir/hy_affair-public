package io.example.campusdesk;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;

import java.io.File;
import java.io.FileNotFoundException;

/**
 * 只暴露应用自己的更新 APK，供系统安装器读取。
 * 不暴露外部存储上的任意文件，也不导出给其他应用自由浏览。
 */
public class UpdateFileProvider extends ContentProvider {
    public static final String AUTHORITY = "io.example.campusdesk.update";

    private File apkFile() {
        return UpdateStore.findApk(getContext());
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        java.util.List<String> seg = uri.getPathSegments();
        if (seg.size() == 2 && "logs".equals(seg.get(0))) {
            String name = seg.get(1);
            if (!name.matches("[0-9A-Za-z._-]{1,80}")) {
                throw new FileNotFoundException("bad log name");
            }
            File dir = new File(getContext().getFilesDir(), "logs");
            File f = new File(dir, name);
            if (!f.isFile()) throw new FileNotFoundException("log missing");
            return ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY);
        }
        // 缴费记录导出：只读暴露应用私有 exports/ 下由本应用刚生成的文件。
        if (seg.size() == 2 && "exports".equals(seg.get(0))) {
            String name = seg.get(1);
            if (!name.matches("[0-9A-Za-z._-]{1,80}")) {
                throw new FileNotFoundException("bad export name");
            }
            File dir = new File(getContext().getFilesDir(), "exports");
            File f = new File(dir, name);
            try {
                if (!f.getCanonicalPath().startsWith(
                        dir.getCanonicalPath() + File.separator)) {
                    throw new FileNotFoundException("bad export path");
                }
            } catch (java.io.IOException e) {
                throw new FileNotFoundException("bad export path");
            }
            if (!f.isFile()) throw new FileNotFoundException("export missing");
            return ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY);
        }
        // 只允许系统相机写入应用缓存里的这一张临时照片。
        // 目录、文件名、扩展名都固定，不接受任意路径。
        if (seg.size() == 2 && "face".equals(seg.get(0))) {
            String name = seg.get(1);
            if (!name.matches("face_[0-9]{6,20}\\.jpg")) {
                throw new FileNotFoundException("bad face name");
            }
            File dir = new File(getContext().getCacheDir(), "hy-face");
            File f = new File(dir, name);
            try {
                if (!f.getCanonicalPath().startsWith(
                        dir.getCanonicalPath() + File.separator)) {
                    throw new FileNotFoundException("bad face path");
                }
            } catch (java.io.IOException e) {
                throw new FileNotFoundException("bad face path");
            }
            if (!dir.exists() && !dir.mkdirs()) {
                throw new FileNotFoundException("face dir missing");
            }
            int flags;
            if ("r".equals(mode)) {
                flags = ParcelFileDescriptor.MODE_READ_ONLY;
            } else {
                flags = ParcelFileDescriptor.MODE_WRITE_ONLY
                        | ParcelFileDescriptor.MODE_CREATE
                        | ParcelFileDescriptor.MODE_TRUNCATE;
            }
            return ParcelFileDescriptor.open(f, flags);
        }
        if (!"update.apk".equals(uri.getLastPathSegment())) {
            throw new FileNotFoundException("unsupported update path");
        }
        File f = apkFile();
        if (!f.isFile()) throw new FileNotFoundException("update apk missing");
        return ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public String getType(Uri uri) {
        java.util.List<String> seg = uri.getPathSegments();
        if (seg.size() == 2 && "logs".equals(seg.get(0))) {
            return "text/plain";
        }
        if (seg.size() == 2 && "exports".equals(seg.get(0))) {
            String name = seg.get(1).toLowerCase(java.util.Locale.ROOT);
            if (name.endsWith(".csv")) return "text/csv";
            if (name.endsWith(".json")) return "application/json";
            return "text/plain";
        }
        if (seg.size() == 2 && "face".equals(seg.get(0))) {
            return "image/jpeg";
        }
        return "application/vnd.android.package-archive";
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection,
                        String[] selectionArgs, String sortOrder) {
        return null;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        return 0;
    }
}
