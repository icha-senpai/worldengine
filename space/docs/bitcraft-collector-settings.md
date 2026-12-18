# Proposal: a settings file for the BitCraft collector

**Status: proposed, not implemented.** The collector does not currently read `collector.json`. This proposal is about making collection easier to configure, not changing what production collects today.

## Why

The collector already supports settings for its database target, regions, watched players, transport, and storage limits. Those are mostly environment variables; production loads them from `space/.runtime/production-collector.env`. The feeds themselves are defined in code. Turning off a feature or narrowing its scope currently means figuring out which subscriptions, projections, and database reads depend on it.

Add a versioned `collector.json` that describes **what to collect**, not the SQL used to collect it. Keep credentials, database targets, storage limits, and emergency transport overrides in the existing operational configuration. Prefer a private, per-target settings file with a credential-free example in Git.

## Proposed settings

Start with an optional file for the BitCraftSync release collector. With no file, keep the current behavior and existing environment settings. With a file, its collection settings take precedence for the fields it owns; the preview should show any overridden environment values. Do not change legacy BITCONNECT or the storage-only worker in the first version.

Illustrative format, not a working configuration:

```json
{
  "version": 1,
  "regions": [7, 8, 9, 12, 13, 14, 17, 18, 19],
  "feeds": {
    "market": true,
    "barter": true,
    "openCrafts": true,
    "fishing": true,
    "empires": true,
    "claimRecording": true
  },
  "watchedPlayers": []
}
```

`watchedPlayers` would list optional always-watched player IDs as decimal strings. Normal short or extended watches requested by the app would keep their existing rules and caps. Future versions could expose named filter presets and bounded publication intervals after measuring their impact. For example, a fishing scope is a better setting than an arbitrary `WHERE` clause. Open Crafts must still distinguish preparation from removal; a setting should not silently change that rule.

## How the collector would use it

The code would map each enabled feature to the checked relay tables and queries it needs, combine requirements per region, and subscribe once to shared data. A table needed by any enabled feature stays in the plan until the last consumer is disabled.

- Turning off fishing removes its resource and location queries, not the entire regional connection.
- Turning off claim recording stops new claim-history writes but keeps claim labels and locations needed by market or crafts. It does not delete history.
- Global empire data and watched-player scopes keep their own requirements; enabling a regional feature does not imply a global or world-wide player watch.
- **Boss recording stays unchanged and independent** in the first version. Any change to its combat subscriptions needs a separate decision and validation during active encounters.

Keep schema checks, source authority, generation fences, protected storage leases, retention rules, and the definitions of public crafts, completion, and confirmed boss defeats in code.

## Validate before restarting

Add a read-only **check and preview** command before allowing the file to control startup. It should reject unsupported versions, unknown keys, invalid regions or player IDs, and settings that would leave an enabled feature without its prerequisites. It should print the effective feeds, regions, subscription queries, shared dependencies, and any features that will stop recording. It must not print credentials, open a write lease, start a second collector, or publish a module.

Use a controlled restart rather than hot reload. Validate before stopping the healthy worker, so a malformed edit leaves it running. A new worker should verify the configured relay schemas and start serving changed scopes only after a complete snapshot. Returning to the previous settings should require only a restart, not a database reset or history cleanup.

There is a prerequisite for independent feed and region switches: some reads currently expect all nine regions. Do not allow a setting that leaves a page waiting forever. Either make the affected read aware of configured coverage or reject that combination. Distinguish **disabled by configuration** from **reconnecting or stale**, and show any intentional recording gap rather than silently implying full coverage.

## Suggested implementation order

1. Define and validate the settings format, then add the preview. Compare the default plan against the current collector without changing any subscriptions.
2. Integrate the plan into the release collector. Test that disabling a feature removes only its queries and writes, preserves shared data, and leaves retained history untouched.
3. Test restart, incomplete snapshots, and rollback on a disposable database. Measure actual requests, connections, and traffic before adding more adjustable filters or intervals.

See [BitCraft storage and recovery](bitcraft-storage.md) for current safeguards and [the data reference](bitcraft-data-reference.md) for what each feed uses.
