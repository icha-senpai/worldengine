# Fishbound through ServBay and Cloudflare Tunnel

Production now lives at `https://fishbound.ichaa.dev` on Linux. See
[Linux hosting](../../deploy/linux/README.md) for production publishing and service
management. ServBay's `Fishbound Public` entry forwards the old public website
to that domain. Its old `/auth/discord/` route remains on the local linker for
private development. `fishbound.test` stays on local Vite and the local database.
Set `LOCAL_DISCORD_BOT_ENABLED=false` in the PC's root `.env` to prevent the
Windows launchers from duplicating the production bot. The historical Windows
public-build workflow below only manages the PC copy; it does not publish Linux.

Public website: https://fish.ichaa.dev

ServBay has two Fishbound entries. `Fishbound` at fishbound.test is private Vite
development on 5174 and has no Cloudflare mapping. `Fishbound Public` at
fish.pub.test proxies the published Node server on 5173. Cloudflare maps
fish.ichaa.dev only to that Public entry. Other apps' tunnel mappings remain.
The canonical application origin and Discord login callback use the public HTTPS
hostname. Root .env holds native service settings; apps/web/.env holds development
website settings. Public settings are kept separately in `.local/public-web.env`
and copied into the published website's `.env`. Existing Discord secrets
were preserved and remain in ignored configuration files.

Private Vite on port 5174 uses `.svelte-kit`. Isolated proof Vite uses the
separate `.svelte-kit-proof` cache and must be the only proof instance on strict
port 5175. Pass proof URI, database, and account-link overrides only to that
child process; do not change private `.env` files or reuse generated files
between the caches.

When the existing local `fishbound-dev-local` database has been moved to
Dataverse Space's loopback server, set `SPACETIMEDB_URI=http://127.0.0.1:3100`
and `SPACETIMEDB_DATABASE=fishbound-dev-local` in the root `.env`. The local
launcher checks the existing database and passes that server URI to private
Vite as `FISHBOUND_DEV_DATABASE_URI`. When running Vite directly, set that
override yourself. Keep `PUBLIC_SPACETIMEDB_URI=wss://fishbound.test` and
`PUBLIC_SPACETIMEDB_DATABASE=fishbound-dev-local`. This does not change
production, isolated proof configuration, or the data itself.

## Services and routes

| Public route | Local service |
|---|---|
| `/` and website assets | Production adapter-node 6 server at 127.0.0.1:5173 |
| `/auth/discord/*` | Rust account-link service at 127.0.0.1:3001 |
| `/health/account-link` | Account-link `/health/ready` |
| `/v1/database/fishbound-dev-local/subscribe` | SpaceTimeDB WebSocket at 127.0.0.1:3127 |
| `/v1/identity/websocket-token` | SpaceTimeDB short-lived token exchange |

Other `/v1/` routes return 404. The public browser uses
`wss://fish.ichaa.dev` with database `fishbound-dev-local`; native services
continue connecting directly to loopback. NGINX forwards WebSocket upgrade
headers and keeps long-lived subscriptions open. Authentication routes disable
access logging so callback codes and short-lived WebSocket tokens are not logged.
The Public entry's source configuration is deploy/servbay-fishbound.conf.
Use ServBay's website editor/MCP to apply changes; its generated files are not
the configuration source.

## Browser suspension

A healthy connection stays open when its tab becomes hidden. If the browser
freezes the page, or a connection fails while hidden, Fishbound closes the SDK
connection and cancels retries while retaining the last displayed data. Brief
background resumes do not reconnect. Returning to a visible tab opens one fresh
connection using the same identity, reloads the selected view, and enables
actions only after subscriptions are ready. Pending actions are never replayed;
an uncertain result still requires checking the refreshed state. Page disposal
removes the lifecycle listeners. This requires no browser-setting changes.

Verify with `npm run test:connection-lifecycle`, `npm run test:subscriptions`,
`npm run check`, and `npm run build`.

## Double-click launchers

- start-fishbound.cmd starts the published website, private dev website, account linker, and bot.
- close-fishbound.cmd closes only those tracked game processes.
- restart-fishbound.cmd closes and starts those game processes.
- start-fishbound-dev.cmd, close-fishbound-dev.cmd and restart-fishbound-dev.cmd manage only private Vite development.
- publish-fishbound.cmd (or npm run web:publish) checks/builds, promotes the public copy and restarts only the published website.

The launchers leave shared ServBay/NGINX/cloudflared and the local database running.
With port 3100 configured, Start reuses the shared server and never starts a
second one. With port 3127 configured, Start can start an existing isolated
store with the official `spacetime.exe` but refuses to recreate a missing store.
It does not publish, reset, or migrate a database. Repeated Start calls
reuse tracked services; occupied untracked website/linker ports are left alone.
Process records and stdout/stderr logs live in ignored .local. PID, executable,
and process start time must match before a launcher stops a process.

Ordinary `npm run check` and `npm run build` validate the website and write only
the private working `apps/web/build` directory. They do not update the published
copy in `.runtime/published-web`. Use `publish-fishbound.cmd` when ready to publish:
it checks/builds with `.local/public-web.env`, stages a complete copy, stops only
the tracked public Node server, swaps the directories and verifies startup. A
failed startup restores the previous directory; successful publication removes
it. There are no dated releases or retained deployment backups. Routine Start
does not build or publish. `-UseExistingBuild` is a PowerShell bootstrap option
for an already verified build, not the normal publish workflow.

Use `npm run rust:build` for native
services. Close Fishbound, run `powershell -NoProfile -ExecutionPolicy Bypass
-File scripts/install-service-binaries.ps1`, and start Fishbound again. Native
programs run from `.runtime/bin`; Cargo `target` directories can be removed
without breaking service startup. The public Node server and its environment
snapshot run from `.runtime/published-web`; Vite uses `apps/web/.env`. This
hosting split does not create a second persistent game database or change the
public Discord callback. Existing isolated database proofs remain the path for
backend changes.
ServBay itself must be running with the Fishbound website and cloudflared enabled.

## Discord callback

In the application's Discord Developer Portal, open OAuth2, add this exact
redirect URI, and save:

    https://fish.ichaa.dev/auth/discord/callback

The account linker accepts the canonical `WEBSITE_URL` origin. To link from
private development as well, set `ACCOUNT_LINK_ALLOWED_ORIGINS=https://fishbound.test`
in the service `.env` and restart the account linker. Additional origins must be
explicit HTTPS origins (HTTP is allowed for loopback development only). The
verified OAuth session remembers its starting origin and returns there after
linking; the registered Discord callback remains the public URL above. Unknown
origins remain rejected.

The owner added this callback and enabled command registration. Both were
verified through Discord's API after restarting the services.
Do not enter the callback in Interactions Endpoint URL; this bot uses the Gateway.

The bot token was verified and matches DISCORD_CLIENT_ID; the native Gateway
reached "Discord adapter ready". DISCORD_REGISTER_COMMANDS is true. Discord's API
confirms all nine commands registered globally: /fish, /profile, /inventory,
/collection, /biome, /gear, /help, /daily and /shop. Startup refreshes this one
global set and cleans matching legacy guild copies in the configured servers.
Live /fish delivery and the complete OAuth consent/callback still need verification.

## Records projections

The Records page subscribes to public angler_standing and legendary_find alongside
species_record. Publishing the records update added these two tables without
altering existing tables or clearing the database. For another existing Fishbound
database, publish the current module first, then backfill with the deployment
owner's CLI identity:

    npx tsx scripts/backfill-records.ts fishbound-dev-local

The script connects to the isolated loopback server on 3127, reads public player
IDs, and calls the owner-only rebuild_player_records reducer once per player.
Repeated backfills are safe; totals come from durable player/progress/record
state, including fish no longer in inventory. No Discord token is needed.

## Unlimited fish storage

Casting has no inventory-capacity check. The old inventory_capacity column is
retained solely for schema compatibility and is ignored by gameplay. Fresh
databases seed it as zero. After updating an existing database, the owner can
clear its legacy value without altering catches, rules versions, or cooldowns:

    spacetime call --server http://127.0.0.1:3127 --no-config --yes fishbound-dev-local migrate_unlimited_inventory

This was applied to the running database. Kept counts remain accurate for casts
and sales; favorites, sale previews, and the 50-catch sale batch still apply.


Dockside Delivery update: `/daily` is the eighth handler. Command registration
refreshes the global list and the configured guild list, so direct guild visibility
and installations in other servers share the same supported commands. The local
module update adds private daily eligibility/receipt tables without resetting data.


Camp trader update: nine commands now register globally and in the configured
guild, including `/shop`. Public trader catalog/anonymous ownership views use
the existing restricted WebSocket route. The additive migration keeps player,
wallet, inventory, daily, and rod tables; owner activation seeds the offers and
runs the one-time visited-water licence transition. Restart uses the existing
tracked-process launcher and leaves ServBay/database/tunnel running.


October 5 command registration correction: Earlier visibility fixes created
direct registrations in The Magic Tree House and Kyeri's Cozy Kingdom alongside
the global list, which produced duplicate entries in Discord. The final policy
registers one global set only. DISCORD_GUILD_ID and DISCORD_GUILD_IDS now identify
legacy cleanup targets, trimmed and deduplicated; startup deletes only guild
commands whose name and type match a registered global command. Guild-only
commands are preserved. Earlier direct-registration notes above are historical.
