#!/bin/sh
# ACC Draw Clock network watchdog. Runs as root every minute (acc-netwatch.timer).
#
# On 3 Dec 2026 the Pi 4's Ethernet (bcmgenet) logged "transmit queue timed out" every 5 s
# for 9 hours with the link still up, so nothing got out and nothing restarted it. Taking the
# link down and up cleared it. This script does that by itself:
#   - fault = 3+ transmit timeouts in the last 2 minutes, or no internet for 5 checks in a row
#   - action = take eth0 down and up (at most once every 10 minutes)
#   - if transmit timeouts are still being logged after 2 restarts, reboot (not in the first
#     30 minutes after boot, so it can't loop)
# An internet outage at the club alone never reboots the Pi: the display keeps counting down
# on its own, and a reboot would lose that.
# Everything is logged to the journal:  journalctl -t acc-netwatch

IF=eth0
DIR=/run/acc-netwatch          # memory only: starts fresh at each boot
mkdir -p "$DIR"
log() { logger -t acc-netwatch "$*"; }
now=$(date +%s)
num() { cat "$DIR/$1" 2>/dev/null || echo 0; }

# Transmit timeouts in the kernel log over the last 2 minutes
tx=$(journalctl -k --since "-2min" --no-pager -q 2>/dev/null | grep -c "transmit queue .* timed out")

# Internet check (any 2xx/3xx from Google's 204 page)
if curl -s -o /dev/null -m 15 -w '%{http_code}' https://www.google.com/generate_204 | grep -q '^[23]'; then
  echo 0 > "$DIR/fails"
  [ "$tx" -lt 3 ] && echo 0 > "$DIR/bounces"
else
  echo $(( $(num fails) + 1 )) > "$DIR/fails"
fi
fails=$(num fails)

[ "$tx" -ge 3 ] || [ "$fails" -ge 5 ] || exit 0

last=$(num last_bounce)
[ $(( now - last )) -ge 600 ] || exit 0

bounces=$(num bounces)
uptime_s=$(cut -d. -f1 /proc/uptime)
if [ "$tx" -ge 3 ] && [ "$bounces" -ge 2 ] && [ "$uptime_s" -ge 1800 ]; then
  log "transmit timeouts still logged after $bounces network restarts: rebooting"
  systemctl reboot
  exit 0
fi

log "restarting $IF (transmit timeouts in last 2 min: $tx, failed internet checks: $fails)"
ip link set "$IF" down
sleep 5
ip link set "$IF" up
echo "$now" > "$DIR/last_bounce"
echo $(( bounces + 1 )) > "$DIR/bounces"
echo 0 > "$DIR/fails"
