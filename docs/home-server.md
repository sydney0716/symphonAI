# Home server

SymphonAI runs on a Mac, with an optional Ubuntu server as Home.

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
