type Entity = { entityId: string };
export type RelaySnapshotData =
  Entity[] | { empires: Entity[]; settlements: Entity[] };
export type RelaySnapshotKind = "crafts" | "fish" | "empires";

export const RELAY_SNAPSHOT_REQUIRED = "A current relay snapshot is required.";
export const RELAY_SNAPSHOT_LIMITS = {
  crafts: { rows: 10_000, settlements: 0, chars: 2_000_000 },
  fish: { rows: 30_000, settlements: 0, chars: 4_000_000 },
  empires: { rows: 50_000, settlements: 40_000, chars: 4_000_000 },
};

export function relaySnapshotEntries(data: RelaySnapshotData) {
  const entries = new Map<string, string>();
  const add = (rows: Entity[], prefix = "") => {
    for (const row of rows) {
      const key = prefix + row.entityId;
      if (entries.has(key)) throw Error("Duplicate relay snapshot entity.");
      entries.set(key, JSON.stringify(row));
    }
  };
  if (Array.isArray(data)) add(data);
  else {
    add(data.empires, "e:");
    add(data.settlements, "s:");
  }
  return entries;
}

export function relaySnapshotData(
  kind: RelaySnapshotKind,
  entries: Iterable<readonly [string, string]>,
) {
  if (kind !== "empires")
    return Array.from(entries, ([, payload]) => JSON.parse(payload));
  const empires: Entity[] = [];
  const settlements: Entity[] = [];
  for (const [id, payload] of entries)
    (id.startsWith("s:") ? settlements : empires).push(JSON.parse(payload));
  return { empires, settlements };
}
