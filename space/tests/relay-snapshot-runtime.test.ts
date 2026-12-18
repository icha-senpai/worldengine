import { describe, expect, it, vi } from "vitest";
import { Timestamp, TimeDuration } from "spacetimedb";
import {
  createModuleTestHarness,
  TestAuth,
  TestClock,
} from "spacetimedb/server/test-utils";
import db, * as module from "../bitcraft/src/index";
import { CURRENT_REGIONS } from "../bitcraft/src/relay-trading";
import { RELAY_SNAPSHOT_REQUIRED } from "../bitcraft/src/relay-snapshot";
import { publishRelaySnapshot } from "../scripts/bitcraft-relay-collector";

const start = 1_800_000_000_000_000n;
const epoch = "test-native-1";
const nextEpoch = "test-native-2";
const iso = (micros: bigint) => new Date(Number(micros / 1000n)).toISOString();

function setup() {
  const test = createModuleTestHarness(db, module, {
    clock: new TestClock(new Timestamp(start)),
  });
  const owner = TestAuth.internal();
  const tx = <T>(run: Parameters<typeof test.withReducerTx<T>>[1]) =>
    test.withReducerTx(owner, run);
  tx((ctx) => {
    module.init(ctx, {});
    module.storageLease(ctx, { seconds: 300 });
    ctx.db.collectorIdentity.insert({ identity: ctx.sender });
  });
  const advance = (seconds: number) =>
    test.clock.advance(TimeDuration.fromMillis(seconds * 1000));
  const heartbeat = (regionId: number, generation = epoch, ready = true) =>
    tx((ctx) =>
      module.relayHeartbeat(ctx, {
        regionId,
        key: regionId ? `trading:${regionId}` : "empires:0",
        provider: "bitsync",
        epoch: generation,
        ready,
        rows: 1,
        error: ready ? "" : "Disconnected",
      }),
    );
  const read = () => test.procedureContextBuilder(owner).build();
  return { test, tx, advance, heartbeat, read };
}

describe("native relay snapshots", () => {
  it.each([
    {
      kind: "fish",
      regionId: 7,
      data: [{ entityId: "1", resourceId: 1110002, x: 1, z: 2 }],
      changed: [{ entityId: "1", resourceId: 1110002, x: 3, z: 2 }],
    },
    {
      kind: "empires",
      regionId: 0,
      data: {
        empires: [{ entityId: "1", name: "Old" }],
        settlements: [
          { entityId: "1", empireEntityId: "1", claimEntityId: "12" },
        ],
      },
      changed: { empires: [{ entityId: "1", name: "New" }], settlements: [] },
    },
  ])("refreshes $kind without rewriting unchanged payloads", (fixture) => {
    const { kind, regionId, data, changed } = fixture;
    const { test, tx, advance, heartbeat, read } = setup();
    const key = `directory:${kind}:${regionId}`;
    const publish = (value = data, generation = epoch, observedAt?: bigint) =>
      send(JSON.stringify(value), generation, observedAt);
    const send = (payload: string, generation = epoch, observedAt?: bigint) =>
      tx((ctx) =>
        module.ingestWorldDirectory(ctx, {
          kind,
          regionId,
          epoch: generation,
          payload,
          observedAt: observedAt ?? ctx.timestamp.microsSinceUnixEpoch,
        }),
      );
    const directory = () =>
      JSON.parse(
        regionId
          ? module.readFishLocations(read(), { regionId })
          : module.readEmpireDirectory(read(), {}),
      );

    heartbeat(regionId);
    tx((ctx) =>
      ctx.db.snapshot.insert({
        key,
        payload: JSON.stringify({ epoch, data }),
        updatedAt: start,
        expiresAt: start + 90_000_000n,
        refreshingUntil: 0n,
        retryAt: 0n,
        error: "",
      }),
    );
    expect(directory()).toMatchObject({
      data,
      updatedAt: iso(start),
      delayed: false,
    });
    send("");
    publish();
    expect(test.db.snapshot.key.find(key)).toBe(null);
    expect(test.db.refreshState.key.find(`cache|${key}`)).toBe(null);
    const entries = () => [...test.db.relaySnapshotEntry.scope.filter(key)];
    const original = entries();

    advance(30);
    heartbeat(regionId);
    send("");
    expect(entries()).toEqual(original);
    expect(() => publish(changed, epoch, start + 20_000_000n)).toThrow(
      "out of order",
    );
    advance(65);
    heartbeat(regionId);
    // The original snapshot timestamp has expired, but its refresh has not.
    expect(directory()).toMatchObject({
      data,
      updatedAt: iso(start + 30_000_000n),
      delayed: false,
    });
    advance(26);
    heartbeat(regionId);
    expect(directory()).toMatchObject({ data, delayed: true });

    const previousAt = String(start + 30_000_000n);
    const patch = JSON.stringify({
      baseAt: previousAt,
      upserts: changed,
      removed: regionId ? [] : ["s:1"],
    });
    expect(() =>
      send(
        JSON.stringify({
          baseAt: previousAt,
          upserts: changed,
          removed: [regionId ? "1" : "e:1"],
        }),
      ),
    ).toThrow("removals");
    expect(entries()).toEqual(original);
    send(patch);
    expect(entries()).not.toEqual(original);
    expect(() => send(patch)).toThrow(RELAY_SNAPSHOT_REQUIRED);
    expect(directory()).toMatchObject({ data: changed, delayed: false });
    heartbeat(regionId, epoch, false);
    expect(directory()).toMatchObject({ data: changed, delayed: true });
    heartbeat(regionId, nextEpoch);
    expect(directory()).toMatchObject({ data: changed, delayed: true });
    expect(() => publish(changed)).toThrow("generation");
    expect(() => send("", nextEpoch)).toThrow(RELAY_SNAPSHOT_REQUIRED);
    publish(changed, nextEpoch);
    expect(directory()).toMatchObject({ data: changed, delayed: false });
    expect(test.db.relaySnapshot.key.find(key)?.epoch).toBe(nextEpoch);
  });

  it("keeps open crafts fresh only after every region confirms its current data", () => {
    const { test, tx, advance, heartbeat, read } = setup();
    const regions = Object.keys(CURRENT_REGIONS).map(Number);
    const craft = {
      entityId: "1",
      regionId: 7,
      lockExpiresAt: 0,
      totalActionsRequired: 10,
      progress: 1,
    };
    const publish = (regionId: number, generation = epoch, progress = 1) =>
      send(
        regionId,
        generation,
        JSON.stringify(regionId === 7 ? [{ ...craft, progress }] : []),
      );
    const send = (regionId: number, generation: string, payload: string) =>
      tx((ctx) =>
        module.ingestOpenCrafts(ctx, {
          regionId,
          epoch: generation,
          payload,
          observedAt: ctx.timestamp.microsSinceUnixEpoch,
        }),
      );
    const crafts = () => JSON.parse(module.readOpenCrafts(read(), {}));

    for (const r of regions) {
      heartbeat(r);
      publish(r);
    }
    const original = [...test.db.relaySnapshotEntry.iter()];
    advance(30);
    for (const r of regions) {
      heartbeat(r);
      send(r, epoch, "");
    }
    expect([...test.db.relaySnapshotEntry.iter()]).toEqual(original);
    advance(65);
    for (const r of regions) heartbeat(r);
    expect(crafts()).toEqual({
      craftResults: [craft],
      updatedAt: iso(start + 30_000_000n),
    });

    heartbeat(7, nextEpoch);
    expect(crafts()).toMatchObject({
      error: expect.stringContaining("reconnect"),
    });
    expect(() => send(7, nextEpoch, "")).toThrow(RELAY_SNAPSHOT_REQUIRED);
    publish(7, nextEpoch);
    expect(crafts().craftResults).toEqual([craft]);
    const patch = (upserts: unknown[], removed: string[]) =>
      send(
        7,
        nextEpoch,
        JSON.stringify({
          baseAt: String(
            test.db.relaySnapshot.key.find("open-crafts:7")!.observedAt,
          ),
          upserts,
          removed,
        }),
      );
    advance(1);
    patch([{ ...craft, progress: 2 }], []);
    expect(crafts().craftResults).toEqual([{ ...craft, progress: 2 }]);
    advance(1);
    patch([], ["1"]);
    expect(crafts().craftResults).toEqual([]);

    advance(26);
    for (const r of regions) heartbeat(r, r === 7 ? nextEpoch : epoch);
    expect(crafts()).toMatchObject({
      error: expect.stringContaining("waiting"),
    });
  });

  it("rolls back an otherwise valid patch that exceeds the total scope budget", () => {
    const { test, tx, advance, heartbeat } = setup();
    const regionId = 7;
    const scope = "open-crafts:7";
    heartbeat(regionId);
    const craft = {
      entityId: "1",
      regionId,
      lockExpiresAt: 0,
      totalActionsRequired: 10,
      progress: 1,
      padding: "x".repeat(1_050_000),
    };
    const send = (value: unknown) =>
      tx((ctx) =>
        module.ingestOpenCrafts(ctx, {
          regionId,
          epoch,
          payload: JSON.stringify(value),
          observedAt: ctx.timestamp.microsSinceUnixEpoch,
        }),
      );
    send([craft]);
    advance(1);
    expect(() =>
      send({
        baseAt: String(start),
        upserts: [{ ...craft, entityId: "2" }],
        removed: [],
      }),
    ).toThrow("scope budget");
    expect(test.db.relaySnapshot.key.find(scope)?.observedAt).toBe(start);
    expect(
      [...test.db.relaySnapshotEntry.scope.filter(scope)].map((r) => r.entity),
    ).toEqual(["1"]);
  });

  it("ignores row order, sends only changed rows, and recovers a missing baseline", async () => {
    const { test, tx, advance, heartbeat } = setup();
    heartbeat(7);
    const send = vi.fn(async (payload: string) =>
      tx((ctx) =>
        module.ingestWorldDirectory(ctx, {
          kind: "fish",
          regionId: 7,
          epoch,
          payload,
          observedAt: ctx.timestamp.microsSinceUnixEpoch,
        }),
      ),
    );
    const data = [
      { entityId: "1", resourceId: 1110002, x: 1, z: 2 },
      { entityId: "2", resourceId: 1110002, x: 2, z: 3 },
    ];
    const payload = JSON.stringify(data);
    const firstInput = { epoch, data, observedAt: start };
    const first = await publishRelaySnapshot(
      undefined,
      "fish",
      firstInput,
      send,
    );
    expect(
      await publishRelaySnapshot(
        first,
        "fish",
        { ...firstInput, data: [...data].reverse() },
        send,
      ),
    ).toBe(first);
    expect(send.mock.calls).toEqual([[payload]]);
    const due = { ...first, at: first.at - 30_000 };
    advance(30);
    const secondInput = { ...firstInput, observedAt: start + 30_000_000n };
    const second = await publishRelaySnapshot(due, "fish", secondInput, send);
    expect(send.mock.calls).toEqual([[payload], [""]]);

    const changed = [{ ...data[0], x: 5 }];
    advance(1);
    await publishRelaySnapshot(
      second,
      "fish",
      { epoch, data: changed, observedAt: secondInput.observedAt + 1_000_000n },
      send,
    );
    expect(JSON.parse(send.mock.calls[2][0])).toEqual({
      baseAt: String(secondInput.observedAt),
      upserts: changed,
      removed: ["2"],
    });
    expect([
      ...test.db.relaySnapshotEntry.scope.filter("directory:fish:7"),
    ]).toHaveLength(1);

    // A collector that missed an acknowledgement does not patch the wrong base.
    await publishRelaySnapshot(
      second,
      "fish",
      { epoch, data: changed, observedAt: secondInput.observedAt + 1_000_000n },
      send,
    );
    expect(send.mock.calls[4]).toEqual([JSON.stringify(changed)]);

    const record = vi.fn(async (_payload: string) => {});
    await publishRelaySnapshot(
      first,
      "fish",
      { ...firstInput, epoch: nextEpoch },
      record,
    );
    expect(record.mock.calls).toEqual([[payload]]);
    const failed = vi.fn().mockRejectedValue(new Error("Database unavailable"));
    await expect(
      publishRelaySnapshot(due, "fish", secondInput, failed),
    ).rejects.toThrow("Database unavailable");
    expect(failed.mock.calls).toEqual([[""]]);
  });
});
