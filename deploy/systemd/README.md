# nfs-classics-web: the sites as systemd user services

The NFS2, NFS3 and NFS4 sites and their staging sites can run on one host as systemd user
services, one server and one Cloudflare tunnel per checkout. The same example files are in each
of the three repositories (`deploy/systemd/`). With user lingering on they start at boot without
a login, and systemd restarts any that stop.

The host's own configuration (ports, server arguments, paths) stays on the host, in
`~/.config/nfs-classics-web/` and `~/.config/systemd/user/`, never in the repositories.

## Units

- `nfs-classics-web@<checkout>.service`: `node web/serve.mjs $ARGS` in the checkout, with `ARGS`
  from `~/.config/nfs-classics-web/<checkout>.env` (`site.env.example`).
- `nfs-classics-web-tunnel@<checkout>.service`: `cloudflared tunnel --no-autoupdate --config
  build/cloudflare/config.yml run` in the same checkout. All tunnels use one copy of cloudflared,
  `~/.local/bin/cloudflared`; to update it, replace that file and restart the tunnels.
- `nfs-classics-web.target`: wanted by `default.target`, pulls in all of them at boot.

## Setting up

```sh
cd deploy/systemd
for f in *.service.example *.target.example; do cp "$f" ~/.config/systemd/user/"${f%.example}"; done
# in both .service files: /ABSOLUTE/PATH/TO -> the folder that holds the checkouts
mkdir -p ~/.config/nfs-classics-web
cp site.env.example ~/.config/nfs-classics-web/<checkout>.env     # one per checkout; set its ARGS
install -Dm755 ../../build/bin/cloudflared ~/.local/bin/cloudflared
loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable --now nfs-classics-web.target \
  nfs-classics-web@<checkout> nfs-classics-web-tunnel@<checkout>   # for each checkout
```

Each checkout needs its tunnel set up first (`docs/cloudflare.md`; staging: `tools/staging.sh
tunnel-setup`), with the server's port in `service: http://127.0.0.1:<port>` in its
`build/cloudflare/config.yml`.

## Everyday

```sh
systemctl --user restart nfs-classics-web@<checkout>          # a server, after ./build-web.sh or server changes
systemctl --user restart nfs-classics-web-tunnel@<checkout>   # its tunnel
journalctl --user -u nfs-classics-web@<checkout> -f           # a server's output
systemctl --user list-units 'nfs-classics-web*'               # all of them
```

Restarting a server drops its online rooms (they live in memory); players' laps, names and
stats are in the checkout's `build/` and stay.

## Changing a port or arguments

Edit `~/.config/nfs-classics-web/<checkout>.env`, then restart the server. A new port also needs:

- the tunnel's `build/cloudflare/config.yml` (`service: http://127.0.0.1:<port>`), then restart
  the tunnel;
- the game's R2 CORS rule (`docs/r2.md`), which lists `http://localhost:<port>` for the site's
  and the staging site's port.

A staging site runs with `--staging`; with `--open` as well it has no password page. Closed, the
password is in that checkout's `build/staging-password`. A staging branch that changes the game
files serves its own folder instead of R2: remove its `web/game-source.json`, add `--game game`,
and then always without `--open`, so the game files stay behind the password.
