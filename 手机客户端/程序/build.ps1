# 校园事务台 · Android 壳工程（无 Gradle，直接用 Android build-tools）
# 用法：
#   powershell -ExecutionPolicy Bypass -File build.ps1
#   powershell -ExecutionPolicy Bypass -File build.ps1 -ServerBase https://app.invalid -OutName 校园事务台.apk
# 需要：build-tools 34、platform-34 的 android.jar、JDK，以及 Node.js（JS 压缩，依赖在 tools/）。
# 默认开启防逆向加固（JS 压缩 + R8 + 签名校验）；临时排查可用 -NoHardening 关掉，
# 但必须同时加 -DevBuild，且产物名带 -dev，避免误把调试包当正式包发出去。
# 饮水两种模式二选一：
#   direct：-DrinkSignUrl + -DrinkSignKeyFile（手机直连 第三方饮水服务，仅把签名片段发给
#           无状态签名服务；第三方饮水服务看到的是用户手机出口 IP）
#   relay ：-DrinkRelayUrl（App 只走自建中转，签名在中转侧完成；出口为服务器 IP）
# 两种模式都必须是 HTTPS，不能同时配置。
# 本地无签名调试用 -DevBuild -AllowNoDrinkSign。
param(
  [string]$Tools = "",
  [string]$AndroidJar = "",
  [string]$JdkBin = "",
  [string]$ServerBase = "",
  [string]$CaPath = "",
  [switch]$TrustTestCa,
  [string]$OutName = "校园事务台.apk",
  [string]$SigningProps = "",
  [string]$AmapKey = "",
  [string]$BathRelayKeyFile = "",
  [string]$DrinkSignUrl = "",
  [string]$DrinkSignKeyFile = "",
  [string]$DrinkRelayUrl = "",
  [string]$SuperAdminSidFile = "",
  [switch]$NoHardening,
  [switch]$DevBuild,
  [switch]$AllowNoDrinkSign
)
$ErrorActionPreference = "Stop"
if ($NoHardening -and -not $DevBuild) {
  throw "禁止用 -NoHardening 构建发布包；只做排查请同时加 -DevBuild，并把产物名写成带 -dev 的文件。"
}
if ($DevBuild -and $OutName -notmatch '(?i)-dev') {
  throw "-DevBuild 产物文件名必须带 -dev（当前：$OutName）"
}
if ($TrustTestCa -and -not $DevBuild) {
  throw "-TrustTestCa 只允许和 -DevBuild 一起使用；正式包禁止信任测试 CA"
}
if ($TrustTestCa) {
  Write-Host "[security] 本次构建信任测试 CA；仅限 DevBuild，禁止发布。"
}
# 发行包必须内置服务端地址；漏传会让 App 显示“当前发行版未内置服务端”，
# 而且无法读取 config/hello，使用记录和饮水都会断掉。仅本地调试可显式用
# -DevBuild 构建无服务端包（产物名必须带 -dev）。
if (-not $ServerBase -and -not $DevBuild) {
  throw "构建包必须指定 -ServerBase https://app.invalid；本地无服务端调试请用 -DevBuild。"
}
# 默认路径可用环境变量覆盖，避免把本机绝对路径写进源码。
if (-not (Test-Path $Tools) -and $env:ANDROID_HOME) { $Tools = Join-Path $env:ANDROID_HOME "build-tools\34.0.0" }
if (-not (Test-Path $AndroidJar) -and $env:ANDROID_HOME) { $AndroidJar = Join-Path $env:ANDROID_HOME "platforms\android-34\android.jar" }
if (-not (Test-Path $JdkBin) -and $env:JAVA_HOME) { $JdkBin = Join-Path $env:JAVA_HOME "bin" }
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$build = Join-Path $here "build"
if (Test-Path $build) { Remove-Item -Recurse -Force $build }
New-Item -ItemType Directory -Force (Join-Path $build "gen"), (Join-Path $build "classes"), (Join-Path $build "dex") | Out-Null
# 用 uv 的基础 Python（纯 ASCII 路径）做 zip 追加，避免中文路径在参数里被转坏
$py = Join-Path $env:APPDATA "uv\python\cpython-3.12-windows-x86_64-none\python.exe"
if (-not (Test-Path $py)) { $py = Join-Path $env:LOCALAPPDATA "Programs\Python\Python314\python.exe" }
if (-not (Test-Path $py)) { $py = (Get-Command python).Source }
$onnxJar = Join-Path $here "libs\onnxruntime.jar"
$zxingJar = Join-Path $here "libs\zxing-core-3.5.3.jar"
$amapJar = Join-Path $here "libs\amap-3dmap-10.0.600.jar"
$requiredLibs = @(
  $onnxJar, $zxingJar, $amapJar,
  (Join-Path $here "libs\arm64-v8a\libAMapSDK_MAP_v10_0_600.so"),
  (Join-Path $here "libs\arm64-v8a\libonnxruntime.so"),
  (Join-Path $here "libs\arm64-v8a\libonnxruntime4j_jni.so"),
  (Join-Path $here "libs\armeabi-v7a\libAMapSDK_MAP_v10_0_600.so"),
  (Join-Path $here "libs\armeabi-v7a\libonnxruntime.so"),
  (Join-Path $here "libs\armeabi-v7a\libonnxruntime4j_jni.so")
)
$missingLibs = @($requiredLibs | Where-Object { -not (Test-Path $_) })
if ($missingLibs.Count) {
  throw ("缺少第三方 SDK 文件（libs 二进制不随仓库分发）：`n  " +
    ($missingLibs -join "`n  ") + "`n请参考 手机客户端\程序\libs\README.md 放回后重试。")
}

# 合规闸门：禁止把官方小程序反编译代码/资源打进 APK。
$officialMarkers = @('__wxRoute', 'useUseInfo', 'xSliders', 'KLBathRequest',
  'XnBathRequest', 'uni_modules', 'uview-ui')
$assetTextFiles = Get-ChildItem (Join-Path $here "assets") -Recurse -File |
  Where-Object { $_.Extension -in @('.js', '.json', '.html', '.css', '.wxml', '.wxss') }
foreach ($f in $assetTextFiles) {
  $txt = [System.IO.File]::ReadAllText($f.FullName)
  foreach ($marker in $officialMarkers) {
    if ($txt.Contains($marker)) {
      throw "assets 中发现官方小程序代码特征 '$marker'，禁止打包：$($f.FullName)"
    }
  }
}
$forbiddenNames = @('app-service.js', 'icon_bx.png', 'icon_xgmm.png')
Get-ChildItem (Join-Path $here "assets") -Recurse -File | ForEach-Object {
  if ($forbiddenNames -contains $_.Name) {
    throw "assets 中发现官方小程序资源，禁止打包：$($_.FullName)"
  }
}

# 洗浴中继密钥只从私有目录注入，源码/公开仓库不保存明文。
$bathRelayKey = ""
if (Test-Path $BathRelayKeyFile) {
  $bathRelayKey = (Get-Content $BathRelayKeyFile -Raw).Trim()
}
if ($bathRelayKey) {
  if ($bathRelayKey -notmatch '^[0-9A-Za-z]{8,64}$') {
    throw "洗浴中继密钥格式不正确：$BathRelayKeyFile"
  }
} else {
  Write-Host "[bath] 未找到授权密钥文件 $BathRelayKeyFile，将构建只读洗浴版本。"
}

# 饮水签名服务：地址与共享密钥只注入 build 副本。
# 源码快照不包含第三方原生签名库；正式构建必须显式提供远程签名配置。
# 仅 -DevBuild 可用 -AllowNoDrinkSign 构建一个不带签名配置的调试包。
if ($AllowNoDrinkSign -and -not $DevBuild) {
  throw "-AllowNoDrinkSign 只允许和 -DevBuild 一起使用"
}
$drinkSignKey = ""
if ($DrinkSignUrl) {
  $DrinkSignUrl = $DrinkSignUrl.Trim().TrimEnd('/')
  if ($DrinkSignUrl -notmatch '^https://[^\s?#]+$') {
    throw "签名服务地址必须是 https:// 开头且不能带查询串：$DrinkSignUrl"
  }
  # 允许只填域名，自动补默认端点；已填完整端点则保持。
  if ($DrinkSignUrl -notmatch '/(?:api/v1/drink/sign|v1/sign)$') {
    $DrinkSignUrl = $DrinkSignUrl + '/api/v1/drink/sign'
  }
  if (-not (Test-Path $DrinkSignKeyFile)) {
    throw "配置了 -DrinkSignUrl 但找不到密钥文件 $DrinkSignKeyFile"
  }
  $drinkSignKey = (Get-Content $DrinkSignKeyFile -Raw).Trim()
  if ($drinkSignKey -notmatch '^[0-9A-Za-z]{16,128}$') {
    throw "签名服务密钥格式不正确：$DrinkSignKeyFile"
  }
} elseif (-not $AllowNoDrinkSign -and -not $DrinkRelayUrl) {
  throw ("必须显式指定 -DrinkSignUrl + -DrinkSignKeyFile（手机直连 + 无状态签名），" +
    "或 -DrinkRelayUrl（App 走中转）；本地无签名调试请用 -DevBuild -AllowNoDrinkSign")
}
if ($DrinkRelayUrl -and $DrinkSignUrl) {
  throw "饮水模式只能二选一：-DrinkRelayUrl（relay）或 -DrinkSignUrl（direct），不能同时配置"
}

# 饮水自建中转：配置后 App 只调中转，不再直连 第三方饮水服务，也不接触签名。
$drinkRelay = ""
if ($DrinkRelayUrl) {
  $drinkRelay = $DrinkRelayUrl.Trim().TrimEnd('/')
  if ($drinkRelay -notmatch '^https://[^\s?#]+$') {
    throw "中转地址必须是 https:// 开头且不能带查询串：$DrinkRelayUrl"
  }
} elseif (-not $DevBuild) {
  Write-Host ("[drink] direct 模式：手机直连 第三方饮水服务；签名服务不可用时开阀 fail-closed，" +
    "不会回退成无签名请求。")
}

Write-Host "[0/6] stage assets / res"
# 不要在源码上注入作者令牌或服务器地址：先复制到 build，再改副本。
$stageAssets = Join-Path $build "assets"
$stageRes = Join-Path $build "res"
Copy-Item (Join-Path $here "assets") $stageAssets -Recurse
Copy-Item (Join-Path $here "res") $stageRes -Recurse
# 高德 Key 只写进 build 副本，源码保留占位符；Key 是公开标识，不是私钥。
$amapKeyValue = "AMAP_KEY_PLACEHOLDER"
if ($AmapKey) {
  if ($AmapKey -notmatch '^[0-9A-Za-z]{16,64}$') { throw "高德 Key 格式不正确" }
  $amapKeyValue = $AmapKey
}
$amapResDir = Join-Path $stageRes "values"
New-Item -ItemType Directory -Force $amapResDir | Out-Null
Set-Content -Path (Join-Path $amapResDir "amap_key.xml") -Encoding ASCII `
  -Value ('<?xml version="1.0" encoding="utf-8"?>' + "`r`n" +
    '<resources><string name="amap_key">' + $amapKeyValue + '</string></resources>')
# 高德 SDK 的地图样式/图标放在 jar 的 assets/ 下，必须随包打入，否则地图白屏。
Push-Location $here
& $py "extract_amap_assets.py" "libs\amap-3dmap-10.0.600.jar" "build\assets"
$amapAssetsExit = $LASTEXITCODE
Pop-Location
if ($amapAssetsExit -ne 0) { throw "解包高德地图资源失败（exit $amapAssetsExit）" }

# 安装包里的版本号不允许带 -beta：测试版只在上传草稿时用 X.Y.Z-beta.N 作为版本键，
# 包内 APP_VERSION / versionName 必须是纯 X.Y.Z。否则测试版推给全部用户后，
# 用户装上的仍是“测试版”，而且客户端会一直提示有新正式版。
$verSrc = [System.IO.File]::ReadAllText((Join-Path $here "assets\www\app.js"),
  [System.Text.Encoding]::UTF8)
$mVer = [regex]::Match($verSrc, "APP_VERSION\s*=\s*'([^']+)'")
$mVerCodeJs = [regex]::Match($verSrc, "APP_VERSION_CODE\s*=\s*(\d+)")
$mBuild = [regex]::Match($verSrc, "APP_BUILD\s*=\s*'([^']+)'")
$mnSrc = [System.IO.File]::ReadAllText((Join-Path $here "AndroidManifest.xml"),
  [System.Text.Encoding]::UTF8)
$mName = [regex]::Match($mnSrc, 'android:versionName="([^"]+)"')
$mCode = [regex]::Match($mnSrc, 'android:versionCode="([^"]+)"')
$appVer = $(if ($mVer.Success) { $mVer.Groups[1].Value } else { "" })
$verName = $(if ($mName.Success) { $mName.Groups[1].Value } else { "" })
$verCode = $(if ($mCode.Success) { $mCode.Groups[1].Value } else { "" })
if (-not $verCode) { throw "AndroidManifest.xml 缺少 android:versionCode" }
# 前端常量必须和安装包版本一致，避免“包是 512、页面还报 511”的错位。
if (-not $mVerCodeJs.Success) { throw "app.js 缺少 APP_VERSION_CODE" }
if ($mVerCodeJs.Groups[1].Value -ne $verCode) {
  throw ("app.js APP_VERSION_CODE=$($mVerCodeJs.Groups[1].Value) 与 " +
    "AndroidManifest versionCode=$verCode 不一致")
}
if (-not $mBuild.Success) { throw "app.js 缺少 APP_BUILD" }
$appBuild = $mBuild.Groups[1].Value
if (-not $appVer) { throw "app.js 缺少 APP_VERSION" }
$buildOk = ($appBuild -eq $appVer) -or
  [bool]($appBuild -match ('^' + [regex]::Escape($appVer) + '-beta\.[0-9]+$')) -or
  [bool]($appBuild -match ('^' + [regex]::Escape($appVer) + '-beta\.[0-9]+-hp$'))
if (-not $buildOk) {
  throw "APP_BUILD($appBuild) 必须以 APP_VERSION($appVer) 为前缀"
}
# 按需加载的模块必须真实存在；首屏 index.html 不能把它们直接列成 script。
$www = Join-Path $here "assets\www"
foreach ($lazy in @('pay.js', 'sm2.js', 'ac_tables.js')) {
  if (-not (Test-Path (Join-Path $www $lazy))) {
    throw "缺少按需加载模块 assets\www\$lazy"
  }
}
$idxSrc = [System.IO.File]::ReadAllText((Join-Path $www "index.html"),
  [System.Text.Encoding]::UTF8)
foreach ($lazy in @('pay.js', 'sm2.js', 'ac_tables.js')) {
  if ($idxSrc -match ('<script[^>]+src="' + [regex]::Escape($lazy))) {
    throw "index.html 首屏直接加载了 $lazy；它应该由 app.js 按需加载"
  }
}
if ($verSrc -notmatch "pay\.js\?v=") {
  throw "app.js 缺少 pay.js 按需加载入口"
}
if ($mnSrc -notmatch 'android:debuggable="false"') {
  throw 'AndroidManifest.xml 必须显式声明 android:debuggable="false"'
}
if ($appVer -match '-beta' -or $verName -match '-beta') {
  throw ("包内版本号不能带 -beta（APP_VERSION=$appVer，versionName=$verName）。" +
    "请改成纯版本号，测试渠道只在控制台上传时用 X.Y.Z-beta.N。")
}
if ($appVer -and $verName -and $appVer -ne $verName) {
  throw "APP_VERSION($appVer) 与 versionName($verName) 不一致"
}

# 发行配置和洗浴中继密钥只写入 build 副本，不改源码。
$patchCfg = Join-Path $build "patch-config.json"
@{ serverBase = $ServerBase; bathRelayKey = $bathRelayKey;
   drinkSignUrl = $DrinkSignUrl; drinkSignKey = $drinkSignKey;
   drinkRelayUrl = $drinkRelay } | ConvertTo-Json |
  Set-Content -Path $patchCfg -Encoding UTF8
$patchPy = Join-Path $build "patch_assets.py"
$patchCode = @'
import io, json, re, sys
p = sys.argv[1]
cfg_path = sys.argv[2]
cfg = json.load(io.open(cfg_path, encoding='utf-8-sig'))
base = (cfg.get('serverBase') or '').strip()
key = (cfg.get('bathRelayKey') or '').strip()
sign_url = (cfg.get('drinkSignUrl') or '').strip()
sign_key = (cfg.get('drinkSignKey') or '').strip()
relay_url = (cfg.get('drinkRelayUrl') or '').strip()
s = io.open(p, encoding='utf-8').read()

# 这些常量和其他常量写在同一条 const 声明里（中间是逗号），
# 不能再用 "const NAME = '';" 做字符串替换，否则会静默失败。
def set_const(src, name, value):
    pat = re.compile(r"(?<![0-9A-Za-z_])" + re.escape(name) +
                     r"\s*=\s*(?:'[^']*'|\"[^\"]*\")")
    new, n = pat.subn(name + " = " + json.dumps(value), src, count=1)
    if n != 1:
        raise SystemExit("注入失败：找不到常量 " + name)
    if (name + " = " + json.dumps(value)) not in new:
        raise SystemExit("注入校验失败：" + name)
    return new

if base:
    s = set_const(s, "APP_SERVER_BASE", base)
if key:
    s = set_const(s, "XLB_AES_BLE_KEY", key)
if sign_url:
    s = set_const(s, "DRINK_SIGN_URL_OVERRIDE", sign_url)
if sign_key:
    s = set_const(s, "DRINK_SIGN_KEY", sign_key)
if relay_url:
    s = set_const(s, "DRINK_MODE", "relay")
    s = set_const(s, "DRINK_RELAY_URL", relay_url)
# 不再注入作者账号/令牌；管理会话一律走 /api/admin/session + 三重校验。
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
'@
Set-Content -Path $patchPy -Value $patchCode -Encoding UTF8
# 中文绝对路径传给 uv 的 Python 会被按 ANSI 解码；用相对路径调用。
Push-Location $here
& $py "build\patch_assets.py" "build\assets\www\app.js" "build\patch-config.json"
$patchExit = $LASTEXITCODE
Pop-Location
if ($patchExit -ne 0) { throw "注入发行配置失败" }

if ($TrustTestCa) {
  if (-not $CaPath) {
    throw "使用 -TrustTestCa 时必须用 -CaPath 指定联调 CA 文件"
  }
  if (-not (Test-Path $CaPath)) { throw "找不到联调 CA：$CaPath" }
  New-Item -ItemType Directory -Force (Join-Path $stageRes "raw") | Out-Null
  Copy-Item $CaPath (Join-Path $stageRes "raw\hy_test_ca.pem")
  $nsc = @'
<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="false" />
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="true">mobilelib.wx.learning.invalid</domain>
        <domain includeSubdomains="true">zhstsg.jx.library.invalid</domain>
        <domain includeSubdomains="true">192.0.2.30</domain>
        <domain includeSubdomains="true">192.0.2.10</domain>
    </domain-config>
    <domain-config cleartextTrafficPermitted="false">
        <domain includeSubdomains="false">192.0.2.20</domain>
        <trust-anchors>
            <certificates src="@raw/hy_test_ca" />
            <certificates src="system" />
        </trust-anchors>
    </domain-config>
</network-security-config>
'@
  Set-Content -Path (Join-Path $stageRes "xml\network_security_config.xml") -Value $nsc -Encoding ASCII
}

# ---------- 防逆向加固 ----------
# 默认开启：JS 压缩混淆、R8 混淆裁剪、发布证书校验。
# 只在 build 目录里的副本上做，源码 assets/www 保持可读，测试和排查不受影响。
Write-Host "[0.5/6] harden assets"
$enforceGuard = -not $NoHardening
if ($NoHardening) {
  Write-Warning "本次构建跳过加固（-NoHardening）：不要拿它发版。"
} else {
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) { throw "找不到 node，无法压缩 JS；请安装 Node.js 或加 -NoHardening" }
  Push-Location $here
  & $node.Source "tools\minify_www.mjs" "build\assets\www"
  $minExit = $LASTEXITCODE
  Pop-Location
  if ($minExit -ne 0) { throw "JS 压缩失败（exit $minExit）" }
}

# 提前解析签名配置：生成“签名校验常量”和最后的签名都要用。
if (-not $SigningProps) {
  # 签名配置不进入仓库；默认只找同目录的 release-signing.properties（已被 .gitignore 排除）。
  $SigningProps = Join-Path $here "release-signing.properties"
}
$ks = ""; $keyAlias = ""; $storePass = ""; $keyPass = ""
if (Test-Path $SigningProps) {
  $sp = @{}
  Get-Content $SigningProps | ForEach-Object {
    if ($_ -match '^\s*([^#=]+)\s*=\s*(.*)\s*$') { $sp[$matches[1].Trim()] = $matches[2].Trim() }
  }
  # storeFile 相对 properties 所在目录解析，密钥目录整体搬走后仍可用。
  $ks = $sp["storeFile"]
  if (-not [System.IO.Path]::IsPathRooted($ks)) {
    $ks = Join-Path (Split-Path -Parent $SigningProps) $ks
  }
  $keyAlias = $sp["keyAlias"]
  $storePass = $sp["storePassword"]
  $keyPass = if ($sp["keyPassword"]) { $sp["keyPassword"] } else { $storePass }
  if (-not (Test-Path $ks)) { throw "找不到发布签名密钥：$ks" }
} else {
  if (-not $DevBuild) {
    throw ("找不到发布签名配置 $SigningProps。" +
      "正式构建禁止回退 debug 签名；本地调试请用 -DevBuild 并让产物名带 -dev。")
  }
  Write-Warning "未找到 release-signing.properties，DevBuild 退回 debug 签名。"
  $ks = Join-Path $here "debug.keystore"
  if (-not (Test-Path $ks)) {
    & (Join-Path $JdkBin "keytool.exe") -genkeypair -keystore $ks -alias androiddebugkey `
      -storepass android -keypass android -keyalg RSA -keysize 2048 -validity 10000 `
      -dname "CN=Android Debug,O=Android,C=US"
  }
  $keyAlias = "androiddebugkey"
  $storePass = "android"
  $keyPass = "android"
}

# BuildHardening 由构建生成：证书指纹随签名密钥走，换钥重新构建即可。
$certSha = ""
if ($enforceGuard) {
  $tmpDer = Join-Path $build "signing-cert.der"
  $ErrorActionPreference = "Continue"
  & (Join-Path $JdkBin "keytool.exe") -exportcert -keystore $ks -storepass $storePass `
    -alias $keyAlias -file $tmpDer | Out-Null
  $keytoolExit = $LASTEXITCODE
  $ErrorActionPreference = "Stop"
  if ($keytoolExit -ne 0 -or -not (Test-Path $tmpDer)) { throw "导出签名证书失败（exit $keytoolExit）" }
  $certSha = (Get-FileHash $tmpDer -Algorithm SHA256).Hash
  if (-not $DevBuild) {
    # 固定发布证书，防止在缺少 release-signing.properties 的机器上静默用 debug 证书发版。
    $pinnedReleaseCert = "REPLACE_WITH_RELEASE_CERT_SHA256_64_HEX"
    if ($certSha.ToUpperInvariant() -ne $pinnedReleaseCert) {
      throw ("发布签名证书不是固定的发布证书（当前 $certSha）。" +
        "如确需更换发布密钥，请同步更新 build.ps1 的 pinnedReleaseCert 并重新发布。")
    }
  }
}
$guardDir = Join-Path $build "gen\io\example\campusdesk"
New-Item -ItemType Directory -Force $guardDir | Out-Null
$enforceLiteral = if ($enforceGuard) { "true" } else { "false" }
$debugIntentsLiteral = if ($DevBuild) { "true" } else { "false" }
$updatePubPath = Join-Path $here "update_manifest_public.b64"
$updatePub = if (Test-Path $updatePubPath) {
  ((Get-Content -Raw -Encoding ASCII $updatePubPath) -replace "\s+", "")
} else { "" }
$guardSrc = @"
package io.example.campusdesk;
final class BuildHardening {
    static final String CERT_SHA256 = "$certSha";
    static final String UPDATE_PUBLIC_KEY = "$updatePub";
    static final boolean ENFORCE = $enforceLiteral;
    static final boolean ALLOW_DEBUG_INTENTS = $debugIntentsLiteral;
}
"@
Set-Content -Path (Join-Path $guardDir "BuildHardening.java") -Value $guardSrc -Encoding ASCII
Write-Host ("[0.5/6] guard cert " + $(if ($certSha) { $certSha } else { "disabled" }))

Write-Host "[1/6] aapt2 compile/link"
# aapt2 对含中文的绝对路径不友好，切到工程目录用相对路径
Push-Location $here
& (Join-Path $Tools "aapt2.exe") compile --dir "build\res" -o "build\res.zip"
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "aapt2 compile 失败" }
& (Join-Path $Tools "aapt2.exe") link -o "build\app.unaligned.apk" `
  -I $AndroidJar --manifest "AndroidManifest.xml" `
  --java "build\gen" -R "build\res.zip" --auto-add-overlay -A "build\assets"
Pop-Location
if ($LASTEXITCODE -ne 0) { throw "aapt2 link 失败" }

Write-Host "[2/6] javac"
$src = @(Get-ChildItem (Join-Path $here "src\io\example\campusdesk") -Filter *.java |
  ForEach-Object { $_.FullName })
# gen 目录里既有 aapt2 生成的 R.java，也有构建生成的 BuildHardening.java。
$src += @(Get-ChildItem (Join-Path $build "gen") -Recurse -Filter *.java |
  ForEach-Object { $_.FullName })
# JDK 26 会向 stderr 打 “源值 8 已过时” 警告；PowerShell 5.1 在
# $ErrorActionPreference=Stop 时会把原生 stderr 当成终止错误。
# 这里临时放宽，再自行检查 javac 的退出码。
$ErrorActionPreference = "Continue"
& (Join-Path $JdkBin "javac.exe") --release 8 -encoding UTF-8 -cp "$AndroidJar;$onnxJar;$zxingJar;$amapJar" -d (Join-Path $build "classes") $src
$javacExit = $LASTEXITCODE
$ErrorActionPreference = "Stop"
if ($javacExit -ne 0) { throw "javac 编译失败（exit $javacExit）" }

# JDK 26 会写 MethodParameters；build-tools 34 的 d8 对合成构造器里的空参数名
# 会直接 NPE。这个属性只用于反射参数名，本项目不用，删掉后再 d8。
Write-Host "[2.5/6] strip MethodParameters"
Push-Location $here
& $py "strip_methodparams.py" "build\classes"
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "strip MethodParameters 失败" }
Pop-Location

Write-Host "[3/6] dex"
$classes = Get-ChildItem (Join-Path $build "classes") -Recurse -Filter *.class |
  ForEach-Object { $_.FullName }
$dexOut = Join-Path $build "dex"
$ErrorActionPreference = "Continue"
if ($enforceGuard) {
  # R8：裁剪未用代码 + 重命名自有类/方法（系统组件、JS 桥、JNI 库按 proguard-rules.pro 保留）。
  & (Join-Path $JdkBin "java.exe") -cp (Join-Path $Tools "lib\d8.jar") `
    com.android.tools.r8.R8 --release --min-api 23 --lib $AndroidJar --output $dexOut `
    --pg-conf (Join-Path $here "proguard-rules.pro") `
    --pg-map-output (Join-Path $build "mapping.txt") $classes $onnxJar $zxingJar $amapJar
} else {
  # 类文件数量多时 Windows 命令行会超过 8191 字符；d8 支持 @argfile，
  # 每个参数一行，路径统一加引号，兼容工程路径里的空格/中文。
  $d8Args = @("--lib", $AndroidJar, "--min-api", "23", "--output", $dexOut) +
      $classes + @($onnxJar, $zxingJar, $amapJar)
  $d8ArgFile = Join-Path $build "d8.args"
  # d8 的 @argfile 按“一行一个参数”读取，不再做 shell 引号解析；
  # 因此这里不能加引号，带空格的整行会被当成一个参数。必须写成
  # 不带 BOM 的 UTF-8，否则 d8 会把 BOM 当成第一个参数的一部分。
  [System.IO.File]::WriteAllLines($d8ArgFile, [string[]]$d8Args,
    (New-Object System.Text.UTF8Encoding($false)))
  & (Join-Path $Tools "d8.bat") "@$d8ArgFile"
}
$dexExit = $LASTEXITCODE
$ErrorActionPreference = "Stop"
if ($dexExit -ne 0) { throw "dex 生成失败（exit $dexExit）" }
if ($enforceGuard) {
  # 混淆后的自检：该保留的类必须还在，否则装上去会直接崩。
  $map = Get-Content (Join-Path $build "mapping.txt") -Raw
  $mustKeep = @(
    'edu\.campus\.student\.MainActivity -> edu\.campus\.student\.MainActivity:',
    'edu\.campus\.student\.WebViewActivity -> edu\.campus\.student\.WebViewActivity:',
    'ai\.onnxruntime\.OrtEnvironment -> ai\.onnxruntime\.OrtEnvironment:',
    'com\.google\.zxing\.qrcode\.QRCodeWriter -> com\.google\.zxing\.qrcode\.QRCodeWriter:',
    'com\.amap\.api\.maps\.MapView -> com\.amap\.api\.maps\.MapView:'
  )
  foreach ($k in $mustKeep) {
    if ($map -notmatch $k) { throw "R8 保留规则失效：$k" }
  }
  $dexText = [Text.Encoding]::ASCII.GetString(
    [IO.File]::ReadAllBytes((Join-Path $build "dex\classes.dex")))
  $srcLen = (Get-Item (Join-Path $here "assets\www\app.js")).Length
  $outLen = (Get-Item (Join-Path $build "assets\www\app.js")).Length
  if ($outLen -ge $srcLen) { throw "JS 压缩没有生效（$outLen >= $srcLen）" }
  Write-Host ("[3/6] r8+js ok, app.js " + $srcLen + " -> " + $outLen)
}

Write-Host "[4/6] add classes.dex"
if (-not (Test-Path (Join-Path $build "dex\classes.dex"))) { throw "d8 没有生成 classes.dex" }
Push-Location $here
& $py -c "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'a'); z.write(sys.argv[2],'classes.dex'); z.close()" `
  "build/app.unaligned.apk" "build/dex/classes.dex"
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "追加 classes.dex 失败" }
Pop-Location

Write-Host "[4.5/6] add ONNX Runtime native libs"
$soFiles = Get-ChildItem (Join-Path $here "libs") -Recurse -Filter *.so | ForEach-Object { $_.FullName }
if (-not $soFiles -or $soFiles.Count -lt 2) { throw "未找到 ONNX Runtime 原生库" }
Push-Location $here
# 中文路径经命令行传给 Python 会被按 ANSI 解码成乱码，改用相对路径 + glob。
& $py -c "import zipfile,glob,os; z=zipfile.ZipFile('build/app.unaligned.apk','a',zipfile.ZIP_DEFLATED); [z.write(p, 'lib/'+os.path.basename(os.path.dirname(p))+'/'+os.path.basename(p)) for p in glob.glob('libs/**/*.so', recursive=True)]; z.close()"
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "追加 ONNX 原生库失败" }
Pop-Location

Write-Host "[5/6] zipalign"
# zipalign 会把 “header mismatch” 写到 stderr，但不影响退出码。
$ErrorActionPreference = "Continue"
& (Join-Path $Tools "zipalign.exe") -f 4 (Join-Path $build "app.unaligned.apk") (Join-Path $build "app.aligned.apk")
$alignExit = $LASTEXITCODE
$ErrorActionPreference = "Stop"
if ($alignExit -ne 0) { throw "zipalign 失败（exit $alignExit）" }

Write-Host "[6/6] sign"
# 签名配置已在加固阶段解析（$ks / $keyAlias / $storePass / $keyPass）。
# 绝对路径直接使用；Join-Path 会把盘符路径拼成非法路径，apksigner 会报“文件名、目录名或卷标语法不正确”。
$out = if ([System.IO.Path]::IsPathRooted($OutName)) { $OutName } else { Join-Path $here $OutName }
$outDir = Split-Path -Parent $out
if ($outDir -and -not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }
$ErrorActionPreference = "Continue"
& (Join-Path $Tools "apksigner.bat") sign --ks $ks --ks-key-alias $keyAlias `
  --ks-pass "pass:$storePass" --key-pass "pass:$keyPass" `
  --out $out (Join-Path $build "app.aligned.apk")
$signExit = $LASTEXITCODE
if ($signExit -eq 0) {
  & (Join-Path $Tools "apksigner.bat") verify --print-certs $out
  & (Join-Path $Tools "aapt2.exe") dump badging $out | Select-Object -First 6
}
$ErrorActionPreference = "Stop"
if ($signExit -ne 0) { throw "apksigner 签名失败（exit $signExit）" }

# 6.5 发布包安全自检：超管学号/作者令牌/测试 CA 不得误入正式包。
$scanPy = Join-Path $build "scan_release.py"
$superSid = ""
if (Test-Path $SuperAdminSidFile) {
  $superSid = (Get-Content -LiteralPath $SuperAdminSidFile -Raw -Encoding UTF8).Trim()
}
if (-not $superSid -and -not $DevBuild) {
  throw "缺少超管学号私密文件：$SuperAdminSidFile；发布包拒绝跳过安全检查"
}
$env:HY_SUPER_ADMIN_SID = $superSid
$scanCode = @'
import os, re, sys, zipfile
p = sys.argv[1]
allow_ca = len(sys.argv) > 2 and sys.argv[2] == "1"
harden = len(sys.argv) > 3 and sys.argv[3] == "1"
expect_cert = sys.argv[4] if len(sys.argv) > 4 else ""
z = zipfile.ZipFile(p)
parts = []
for n in z.namelist():
    if n.startswith("assets/") and not n.endswith("/"):
        try:
            parts.append(z.read(n).decode("utf-8-sig", "ignore"))
        except Exception:
            pass
a = "\n".join(parts)
bad = []
super_sid = (os.environ.get("HY_SUPER_ADMIN_SID") or "").strip()
if super_sid and super_sid in a:
    bad.append("super-admin-sid")
if re.search(r"AUTHOR_ADMIN_TOKEN\s*=\s*['\"][^'\"]+['\"]", a):
    bad.append("author-token")
if not allow_ca and "res/raw/hy_test_ca.pem" in z.namelist():
    bad.append("test-ca")
# 加固构建必须确认打进去的是压缩后的 JS（源码里的中文注释会被 terser 去掉）。
if harden and "新版教室课表：表格每行第一格是教室名" in a:
    bad.append("js-not-minified")
# 加固包必须带签名校验常量（写在 dex 的字符串表里）。
if harden and expect_cert:
    dex = b""
    for n in z.namelist():
        if n.endswith(".dex"):
            dex += z.read(n)
    if expect_cert.encode("ascii") not in dex:
        bad.append("guard-missing")
if bad:
    print("SECURITY_SCAN_FAIL " + ",".join(bad))
    sys.exit(2)
print("SECURITY_SCAN_OK")
'@
Set-Content -Path $scanPy -Value $scanCode -Encoding UTF8
$allowCaArg = if ($TrustTestCa) { "1" } else { "0" }
$hardenArg = if ($enforceGuard) { "1" } else { "0" }
& $py $scanPy $out $allowCaArg $hardenArg $certSha
if ($LASTEXITCODE -ne 0) {
  Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue
  throw "发布包安全自检失败：已删除不合格输出，禁止把超管学号/作者令牌/测试 CA 打进正式包"
}

# 6.6 发布闸门：校验签名方案、发布证书、debuggable、探针残留，并生成发布清单。
Write-Host "[6.6/6] release guard"
$manifestPath = $out + ".release-manifest.json"
$guardArgs = @(
  (Join-Path $here "tools\release_guard_check.py"),
  "--apk", $out,
  "--aapt", (Join-Path $Tools "aapt2.exe"),
  "--apksigner", (Join-Path $Tools "apksigner.bat"),
  "--version", $appVer,
  "--version-code", $verCode,
  "--package", "io.example.campusdesk",
  "--out", $manifestPath
)
if ($certSha) { $guardArgs += @("--cert-sha", $certSha) }
if ($enforceGuard) { $guardArgs += "--harden" }
if ($TrustTestCa) { $guardArgs += "--allow-test-ca" }
& $py @guardArgs
if ($LASTEXITCODE -ne 0) {
  Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $manifestPath -Force -ErrorAction SilentlyContinue
  throw "发布闸门未通过：已删除本次输出，请检查签名/加固/探针残留后重新构建"
}
Write-Host "OK -> $out"
