import { RelaySubscription, type RelayChange } from "./bitcraft-relay";
import {
  claimHistoryChanges,
  claimHistoryQueries,
  ClaimHistoryProjection,
} from "./claim-history-projection";
import { CollectorCycle } from "./bitcraft-collector-cycle";
import type { DbConnection } from "../src/bindings/bitcraft";
import type { HistoryChange } from "../bitcraft/src/claim-history";
import {
  packClaimSupply,
  type ClaimSupply,
} from "../bitcraft/src/claim-supplies";

type Packet = {
  regionId: number;
  epoch: string;
  sequence: number;
  initial: boolean;
  complete: boolean;
  payload: string;
  observedAt: bigint;
};
type Scope = {
  supplies: Map<string, { supply: ClaimSupply | null; observedAt: bigint }>;
  supplyCache: Map<string, string>;
  relay: RelaySubscription;
  ownsRelay: boolean;
  projection: ClaimHistoryProjection;
  queue: Packet[];
  bytes: number;
  sequence: number;
  heartbeat: number;
  error: string;
};
export class ClaimHistoryCollector {
  private scopes = new Map<number, Scope>();
  private stopped = false;
  constructor(
    private conn: DbConnection,
    private epoch: string,
    private cycle: CollectorCycle,
  ) {}
  private generation(scope: Scope) {
    return `${this.epoch}-claims-${scope.relay.region}-${scope.relay.generation}`;
  }
  async start(region: number) {
    const relay = new RelaySubscription(
      "bitsync",
      region,
      claimHistoryQueries(),
      (initial, _tables, changes) => observer.changed(initial, changes),
      (error) => observer.failed(error),
    );
    const observer = this.attach(relay, true);
    await relay.start();
  }
  attach(relay: RelaySubscription, ownsRelay = false) {
    const region = relay.region;
    const scope: Scope = {
      supplies: new Map(),
      supplyCache: new Map(),
      relay,
      ownsRelay,
      projection: new ClaimHistoryProjection(),
      queue: [],
      bytes: 0,
      sequence: 0,
      heartbeat: 0,
      error: "",
    };
    this.scopes.set(region, scope);
    const failed = (error: string) => {
      scope.supplies.clear();
      scope.supplyCache.clear();
      scope.error = error;
      scope.queue = [];
      scope.bytes = 0;
      scope.projection.reset();
      void this.status(scope).catch(() => {});
    };
    return {
      changed: (initial: boolean, rows: RelayChange[]) => {
        if (this.stopped || (!initial && scope.error)) return;
        const relevant = initial ? [] : claimHistoryChanges(rows);
        if (!initial && !relevant.length) return;
        try {
          this.update(scope, initial, relevant);
        } catch (error) {
          if (ownsRelay) throw error;
          // A claim projection error must not retire market and craft data.
          // Collection resumes with a new complete regional snapshot.
          failed((error as Error).message);
        }
      },
      failed,
    };
  }
  private update(scope: Scope, initial: boolean, rows: RelayChange[]) {
    const region = scope.relay.region;
    if (initial) {
      scope.supplies.clear();
      scope.supplyCache.clear();
      scope.queue = [];
      scope.bytes = 0;
      scope.sequence = 0;
    }
    const changes = scope.projection.apply(initial, scope.relay.tables, rows);
    for (const [id, supply] of scope.projection.supplies(
      scope.relay.tables,
      initial,
      rows,
    )) {
      const signature = JSON.stringify(supply);
      if (
        (supply && scope.supplyCache.get(id) !== signature) ||
        (!supply && scope.supplyCache.has(id))
      ) {
        scope.supplies.set(id, {
          supply,
          observedAt: BigInt(Date.now()) * 1000n,
        });
        if (supply) scope.supplyCache.set(id, signature);
        else scope.supplyCache.delete(id);
      }
    }
    const batches: HistoryChange[][] = [];
    let batch: HistoryChange[] = [],
      bytes = 0;
    for (const change of changes) {
      const size = JSON.stringify(change).length;
      if (batch.length && (batch.length >= 200 || bytes + size > 900_000)) {
        batches.push(batch);
        batch = [];
        bytes = 0;
      }
      batch.push(change);
      bytes += size;
    }
    if (batch.length || initial) batches.push(batch);
    batches.forEach((batch, i) => {
      const payload = JSON.stringify(batch);
      scope.bytes += Buffer.byteLength(payload);
      scope.queue.push({
        regionId: region,
        epoch: this.generation(scope),
        sequence: ++scope.sequence,
        initial,
        complete: initial && i === batches.length - 1,
        payload,
        observedAt: BigInt(Date.now()) * 1000n,
      });
    });
    scope.error = "";
    if (scope.bytes > 16_000_000 || scope.queue.length > 2000) {
      scope.error =
        "Claim recording backlog exceeded its limit; reconnect required.";
      this.cycle.stop(scope.error);
    }
  }
  private async status(scope: Scope) {
    if (this.stopped) return;
    await this.cycle.wait(() =>
      this.conn.reducers.relayHeartbeat({
        key: `claims:${scope.relay.region}`,
        provider: "bitsync",
        regionId: scope.relay.region,
        epoch: this.generation(scope),
        ready: scope.relay.ready && !scope.error && !scope.queue.length,
        rows: [...scope.relay.tables.values()].reduce((n, t) => n + t.size, 0),
        error: scope.error.slice(0, 240),
      }),
    );
    scope.heartbeat = Date.now();
  }
  async flush() {
    if (this.stopped || this.cycle.stopped) return;
    for (const scope of this.scopes.values()) {
      const epoch = this.generation(scope);
      // Preserve each upstream transaction rather than collapsing changes into
      // the last state of a polling interval. Bound work and buffered payloads.
      for (
        let n = 0;
        n < 32 && scope.queue.length && epoch === this.generation(scope);
        n++
      ) {
        const packet = scope.queue[0];
        try {
          await this.cycle.wait(() =>
            this.conn.reducers.ingestClaimHistory(packet),
          );
          if (this.stopped) return;
          if (scope.queue[0] === packet) {
            scope.queue.shift();
            scope.bytes -= Buffer.byteLength(packet.payload);
          }
        } catch (error) {
          if (epoch !== this.generation(scope)) break;
          // Retire the generation on a failed write. The next baseline must
          // reconcile stored state and explicitly expose the recording gap.
          scope.error = (error as Error).message;
          console.error(
            `Claim history publication region ${scope.relay.region}: ${scope.error.slice(0, 240)}`,
          );
          this.cycle.stop("Claim recording publication failed; reconnecting.");
          throw error;
        }
      }
      if (
        epoch === this.generation(scope) &&
        !scope.queue.length &&
        scope.relay.ready &&
        scope.supplies.size
      ) {
        const entries = [...scope.supplies.entries()];
        for (let i = 0; i < entries.length; i += 200) {
          const batch = entries.slice(i, i + 200),
            observedAt = batch.reduce(
              (at, [_id, value]) =>
                value.observedAt > at ? value.observedAt : at,
              0n,
            );
          try {
            await this.cycle.wait(() =>
              this.conn.reducers.ingestClaimSupplies({
                regionId: scope.relay.region,
                epoch,
                observedAt,
                payload: JSON.stringify(
                  batch.map(([claimId, value]) =>
                    packClaimSupply(claimId, value.supply),
                  ),
                ),
              }),
            );
            if (this.stopped) return;
            if (epoch !== this.generation(scope)) break;
            for (const [id, value] of batch)
              if (scope.supplies.get(id) === value) scope.supplies.delete(id);
          } catch (error) {
            if (epoch !== this.generation(scope)) break;
            this.cycle.stop("Claim supply publication failed; reconnecting.");
            throw error;
          }
        }
      }
      if (Date.now() - scope.heartbeat >= 15000) await this.status(scope);
    }
  }
  stop() {
    this.stopped = true;
    for (const scope of this.scopes.values()) {
      if (scope.ownsRelay) scope.relay.stop();
      scope.queue = [];
      scope.supplies.clear();
      scope.supplyCache.clear();
      scope.projection.reset();
    }
    this.scopes.clear();
  }
}
