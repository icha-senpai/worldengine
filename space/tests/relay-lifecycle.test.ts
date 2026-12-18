import { afterEach, expect, test, vi } from "vitest";
import pinned from "../scripts/relay-wire-contract.json";
const mocks = vi.hoisted(() => ({
  sockets: [] as any[],
  binary: [] as { active: () => boolean; update: Function; fail: Function }[],
  disconnect: vi.fn(),
}));
vi.mock("../scripts/relay-binary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../scripts/relay-binary")>()),
  openBinaryRelay: vi.fn(
    (_host, _database, _contracts, _names, _queries, active, update, fail) => {
      mocks.binary.push({ active, update, fail });
      return { disconnect: mocks.disconnect };
    },
  ),
}));
vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  class Socket extends EventEmitter {
    pongs = true;
    options: any;
    url: string;
    constructor(url: string, _protocol: string, options: any) {
      super();
      this.url = url;
      this.options = options;
      mocks.sockets.push(this);
    }
    addEventListener(name: string, callback: any) {
      this.on(name, callback);
    }
    send() {}
    ping(_data: any, _mask: any, callback: any) {
      if (this.pongs) this.emit("pong");
      callback();
    }
    terminate() {
      this.emit("close");
    }
  }
  return { default: Socket };
});
import { RelaySubscription, decodeRelayValue } from "../scripts/bitcraft-relay";
import {
  openBinaryRelay,
  type RelayTableUpdate,
} from "../scripts/relay-binary";
const relays: RelaySubscription[] = [];
function schemaType(type: any): any {
  if (type.Product)
    return {
      Product: {
        elements: type.Product.elements.map((e: any) => ({
          name: { some: e.name },
          algebraic_type: schemaType(e.type),
        })),
      },
    };
  if (type.Sum)
    return {
      Sum: {
        variants: type.Sum.variants.map((e: any) => ({
          name: { some: e.name },
          algebraic_type: schemaType(e.type),
        })),
      },
    };
  if (type.Array) return { Array: schemaType(type.Array) };
  return type;
}
async function relay(
  provider: "bitconnect" | "bitsync" = "bitconnect",
  transport?: "binary" | "json",
) {
  vi.useFakeTimers();
  const definition = pinned[provider].player_username_state;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        tables: [
          {
            name: "player_username_state",
            primary_key: definition.key,
            product_type_ref: 0,
          },
        ],
        typespace: { types: [schemaType(definition.type)] },
      }),
    })),
  );
  const failed = vi.fn(),
    changed = vi.fn();
  const subscription = new RelaySubscription(
    provider,
    8,
    ["SELECT * FROM player_username_state"],
    changed,
    failed,
    transport,
  );
  relays.push(subscription);
  await subscription.start();
  const socket = mocks.sockets.at(-1)!;
  socket?.emit("open");
  return { subscription, socket, failed, changed };
}
const initial = (socket: any, inserts: any[]) =>
  socket.emit("message", {
    data: JSON.stringify({
      InitialSubscription: {
        database_update: {
          tables: [
            {
              table_name: "player_username_state",
              updates: [{ inserts, deletes: [] }],
            },
          ],
        },
      },
    }),
  });
afterEach(() => {
  relays.splice(0).forEach((r) => r.stop());
  mocks.sockets.length = 0;
  mocks.binary.length = 0;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("BitCraftSync uses the binary mirror by default, with explicit JSON rollback", async () => {
  const { subscription } = await relay("bitsync");
  expect(fetch).toHaveBeenCalledWith(
    "https://relay.bitcraftsync.app:3008/v1/database/idc-8/schema?version=9",
    expect.any(Object),
  );
  expect(openBinaryRelay).toHaveBeenCalledWith(
    "https://relay.bitcraftsync.app:3008",
    "idc-8",
    pinned.bitsync,
    ["player_username_state"],
    ["SELECT * FROM player_username_state"],
    expect.any(Function),
    expect.any(Function),
    expect.any(Function),
  );
  expect(subscription.ready).toBe(false);
  expect(mocks.sockets).toHaveLength(0);
  const { socket, subscription: legacy } = await relay("bitsync", "json");
  expect(socket.url).toBe(
    "wss://relay.bitcraftsync.app:3008/v1/database/idc-8/subscribe?compression=None",
  );
  initial(socket, [["1", "Player"]]);
  expect(legacy.ready).toBe(true);
});

test("binary snapshots and updates normalize IDs, and reconnects clear the old generation", async () => {
  const { subscription, changed, failed } = await relay("bitsync");
  const table = "player_username_state";
  const id = 9_007_199_254_740_993n;
  const first = { entity_id: id, username: "First" };
  const removed = { entity_id: 2n, username: "Removed" };
  const replacement = { ...first, username: "New" };
  const batch = (
    inserts: unknown[],
    deletes: unknown[] = [],
  ): RelayTableUpdate[] => [
    { table_name: table, updates: [{ inserts, deletes }] },
  ];
  const gen = mocks.binary[0];
  gen.update(true, batch([first, removed]));
  expect(subscription.ready).toBe(true);
  expect(subscription.tables.get(table)?.get(String(id))).toEqual({
    entity_id: String(id),
    username: "First",
  });
  changed.mockClear();
  gen.update(false, batch([replacement], [first, removed]));
  expect(changed).toHaveBeenCalledTimes(1);
  expect([...subscription.tables.get(table)!.values()]).toEqual([
    { entity_id: String(id), username: "New" },
  ]);
  gen.fail("Binary relay connection closed.");
  expect(gen.active()).toBe(false);
  expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  expect(failed).toHaveBeenCalledWith("Binary relay connection closed.");
  expect(subscription.tables.size).toBe(0);
  await vi.advanceTimersByTimeAsync(3000);
  const recovered = mocks.binary[1];
  gen.update(true, batch([removed]));
  expect(subscription.ready).toBe(false);
  recovered.update(true, batch([replacement]));
  expect(subscription.ready).toBe(true);
  expect([...subscription.tables.get(table)!.keys()]).toEqual([String(id)]);
});
test("a missing regional database reports its HTTP status without publishing an empty snapshot", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: false, status: 404 })),
  );
  const failed = vi.fn(),
    changed = vi.fn();
  const subscription = new RelaySubscription(
    "bitconnect",
    7,
    ["SELECT * FROM player_username_state"],
    changed,
    failed,
  );
  relays.push(subscription);
  await subscription.start();
  expect(subscription.ready).toBe(false);
  expect(failed).toHaveBeenCalledWith(
    "Relay schema unavailable (HTTP 404; bitcraft-live-7).",
  );
  expect(changed).not.toHaveBeenCalled();
  expect(mocks.sockets).toHaveLength(0);
});

test("a quiet relay remains ready when transport pongs arrive", async () => {
  const { subscription, socket, failed } = await relay();
  initial(socket, [["1", "Player"]]);
  await vi.advanceTimersByTimeAsync(120000);
  expect(subscription.ready).toBe(true);
  expect(failed).not.toHaveBeenCalled();
  expect(socket.options.maxPayload).toBe(64_000_000);
  expect(socket.options.perMessageDeflate).toBe(false);
});
test("missing pong disconnects and releases cached rows", async () => {
  const { subscription, socket, failed } = await relay();
  initial(socket, [["1", "Player"]]);
  socket.pongs = false;
  await vi.advanceTimersByTimeAsync(60000);
  expect(subscription.ready).toBe(false);
  expect(subscription.tables.size).toBe(0);
  expect(failed).toHaveBeenCalledWith("Relay transport heartbeat timed out.");
});
test("oversized operation batches are rejected before row decoding", async () => {
  const { subscription, socket, failed, changed } = await relay();
  initial(socket, Array(300001).fill(["invalid width"]));
  expect(failed).toHaveBeenCalledWith(
    "Relay frame exceeded its operation cap.",
  );
  expect(changed).not.toHaveBeenCalled();
  expect(subscription.tables.size).toBe(0);
});
test("a malformed transaction releases state without publishing a partial frame", async () => {
  const { subscription, socket, failed, changed } = await relay();
  initial(socket, [["1", "Player"]]);
  changed.mockClear();
  socket.emit("message", {
    data: JSON.stringify({
      TransactionUpdateLight: {
        database_update: {
          tables: [
            {
              table_name: "player_username_state",
              updates: [{ inserts: [["2", "Valid"], ["bad"]], deletes: [] }],
            },
          ],
        },
      },
    }),
  });
  expect(failed).toHaveBeenCalledWith("Relay product width changed.");
  expect(changed).not.toHaveBeenCalled();
  expect(subscription.tables.size).toBe(0);
});
test("stopping cancels health and retry timers", async () => {
  const { subscription, socket, failed } = await relay();
  initial(socket, [["1", "Player"]]);
  subscription.stop();
  await vi.advanceTimersByTimeAsync(120000);
  expect(failed).not.toHaveBeenCalled();
  expect(subscription.tables.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

test("replacements and cancellations preserve correct row and memory accounting", async () => {
  const { subscription, socket } = await relay();
  initial(socket, [
    ["1", "First"],
    ["2", "Second"],
  ]);
  const before = (subscription as any).cachedBytes;
  socket.emit("message", {
    data: JSON.stringify({
      TransactionUpdateLight: {
        database_update: {
          tables: [
            {
              table_name: "player_username_state",
              updates: [
                {
                  deletes: [
                    ["1", "First"],
                    ["2", "Second"],
                  ],
                  inserts: [["1", "New"]],
                },
              ],
            },
          ],
        },
      },
    }),
  });
  expect([...subscription.tables.get("player_username_state")!.keys()]).toEqual(
    ["1"],
  );
  expect(
    subscription.tables.get("player_username_state")!.get("1")!.username,
  ).toBe("New");
  expect((subscription as any).cachedBytes).toBeLessThan(before);
  expect((subscription as any).rowBytes.size).toBe(1);
});

test("nested decoded values cannot exceed the shared frame budget", () => {
  expect(() =>
    decodeRelayValue(
      { Array: { Array: { U32: {} } } },
      [
        [1, 2],
        [3, 4],
      ],
      { remaining: 5 },
    ),
  ).toThrow("decoded node cap");
});
