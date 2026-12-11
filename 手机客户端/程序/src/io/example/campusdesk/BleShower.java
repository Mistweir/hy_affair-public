package io.example.campusdesk;

import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * 校园洗浴入户淋浴的原生 BLE 通道。
 *
 * 源码开放包：具体设备 GATT 服务/特征映射已删除，
 * 只保留标准 BLE 连接、发现和状态机框架。
 */
public final class BleShower {
    public static final String SERVICE_UUID = "REDACTED_BATH_SERVICE_UUID";
    public static final String WRITE_UUID = "REDACTED_BATH_WRITE_UUID";
    public static final String NOTIFY_UUID = "REDACTED_BATH_NOTIFY_UUID";
    /* 源码开放包：备用控制器服务映射已删除。 */
    /* 旧版备用服务；不再作为首选。 */
    public static final String SERVICE_LEGACY_UUID = "REDACTED_LEGACY_SERVICE_UUID";
    /* 源码开放包：饮水表 GATT 映射已删除。 */
    public static final String WATER_SERVICE_UUID = "REDACTED_WATER_SERVICE_UUID";
    public static final String WATER_WRITE_UUID = "REDACTED_WATER_WRITE_UUID";
    public static final String WATER_NOTIFY_UUID = "REDACTED_WATER_NOTIFY_UUID";
    /* 源码开放包：备用控制器映射同样只保留占位符，实际连接走动态服务发现。 */
    public static final String SERVICE_ALT_A_UUID = "REDACTED_ALT_A_SERVICE_UUID";
    public static final String ALT_A_WRITE_UUID = "REDACTED_ALT_A_WRITE_UUID";
    public static final String ALT_A_NOTIFY_UUID = "REDACTED_ALT_A_NOTIFY_UUID";
    public static final String SERVICE_ALT_B_UUID = "REDACTED_ALT_B_SERVICE_UUID";
    public static final String ALT_B_WRITE_UUID = "REDACTED_ALT_B_WRITE_UUID";
    public static final String ALT_B_NOTIFY_UUID = "REDACTED_ALT_B_NOTIFY_UUID";
    private static final UUID CCCD = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");

    private static BleShower sInstance;
    private final Context app;
    private final List<JSONObject> scanRows = Collections.synchronizedList(new ArrayList<JSONObject>());
    private final List<JSONObject> events = Collections.synchronizedList(new ArrayList<JSONObject>());
    private volatile String lastError = "";
    private volatile ScanCallback scanCallback;
    private volatile BluetoothLeScanner scanner;
    private volatile BluetoothGatt gatt;
    private volatile BluetoothGattCharacteristic writeChar;
    private volatile BluetoothGattCharacteristic notifyChar;
    private volatile CountDownLatch connectLatch;
    private volatile CountDownLatch discoverLatch;
    private volatile CountDownLatch descriptorLatch;
    private volatile CountDownLatch writeLatch;
    private volatile CountDownLatch readLatch;
    private volatile CountDownLatch pingLatch;
    private volatile int lastWriteStatus = -1;
    private volatile int pingStatus = -1;
    private volatile int lastRssi = 0;
    private volatile boolean connected = false;
    private volatile String readValue = "";
    private volatile String connectedAddress = "";
    private volatile String preferredService = "";
    private volatile String boundService = "";

    private BleShower(Context c) {
        app = c.getApplicationContext();
    }

    public static synchronized BleShower get(Context c) {
        if (sInstance == null) sInstance = new BleShower(c);
        return sInstance;
    }

    private BluetoothAdapter adapter() {
        BluetoothManager bm = (BluetoothManager) app.getSystemService(Context.BLUETOOTH_SERVICE);
        return bm == null ? null : bm.getAdapter();
    }

    private static boolean has(Context c, String p) {
        return Build.VERSION.SDK_INT < 31 || c.checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED;
    }

    public static JSONObject permissionStatus(Context c) throws Exception {
        boolean ok = Build.VERSION.SDK_INT < 31
                || (has(c, android.Manifest.permission.BLUETOOTH_SCAN)
                && has(c, android.Manifest.permission.BLUETOOTH_CONNECT));
        return new JSONObject().put("ok", true).put("granted", ok)
                .put("scan", Build.VERSION.SDK_INT < 31 || has(c, android.Manifest.permission.BLUETOOTH_SCAN))
                .put("connect", Build.VERSION.SDK_INT < 31 || has(c, android.Manifest.permission.BLUETOOTH_CONNECT));
    }

    @SuppressLint("MissingPermission")
    public synchronized JSONObject state() throws Exception {
        JSONObject o = new JSONObject().put("ok", true);
        BluetoothAdapter a = adapter();
        o.put("enabled", a != null && a.isEnabled());
        o.put("connected", connected && gatt != null && connectedAddress.length() > 0);
        o.put("address", connectedAddress);
        o.put("hasWrite", writeChar != null);
        o.put("hasNotify", notifyChar != null);
        o.put("serviceUuid", boundService);
        o.put("events", eventArray());
        if (lastError.length() > 0) o.put("lastError", lastError);
        return o;
    }

    @SuppressLint("MissingPermission")
    public JSONObject scan(int timeoutMs) throws Exception {
        scanRows.clear();
        lastError = "";
        BluetoothAdapter a = adapter();
        if (a == null) return err("这台手机没有蓝牙适配器");
        if (!a.isEnabled()) return err("系统蓝牙未打开；请先打开蓝牙，再开始洗浴");
        if (!has(app, android.Manifest.permission.BLUETOOTH_SCAN)) {
            return new JSONObject().put("ok", false).put("needPermission", true)
                    .put("msg", "缺少附近设备（蓝牙扫描）权限");
        }
        scanner = a.getBluetoothLeScanner();
        if (scanner == null) return err("蓝牙扫描器不可用");
        final CountDownLatch done = new CountDownLatch(1);
        final Object lock = new Object();
        scanCallback = new ScanCallback() {
            @Override public void onScanResult(int callbackType, ScanResult result) {
                try {
                    BluetoothDevice d = result.getDevice();
                    String name = d.getName();
                    if ((name == null || name.length() == 0)
                            && result.getScanRecord() != null) {
                        name = result.getScanRecord().getDeviceName();
                    }
                    JSONObject row = new JSONObject();
                    row.put("name", name == null ? "" : name);
                    row.put("address", d.getAddress());
                    // Android 上 deviceId 就是 BLE MAC；iOS 是系统 UUID，不能当 MAC。
                    row.put("deviceId", d.getAddress());
                    row.put("rssi", result.getRssi());
                    JSONArray uuids = new JSONArray();
                    if (result.getScanRecord() != null && result.getScanRecord().getServiceUuids() != null) {
                        for (android.os.ParcelUuid u : result.getScanRecord().getServiceUuids()) {
                            uuids.put(u.toString());
                        }
                    }
                    row.put("services", uuids);
                    JSONArray advertisUuids = new JSONArray();
                    for (int i = 0; i < uuids.length(); i++) advertisUuids.put(uuids.optString(i));
                    row.put("advertisServiceUUIDs", advertisUuids);
                    // 广播原始数据：部分控制器把设备号放在 manufacturer/service data 里，
                    // 名称可能为空。保存十六进制后可在 JS 侧按 realDeviceNo/macAddress 兜底匹配。
                    row.put("advertisData", result.getScanRecord() == null
                            ? "" : hex(result.getScanRecord().getBytes()));
                    Log.d("BleShower", "scan " + d.getAddress() + " name=" + name
                            + " rssi=" + result.getRssi() + " uuids=" + uuids);
                    // 去重：同一个 MAC 只保留一次（RSSI 取最新的）
                    synchronized (scanRows) {
                        for (int i = 0; i < scanRows.size(); i++) {
                            if (d.getAddress().equals(scanRows.get(i).optString("address"))) {
                                scanRows.set(i, row);
                                return;
                            }
                        }
                        scanRows.add(row);
                    }
                } catch (Throwable ignored) {}
            }
            @Override public void onScanFailed(int errorCode) {
                lastError = "蓝牙扫描失败（错误 " + errorCode + "）";
                synchronized (lock) { lock.notifyAll(); }
                done.countDown();
            }
        };
        ScanSettings settings = new ScanSettings.Builder()
                .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build();
        scanner.startScan(null, settings, scanCallback);
        try {
            done.await(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {}
        try { scanner.stopScan(scanCallback); } catch (Throwable ignored) {}
        scanCallback = null;
        JSONArray rows;
        synchronized (scanRows) { rows = new JSONArray(scanRows); }
        JSONObject o = new JSONObject().put("ok", true).put("devices", rows)
                .put("count", rows.length());
        if (lastError.length() > 0) o.put("msg", lastError);
        return o;
    }

    @SuppressLint("MissingPermission")
    public synchronized JSONObject connect(String address, int timeoutMs) throws Exception {
        return connect(address, timeoutMs, "");
    }

    @SuppressLint("MissingPermission")
    public synchronized JSONObject connect(String address, int timeoutMs, String serviceUuid) throws Exception {
        lastError = "";
        BluetoothAdapter a = adapter();
        if (a == null) return err("这台手机没有蓝牙适配器");
        if (!a.isEnabled()) return err("系统蓝牙未打开");
        if (!has(app, android.Manifest.permission.BLUETOOTH_CONNECT)) {
            return new JSONObject().put("ok", false).put("needPermission", true)
                    .put("msg", "缺少蓝牙连接权限");
        }
        if (address == null || !BluetoothAdapter.checkBluetoothAddress(address)) {
            return err("蓝牙地址无效");
        }
        close();
        connected = false;
        preferredService = serviceUuid == null ? "" : serviceUuid.trim();
        final BluetoothDevice dev = a.getRemoteDevice(address);
        connectLatch = new CountDownLatch(1);
        discoverLatch = new CountDownLatch(1);
        gatt = dev.connectGatt(app, false, callback, BluetoothDevice.TRANSPORT_LE);
        if (gatt == null) return err("无法创建 GATT 连接");
        if (!connectLatch.await(timeoutMs, TimeUnit.MILLISECONDS)) {
            close();
            return err("连接超时：设备可能不在附近、已被其他手机占用，或浴室未通电");
        }
        if (!connected) {
            String msg = lastError.length() > 0 ? lastError
                    : "连接失败：控制器拒绝了连接或已经断开";
            close();
            return err(msg);
        }
        if (!discoverLatch.await(timeoutMs, TimeUnit.MILLISECONDS)) {
            close();
            return err("已连接，但读取 GATT 服务超时");
        }
        if (lastError.startsWith("服务发现失败")) {
            close();
            return err(lastError);
        }
        connectedAddress = address;
        return describe();
    }

    private final BluetoothGattCallback callback = new BluetoothGattCallback() {
        @Override public void onConnectionStateChange(BluetoothGatt g, int status, int newState) {
            Log.d("BleShower", "state status=" + status + " new=" + newState);
            if (newState == BluetoothProfile.STATE_CONNECTED) {
                connected = true;
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    lastError = "连接状态异常（" + status + "）";
                }
                try { g.discoverServices(); } catch (Throwable e) { lastError = "发现服务失败：" + e.getMessage(); }
                if (connectLatch != null) connectLatch.countDown();
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                connected = false;
                connectedAddress = "";
                writeChar = null;
                notifyChar = null;
                if (status != BluetoothGatt.GATT_SUCCESS && lastError.length() == 0) {
                    lastError = "蓝牙连接已断开（状态 " + status + "）";
                }
                if (connectLatch != null) connectLatch.countDown();
                if (discoverLatch != null) discoverLatch.countDown();
                addEvent("state", "", "连接已断开");
            }
        }

        @Override public void onServicesDiscovered(BluetoothGatt g, int status) {
            if (status != BluetoothGatt.GATT_SUCCESS) {
                lastError = "服务发现失败（" + status + "）";
            } else {
                findChars(g);
            }
            if (discoverLatch != null) discoverLatch.countDown();
        }

        @Override public void onCharacteristicChanged(BluetoothGatt g,
                                                      BluetoothGattCharacteristic ch) {
            byte[] v = ch.getValue();
            Log.d("BleShower", "notify " + ch.getUuid() + " " + hex(v));
            addEvent(ch.getUuid().toString(), hex(v), text(v));
        }

        @Override public void onCharacteristicWrite(BluetoothGatt g,
                                                    BluetoothGattCharacteristic ch, int status) {
            lastWriteStatus = status;
            if (status != BluetoothGatt.GATT_SUCCESS) lastError = "写入失败（" + status + "）";
            if (writeLatch != null) writeLatch.countDown();
        }

        @Override public void onCharacteristicRead(BluetoothGatt g,
                                                   BluetoothGattCharacteristic ch, int status) {
            if (status == BluetoothGatt.GATT_SUCCESS) {
                readValue = hex(ch.getValue());
            } else {
                lastError = "读取失败（" + status + "）";
            }
            if (readLatch != null) readLatch.countDown();
            if (pingLatch != null) {
                pingStatus = status;
                pingLatch.countDown();
            }
        }

        @Override public void onReadRemoteRssi(BluetoothGatt g, int rssi, int status) {
            lastRssi = rssi;
            if (pingLatch != null) {
                pingStatus = status;
                pingLatch.countDown();
            }
        }

        @Override public void onDescriptorWrite(BluetoothGatt g, BluetoothGattDescriptor d, int status) {
            if (status != BluetoothGatt.GATT_SUCCESS) lastError = "订阅通知失败（" + status + "）";
            if (descriptorLatch != null) descriptorLatch.countDown();
        }
    };

    private void findChars(BluetoothGatt g) {
        writeChar = null;
        notifyChar = null;
        boundService = "";
        try {
            // 1) 调用方指定的服务。洗澡控制器必须用官方固定特征，
            //    不能在服务内部再取“第一个可写特征”。
            if (preferredService != null && preferredService.length() > 0) {
                if (preferredService.equalsIgnoreCase(SERVICE_ALT_A_UUID)) {
                    bindKnownService(g, SERVICE_ALT_A_UUID, ALT_A_WRITE_UUID, ALT_A_NOTIFY_UUID);
                } else if (preferredService.equalsIgnoreCase(SERVICE_ALT_B_UUID)) {
                    bindKnownService(g, SERVICE_ALT_B_UUID, ALT_B_WRITE_UUID, ALT_B_NOTIFY_UUID);
                } else if (preferredService.equalsIgnoreCase(SERVICE_UUID)) {
                    bindKnownService(g, SERVICE_UUID, WRITE_UUID, NOTIFY_UUID);
                } else {
                    bindKnownService(g, preferredService, "", "");
                }
            }
            // 2) 备用控制器映射已删除（源码开放包）。
            if (writeChar == null || notifyChar == null) {
                bindKnownService(g, SERVICE_ALT_A_UUID, ALT_A_WRITE_UUID, ALT_A_NOTIFY_UUID);
            }
            // 3) 另一组备用控制器映射已删除（源码开放包）。
            if (writeChar == null || notifyChar == null) {
                bindKnownService(g, SERVICE_ALT_B_UUID, ALT_B_WRITE_UUID, ALT_B_NOTIFY_UUID);
            }
            // 4) 饮水表默认服务（映射已删除）。
            if (writeChar == null || notifyChar == null) {
                bindKnownService(g, WATER_SERVICE_UUID, WATER_WRITE_UUID, WATER_NOTIFY_UUID);
            }
            // 5) 旧版备用服务（特征值动态发现）。
            if (writeChar == null || notifyChar == null) {
                bindKnownService(g, SERVICE_LEGACY_UUID, "", "");
            }
            // 6) 旧款洗浴服务。
            if (writeChar == null || notifyChar == null) {
                bindKnownService(g, SERVICE_UUID, WRITE_UUID, NOTIFY_UUID);
            }
            // 7) 兜底：第一个可写 + 第一个可通知特征。
            if (writeChar == null || notifyChar == null) {
                for (BluetoothGattService s : g.getServices()) {
                    for (BluetoothGattCharacteristic c : s.getCharacteristics()) {
                        int p = c.getProperties();
                        if (writeChar == null && (p & (BluetoothGattCharacteristic.PROPERTY_WRITE
                                | BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE)) != 0) {
                            writeChar = c;
                            if (boundService.length() == 0) boundService = s.getUuid().toString();
                        }
                        if (notifyChar == null && (p & BluetoothGattCharacteristic.PROPERTY_NOTIFY) != 0) {
                            notifyChar = c;
                            if (boundService.length() == 0) boundService = s.getUuid().toString();
                        }
                    }
                }
            }
        } catch (Throwable e) {
            lastError = "解析特征值失败：" + e.getMessage();
        }
    }

    private void bindKnownService(BluetoothGatt g, String serviceUuid,
                                  String writeUuid, String notifyUuid) {
        try {
            BluetoothGattService svc = g.getService(UUID.fromString(serviceUuid));
            if (svc == null) return;
            BluetoothGattCharacteristic w = writeUuid.length() > 0
                    ? svc.getCharacteristic(UUID.fromString(writeUuid)) : null;
            BluetoothGattCharacteristic n = notifyUuid.length() > 0
                    ? svc.getCharacteristic(UUID.fromString(notifyUuid)) : null;
            if (w == null || n == null) {
                for (BluetoothGattCharacteristic c : svc.getCharacteristics()) {
                    int p = c.getProperties();
                    if (w == null && (p & (BluetoothGattCharacteristic.PROPERTY_WRITE
                            | BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE)) != 0) w = c;
                    if (n == null && (p & BluetoothGattCharacteristic.PROPERTY_NOTIFY) != 0) n = c;
                }
            }
            if (writeChar == null && w != null) writeChar = w;
            if (notifyChar == null && n != null) notifyChar = n;
            if (w != null || n != null) boundService = serviceUuid;
        } catch (Throwable ignored) {}
    }

    private JSONObject describe() throws Exception {
        JSONArray services = new JSONArray();
        if (gatt != null) {
            for (BluetoothGattService s : gatt.getServices()) {
                JSONArray chars = new JSONArray();
                for (BluetoothGattCharacteristic c : s.getCharacteristics()) {
                    chars.put(new JSONObject()
                            .put("uuid", c.getUuid().toString())
                            .put("handle", c.getInstanceId())
                            .put("properties", c.getProperties()));
                }
                services.put(new JSONObject()
                        .put("uuid", s.getUuid().toString())
                        .put("chars", chars));
            }
        }
        return new JSONObject().put("ok", true)
                .put("address", connectedAddress)
                .put("serviceUuid", boundService)
                .put("services", services)
                .put("writeUuid", writeChar == null ? "" : writeChar.getUuid().toString())
                .put("notifyUuid", notifyChar == null ? "" : notifyChar.getUuid().toString())
                .put("events", eventArray());
    }

    @SuppressLint("MissingPermission")
    public JSONObject subscribe(int timeoutMs) throws Exception {
        if (gatt == null || notifyChar == null) return err("尚未连接蓝牙设备");
        if (!connected) return err("蓝牙连接已经断开");
        int props = notifyChar.getProperties();
        boolean indicate = (props & BluetoothGattCharacteristic.PROPERTY_NOTIFY) == 0
                && (props & BluetoothGattCharacteristic.PROPERTY_INDICATE) != 0;
        descriptorLatch = new CountDownLatch(1);
        boolean ok = gatt.setCharacteristicNotification(notifyChar, true);
        if (!ok) return err("设备拒绝开启通知");
        BluetoothGattDescriptor d = notifyChar.getDescriptor(CCCD);
        if (d == null) return err("控制器没有通知描述符，无法订阅状态");
        byte[] value = indicate ? BluetoothGattDescriptor.ENABLE_INDICATION_VALUE
                : BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE;
        d.setValue(value);
        boolean queued;
        if (Build.VERSION.SDK_INT >= 33) {
            queued = gatt.writeDescriptor(d, value) == BluetoothGatt.GATT_SUCCESS;
        } else {
            queued = gatt.writeDescriptor(d);
        }
        if (!queued) return err("系统未能订阅通知");
        if (!descriptorLatch.await(timeoutMs, TimeUnit.MILLISECONDS)) {
            return err("订阅通知超时；控制器可能已被其他手机连接");
        }
        return new JSONObject().put("ok", true).put("notifyUuid", notifyChar.getUuid().toString())
                .put("events", eventArray());
    }

    @SuppressLint("MissingPermission")
    public synchronized JSONObject write(String hex, boolean noResponse, int timeoutMs) throws Exception {
        /* 源码开放包：BLE 写入通道已删除。 */
        return err("源码开放包已删除 BLE 写入通道");
    }

    @SuppressLint("MissingPermission")
    public synchronized JSONObject read(String serviceUuid, String charUuid, int timeoutMs) throws Exception {
        if (gatt == null) return err("尚未连接蓝牙设备");
        BluetoothGattCharacteristic c = null;
        try {
            BluetoothGattService s = gatt.getService(UUID.fromString(serviceUuid));
            if (s != null) c = s.getCharacteristic(UUID.fromString(charUuid));
        } catch (Throwable ignored) {}
        if (c == null) return err("找不到要读取的特征值");
        if ((c.getProperties() & BluetoothGattCharacteristic.PROPERTY_READ) == 0) {
            return err("这个特征值不支持读取");
        }
        readLatch = new CountDownLatch(1);
        readValue = "";
        if (!gatt.readCharacteristic(c)) return err("系统未能发起读取");
        if (!readLatch.await(timeoutMs, TimeUnit.MILLISECONDS)) {
            return err("读取超时：控制器没有回传数据");
        }
        if (readValue.length() == 0) return err("读取失败：没有收到数据");
        return new JSONObject().put("ok", true).put("hex", readValue)
                .put("text", text(parseHex(readValue)));
    }

    public JSONObject events() throws Exception {
        return new JSONObject().put("ok", true).put("events", eventArray());
    }

    /** 页面停留期间的低频链路心跳：只读特征或读 RSSI，不发任何开阀/关阀指令。
     * 控制器长时间没有 GATT 事务时，Android 可能保留 connected 假象；一次
     * 真实读取能同时保持链路并把死连接暴露出来。 */
    @SuppressLint("MissingPermission")
    public synchronized JSONObject ping(int timeoutMs) throws Exception {
        if (gatt == null) return err("尚未连接蓝牙设备");
        if (!connected) return err("蓝牙连接已经断开");
        BluetoothGattCharacteristic c = findReadableCharacteristic();
        pingStatus = -1;
        pingLatch = new CountDownLatch(1);
        boolean queued;
        String kind;
        if (c != null) {
            kind = "read";
            queued = gatt.readCharacteristic(c);
        } else {
            kind = "rssi";
            queued = gatt.readRemoteRssi();
        }
        if (!queued) {
            lastError = "蓝牙心跳未能发出";
            try { close(); } catch (Throwable ignored) {}
            return err(lastError);
        }
        if (!pingLatch.await(Math.max(500, timeoutMs), TimeUnit.MILLISECONDS)) {
            lastError = "蓝牙心跳超时：连接已经失效";
            try { close(); } catch (Throwable ignored) {}
            return err(lastError);
        }
        if (pingStatus != BluetoothGatt.GATT_SUCCESS) {
            lastError = "蓝牙心跳失败（状态 " + pingStatus + "）";
            try { close(); } catch (Throwable ignored) {}
            return err(lastError);
        }
        return new JSONObject().put("ok", true).put("kind", kind).put("rssi", lastRssi);
    }

    private BluetoothGattCharacteristic findReadableCharacteristic() {
        if (gatt == null) return null;
        BluetoothGattCharacteristic fallback = null;
        try {
            for (BluetoothGattService s : gatt.getServices()) {
                for (BluetoothGattCharacteristic c : s.getCharacteristics()) {
                    if ((c.getProperties() & BluetoothGattCharacteristic.PROPERTY_READ) == 0) continue;
                    if (c == notifyChar) return c;
                    if (fallback == null) fallback = c;
                }
            }
        } catch (Throwable ignored) {}
        return fallback;
    }

    @SuppressLint("MissingPermission")
    public synchronized JSONObject close() throws Exception {
        if (pingLatch != null) pingLatch.countDown();
        connected = false;
        try { if (gatt != null) gatt.disconnect(); } catch (Throwable ignored) {}
        try { if (gatt != null) gatt.close(); } catch (Throwable ignored) {}
        gatt = null;
        writeChar = null;
        notifyChar = null;
        connectedAddress = "";
        boundService = "";
        lastWriteStatus = -1;
        return new JSONObject().put("ok", true);
    }

    private void addEvent(String uuid, String hex, String text) {
        synchronized (events) {
            try {
                events.add(new JSONObject().put("uuid", uuid).put("hex", hex)
                        .put("text", text).put("at", System.currentTimeMillis()));
                while (events.size() > 80) events.remove(0);
            } catch (Throwable ignored) {}
        }
    }

    private JSONArray eventArray() {
        synchronized (events) { return new JSONArray(events); }
    }

    private JSONObject err(String msg) throws Exception {
        return new JSONObject().put("ok", false).put("msg", msg);
    }

    private static byte[] parseHex(String s) {
        if (s == null) return null;
        s = s.replaceAll("[^0-9a-fA-F]", "");
        if ((s.length() & 1) != 0) return null;
        byte[] out = new byte[s.length() / 2];
        for (int i = 0; i < out.length; i++) {
            out[i] = (byte) Integer.parseInt(s.substring(i * 2, i * 2 + 2), 16);
        }
        return out;
    }

    private static String hex(byte[] b) {
        if (b == null) return "";
        StringBuilder s = new StringBuilder(b.length * 2);
        for (byte x : b) s.append(String.format("%02x", x & 0xff));
        return s.toString();
    }

    private static String text(byte[] b) {
        if (b == null) return "";
        try {
            String s = new String(b, StandardCharsets.UTF_8);
            StringBuilder out = new StringBuilder();
            for (int i = 0; i < s.length(); i++) {
                char c = s.charAt(i);
                out.append(c >= 0x20 && c < 0x7f ? c : '.');
            }
            return out.toString();
        } catch (Throwable e) {
            return "";
        }
    }
}
