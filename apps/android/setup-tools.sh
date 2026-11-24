#!/bin/sh

# Shared with build-release.sh so setup and the build check the same SDK.
android_tool_paths() {
    android_tools="$HOME/.symphonai-app/android-tools"
    temurin_version=17.0.21.1
    temurin_build=2
    command_tools_version=22.0
    command_tools_build=15859902
    managed_jdk="$android_tools/jdk-$temurin_version+$temurin_build"
    managed_sdk="$android_tools/sdk"
    command_tools="$managed_sdk/cmdline-tools/$command_tools_version"
    android_api=$(sed -n 's/^[[:space:]]*compileSdk = \([0-9][0-9]*\)$/\1/p' app/build.gradle.kts)
    if [ -z "$android_api" ]; then
        echo 'Could not determine the Android compile SDK from app/build.gradle.kts.' >&2
        return 1
    fi
    android_platform="android-$android_api.0"
    # The default build-tools revision for the project's pinned AGP 9.2.
    android_build_tools=36.0.0
}

android_jdk_ready() {
    [ -n "$1" ] && [ -x "$1/bin/java" ] && [ -x "$1/bin/keytool" ] &&
        [ -x "$1/bin/javac" ] && "$1/bin/javac" -version 2>&1 | grep -Eq '^javac 17([.+-]|$)'
}

android_sdk_ready() {
    [ -n "$1" ] && [ -s "$1/platforms/$android_platform/android.jar" ] &&
        [ -x "$1/build-tools/$android_build_tools/aapt2" ] &&
        [ -x "$1/build-tools/$android_build_tools/apksigner" ] && [ -x "$1/platform-tools/adb" ]
}

android_archive() {
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
        --retry 2 --output "$3" "$1"
    if [ "$sdk_platform" = linux ]; then
        printf '%s  %s\n' "$2" "$3" | sha256sum -c -
    else
        printf '%s  %s\n' "$2" "$3" | shasum -a 256 -c -
    fi
}

android_setup() {
    android_tool_paths
    case "$(uname -s):$(uname -m)" in
        Darwin:arm64)
            jdk_platform=aarch64_mac
            jdk_sha=2a88ccb044a8fb00957be93245da6357c11b55717511509d147cbcc5d93b2109
            sdk_platform=mac_arm64
            sdk_sha=835b62a26162b229b441d1f6d4680383815a270809eb33522c0d480fa5002c4e
            ;;
        Darwin:x86_64)
            jdk_platform=x64_mac
            jdk_sha=63a1469b52a8063a9f70e539f815093f3a33ef71e6f901b5f43545dbe4e72858
            sdk_platform=mac_x86_64
            sdk_sha=c5a6378ab5cf7e0d5701921405115befff13e9ff7417fb588389338f8bd050f3
            ;;
        Linux:x86_64)
            jdk_platform=x64_linux
            jdk_sha=0b0ac5eab6db6abaec68c9913bcddb31321e5da411c45073d520d9c125e6f7b4
            sdk_platform=linux
            sdk_sha=4e4c464f145a7512b57d088ac6c278c03c9eea610886b35a5e0804e74eedf583
            ;;
        *)
            echo 'Android setup supports Apple Silicon, Intel Macs, and x86-64 Linux.' >&2
            return 1
            ;;
    esac

    if android_jdk_ready "$managed_jdk" && [ -x "$command_tools/bin/sdkmanager" ] && android_sdk_ready "$managed_sdk"; then
        printf 'Android build tools are already installed in %s\n' "$android_tools"
        return
    fi

    mkdir -p "$android_tools"
    setup_lock="$android_tools/.setup-lock"
    if ! mkdir "$setup_lock" 2>/dev/null; then
        printf 'Android setup is locked at %s. If a previous setup was interrupted and is no longer running, remove the empty lock directory and retry.\n' "$setup_lock" >&2
        return 1
    fi
    staging=''
    trap 'if [ -n "$staging" ]; then rm -rf "$staging"; fi; rmdir "$setup_lock"' EXIT
    trap 'exit 1' HUP INT TERM
    staging=$(mktemp -d "$android_tools/.setup.XXXXXX")

    if ! android_jdk_ready "$managed_jdk"; then
        echo "Checking the Temurin $temurin_version+$temurin_build archive (SHA-256)"
        jdk_archive="OpenJDK17U-jdk_${jdk_platform}_hotspot_${temurin_version}_${temurin_build}.tar.gz"
        android_archive "https://github.com/adoptium/temurin17-binaries/releases/download/jdk-$temurin_version%2B$temurin_build/$jdk_archive" \
            "$jdk_sha" "$staging/$jdk_archive"
        mkdir "$staging/jdk"
        tar -xzf "$staging/$jdk_archive" --strip-components 1 -C "$staging/jdk"
        extracted="$staging/jdk"
        if [ "$sdk_platform" != linux ]; then extracted="$extracted/Contents/Home"; fi
        android_jdk_ready "$extracted"
        rm -rf "$managed_jdk"
        mv "$extracted" "$managed_jdk"
    fi

    if [ ! -x "$command_tools/bin/sdkmanager" ]; then
        echo "Checking the Android command-line tools archive $command_tools_build (SHA-256)"
        sdk_archive="commandlinetools-$sdk_platform-${command_tools_build}_latest.zip"
        android_archive "https://dl.google.com/android/repository/$sdk_archive" "$sdk_sha" "$staging/$sdk_archive"
        unzip -q "$staging/$sdk_archive" -d "$staging"
        test -x "$staging/cmdline-tools/bin/sdkmanager"
        mkdir -p "$managed_sdk/cmdline-tools"
        rm -rf "$command_tools"
        mv "$staging/cmdline-tools" "$command_tools"
    fi

    if ! android_sdk_ready "$managed_sdk"; then
        JAVA_HOME="$managed_jdk"
        ANDROID_HOME="$managed_sdk"
        ANDROID_SDK_ROOT="$managed_sdk"
        export JAVA_HOME ANDROID_HOME ANDROID_SDK_ROOT
        printf '%s\n' 'Accepting the Android Software Development Kit License Agreement (android-sdk-license).' \
            "Installing SDK packages: platform-tools, platforms;$android_platform, build-tools;$android_build_tools"
        yes | "$command_tools/bin/sdkmanager" --sdk_root="$managed_sdk" \
            platform-tools "platforms;$android_platform" "build-tools;$android_build_tools"
        android_sdk_ready "$managed_sdk"
    fi
    printf 'Android build tools installed in %s\n' "$android_tools"
}

if [ "${0##*/}" = setup-tools.sh ]; then
    set -eu
    umask 077
    cd "$(dirname "$0")"
    android_setup
fi
