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
    printf 'Android builds need JDK 17, %s, platform-tools, and build-tools %s. Run pnpm run android:setup.\n' \
        "$android_platform" "$android_build_tools" >&2
    exit 1
fi
ANDROID_SDK_ROOT="$ANDROID_HOME"
GRADLE_USER_HOME="$android_tools/gradle"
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

assemble_release() (
    wrapper=gradle/wrapper
    properties="$wrapper/gradle-wrapper.properties"
    gradle_981_sha=dce76f55f8e251a3a1f130eb120f30b3d271de2b76c9b0729d316b5a1b6dc01f
    # Use the published digest for the known extra digit in the 14b wrapper.
    if grep -Fxq 'distributionUrl=https\://services.gradle.org/distributions/gradle-9.8.1-bin.zip' "$properties" &&
        grep -Fxq "distributionSha256Sum=${gradle_981_sha}1" "$properties"; then
        bootstrap=$(mktemp -d "$android_tools/.gradle-wrapper.XXXXXX")
        trap 'rm -rf "$bootstrap"' EXIT
        mkdir -p "$bootstrap/$wrapper"
        cp "$wrapper/gradle-wrapper.jar" "$bootstrap/$wrapper/"
        sed "s/^distributionSha256Sum=.*/distributionSha256Sum=$gradle_981_sha/" "$properties" > "$bootstrap/$properties"
        "$JAVA_HOME/bin/java" -cp "$bootstrap/$wrapper/gradle-wrapper.jar" org.gradle.wrapper.GradleWrapperMain \
            --project-dir "$PWD" --no-daemon :app:assembleRelease "$@"
    else
        ./gradlew --no-daemon :app:assembleRelease "$@"
    fi
)
mkdir -p "$android_tools"
assemble_release "$@"
version=$(sed -n 's/^val appVersion = "\([^"]*\)"$/\1/p' app/build.gradle.kts)
test -n "$version"
mkdir -p ../../dist
cp app/build/outputs/apk/release/app-release.apk "../../dist/SymphonAI-$version.apk"
echo "dist/SymphonAI-$version.apk"
