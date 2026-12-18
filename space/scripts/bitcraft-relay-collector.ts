import { CollectorCycle } from "./bitcraft-collector-cycle";
import { ClaimHistoryCollector } from "./bitcraft-claim-history-collector";
import { claimHistoryQueries } from "./claim-history-projection";
import { BossCollector } from "./bitcraft-boss-collector";
import { tradingDelta } from "./bitcraft-trading-delta";
import {
  RelaySubscription,
  relayQueryTable,
  tradingQueries,
  type RelayChange,
} from "./bitcraft-relay";
import {
  assembleRelayTrading,
  CURRENT_REGIONS,
} from "../bitcraft/src/relay-trading";
import { catalogResponse } from "../bitcraft/src/catalog";
import {
  OpenCraftProgress,
  projectOpenCrafts,
} from "../bitcraft/src/open-crafts";
import {
  projectFishLocations,
  projectEmpireDirectory,
} from "../bitcraft/src/world-directories";
import {
  relaySnapshotData,
  relaySnapshotEntries,
  RELAY_SNAPSHOT_LIMITS,
  RELAY_SNAPSHOT_REQUIRED,
  type RelaySnapshotData,
  type RelaySnapshotKind,
} from "../bitcraft/src/relay-snapshot";
import { collectionKey } from "../bitcraft/src/collection";
import type { DbConnection } from "../src/bindings/bitcraft";
import type { CollectorDiagnostics } from "./collector-diagnostics";
type Watch = { resource: string; entityId: string; expiresAt: bigint };
type PublishedSnapshot = {
  entries: Map<string, string>;
  epoch: string;
  observedAt: bigint;
  at: number;
};
type Scope = {
  key: string;
  relay: RelaySubscription;
  dirty: boolean;
  revision: number;
  published: number;
  heartbeat: number;
  error: string;
  pending: boolean;
  playerId?: string;
  claims?: ReturnType<ClaimHistoryCollector["attach"]>;
  tradingTables?: Set<string>;
  playerReference?: { scope: Scope; username: string };
  trading?: ReturnType<typeof tradingDelta>["next"];
  tradingGeneration?: string;
  craftProgress?: OpenCraftProgress;
  crafts?: PublishedSnapshot;
  directory?: PublishedSnapshot;
};
export async function publishRelaySnapshot(
  previous: PublishedSnapshot | undefined,
  kind: RelaySnapshotKind,
  next: { epoch: string; data: RelaySnapshotData; observedAt: bigint },
  send: (payload: string) => Promise<void>,
) {
  const entries = relaySnapshotEntries(next.data);
  const full = () => send(JSON.stringify(next.data));
  if (previous?.epoch !== next.epoch) await full();
  else {
    const changed = [...entries].filter(
      ([id, row]) => previous.entries.get(id) !== row,
    );
    const removed = [...previous.entries.keys()].filter(
      (id) => !entries.has(id),
    );
    const dirty = changed.length > 0 || removed.length > 0;
    if (!dirty && Date.now() - previous.at < 30_000) return previous;
    const payload = dirty
      ? JSON.stringify({
          baseAt: String(previous.observedAt),
          upserts: relaySnapshotData(kind, changed),
          removed,
        })
      : "";
    if (payload.length > RELAY_SNAPSHOT_LIMITS[kind].chars) await full();
    else
      try {
        await send(payload);
      } catch (error) {
        if (
          !(error instanceof Error) ||
          error.message !== RELAY_SNAPSHOT_REQUIRED
        )
          throw error;
        await full();
      }
  }
  return {
    entries,
    epoch: next.epoch,
    observedAt: next.observedAt,
    at: Date.now(),
  };
}
export class NativeRelayCollector {
  private history?: ClaimHistoryCollector;
  private bosses?: BossCollector;
  private scopes = new Map<string, Scope>();
  private discovering = new Map<string, CollectorCycle>();
  private admitted = new Map<string, bigint>();
  private stopped = false;
  private lastDiscovery = new Map<string, number>();
  constructor(
    private conn: DbConnection,
    private epoch: string,
    private due: Map<string, number>,
    private diagnostics?: CollectorDiagnostics,
    private cycle = new CollectorCycle(),
    private tradingProvider: "bitconnect" | "bitsync" = "bitconnect",
    private shareRegional = process.env.BITCRAFT_SHARED_REGIONAL_RELAY !== "0",
  ) {}
  private generation(scope: Scope) {
    return `${this.epoch}-native-${scope.relay.generation}`;
  }
  private async status(scope: Scope) {
    if (this.stopped) return;
    await this.cycle.wait(() =>
      this.conn.reducers.relayHeartbeat({
        key: scope.key,
        provider: scope.relay.provider,
        regionId: scope.relay.region,
        epoch: this.generation(scope),
        ready: scope.relay.ready,
        rows: [...scope.relay.tables.values()].reduce((n, t) => n + t.size, 0),
        error: scope.error.slice(0, 240),
      }),
    );
    scope.heartbeat = Date.now();
  }
  private add(
    key: string,
    provider: "bitconnect" | "bitsync",
    region: number,
    queries: string[],
    playerId?: string,
  ) {
    const scope: Scope = {
      key,
      relay: null!,
      dirty: false,
      revision: 0,
      published: 0,
      heartbeat: 0,
      error: "",
      pending: false,
      playerId,
    };
    scope.relay = new RelaySubscription(
      provider,
      region,
      queries,
      (initial, tables, changes) => {
        scope.claims?.changed(initial, changes);
        if (
          scope.craftProgress &&
          (initial || tables.includes("progressive_action_state"))
        ) {
          const rows = scope.relay.tables.get("progressive_action_state")!;
          if (initial) scope.craftProgress.reset(rows);
          else {
            const at = Date.now();
            const ids = new Set(
              changes
                .filter(({ table }) => table === "progressive_action_state")
                .map(({ row }) => String(row.entity_id)),
            );
            for (const id of ids)
              scope.craftProgress.observe(id, rows.get(id), at);
          }
        }
        if (scope.claims)
          this.refreshSharedCraftWatches(scope, initial, changes);
        if (
          initial ||
          !scope.tradingTables ||
          tables.some((table) => scope.tradingTables!.has(table))
        ) {
          scope.dirty = true;
          scope.revision++;
          scope.error = "";
        }
        if (!initial && playerId) {
          if (tables.includes("inventory_state"))
            this.due.set(
              collectionKey("relayInventories", `player/${playerId}/inventory`),
              0,
            );
          if (
            tables.some((t) =>
              ["passive_craft_state", "progressive_action_state"].includes(t),
            )
          )
            this.due.set(
              collectionKey("relayCrafts", `player/${playerId}/crafts`),
              0,
            );
        }
      },
      (error) => {
        if (this.stopped) return;
        scope.claims?.failed(error);
        this.diagnostics?.event(
          "relay-error",
          new Error(error),
          scope.relay.region,
        );
        scope.error = error;
        scope.dirty = false;
        scope.published = 0;
        scope.trading = undefined;
        scope.tradingGeneration = undefined;
        scope.craftProgress?.reset(new Map());
        if (playerId)
          void this.cycle
            .wait(() =>
              this.conn.reducers.collectionFailure({
                key: collectionKey("relaySkills", `player/${playerId}/skills`),
              }),
            )
            .catch(() => {});
        console.error(`Native relay ${key}: ${error}`);
        void this.status(scope).catch(() => {});
      },
    );
    this.scopes.set(key, scope);
    return scope;
  }
  private refreshSharedCraftWatches(
    regional: Scope,
    initial: boolean,
    changes: RelayChange[],
  ) {
    const invalidate = (scope?: Scope) => {
      if (scope?.playerId && scope.playerReference?.scope === regional)
        this.due.set(
          collectionKey("relayCrafts", `player/${scope.playerId}/crafts`),
          0,
        );
    };
    if (initial) {
      for (const scope of this.scopes.values()) invalidate(scope);
      return;
    }
    for (const { table, row } of changes)
      if (table === "progressive_action_state")
        invalidate(this.scopes.get(`player:${row.owner_entity_id}`));
  }
  private addRegion(region: number) {
    const queries = tradingQueries(this.tradingProvider);
    const shared = this.shareRegional && this.tradingProvider === "bitsync";
    const scope = this.add(
      `trading:${region}`,
      this.tradingProvider,
      region,
      shared ? [...queries, ...claimHistoryQueries(queries)] : queries,
    );
    scope.craftProgress = new OpenCraftProgress();
    if (shared) {
      scope.tradingTables = new Set(queries.map(relayQueryTable));
      scope.claims = this.history!.attach(scope.relay);
    }
    return scope;
  }
  async start() {
    this.history = new ClaimHistoryCollector(this.conn, this.epoch, this.cycle);
    this.bosses = new BossCollector(this.conn, this.epoch, this.cycle);
    const configured = (
      process.env.BITCRAFT_RELAY_REGIONS ??
      Object.keys(CURRENT_REGIONS).join(",")
    )
      .split(",")
      .map(Number);
    if (!configured.length || configured.some((r) => !CURRENT_REGIONS[r]))
      throw Error("Configure only current region IDs for native relays.");
    for (const region of [...new Set(configured)]) {
      if (this.stopped) break;
      const scope = this.addRegion(region);
      await scope.relay.start();
      if (!this.stopped && !scope.claims) await this.history.start(region);
      if (!this.stopped) await this.bosses.start(region);
      // Stagger connection handshakes; each scope still waits for a complete Applied.
      await new Promise((r) => setTimeout(r, 350));
    }
    if (!this.stopped && this.tradingProvider === "bitsync") {
      const scope = this.add("empires:0", "bitsync", 0, [
        "SELECT * FROM empire_state",
        "SELECT * FROM empire_settlement_state",
      ]);
      await scope.relay.start();
    }
  }
  private async player(id: string) {
    if (
      this.stopped ||
      this.cycle.stopped ||
      this.discovering.has(id) ||
      Date.now() < (this.lastDiscovery.get(id) ?? 0)
    )
      return;
    const discovery = new CollectorCycle();
    this.discovering.set(id, discovery);
    this.lastDiscovery.set(id, Date.now() + 60000);
    try {
      const response = await discovery.wait(
        () =>
          this.cycle.wait(
            () =>
              this.conn.procedures.requestData({
                resource: "relayPlayer",
                id,
                query: "",
                page: 1,
                options: '{"collector":true}',
              }),
            15000,
          ),
        15000,
      );
      if (!response.payload || response.error)
        throw Error("Player region resolution delayed.");
      const player = JSON.parse(response.payload),
        region = Number(player.region ?? player.regionId);
      if (!CURRENT_REGIONS[region])
        throw Error("Player region is outside current regions.");
      if (
        this.stopped ||
        discovery.stopped ||
        (this.admitted.get(id) ?? 0n) / 1000n <= BigInt(Date.now())
      )
        return;
      const previous = this.scopes.get(`player:${id}`);
      const name =
        typeof player.username === "string" ? player.username.trim() : "";
      if (previous?.relay.region === region) {
        if (name && previous.playerReference)
          previous.playerReference.username = name;
        return;
      }
      previous?.relay.stop();
      const regional = this.scopes.get(`trading:${region}`);
      // Keep the narrow player cache independent if its region isn't shared or
      // discovery can't provide a name while the regional mirror reconnects.
      const shared = regional?.claims && name ? regional : undefined;
      const scope = this.add(
        `player:${id}`,
        "bitsync",
        region,
        [
          ...(!shared
            ? [`SELECT * FROM player_username_state WHERE entity_id = ${id}`]
            : []),
          `SELECT * FROM player_state WHERE entity_id = ${id}`,
          `SELECT * FROM experience_state WHERE entity_id = ${id}`,
          `SELECT * FROM inventory_state WHERE player_owner_entity_id = ${id}`,
          ...(!shared
            ? [
                `SELECT * FROM progressive_action_state WHERE owner_entity_id = ${id}`,
              ]
            : []),
          `SELECT * FROM passive_craft_state WHERE owner_entity_id = ${id}`,
        ],
        id,
      );
      if (shared) scope.playerReference = { scope: shared, username: name };
      await scope.relay.start();
    } catch (error) {
      if (this.stopped || !this.admitted.has(id)) return;
      // The SDK cannot cancel an individual pending procedure. Retire its
      // connection on timeout instead of accumulating abandoned callbacks.
      if (
        discovery.stopped &&
        String(discovery.signal.reason?.message).includes("timed out")
      ) {
        this.cycle.stop("Player discovery timed out; reconnecting.");
      }
      console.error(
        `Native player discovery delayed: ${(error as Error).message}`,
      );
    } finally {
      if (this.discovering.get(id) === discovery) this.discovering.delete(id);
    }
  }
  async tick(watches: Watch[]) {
    if (this.stopped || this.cycle.stopped) return;
    await this.history?.flush();
    await this.bosses?.flush();
    const candidates = new Map<string, bigint>();
    for (const w of watches) {
      if (
        w.expiresAt / 1000n <= BigInt(Date.now()) ||
        !/^relay(Player|Skills|Inventories|Housing|Crafts|Session)$/.test(
          w.resource,
        ) ||
        !/^\d{1,24}$/.test(w.entityId)
      )
        continue;
      candidates.set(
        w.entityId,
        w.expiresAt > (candidates.get(w.entityId) ?? 0n)
          ? w.expiresAt
          : candidates.get(w.entityId)!,
      );
    }
    // Preserve admitted users while active so reordered watches cannot grow fan-out.
    const selected = [
      ...new Set([...this.admitted.keys(), ...candidates.keys()]),
    ]
      .filter((id) => candidates.has(id))
      .slice(0, 30);
    this.admitted = new Map(selected.map((id) => [id, candidates.get(id)!]));
    // Close removed sockets synchronously before discovery or any awaited status.
    for (const [key, scope] of this.scopes) {
      if (scope.playerId && !this.admitted.has(scope.playerId)) {
        scope.relay.stop();
        this.scopes.delete(key);
      }
    }
    for (const [id, discovery] of this.discovering)
      if (!this.admitted.has(id)) discovery.stop("Player watch expired.");
    for (const id of this.lastDiscovery.keys())
      if (!this.admitted.has(id)) this.lastDiscovery.delete(id);
    for (const id of selected) void this.player(id);
    for (const [key, scope] of this.scopes) {
      if (scope.playerId && !this.admitted.has(scope.playerId)) {
        scope.relay.stop();
        this.scopes.delete(key);
        continue;
      }
      if (scope.pending) continue;
      const due =
        scope.relay.ready &&
        ((scope.dirty && Date.now() - scope.published >= 3000) ||
          Date.now() - scope.published >= (scope.playerId ? 10000 : 30000));
      if (due || Date.now() - scope.heartbeat >= 15000) {
        scope.pending = true;
        try {
          await this.status(scope);
          if (this.stopped) return;
          if (due && scope.relay.ready) {
            const revision = scope.revision,
              generation = this.generation(scope),
              observedAt = BigInt(Date.now()) * 1000n;
            if (scope.key === "empires:0") {
              await this.publishDirectory(scope, generation, observedAt);
            } else if (scope.playerId) {
              const id = scope.playerId,
                experience = scope.relay.tables
                  .get("experience_state")
                  ?.get(id),
                reference = scope.playerReference,
                liveName = reference?.scope.relay.tables
                  .get("player_username_state")
                  ?.get(id)?.username,
                username = reference
                  ? { entity_id: id, username: liveName || reference.username }
                  : scope.relay.tables.get("player_username_state")?.get(id),
                state = scope.relay.tables.get("player_state")?.get(id);
              if (!experience || !username || !state)
                throw Error("Complete player XP snapshot is unavailable.");
              if (reference && liveName) reference.username = liveName;
              const stacks = experience.experience_stacks ?? [];
              const payload = {
                player: { ...state, ...username, region: scope.relay.region },
                // The HTTP craft list omits timestamps/status. Preserve the live
                // state alongside the existing player subscription for timers.
                passiveCrafts: [
                  ...(scope.relay.tables.get("passive_craft_state")?.values() ??
                    []),
                ],
                skills: stacks.map((s: any) => ({
                  skill_id: Number(s["0"] ?? s.skill_id),
                  xp: Number(s["1"] ?? s.quantity),
                })),
              };
              await this.cycle.wait(() =>
                this.conn.reducers.ingestCollection({
                  key: collectionKey("relaySkills", `player/${id}/skills`),
                  source: "relay",
                  epoch: generation,
                  payload: JSON.stringify(payload),
                  observedAt,
                }),
              );
              if (this.stopped) return;
              this.due.set(
                collectionKey("relaySkills", `player/${id}/skills`),
                Date.now() + 15000,
              );
            } else {
              const data = assembleRelayTrading(
                scope.relay.tables,
                scope.relay.region,
                (kind, id) => catalogResponse("item-info", `${kind}:${id}`, ""),
              );
              const delta = tradingDelta(
                scope.tradingGeneration === generation
                  ? scope.trading
                  : undefined,
                data,
              );
              if (delta.changed) {
                this.diagnostics?.event(
                  "relay-publication",
                  undefined,
                  scope.relay.region,
                );
                await this.cycle.wait(() =>
                  this.conn.reducers.ingestRelayTrading({
                    regionId: scope.relay.region,
                    epoch: generation,
                    payload: JSON.stringify(delta.patch),
                    observedAt,
                  }),
                );
                if (this.stopped) return;
                scope.trading = delta.next;
                scope.tradingGeneration = generation;
              }
              if (!scope.relay.ready || this.generation(scope) !== generation)
                continue;
              const tables = this.rows(scope, [
                "progressive_action_state",
                "building_state",
                "claim_state",
                "claim_local_state",
                "player_username_state",
                ...(scope.relay.tables.has("public_progressive_action_state")
                  ? ["public_progressive_action_state"]
                  : []),
              ]);
              if (scope.craftProgress)
                tables.progressive_action_state =
                  scope.craftProgress.visibleRows(
                    tables.progressive_action_state,
                  );
              const ids = [
                ...new Set(
                  (tables.progressive_action_state ?? [])
                    .filter((row) => !row.preparation)
                    .map((row) => String(row.recipe_id)),
                ),
              ];
              const recipes = {};
              for (let i = 0; i < ids.length; i += 128)
                Object.assign(
                  recipes,
                  catalogResponse(
                    "craft-recipes",
                    ids.slice(i, i + 128).join(","),
                    "",
                  ),
                );
              const craftSnapshotAt = Date.now();
              const crafts = projectOpenCrafts(
                tables,
                scope.relay.region,
                recipes,
                "",
                craftSnapshotAt,
                true,
              );
              scope.crafts = await publishRelaySnapshot(
                scope.crafts,
                "crafts",
                {
                  epoch: generation,
                  observedAt: BigInt(craftSnapshotAt) * 1000n,
                  data: crafts,
                },
                (payload) =>
                  this.cycle.wait(() =>
                    this.conn.reducers.ingestOpenCrafts({
                      regionId: scope.relay.region,
                      epoch: generation,
                      payload,
                      observedAt: BigInt(craftSnapshotAt) * 1000n,
                    }),
                  ),
              );
              if (scope.relay.provider === "bitsync")
                await this.publishDirectory(scope, generation, observedAt);
            }
            scope.published = Date.now();
            scope.dirty = scope.revision !== revision;
          }
        } catch (error) {
          if (this.stopped || this.cycle.stopped) return;
          scope.error = (error as Error).message;
          console.error(`Native relay publication ${key}: ${scope.error}`);
          if (scope.playerId)
            await this.cycle
              .wait(() =>
                this.conn.reducers.collectionFailure({
                  key: collectionKey(
                    "relaySkills",
                    `player/${scope.playerId}/skills`,
                  ),
                }),
              )
              .catch(() => {});
        } finally {
          scope.pending = false;
        }
      }
    }
  }
  private rows(scope: Scope, tables: string[]) {
    return Object.fromEntries(
      tables.map((name) => [
        name,
        [...(scope.relay.tables.get(name)?.values() ?? [])],
      ]),
    );
  }
  private async publishDirectory(
    scope: Scope,
    generation: string,
    observedAt: bigint,
  ) {
    const kind = scope.key === "empires:0" ? "empires" : "fish";
    const data =
      kind === "empires"
        ? projectEmpireDirectory(
            this.rows(scope, ["empire_state", "empire_settlement_state"]),
          )
        : projectFishLocations(
            this.rows(scope, ["resource_state", "location_state"]),
          );
    scope.directory = await publishRelaySnapshot(
      scope.directory,
      kind,
      { epoch: generation, observedAt, data },
      (body) =>
        this.cycle.wait(() =>
          this.conn.reducers.ingestWorldDirectory({
            kind,
            regionId: scope.relay.region,
            epoch: generation,
            payload: body,
            observedAt,
          }),
        ),
    );
  }
  owns(resource: string, id: string) {
    const scope = this.scopes.get(`player:${id}`);
    return (
      resource === "relaySkills" &&
      Boolean(scope?.relay.ready && scope.published && !scope.error)
    );
  }
  stop() {
    this.stopped = true;
    this.history?.stop();
    this.bosses?.stop();
    this.cycle.stop("Native collector stopped.");
    for (const discovery of this.discovering.values())
      discovery.stop("Native collector stopped.");
    this.discovering.clear();
    this.admitted.clear();
    this.lastDiscovery.clear();
    for (const scope of this.scopes.values()) scope.relay.stop();
    this.scopes.clear();
  }
}
