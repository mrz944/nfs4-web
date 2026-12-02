# Public hosting at nfs4.xyz

Cloudflare terminates HTTPS and forwards requests through `cloudflared` to the local server
on its port (set in `~/.config/nfs-classics-web/<checkout>.env`). The tunnel carries the page, the WebAssembly
build, the lobby and the `/net` WebSocket relay. The server runs without `--game`: the game files
come from R2 (`docs/r2.md`, `web/game-source.json`), never from this machine.

## What is set up on this host

| | |
|---|---|
| Tunnel | `nfs4-web`, UUID `d2d5e212-767d-437c-9f3f-901e6b295452` |
| Config / credentials | `build/cloudflare/config.yml`, `build/cloudflare/credentials.json` (git-ignored, keep them) |
| Login for the nfs4.xyz zone | `build/cloudflare/home/.cloudflared/cert.pem` (separate from the nfs3 one in `~/.cloudflared`) |
| cloudflared | `build/bin/cloudflared`, official release 2026.10.7 (own copy) for setup; the tunnels run `~/.local/bin/cloudflared`. OpenSnitch needs an allow rule for these paths |

The server and the tunnel run as systemd user services, with the other games' sites and the
staging sites: `deploy/systemd/README.md` (ports, commands, a new host). In short:

```sh
systemctl --user restart nfs-classics-web@nfs4-webgl          # after ./build-web.sh or server changes
journalctl --user -u nfs-classics-web@nfs4-webgl -f           # its output
```

## Staging (staging.nfs4.xyz)

A test site for a branch, from a git worktree of this repository (`../nfs4-webgl-staging`):
its own tunnel `nfs4-staging`, its own port and its own data in that worktree's `build/`, apart from
production, run by `nfs-classics-web@nfs4-webgl-staging` and its tunnel service. `tools/staging.sh`
(run in the worktree) does the setup (reflink copies of `game/`, `gen/`, `.venv/`, `web/dist`,
and production's `web/game-source.json`), `tunnel-setup` (tunnel + DNS, with the nfs4.xyz login
above) and `password`. `serve.mjs --staging` puts a password page in front of everything (unless
`--open`), a STAGING ribbon on the page, noindex and private caching; without `--staging` the
server is unchanged. Staging takes the game files from R2 like the site; a branch that changes
them serves its own `game/` (`--game game`), and then always behind the password.

## DNS (one time)

```sh
HOME=$PWD/build/cloudflare/home build/bin/cloudflared tunnel login     # pick nfs4.xyz in the browser
build/bin/cloudflared tunnel --origincert build/cloudflare/home/.cloudflared/cert.pem route dns nfs4-web nfs4.xyz
```

Or in the dashboard: DNS → add `CNAME nfs4.xyz → d2d5e212-767d-437c-9f3f-901e6b295452.cfargotunnel.com`, proxied.

## Checks

```sh
curl -sI https://nfs4.xyz/ | grep -i cross-origin          # COOP same-origin, COEP require-corp
curl -s -o /dev/null -w '%{http_code}\n' https://nfs4.xyz/dist/nfs4.wasm
curl -s -o /dev/null -w '%{http_code}\n' https://nfs4.xyz/__dev/game-list   # must be 404: no game files public
```
