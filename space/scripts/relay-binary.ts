import { gunzipSync } from "node:zlib";
import WebSocket from "ws";
import {
  DbConnectionBuilder,
  DbConnectionImpl,
  schema,
  table,
  t,
} from "spacetimedb";

export const RELAY_FRAME_BYTES = 64_000_000;
export const RELAY_OPERATION_LIMIT = 300_000;
type Contract = { key: number[]; type: any };
export type RelayTableUpdate = {
  table_name: string;
  updates: { inserts: unknown[]; deletes: unknown[] }[];
};

function builder(type: any, name: string): any {
  if (type.Product)
    return t.object(
      name,
      Object.fromEntries(
        type.Product.elements.map((e: any, i: number) => [
          e.name || String(i),
          builder(e.type, `${name}_${i}`),
        ]),
      ),
    );
  if (type.Sum)
    return t.enum(
      name,
      Object.fromEntries(
        type.Sum.variants.map((e: any, i: number) => [
          e.name || String(i),
          builder(e.type, `${name}_${i}`),
        ]),
      ),
    );
  if (type.Array) return t.array(builder(type.Array, `${name}_array`));
  const factory = (t as any)[Object.keys(type)[0].toLowerCase()];
  if (!factory) throw Error("Unsupported binary relay type.");
  return factory();
}

// Generate an SDK read-only module from the same pinned contracts as JSON.
export function relayBinaryModule(
  contracts: Record<string, Contract>,
  names: string[],
  eventTable?: string,
) {
  const tables = Object.fromEntries(
    names.map((name) => {
      const contract = contracts[name];
      const columns = Object.fromEntries(
        contract.type.Product.elements.map((e: any, i: number) => {
          const column = builder(e.type, `Relay_${name}_${i}`);
          return [
            e.name || String(i),
            contract.key.includes(i) ? column.primaryKey() : column,
          ];
        }),
      );
      return [
        name,
        table({ name, event: name === eventTable }, t.row(columns)),
      ];
    }),
  );
  return {
    versionInfo: { cliVersion: "2.18.0" },
    tables: schema(tables).schemaType.tables,
    reducers: [],
    procedures: [],
  } as any;
}

export function decompressRelayFrame(frame: Buffer) {
  if (frame.length < 2 || frame.length > RELAY_FRAME_BYTES)
    throw Error("Invalid binary relay frame.");
  const body = frame.subarray(1);
  if (frame[0] === 0) return body;
  if (frame[0] === 2)
    return gunzipSync(body, { maxOutputLength: RELAY_FRAME_BYTES });
  throw Error("Unsupported binary relay compression.");
}

class RelayBinarySocket {
  private socket: WebSocket;
  private heartbeat?: ReturnType<typeof setInterval>;
  private awaitingPong = false;

  constructor(
    url: URL,
    database: string,
    private failed: (error: string) => void,
  ) {
    this.socket = new WebSocket(
      new URL(`/v1/database/${database}/subscribe?compression=Gzip`, url),
      "v2.bsatn.spacetimedb",
      {
        maxPayload: RELAY_FRAME_BYTES,
        perMessageDeflate: false,
        handshakeTimeout: 15000,
      },
    );
    this.socket.on("open", () => {
      this.heartbeat = setInterval(() => {
        if (this.awaitingPong) {
          this.failed("Relay transport heartbeat timed out.");
          return;
        }
        this.awaitingPong = true;
        this.socket.ping(undefined, undefined, (error) => {
          if (error) this.failed("Relay transport heartbeat failed.");
        });
      }, 30_000);
    });
    this.socket.on("pong", () => {
      this.awaitingPong = false;
    });
    this.socket.on("close", () => clearInterval(this.heartbeat));
  }

  get protocol() {
    return this.socket.protocol;
  }
  get readyState() {
    return this.socket.readyState;
  }
  send(message: Uint8Array) {
    this.socket.send(message);
  }
  close() {
    clearInterval(this.heartbeat);
    this.socket.terminate();
  }
  set onopen(fn: () => void) {
    this.socket.on("open", fn);
  }
  set onclose(fn: (e: { code: number; reason: string }) => void) {
    this.socket.on("close", (code, reason) =>
      fn({ code, reason: reason.toString() }),
    );
  }
  set onerror(fn: (e: { message: string; error: Error }) => void) {
    this.socket.on("error", (error) => fn({ message: error.message, error }));
  }
  set onmessage(fn: (e: { data: Uint8Array }) => void) {
    this.socket.on("message", (frame, isBinary) => {
      let data: Uint8Array;
      try {
        if (!isBinary || !Buffer.isBuffer(frame))
          throw Error("Invalid binary relay frame.");
        data = decompressRelayFrame(frame);
      } catch (error) {
        this.failed((error as Error).message);
        return;
      }
      fn({ data });
    });
  }
}

export function openBinaryRelay(
  host: string,
  database: string,
  contracts: Record<string, Contract>,
  names: string[],
  queries: string[],
  active: () => boolean,
  applied: (initial: boolean, tables: RelayTableUpdate[]) => void,
  fail: (error: string) => void,
) {
  const failed = (error: string) => {
    if (active()) fail(error);
  };
  let ready = false;
  let pending:
    | { id: string; count: number; tables: Map<string, RelayTableUpdate> }
    | undefined;
  const flush = () => {
    const tx = pending;
    pending = undefined;
    if (tx && active()) applied(false, [...tx.tables.values()]);
  };
  return new DbConnectionBuilder<any>(
    relayBinaryModule(contracts, names),
    (config) => new DbConnectionImpl<any>(config),
  )
    .withUri(host.replace(/^http/, "ws"))
    .withDatabaseName(database)
    .withCompression("gzip")
    .withWSFn(async (args) => {
      if (!active()) throw Error("Relay connection retired.");
      return new RelayBinarySocket(args.url, args.nameOrAddress, failed);
    })
    .onConnect((conn: any) => {
      if (!active()) {
        conn.disconnect();
        return;
      }
      for (const table_name of names) {
        const table = conn.db[table_name];
        const record = (ctx: any, deletes: unknown[], inserts: unknown[]) => {
          if (!active() || !ready || ctx.event.tag !== "Transaction") return;
          const id = String(ctx.event.id);
          if (pending && pending.id !== id) flush();
          if (!active()) return;
          if (!pending) {
            pending = { id, count: 0, tables: new Map() };
            queueMicrotask(flush);
          }
          pending.count += deletes.length + inserts.length;
          if (pending.count > RELAY_OPERATION_LIMIT) {
            pending = undefined;
            failed("Relay frame exceeded its operation cap.");
            return;
          }
          let group = pending.tables.get(table_name);
          if (!group) {
            group = { table_name, updates: [{ deletes: [], inserts: [] }] };
            pending.tables.set(table_name, group);
          }
          group.updates[0].deletes.push(...deletes);
          group.updates[0].inserts.push(...inserts);
        };
        table.onInsert((ctx: any, row: unknown) => record(ctx, [], [row]));
        table.onDelete((ctx: any, row: unknown) => record(ctx, [row], []));
        table.onUpdate((ctx: any, before: unknown, after: unknown) =>
          record(ctx, [before], [after]),
        );
      }
      conn
        .subscriptionBuilder()
        .onError(() => failed("Binary relay subscription refused."))
        .onApplied(() => {
          if (!active()) return;
          const rows = names.reduce(
            (n, name) => n + Number(conn.db[name].count()),
            0,
          );
          if (rows > RELAY_OPERATION_LIMIT) {
            failed("Relay frame exceeded its operation cap.");
            return;
          }
          ready = true;
          applied(
            true,
            names.map((table_name) => ({
              table_name,
              updates: [
                { inserts: [...conn.db[table_name].iter()], deletes: [] },
              ],
            })),
          );
        })
        .subscribe(queries);
    })
    .onConnectError((_ctx, error) =>
      failed(error?.message || "Binary relay connection failed."),
    )
    .onDisconnect(() => failed("Binary relay connection closed."))
    .build();
}
