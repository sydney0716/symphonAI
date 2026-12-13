# Phone

The Android app connects to Home over a public address.

## Phone access

Make Ubuntu Home and connect to it in the Mac app. In the Mac Terminal, run `pnpm run phone-access` and follow the prompts to set up an address and route.

- **DuckDNS** uses a DuckDNS name and token. **Cloudflare** uses a dedicated hostname in your zone and an API token with Zone Read and DNS Edit for that zone. SymphonAI manages the DNS-only A records for the hostname and its wildcard.
- **Direct** uses a router forward to the same TCP port on Ubuntu. The default port is 8443.
- **Relay server** uses an SSH reverse tunnel to a server with a fixed public IPv4 address. Add the public key printed in Terminal to the relay user's `~/.ssh/authorized_keys`, set `GatewayPorts clientspecified` in its SSH server configuration, reload SSH, and open the chosen TCP port on the relay and its cloud firewall. Press Return when prompted so Home can check forwarding before saving the setup. Ubuntu handles TLS and verifies phone certificates.

Run `pnpm run phone-access --check` to test the public address or `pnpm run phone-access --off` to stop public access and keep the phone list. To change the address or route, run `pnpm run phone-access` again. Changing the hostname requires pairing again.

When phone access is on, open **Settings → SymphonAI → Phones**, choose **+**, enter a phone name, and select **Show QR code**. Scan it in the Android app and confirm the address on the phone. The code expires after five minutes, five wrong attempts, or a successful pairing. Use **Cancel** to close it early. Use **Remove** to revoke a phone.

The phone can also reach **This Mac** through Ubuntu while the Mac app is connected. Managed previews use numeric subdomains such as `5173.home.duckdns.org`. If your dev server checks the request host, allow the exact preview hostname in its configuration.

For Android push notifications, create a project in the [Firebase console](https://console.firebase.google.com/) and add an Android app with package name `app.symphonai.android`. Download `google-services.json` to `~/.symphonai-app/android-firebase/` before building the APK. In the same Firebase project, download a service-account key and run `pnpm run push-key <file>` from the Mac Terminal. Delete the downloaded key file after the command succeeds. To remove the key from Home, run `pnpm run push-key --remove`. Install the rebuilt APK, pair the phone, and allow notifications when prompted.

## Android app

Run `pnpm run android:setup` on an Apple Silicon or Intel Mac, or on x86-64 Ubuntu. It installs Temurin 17 and the Android tools under `~/.symphonai-app/android-tools/`, including platform-tools, platform 37.0, build-tools 37.0.0, NDK 28.2.13676358, and CMake 3.22.1.

Run `pnpm run android:build` to generate the native project and build `dist/SymphonAI-<version>.apk`. The build also accepts a compatible JDK and SDK through `JAVA_HOME` and `ANDROID_HOME`. The APK supports Android 10 or newer. Open it on the phone to install it, or use `adb install -r` with the built APK.

Run `pnpm run android:clean` to remove generated Android folders before a fresh build.

The first release build creates `release.p12` and `password` in `~/.symphonai-app/android-signing/`. Back up both together and restore both before building updates on a different machine. Updating with the same signing identity preserves pairing.

Choose **Scan pairing code**, scan the code from the Mac, and confirm the address to pair with Home. Open the drawer for **New Session**, the same session tree as on the Mac, and **Settings**. Use the conversation’s panel button to open **Agents**, **Roadmap**, or **Preview**. In **Settings**, you can change **Notifications**, choose **Remove pairing**, or check **Version**. For a browser preview with sample data, run `pnpm run mobile:web` in the checkout.
