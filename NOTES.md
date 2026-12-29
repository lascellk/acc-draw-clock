# Notes

Ongoing issues and follow-ups, newest first. Kept in the repo so they're there on every computer. The repo is public: no addresses, keys or PINs here.

## 2026-12-29: Overlay filling with Chromium update downloads

- `df -h /` was 61% on 29 Dec, 15 days after the 14 Dec reboot (8% then), about 3.5% a day. The RAM layer is also memory, so free memory was low too.
- Most of it was Chromium's component updates: about 270 MB of revocation lists (32 kept versions) and about 100 MB of text-to-speech files, plus about 130 MB of system update downloads in the apt cache.
- Fix: `pi/setup.sh` now starts Chromium with `--disable-component-update`. On the Pi it only lasts if the permanent copy of `~/.config/labwc/autostart` is changed (same no-reboot method as the SSH keys below), then a reboot applies it and clears the overlay.
- Done the same day: the Chromium line was written to the permanent copy, and after the reboot Chromium runs with the flag and the overlay was at 1%.
- Still open, planned for 2 Jan: about 147 updates are pending, and the panel's updater icon (via PackageKit) plus the apt-daily timers download updates into the overlay. Plan: turn the overlay off and reboot, run `sudo apt update && sudo apt full-upgrade -y && sudo apt clean`, remove `updater` from `widgets_right` in `~/.config/wf-panel-pi/wf-panel-pi.ini`, run `sudo systemctl disable apt-daily.timer apt-daily-upgrade.timer`, then turn the overlay back on, reboot and check the clock. Run sudo commands over Tailscale with `ssh -t`.

## 2026-12-12: Pi follow-ups (overlay space, SSH key)

- **Overlay space:** with the overlay on, everything written (logs included) stays in a RAM layer until a reboot. `df -h /` was 34% on 14 Nov and 45% on 12 Dec (8 days after the 4 Dec reboot). Part of it is probably systemd logging "Dependency failed" for the swap setup about once a minute, since swap can't start with the overlay on. Check it on each Pi visit and act above about 75%. A reboot clears it.
- **SSH keys:** keys added while the overlay is on are lost at the next reboot; this happened to a second PC's key at the 4 Dec reboot. After the Valley Sweep Stakes, turn the overlay off, add the keys, and turn it back on (see the overlay tip below).
  - **Done 14 Dec without a reboot:** the permanent root is mounted read-only at `/media/root-ro`. The user ran `sudo mount -o remount,rw /media/root-ro`, then the live `~/.ssh/authorized_keys` (both PCs' keys) was written over `/media/root-ro/home/acc-admin/.ssh/authorized_keys` with a plain `cat >` (no sudo needed, since the folder belongs to acc-admin), checked with `cmp`. Remounting it read-only failed with "mount point is busy", so it stays writable until the next reboot, which mounts it read-only again. Don't use `install` for this: on the overlay it deleted the target and then refused to copy ("replaced while being copied"). The same no-reboot method could work for other small changes to files in the home folder.

## 2026-12-03: TV clock stopped responding (network on the Pi stuck for 9 hours)

The user found the clock not responding to the control page in the evening; the backend was fine. They rebooted the RE220 Ethernet bridge on leaving (about 10:00 p.m.), and the Pi came straight back.

What the Pi's log shows:
- From 1:07 p.m. to 10:00 p.m., the Pi's Ethernet port (`bcmgenet`) logged `NETDEV WATCHDOG: transmit queue 4 timed out` about every 5 seconds (about 700 an hour). The link stayed "up" the whole time, so nothing on the Pi restarted it, but almost nothing got out: DNS and Tailscale's relay kept failing.
- Rebooting the bridge dropped the link and brought it back at 10:00–10:01 p.m. The timeouts stopped at once, and the state endpoint answered normally (HTTP 200) afterwards.
- The same port flapped a few times on 27 Nov around 6:56 a.m., without the stuck transmit queue.

Likely cause: a known problem with the Pi 4's Ethernet chip, where its transmit queue jams, often linked to pause frames (flow control) from the device at the other end, here the RE220. The bridge itself may also have had a fault. Either way, the Pi has no way to recover on its own while the link stays up.

4 Dec: fixes 1–3 below written (`pi/netwatch.sh`, `pi/install-netwatch.sh`, `pi/deploy-netwatch.sh`; `checkDisplay`/`setupDisplayAlert` in `apps-script/Code.gs`; `from=display` in `display.js`). Install steps are in the README. Installed 4 Dec, about 7:45 a.m.: backend @17 (`setupDisplayAlert` run, test email arrived), display deployed, watchdog and flow-control dispatcher installed with the overlay off, overlay and read-only boot back on; checked after the reboot (flow control off on link up, timer active, display polling with `from=display`). To watch: `journalctl -t acc-netwatch` for any restarts, and whether the transmit timeouts come back at all with flow control off.

Overlay tip: `raspi-config nonint disable_bootro` fails while the overlay is still on, so turn the overlay off (`disable_overlayfs`), reboot, then make changes; `enable_overlayfs; enable_bootro; reboot` turns both back on.

Possible fixes (each needs the overlay turned off on the Pi, then back on):
1. Turn off Ethernet flow control on the Pi (NetworkManager `ethtool.pause-rx`/`pause-tx` off on the eth0 connection).
2. Add a small self-heal: if the state endpoint can't be reached for a few minutes, or the kernel logs transmit timeouts, bounce eth0 (and, failing that, reboot the Pi).

3. Email alert when the display goes quiet (asked for 3 Dec). The Pi can't email while its network is stuck, so do it from the Apps Script backend: the display tags its state polls (for example `?mode=state&from=display`), the backend notes the last-seen time (CacheService or a property written at most once a minute, not every 5 s), and a 10-minute time trigger emails the user once if nothing has been heard for 15 minutes, and again when it's back. Needs a display deploy (so the overlay off/on) and the trigger set up as clubmgr@.

If it happens again before a fix: rebooting the bridge (or unplugging the Pi's Ethernet cable for a few seconds) clears it.
