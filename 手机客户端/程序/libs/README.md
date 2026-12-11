# libs：第三方 Android 构建依赖

这个目录**不随 GitHub 仓库保存二进制文件**。原因：

- GitHub 网页上传单文件上限约 25 MB，GitHub Desktop 推送也会把大文件打进每个提交；
- 这些是第三方 SDK 二进制，单独从私有构建环境或官方 SDK 获取更合适；
- 避免仓库历史被几十 MB 的 `.so`/`.jar` 撑大，后续也无法简单删除。

## 构建前需要放回的文件

```text
libs/
  amap-3dmap-10.0.600.jar
  onnxruntime.jar
  zxing-core-3.5.3.jar
  arm64-v8a/
    libAMapSDK_MAP_v10_0_600.so
    libonnxruntime.so
    libonnxruntime4j_jni.so
  armeabi-v7a/
    libAMapSDK_MAP_v10_0_600.so
    libonnxruntime.so
    libonnxruntime4j_jni.so
```

来源：

- 高德 3D 地图 Android SDK：高德开放平台，按项目申请的 Key 下载对应版本；
- ONNX Runtime Android：微软 ONNX Runtime 官方发布包（`onnxruntime-android` / `onnxruntime-mobile`），版本需与代码里的 API 匹配；
- ZXing Core：Maven Central 的 `com.google.zxing:core:3.5.3`。

也可以从你自己的私有构建环境复制这 9 个文件到对应位置；原项目的绝对路径不会出现在本包中。

## 验证

```powershell
Get-ChildItem "手机客户端\程序\libs" -Recurse -File |
  Select-Object FullName, Length
```

构建脚本会检查 `amap-3dmap-*.jar`、`onnxruntime.jar`、`zxing-core-*.jar` 是否存在；缺少时会给出明确错误。

## 如果一定要把二进制放进仓库

请使用 Git LFS，而不是普通 Git：

```powershell
git lfs install
git lfs track "手机客户端/程序/libs/**/*.jar"
git lfs track "手机客户端/程序/libs/**/*.so"
git add .gitattributes
```

否则每次提交都会把几十 MB 的二进制写进 Git 历史，之后很难清理。
