#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
. ./setup-tools.sh
android_tool_paths

if android_jdk_ready "$managed_jdk" && android_sdk_ready "$managed_sdk"; then
    JAVA_HOME="$managed_jdk"
    ANDROID_HOME="$managed_sdk"
elif ! android_jdk_ready "${JAVA_HOME:-}" || ! android_sdk_ready "${ANDROID_HOME:-}"; then
    printf 'Android builds need JDK 17, %s, platform-tools, build-tools %s, NDK, and CMake. Run pnpm run android:setup.\n' \
        "$android_platform" "$android_build_tools" >&2
    exit 1
fi
ANDROID_SDK_ROOT="$ANDROID_HOME"
GRADLE_USER_HOME=${GRADLE_USER_HOME:-"$android_tools/gradle"}
export JAVA_HOME ANDROID_HOME ANDROID_SDK_ROOT GRADLE_USER_HOME

signing_dir=${SYMPHONAI_ANDROID_SIGNING_DIR:-"$HOME/.symphonai-app/android-signing"}
mkdir -p "$signing_dir"
chmod 700 "$signing_dir"
signing_dir=$(cd "$signing_dir" && pwd)
key="$signing_dir/release.p12"
password="$signing_dir/password"
if [ ! -s "$key" ] || [ ! -s "$password" ]; then
    if [ -e "$key" ] || [ -e "$password" ]; then
        echo 'Release signing files are incomplete. Restore them from your backup.' >&2
        exit 1
    fi
    staging=$(mktemp -d "$signing_dir/.new.XXXXXX")
    trap 'rm -rf "$staging"' EXIT
    openssl rand -hex 32 > "$staging/password"
    SYMPHONAI_ANDROID_KEY_PASSWORD=$(cat "$staging/password")
    export SYMPHONAI_ANDROID_KEY_PASSWORD
    "$JAVA_HOME/bin/keytool" -genkeypair -storetype PKCS12 -keystore "$staging/release.p12" -alias symphonai-android \
        -keyalg RSA -keysize 3072 -validity 10000 -dname 'CN=SymphonAI Android' \
        -storepass:env SYMPHONAI_ANDROID_KEY_PASSWORD -keypass:env SYMPHONAI_ANDROID_KEY_PASSWORD
    # A simultaneous first build must never replace a signing identity.
    ln "$staging/password" "$password"
    ln "$staging/release.p12" "$key"
fi
SYMPHONAI_ANDROID_KEYSTORE=$key
SYMPHONAI_ANDROID_KEY_PASSWORD=$(cat "$password")
export SYMPHONAI_ANDROID_KEYSTORE SYMPHONAI_ANDROID_KEY_PASSWORD

mkdir -p "$GRADLE_USER_HOME"
pnpm run theme
CI=1 pnpm exec expo prebuild --platform android --no-install
(cd android && ./gradlew --no-daemon :app:assembleRelease "$@")
version=$(node -p 'require("./package.json").version')
test -n "$version"
mkdir -p ../../dist
cp android/app/build/outputs/apk/release/app-release.apk "../../dist/SymphonAI-$version.apk"
echo "dist/SymphonAI-$version.apk"
