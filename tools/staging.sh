#!/bin/sh
# Staging site: staging.nfs4.xyz, port 8085, its own data, kept out of search engines, closed
# with a password (or open, with R2 game files). Run from a staging worktree of this repository
# (~/DEV/nfs4-webgl-staging, on the branch under test). Each part is started by hand:
#
#   tools/staging.sh setup         once: reflink copies of the live game folder, lifted code, venv
#                                  and web build (the patch relifts nfs4.exe, so no links)
#   tools/staging.sh tunnel-setup  once: the Cloudflare tunnel "nfs4-staging" and the DNS name
#   tools/staging.sh server        the staging server (Ctrl+C stops it): closed with a password page,
#                                  since it serves the game files itself
#   tools/staging.sh server --open the same without the password (only with R2 game files, see below)
#   tools/staging.sh tunnel        the tunnel to it (Ctrl+C stops it)
#   tools/staging.sh password      the testers' password
#
# The live site is never touched: its tunnel (nfs4-web), port 8084, game/, gen/, web/dist and
# build/ stay as they are. Game files: staging serves its own game/ folder (--game), since the
# R2 bucket's CORS rule only allows nfs4.xyz (docs/r2.md). To use R2 instead, add
# https://staging.nfs4.xyz to that rule and copy ../nfs4-webgl/web/game-source.json here.
set -e
cd "$(dirname "$0")/.."
here=$(pwd)
main=$(cd "$(git rev-parse --git-common-dir)/.." && pwd)    # the main checkout (nfs4.xyz)
[ "$here" != "$main" ] || { echo "run this from the staging worktree, not the live checkout"; exit 1; }
PORT=8085
HOST=staging.nfs4.xyz
NAME=nfs4-staging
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
  echo "staging ready in $here (game files: its own game/ folder)"
  ;;
tunnel-setup)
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
  ;;
server)
  if [ -e web/game-source.json ]; then
    [ "$2" = "--open" ] && exec node web/serve.mjs "$PORT" --staging --open
    exec node web/serve.mjs "$PORT" --staging
  fi
  # the game files come from this server: never without the password (EA's files stay private)
  [ "$2" = "--open" ] && { echo "--open only with R2 game files (web/game-source.json): this server would hand out the game"; exit 1; }
  exec node web/serve.mjs "$PORT" --game game --staging
  ;;
tunnel)
  exec "$cf" tunnel --no-autoupdate --config build/cloudflare/config.yml run
  ;;
password)
  cat build/staging-password 2>/dev/null || echo "start the server once: it makes build/staging-password"
  ;;
*)
  sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
  exit 1
  ;;
esac
