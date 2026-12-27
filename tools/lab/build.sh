#!/usr/bin/env bash
# Optional Linux build with Android platform APIs, Gradle 8.7 Kotlin compiler and SDK 35.
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
src="$root/app/src/main"
out="$root/NFCVault-Lab-unsigned.apk"
b=$(mktemp -d)
trap 'rm -rf "$b"' EXIT
cd "$src"
cp -r java res AndroidManifest.xml "$b/"
cd "$b"
python "$root/tools/lab/platform_activity.py"
sed -i 's/<manifest /<manifest package="com.nfcvault.app" /;s/<application$/<application android:enableOnBackInvokedCallback="false"/;s/android:name="\./android:name="com.nfcvault.app./' AndroidManifest.xml
sed -i 's/Theme.Material3.DayNight.NoActionBar/@android:style\/Theme.Material.Light.NoActionBar/' res/values/themes.xml
bt="${ANDROID_HOME:?}"/build-tools/35.0.0
android="${ANDROID_HOME:?}"/platforms/android-35/android.jar
lib="${GRADLE_HOME:?}"/lib
std=$lib/kotlin-stdlib-1.9.22.jar
"$bt/aapt2" compile --dir res -o res.zip
"$bt/aapt2" link -I "$android" -A "$src/assets" --manifest AndroidManifest.xml --rename-manifest-package com.nfcvault.labnext.v30 --min-sdk-version 26 --target-sdk-version 35 --version-code 35 --version-name 1.0.11-v35 -o lab.apk res.zip
java -cp "$lib/*" org.jetbrains.kotlin.cli.jvm.K2JVMCompiler -no-reflect -no-stdlib -jvm-target 1.8 -classpath "$android:$std:$root/app/libs/zxing-core-3.5.3.jar" -d lab.jar java
"$bt/d8" --min-api 26 --lib "$android" --output . lab.jar "$std" "$root/app/libs/zxing-core-3.5.3.jar"
python -c 'import zipfile;zipfile.ZipFile("lab.apk","a").write("classes.dex",compress_type=8)'
"$bt/zipalign" -f 4 lab.apk "$out"
