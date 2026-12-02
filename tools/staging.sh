#!/bin/sh
# Staging site: staging.nfs4.xyz, its own data, kept out of search engines, open to
# anyone with the address (or closed with a password). Run from a staging worktree of this
# repository (../nfs4-webgl-staging, on the branch under test):
#
#   tools/staging.sh setup         once: reflink copies of the live game folder, lifted code, venv
#                                  and web build, and the live site's R2 game source
#   tools/staging.sh tunnel-setup  once: the Cloudflare tunnel (named by TUNNEL_NAME=...) and the DNS name
#   tools/staging.sh status        the server and the tunnel (systemd user services)
#   tools/staging.sh password      the testers' password, when it is closed
#
# The server and the tunnel run as nfs-classics-web@nfs4-webgl-staging and
# nfs-classics-web-tunnel@nfs4-webgl-staging (deploy/systemd/README.md); restart them with
# systemctl --user restart. Port and arguments: ~/.config/nfs-classics-web/nfs4-webgl-staging.env
# (deploy/systemd/site.env.example); without --open it is closed with a password page.
#
# The live site is never touched: its tunnel, game/, gen/, web/dist and
# build/ stay as they are. Game files: from R2 like the live site (web/game-source.json). A branch
# that changes them serves its own game/ folder instead: remove web/game-source.json, add
# --game game to the arguments and drop --open, so EA's files stay behind the password.
set -e
cd "$(dirname "$0")/.."
here=$(pwd)
main=$(cd "$(git rev-parse --git-common-dir)/.." && pwd)    # the main checkout (nfs4.xyz)
[ "$here" != "$main" ] || { echo "run this from the staging worktree, not the live checkout"; exit 1; }
env="$HOME/.config/nfs-classics-web/$(basename "$here").env"     # port and server arguments (deploy/systemd)
PORT=$(sed -n 's/^ARGS=\([0-9][0-9]*\).*/\1/p' "$env" 2>/dev/null || true)
HOST=staging.nfs4.xyz
NAME=${TUNNEL_NAME:-}                                      # staging's Cloudflare tunnel (tunnel-setup)
UNIT=nfs-classics-web@$(basename "$here")
TUNNEL=nfs-classics-web-tunnel@$(basename "$here")
cf="$main/build/bin/cloudflared"
cert="$main/build/cloudflare/home/.cloudflared/cert.pem"   # the nfs4.xyz login (docs/cloudflare.md)

case "$1" in
setup)
  # reflink copies (btrfs: no extra space until they change); never links, so a staging build
  # or a relift can't write into the live files
  for d in game gen .venv web/dist build/missing.txt; do
    [ -e "$d" ] || { mkdir -p "$(dirname "$d")"; cp -a --reflink=auto "$main/$d" "$d"; }
  done
  mkdir -p build/mods
  # the same game files as nfs4.xyz, from R2 (its CORS rule allows staging.nfs4.xyz: docs/r2.md)
  [ -e web/game-source.json ] || cp "$main/web/game-source.json" web/game-source.json
  echo "staging ready in $here (game files: $(cat web/game-source.json))"
  ;;
tunnel-setup)
  [ -n "$NAME" ] || { echo "name the tunnel: TUNNEL_NAME=<name> tools/staging.sh tunnel-setup"; exit 1; }
  [ -n "$PORT" ] || { echo "no port: put ARGS=<port> ... in $env first (deploy/systemd/site.env.example)"; exit 1; }
  mkdir -p build/cloudflare
  if [ ! -e build/cloudflare/credentials.json ]; then
    "$cf" tunnel --origincert "$cert" create --cred-file build/cloudflare/credentials.json "$NAME"
    chmod 600 build/cloudflare/credentials.json
  fi
  id=$(sed -n 's/.*"TunnelID": *"\([^"]*\)".*/\1/p' build/cloudflare/credentials.json)
  cat > build/cloudflare/config.yml <<EOF
tunnel: $id
credentials-file: $here/build/cloudflare/credentials.json

ingress:
  - hostname: $HOST
    service: http://127.0.0.1:$PORT
  - service: http_status:404
EOF
  "$cf" tunnel --origincert "$cert" route dns "$NAME" "$HOST"
  echo "tunnel $NAME ($id) -> $HOST -> 127.0.0.1:$PORT"
  echo "start it: systemctl --user enable --now $UNIT $TUNNEL (deploy/systemd/README.md)"
  ;;
status)
  systemctl --user --no-pager status "$UNIT" "$TUNNEL"
  ;;
server|tunnel)
  [ "$1" = server ] && u=$UNIT || u=$TUNNEL
  echo "the $1 runs under systemd: systemctl --user restart $u (logs: journalctl --user -u $u)"
  exit 1
  ;;
password)
  cat build/staging-password 2>/dev/null || echo "none yet: the server makes build/staging-password when it starts without --open"
  ;;
*)
  sed -n '2,/^set -e/p' "$0" | sed '$d; s/^# \{0,1\}//'
  exit 1
  ;;
esac
