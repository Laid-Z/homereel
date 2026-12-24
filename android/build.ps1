# Builds the Android app (phone + TV) into android/homereel.apk on Windows, without Gradle:
# aapt2 (resources) -> javac -> d8 (dex) -> zipalign -> apksigner.
#   .\android\build.ps1 -Jdk <JDK 17 folder> -Sdk <Android SDK folder>
# Defaults: JAVA_HOME and ANDROID_HOME. The SDK needs platforms;android-34 and build-tools;34.0.0.
# The signing key is made on the first build, in android/signing/ (ignored by git). Keep it private and keep a copy:
# an update must be signed with the same key, or Android refuses to install it over the old app.
param([string]$Jdk = $env:JAVA_HOME, [string]$Sdk = $env:ANDROID_HOME, [string]$BuildTools = '', [string]$AndroidJar = '', [int]$VersionCode = 0, [string]$VersionName = '')
$ErrorActionPreference = 'Stop'
# each build gets the next version number (installed apps update only to a higher one), unless one is given
if ($VersionCode -le 0) { $prev = 0; try { $prev = (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'homereel.json') | ConvertFrom-Json).versionCode } catch {}; $VersionCode = $prev + 1 }
if (-not $VersionName) { $VersionName = '1.' + ($VersionCode - 1) }
$here = $PSScriptRoot
if (-not $Jdk) { throw 'Give the JDK 17 folder: -Jdk <folder> (or set JAVA_HOME).' }
$bt = if ($BuildTools) { $BuildTools } else { Join-Path $Sdk 'build-tools\34.0.0' }
$jar = if ($AndroidJar) { $AndroidJar } else { Join-Path $Sdk 'platforms\android-34\android.jar' }
foreach ($p in (Join-Path $Jdk 'bin\javac.exe'), (Join-Path $bt 'aapt2.exe'), $jar) { if (-not (Test-Path -LiteralPath $p)) { throw "Not found: $p" } }
$env:JAVA_HOME = $jdk
$env:PATH = "$jdk\bin;$bt;$env:PATH"
Push-Location $here   # Android tools cannot open paths with non-ASCII characters, so they get relative ones
$work = 'build'
$env:TEMP = $env:TMP = Join-Path $here 'build\tmp'
$env:JAVA_TOOL_OPTIONS = "-Djava.io.tmpdir=build\tmp -Duser.home=build"
if (Test-Path $work) { Remove-Item -Recurse -Force $work }
New-Item -ItemType Directory -Force $env:TEMP, "$work\gen", "$work\classes", "$work\dex" | Out-Null
function Invoke-Tool([string]$exe) { $ErrorActionPreference = 'Continue'; & $exe @args 2>&1 | ForEach-Object { "$_" } | Where-Object { $_ -notmatch '^Picked up JAVA_TOOL_OPTIONS' }; if ($LASTEXITCODE) { throw "$exe failed ($LASTEXITCODE)" } }

New-Item -ItemType Directory -Force "$work\flat" | Out-Null
foreach ($f in Get-ChildItem res -Recurse -File | Resolve-Path -Relative) { Invoke-Tool aapt2 compile $f -o "$work\flat\" }   # (--dir fails on this path)
$flat = @(Get-ChildItem "$work\flat" -File | Resolve-Path -Relative)
Invoke-Tool aapt2 link -I $jar --manifest AndroidManifest.xml @flat -o "$work\app.unaligned.apk" `
    --java "$work\gen" --min-sdk-version 26 --target-sdk-version 34 --version-code $VersionCode --version-name $VersionName
$sources = @(Get-ChildItem src, "$work\gen" -Recurse -Filter *.java | Resolve-Path -Relative)
Invoke-Tool javac -nowarn '-Xlint:-options' -source 8 -target 8 -encoding UTF-8 -bootclasspath "$jar;$bt\core-lambda-stubs.jar" -d "$work\classes" @sources
$classes = @(Get-ChildItem "$work\classes" -Recurse -Filter *.class | Resolve-Path -Relative)
Invoke-Tool d8.bat --release --min-api 26 --lib $jar --output "$work\dex" @classes

# put classes.dex into the APK
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open((Join-Path $here "$work\app.unaligned.apk"), 'Update')
[void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $here "$work\dex\classes.dex"), 'classes.dex')
$zip.Dispose()
Invoke-Tool zipalign -f -p 4 "$work\app.unaligned.apk" "$work\app.aligned.apk"

# signing key: created on the first build
$sign = 'signing'
$ks = Join-Path $sign 'homereel.keystore'; $pwFile = Join-Path $sign 'password.txt'
if (-not (Test-Path $ks)) {
    New-Item -ItemType Directory -Force $sign | Out-Null
    $pw = -join ((48..57 + 65..90 + 97..122) | Get-Random -Count 24 | ForEach-Object { [char]$_ })
    Set-Content -LiteralPath $pwFile -Value $pw -Encoding ascii -NoNewline
    Invoke-Tool keytool -genkeypair -keystore $ks -storetype PKCS12 -alias library -keyalg RSA -keysize 3072 -validity 36500 `
        -storepass $pw -keypass $pw -dname 'CN=HomeReel'
}
$pw = (Get-Content -LiteralPath $pwFile -Raw).Trim()
$out = 'homereel.apk'
Invoke-Tool apksigner.bat sign --ks $ks --ks-key-alias library --ks-pass "pass:$pw" --key-pass "pass:$pw" --out $out "$work\app.aligned.apk"
Invoke-Tool apksigner.bat verify $out
Remove-Item -Recurse -Force $work
Remove-Item -LiteralPath "$out.idsig" -ErrorAction SilentlyContinue
# version file read by the library server, so installed apps can offer the update (checked against this SHA-256)
$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $out).Hash.ToLower()
[ordered]@{ versionCode = $VersionCode; versionName = $VersionName; size = (Get-Item $out).Length; sha256 = $hash; builtAt = (Get-Date).ToString('s') } | ConvertTo-Json | Set-Content -LiteralPath 'homereel.json' -Encoding ascii
Pop-Location
"Built $here\$out ($([math]::Round((Get-Item (Join-Path $here $out)).Length/1KB)) KB)"
