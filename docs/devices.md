# Devices

SymphonAI runs on a Mac, with an optional Ubuntu server and Android phone.

## Ubuntu server

The Mac app installs the server over SSH on Ubuntu 22.04 or newer, on arm64 or x64. Ubuntu needs access to the npm registry during installation. In **Settings → SymphonAI**, use **Devices → +** and enter an OpenSSH alias or `user@host`. The same section lets you rename a device or **Make default**. The default device is Home for shared model settings, keys, and memory. Configure keys under **Settings → Providers**. When Ubuntu is Home, the Mac pulls the settings and inference keys it needs.

The installer uses your SSH configuration and installs under `~/.symphonai-app/server/`. When linger is needed to keep the server running after logout, the installer writes the `sudo loginctl enable-linger <user>` command to the computer's remote log. Work on Ubuntu can continue after closing the Mac app.

## SSH help

When Home can't connect, check `~/Library/Logs/SymphonAI/remote-<computer>.log` on the Mac for the cause. After you fix the SSH key or agent in Terminal, SymphonAI reconnects the next time its window becomes active.

For a passphrase-protected key, use `ssh-add --apple-use-keychain <key-path>` in Terminal on the Mac to load it into the SSH agent. To reuse the passphrase after a restart, add these options under the matching `Host` in `~/.ssh/config`.

```sshconfig
  UseKeychain yes
  AddKeysToAgent yes
```

If Ubuntu has yet to authorize the Mac key, use `ssh-copy-id -i <public-key-path> <host>` in Terminal on the Mac.

## Where projects live

Each workspace and conversation lives on the device where you open it. Use that device's sidebar row when adding a workspace or starting a conversation. Keep web and Android projects on Ubuntu when you want builds to continue independently of the Mac. Keep projects that need Xcode on the Mac, or use a Git clone on both devices. Preview opens Ubuntu's managed previews over SSH.

## Keeping Ubuntu awake

Ubuntu holds a sleep inhibitor while a Leader, agent, or phase is working. The header shows **Awake** while it is held. The inhibitor is released two minutes after work stops. If **Settings → SymphonAI** shows **Keep-awake needs permission** for the connected Ubuntu device, run the command it displays on Ubuntu. To install the rule manually, replace `SERVER_USER` with the account running SymphonAI.

On Ubuntu 24.04 with PolicyKit 121 or newer, use this rule.

```sh
sudo tee /etc/polkit-1/rules.d/50-symphonai-keep-awake.rules >/dev/null <<'SYMPHONAI_KEEP_AWAKE'
polkit.addRule(function(action, subject) {
    if (action.id === "org.freedesktop.login1.inhibit-block-sleep" && subject.user === "SERVER_USER") {
        return polkit.Result.YES;
    }
});
SYMPHONAI_KEEP_AWAKE
```

On Ubuntu 22.04 with PolicyKit 0.105, use this rule.

```sh
sudo tee /etc/polkit-1/localauthority/50-local.d/50-symphonai-keep-awake.pkla >/dev/null <<'SYMPHONAI_KEEP_AWAKE'
[SymphonAI keep awake]
Identity=unix-user:SERVER_USER
Action=org.freedesktop.login1.inhibit-block-sleep
ResultAny=yes
ResultInactive=yes
ResultActive=yes
SYMPHONAI_KEEP_AWAKE
```

To undo the grant, remove the rule file you created.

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

## Notch island

The notch island shows while SymphonAI is in the background and hides when a SymphonAI window is focused. On the left, ♫ is followed by Q for questions, P for problems, and D for finished phases when those states are present. On the right, a spinner appears while conversations run, with a count when two or more are running.

Hover to see questions, problems, finished phases, running conversations, and up to five conversations touched in the last two hours. Click a row to open its conversation. Native full screen hides the island. The island moves to an external display when one is connected. On a display without a notch, it appears at the top center. In **Settings → SymphonAI**, use **Notch island** to turn it on or off and **Sounds** to enable alerts.

## Harness upgrades

**Settings → SymphonAI** shows the running Harness version. Run `pnpm run harness:check` in the checkout to compare the pinned runtime with npm's `latest` and `next` releases. After updating the pin and bundle together, rerun `pnpm run app:install` to install the new build.
