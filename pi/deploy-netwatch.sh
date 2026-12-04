#!/bin/sh
# Copy the network watchdog files to the Pi (~/acc-netwatch). Run from the repo root in Git Bash:
#   sh pi/deploy-netwatch.sh
# Then on the Pi, with the overlay off:  sudo sh ~/acc-netwatch/install-netwatch.sh
set -eu
PI="${PI:-acc-admin@acc-clock.taile237ab.ts.net}"
cd "$(dirname "$0")"
tar -cf - netwatch.sh install-netwatch.sh | ssh "$PI" 'rm -rf ~/acc-netwatch; mkdir ~/acc-netwatch; tar -C ~/acc-netwatch -xf -'
echo "Copied to $PI:~/acc-netwatch. On the Pi: sudo sh ~/acc-netwatch/install-netwatch.sh"
