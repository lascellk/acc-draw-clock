#!/bin/sh
# Install the network fixes on the Pi. Run ON THE PI, once, with the overlay file system OFF:
#   sudo sh ~/acc-netwatch/install-netwatch.sh
# (pi/deploy-netwatch.sh copies the files to ~/acc-netwatch first.)
#   1. Ethernet flow control (pause frames) off, set again every time eth0 comes up
#   2. acc-netwatch: restarts eth0 (or reboots) when the transmit-timeout fault shows up
set -eu
SRC=$(dirname "$0")

[ "$(id -u)" = 0 ] || { echo "Run with sudo."; exit 1; }
if [ "$(findmnt -no FSTYPE /)" = overlay ]; then
  echo "The overlay file system is ON: this would be lost at the next reboot."
  echo "Turn it off first (sudo raspi-config > Performance > Overlay File System), reboot, run this again."
  exit 1
fi

command -v ethtool >/dev/null || apt-get install -y ethtool

# 1. Flow control off whenever eth0 comes up
cat > /etc/NetworkManager/dispatcher.d/50-acc-eth0-pause <<'EOF'
#!/bin/sh
# ACC Draw Clock: Ethernet flow control off on eth0 (see the Draw Clock repo's NOTES.md, 3 Dec 2026).
[ "$1" = eth0 ] && [ "$2" = up ] && /usr/sbin/ethtool -A eth0 autoneg off rx off tx off 2>/dev/null
exit 0
EOF
chmod 755 /etc/NetworkManager/dispatcher.d/50-acc-eth0-pause
/usr/sbin/ethtool -A eth0 autoneg off rx off tx off || echo "(could not set flow control now; it will be set at the next link up)"

# 2. The watchdog
install -m 755 "$SRC/netwatch.sh" /usr/local/sbin/acc-netwatch
cat > /etc/systemd/system/acc-netwatch.service <<'EOF'
[Unit]
Description=ACC Draw Clock network watchdog

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/acc-netwatch
EOF
cat > /etc/systemd/system/acc-netwatch.timer <<'EOF'
[Unit]
Description=ACC Draw Clock network watchdog, every minute

[Timer]
OnBootSec=2min
OnUnitActiveSec=1min

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now acc-netwatch.timer

echo
echo "Done. Flow control now:"
/usr/sbin/ethtool -a eth0 || true
systemctl --no-pager status acc-netwatch.timer | head -4
echo
echo "Now turn the overlay back on (sudo raspi-config > Performance > Overlay File System) and reboot."
