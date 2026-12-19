import { describe, it, expect } from "vitest";
import {
  canonicalState,
  safeReplicaPath,
  snapshotReplicaIdentity,
  retainedStorageBytes,
  removeCompletedStorageExports,
  storageLimits,
} from "../scripts/bitcraft-storage";
import { mkdtemp, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tradingDelta } from "../scripts/bitcraft-trading-delta";
describe("bounded BitCraft storage", () => {
  it("keeps local defaults and accepts production storage limits", () => {
    expect(storageLimits({})).toEqual({
      targetBytes: 2_000_000_000,
      budgetBytes: 3_000_000_000,
    });
    expect(
      storageLimits({
        SPACE_STORAGE_TARGET_BYTES: "6000000000",
        SPACE_STORAGE_BUDGET_BYTES: "7000000000",
      }),
    ).toEqual({ targetBytes: 6_000_000_000, budgetBytes: 7_000_000_000 });
  });
  it("rejects invalid limits before the storage guard starts", () => {
    for (const value of [
      "",
      "0",
      "-1",
      "NaN",
      "Infinity",
      "1.5",
      "9007199254740992",
    ]) {
      expect(() =>
        storageLimits({ SPACE_STORAGE_TARGET_BYTES: value }),
      ).toThrow();
      expect(() =>
        storageLimits({ SPACE_STORAGE_BUDGET_BYTES: value }),
      ).toThrow();
    }
    expect(() =>
      storageLimits({ SPACE_STORAGE_TARGET_BYTES: "3000000000" }),
    ).toThrow();
    expect(() =>
      storageLimits({ SPACE_STORAGE_TARGET_BYTES: "6000000000" }),
    ).toThrow();
  });
  it("removes only completed exports and refuses pending recovery", async () => {
    const root = await mkdtemp(join(tmpdir(), "bitcraft-export-cleanup-"));
    const database = "space-bitcraft-tools";
    const binding = join(root, database + ".json");
    try {
      await writeFile(
        binding,
        JSON.stringify({ database, pending: { backup: "retained" } }),
      );
      await writeFile(join(root, database + "-123.json"), "state");
      await writeFile(join(root, database + "-123.json.sha256"), "hash");
      await writeFile(join(root, database + ".bundle.js"), "sealed");
      await writeFile(join(root, "space-bitcraft-checks-123.json"), "other");
      await expect(
        removeCompletedStorageExports(database, root),
      ).rejects.toThrow("unfinished rebuild");
      expect(await retainedStorageBytes(database, root)).toBeGreaterThan(10);
      await writeFile(binding, JSON.stringify({ database }));
      await removeCompletedStorageExports(database, root);
      expect((await readdir(root)).sort()).toEqual(
        [
          "space-bitcraft-checks-123.json",
          database + ".bundle.js",
          database + ".json",
        ].sort(),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("counts each database's artifacts independently", async () => {
    const root = await mkdtemp(join(tmpdir(), "bitcraft-budget-"));
    try {
      await Promise.all([
        writeFile(join(root, "space-bitcraft-tools.bundle.js"), "main"),
        writeFile(join(root, "space-bitcraft-tools.bundle.js.tmp"), "temp"),
        writeFile(join(root, "space-bitcraft-tools-123.json"), "backup"),
        writeFile(join(root, "space-bitcraft-checks.bundle.js"), "test"),
        writeFile(join(root, "space-bitcraft-checks.json"), "binding"),
        writeFile(join(root, "space-bitcraft-checks-456.json.sha256"), "hash"),
        writeFile(
          join(root, "space-bitcraft-checks-other.bundle.js"),
          "unrelated",
        ),
      ]);
      expect(await retainedStorageBytes("space-bitcraft-tools", root)).toBe(14);
      expect(await retainedStorageBytes("space-bitcraft-checks", root)).toBe(
        15,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("rejects unsafe replica targets", () => {
    for (const value of ["", "..", "../7", "7/other", "C:\\other", "7\\.."])
      expect(() => safeReplicaPath(value)).toThrow();
    expect(safeReplicaPath("7")).toMatch(/[\\/]replicas[\\/]7$/);
  });
  it("reads the same identity and checks the replica ID in V0 and V1 snapshots", () => {
    const header = Buffer.alloc(97);
    const identity = "c200" + "12".repeat(30);
    const replica = "9007199254740993";
    header.writeUInt32LE(4, 32);
    header.write("txyz", 36);
    Buffer.from(identity, "hex").reverse().copy(header, 41);
    header.writeBigUInt64LE(BigInt(replica), 73);
    for (const version of [0, 1]) {
      header[40] = version;
      expect(snapshotReplicaIdentity(header, replica)).toBe(identity);
      expect(() => snapshotReplicaIdentity(header, "9007199254740992")).toThrow(
        "Unrecognized replica snapshot format",
      );
    }
    expect(() =>
      snapshotReplicaIdentity(header.subarray(0, 90), replica),
    ).toThrow("Unrecognized replica snapshot format");
    header[40] = 2;
    expect(() => snapshotReplicaIdentity(header, replica)).toThrow(
      "Unrecognized replica snapshot format",
    );
    header[40] = 1;
    header.write("bad!", 36);
    expect(() => snapshotReplicaIdentity(header, replica)).toThrow(
      "Unrecognized replica snapshot format",
    );
  });
  it("compares every retained private field independent of iteration order", () => {
    const state = {
      version: 2,
      widget_profile: [
        { token: "a", owner: "first" },
        { token: "b", owner: "second" },
      ],
    };
    expect(canonicalState(state)).toBe(
      canonicalState({
        widget_profile: [...state.widget_profile].reverse(),
        version: 2,
      }),
    );
    expect(canonicalState(state)).not.toBe(
      canonicalState({
        ...state,
        widget_profile: [{ token: "a", owner: "second" }],
      }),
    );
  });
  it("sends removals and changed books without unchanged regional data", () => {
    const first = tradingDelta(undefined, {
      books: {
        "item:1": { sellOrders: [{ entityId: "10", quantity: 1 }] },
        "item:2": {},
      },
      stalls: [{ entityId: "5", orders: [] }],
    });
    const next = tradingDelta(first.next, {
      books: { "item:1": { sellOrders: [{ entityId: "10", quantity: 2 }] } },
      stalls: [],
    });
    expect(first.patch.reset).toBe(true);
    expect(next.patch.reset).toBe(false);
    expect(Object.keys(next.patch.books)).toEqual(["item:1"]);
    expect(next.patch.removedBooks).toEqual(["item:2"]);
    expect(next.patch.removedStalls).toEqual(["5"]);
    expect(tradingDelta(next.next, next.next).changed).toBe(false);
  });
  it("ignores order iteration changes", () => {
    const book = { sellOrders: [{ entityId: "10" }, { entityId: "20" }] };
    const first = tradingDelta(undefined, {
      books: { "item:1": book },
      stalls: [],
    });
    expect(
      tradingDelta(first.next, {
        books: { "item:1": { sellOrders: [...book.sellOrders].reverse() } },
        stalls: [],
      }).changed,
    ).toBe(false);
  });
});
