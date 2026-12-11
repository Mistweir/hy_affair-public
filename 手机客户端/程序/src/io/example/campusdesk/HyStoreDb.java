package io.example.campusdesk;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * WebView 本机数据的持久层（SQLite）。
 *
 * 只保存非敏感的偏好与缓存；密码、令牌、支付凭据仍走 save/load。
 * JS 侧不能执行任意 SQL：只提供 key/value 的 get/put/del/list/clear。
 * 单条 value 上限 480KB，key 必须 hy_ 前缀，避免被当成通用文件存储滥用。
 */
final class HyStoreDb extends SQLiteOpenHelper {
    private static final String DB_NAME = "hy_store.db";
    private static final int DB_VERSION = 1;
    private static final int MAX_KEY = 200;
    private static final int MAX_VALUE = 480 * 1024;
    private static final int MAX_LIST = 500;

    HyStoreDb(Context context) {
        super(context.getApplicationContext(), DB_NAME, null, DB_VERSION);
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE IF NOT EXISTS kv (" +
                "k TEXT PRIMARY KEY NOT NULL," +
                "v TEXT NOT NULL," +
                "updated_at INTEGER NOT NULL)");
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_kv_updated ON kv(updated_at)");
        db.execSQL("CREATE TABLE IF NOT EXISTS meta (" +
                "k TEXT PRIMARY KEY NOT NULL," +
                "v TEXT NOT NULL)");
        db.execSQL("INSERT OR REPLACE INTO meta(k,v) VALUES('schema','1')");
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        // v1 是首个版本；未来迁移只做向前兼容，不在这里 DROP 用户数据。
        db.execSQL("INSERT OR REPLACE INTO meta(k,v) VALUES('schema',?)",
                new Object[]{String.valueOf(newVersion)});
    }

    private static boolean validKey(String k) {
        if (k == null) return false;
        if (k.length() < 4 || k.length() > MAX_KEY) return false;
        if (!k.startsWith("hy_")) return false;
        for (int i = 0; i < k.length(); i++) {
            char c = k.charAt(i);
            boolean ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                    (c >= '0' && c <= '9') || c == '_' || c == '.' || c == ':' || c == '-';
            if (!ok) return false;
        }
        return true;
    }

    private static JSONObject bad(String msg) {
        JSONObject o = new JSONObject();
        try { o.put("ok", false).put("msg", msg); } catch (Exception ignored) {}
        return o;
    }

    synchronized JSONObject put(String key, String value) {
        if (!validKey(key)) return bad("bad_key");
        if (value == null || value.length() > MAX_VALUE) return bad("too_large");
        try {
            SQLiteDatabase db = getWritableDatabase();
            db.execSQL("INSERT OR REPLACE INTO kv(k,v,updated_at) VALUES(?,?,?)",
                    new Object[]{key, value, System.currentTimeMillis()});
            return new JSONObject().put("ok", true);
        } catch (Throwable t) {
            return bad("store_put_failed");
        }
    }

    synchronized JSONObject get(String key) {
        if (!validKey(key)) return bad("bad_key");
        Cursor c = null;
        try {
            SQLiteDatabase db = getReadableDatabase();
            c = db.rawQuery("SELECT v FROM kv WHERE k=? LIMIT 1", new String[]{key});
            if (!c.moveToFirst()) return new JSONObject().put("ok", true).put("value", "");
            return new JSONObject().put("ok", true).put("value", c.getString(0));
        } catch (Throwable t) {
            return bad("store_get_failed");
        } finally {
            if (c != null) try { c.close(); } catch (Throwable ignored) {}
        }
    }

    synchronized JSONObject del(String key) {
        if (!validKey(key)) return bad("bad_key");
        try {
            getWritableDatabase().delete("kv", "k=?", new String[]{key});
            return new JSONObject().put("ok", true);
        } catch (Throwable t) {
            return bad("store_del_failed");
        }
    }

    synchronized JSONObject list() {
        Cursor c = null;
        try {
            SQLiteDatabase db = getReadableDatabase();
            c = db.rawQuery("SELECT k,updated_at FROM kv ORDER BY updated_at DESC LIMIT " + MAX_LIST, null);
            JSONArray arr = new JSONArray();
            while (c.moveToNext()) {
                JSONObject o = new JSONObject();
                o.put("k", c.getString(0));
                o.put("at", c.getLong(1));
                arr.put(o);
            }
            return new JSONObject().put("ok", true).put("keys", arr);
        } catch (Throwable t) {
            return bad("store_list_failed");
        } finally {
            if (c != null) try { c.close(); } catch (Throwable ignored) {}
        }
    }

    synchronized JSONObject clear() {
        try {
            SQLiteDatabase db = getWritableDatabase();
            db.delete("kv", null, null);
            return new JSONObject().put("ok", true);
        } catch (Throwable t) {
            return bad("store_clear_failed");
        }
    }

    synchronized JSONObject info() {
        Cursor c = null;
        try {
            SQLiteDatabase db = getReadableDatabase();
            long count = 0, bytes = 0;
            c = db.rawQuery("SELECT COUNT(*),COALESCE(SUM(LENGTH(k)+LENGTH(v)),0) FROM kv", null);
            if (c.moveToFirst()) { count = c.getLong(0); bytes = c.getLong(1); }
            return new JSONObject().put("ok", true)
                    .put("schema", DB_VERSION)
                    .put("count", count)
                    .put("bytes", bytes);
        } catch (Throwable t) {
            return bad("store_info_failed");
        } finally {
            if (c != null) try { c.close(); } catch (Throwable ignored) {}
        }
    }
}
