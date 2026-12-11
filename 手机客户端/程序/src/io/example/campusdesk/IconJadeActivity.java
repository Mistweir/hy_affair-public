package io.example.campusdesk;

/**
 * 「青玉」桌面图标入口。
 *
 * 只是 MainActivity 的一个空子类，区别只在清单里的 android:icon。
 * 用真实 Activity 而不是 activity-alias，是因为 alias 不会被
 * aapt / 系统安装器 / 文件管理器识别成 launchable-activity，
 * 解析 APK 图标时会退化成系统默认的机器人图标。
 */
public class IconJadeActivity extends MainActivity {
}
