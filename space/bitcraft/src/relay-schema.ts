import { table, t } from "spacetimedb/server";
export const relayBook = table(
  { name: "relay_book" },
  {
    key: t.string().primaryKey(),
    regionId: t.u32().index("btree"),
    itemKey: t.string().index("btree"),
    payload: t.string(),
  },
);
export const relayStall = table(
  { name: "relay_stall" },
  {
    key: t.string().primaryKey(),
    regionId: t.u32().index("btree"),
    payload: t.string(),
  },
);
export const relayRegion = table(
  { name: "relay_region" },
  {
    regionId: t.u32().primaryKey(),
    payload: t.string(),
    epoch: t.string(),
    observedAt: t.u64(),
  },
);
export const relayStatus = table(
  { name: "relay_status", public: true },
  {
    key: t.string().primaryKey(),
    provider: t.string(),
    regionId: t.u32(),
    epoch: t.string(),
    ready: t.bool(),
    heartbeatAt: t.u64(),
    observedAt: t.u64(),
    rows: t.u32(),
    error: t.string(),
  },
);
// Rebuildable read models, separate from the on-demand API response cache.
export const relaySnapshot = table(
  { name: "relay_snapshot" },
  {
    key: t.string().primaryKey(),
    epoch: t.string(),
    observedAt: t.u64(),
    rows: t.u32(),
    settlements: t.u32(),
    chars: t.u32(),
  },
);
export const relaySnapshotEntry = table(
  { name: "relay_snapshot_entry" },
  {
    key: t.string().primaryKey(),
    scope: t.string().index("btree"),
    entity: t.string(),
    payload: t.string(),
  },
);
