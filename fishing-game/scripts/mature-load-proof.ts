import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { dropProofReply } from '../../shared/proof-websocket';
import { coreQueries, viewQueries } from '../apps/web/src/lib/game/subscriptions';
import { DbConnection } from '../packages/generated/src';
import { rustTargetPath } from './rust-build.mjs';

const server = 'http://127.0.0.1:3127';
const database = `fishbound-proof-mature-${Date.now()}`;
const keep = process.argv.includes('--keep');
const browserState = '.local/mature-load-browser.json';
const build = rustTargetPath('mature-module');
const vanilla = resolve('.local/rust-artifacts/fishing_game_module.wasm');
const cli = process.platform === 'win32'
  ? resolve(process.env.LOCALAPPDATA!, 'SpacetimeDB/bin/2.16.3/spacetimedb-cli.exe') : 'spacetime';
const pathLiteral = (path: string) => JSON.stringify(resolve(path).replaceAll('\\', '/'));
const command = (args: string[]) => execFileSync(cli, [...args, '--server', server, '--no-config'], {
  encoding: 'utf8', windowsHide: true, timeout: 60_000, stdio: 'pipe',
});
const call = (reducer: string, ...args: string[]) => command(['call', database, reducer, ...args, '--yes']);
const publish = (path: string) => command(['publish', database, '--bin-path', path, '--delete-data=never', '--yes=skip-login']);
const metadata = () => fetch(`${server}/v1/database/${database}`, { signal: AbortSignal.timeout(10000) });
const connections: DbConnection[] = [];
async function connect(auto = false) {
  return new Promise<{ client: DbConnection; token: string }>((yes, no) => {
    const timeout = setTimeout(() => no(Error('Connection timed out')), 10000);
    const builder = DbConnection.builder().withUri(server).withDatabaseName(database);
    if (auto) builder.withAutomaticReconnect();
    connections.push(builder.onConnect((client, _identity, token) => {
      clearTimeout(timeout);
      yes({ client, token });
    }).onConnectError((_c, error) => {
      clearTimeout(timeout);
      no(error);
    }).build());
  });
}
async function until(check: () => boolean, label: string) {
  const stop = Date.now() + 10000;
  while (!check()) {
    assert.ok(Date.now() < stop, label);
    await sleep(20);
  }
}
function subscribe(client: DbConnection, queries: string[], onApplied?: () => void) {
  return new Promise<ReturnType<ReturnType<DbConnection['subscriptionBuilder']>['subscribe']>>((yes, no) => {
    const timeout = setTimeout(() => no(Error(`Subscription timed out: ${queries[0]}`)), 15000);
    const handle = client.subscriptionBuilder().onApplied(() => {
      clearTimeout(timeout);
      onApplied?.();
      yes(handle);
    }).onError(ctx => { clearTimeout(timeout); no(ctx.event); }).subscribe(queries);
  });
}
const journalQuery = { page: 1, pageSize: 50, sort: 'date', descending: true,
  search: '', biomeId: 0, rarity: '', outcome: '' };
const playerId = 8_100_000n;
let published = false;
let completed = false;
assert.equal((await metadata()).status, 404, 'Refusing to reuse a database');
try {
  await mkdir(build);
  const manifest = (await readFile('spacetimedb/Cargo.toml', 'utf8'))
    .replace('path = "../crates/game-rules"', `path = ${pathLiteral('crates/game-rules')}`)
    .replace('crate-type = ["cdylib"]', 'crate-type = ["cdylib"]\npath = "lib.rs"');
  await writeFile(resolve(build, 'Cargo.toml'), manifest + '\n[workspace]\n');
  await writeFile(resolve(build, 'Cargo.lock'), await readFile('spacetimedb/Cargo.lock'));
  const source = (await readFile('spacetimedb/src/lib.rs', 'utf8')).replace(/^mod (\w+);$/gm,
    (_, name) => `#[path = ${pathLiteral(`spacetimedb/src/${name}.rs`)}]\nmod ${name};`);
  await writeFile(resolve(build, 'lib.rs'), source + `\ninclude!(${pathLiteral('scripts/fixtures/mature-load.rs')});\n`);
  execFileSync('cargo', ['build', '--manifest-path', resolve(build, 'Cargo.toml'),
    '--target', 'wasm32-unknown-unknown', '--release', '--locked'], { stdio: 'inherit', windowsHide: true });
  const seededModule = rustTargetPath('wasm32-unknown-unknown/release/fishing_game_module.wasm');
  publish(seededModule);
  published = true;
  call('seed_mature_load', String(playerId), '5000', '20000');
  for (let i = 1; i < 100; i++) call('seed_mature_load', String(playerId + BigInt(i)), '100', '250');
  publish(vanilla);
  console.log(`Seeded ${database}: 100 anglers, 14900 kept specimens, 44750 journal entries; stock module restored.`);

  const { client: linker } = await connect();
  call('configure_service', JSON.stringify(linker.identity!.toHexString()), JSON.stringify({ accountLinker: {} }), 'true');
  const { client: player, token: playerToken } = await connect();
  await subscribe(player, ['SELECT * FROM my_link_challenge']);
  await player.reducers.beginLinkChallenge({});
  const challenge = [...player.db.myLinkChallenge.iter()][0];
  await linker.reducers.completeAccountLink({
    challengeId: challenge.challengeId, proof: challenge.proof, verifiedDiscordUserId: playerId,
  });
  await subscribe(player, coreQueries);
  const boundPlayer = [...player.db.myPlayer.iter()][0];
  assert.equal(boundPlayer.keptCount, 5000);
  const config = [...player.db.gameConfig.iter()][0];
  const version = config.version;
  for (const view of ['inventory', 'journal', 'records', 'anglers', 'quests', 'tideforge']) {
    globalThis.gc?.();
    const heap = process.memoryUsage().heapUsed;
    const start = performance.now();
    const handle = await subscribe(player, viewQueries(view, boundPlayer.playerId, version));
    const snapshotMs = performance.now() - start;
    let firstLookupMs: number | undefined;
    if (view === 'inventory' || view === 'quests' || view === 'tideforge') {
      assert.equal(player.db.myInventory.count(), 5000n);
      if (view === 'inventory') {
        const id = player.db.speciesDefinition.iter().next().value!.speciesId;
        const lookup = performance.now();
        assert.ok(player.db.speciesDefinition.speciesId.find(id));
        firstLookupMs = performance.now() - lookup;
      }
    }
    console.log(JSON.stringify({ view, snapshotMs, firstLookupMs, heapDelta: process.memoryUsage().heapUsed - heap }));
    if (view === 'journal') {
      for (const query of [journalQuery, { ...journalQuery, page: 200, sort: 'weight' },
        { ...journalQuery, sort: 'weight', search: 'fish' }]) {
        const start = performance.now();
        await player.reducers.selectJournal(query);
        const result = [...player.db.myJournal.iter()][0];
        assert.equal(result.totalEntries, 20000n);
        assert.ok(result.entries.length <= 50);
        console.log(JSON.stringify({ journal: query, elapsedMs: performance.now() - start, resultRows: result.entries.length }));
      }
    }
    await new Promise<void>(yes => handle.unsubscribeThen(() => yes()));
  }

  const { client: guest } = await connect();
  await subscribe(guest, ['SELECT * FROM my_inventory', 'SELECT * FROM my_journal']);
  assert.equal(guest.db.myInventory.count(), 0n);
  assert.equal(guest.db.myJournal.count(), 0n);
  const wire = dropProofReply();
  try {
    const { client: bot } = await connect(true);
    call('configure_service', JSON.stringify(bot.identity!.toHexString()), JSON.stringify({ discordAdapter: {} }), 'true');
    let applies = 0;
    await subscribe(bot, ['SELECT * FROM adapter_receipt'], () => { applies++; });
    const interactionId = ((BigInt(Date.now()) - 1420070400000n) << 22n) | 9n;
    await bot.reducers.selectDiscordPlayer({ discordUserId: playerId, displayName: 'Load Angler', interactionId });
    const args = { discordUserId: playerId, interactionId, channelId: 42n, guildId: undefined };
    wire.arm();
    const pending = assert.rejects(bot.reducers.fishFromDiscord(args), { name: 'UnknownCallResultError' });
    await until(() => [...player.db.myPlayer.iter()][0]?.completedCasts === boundPlayer.completedCasts + 1n,
      'The independent browser identity never saw the committed cast');
    await sleep(60);
    wire.cut();
    wire.restore();
    await pending;
    await until(() => applies === 2 && bot.db.adapterReceipt.count() === 1n, 'Receipt did not replay');
    await bot.reducers.fishFromDiscord(args);
    assert.equal([...player.db.myPlayer.iter()][0].completedCasts, boundPlayer.completedCasts + 1n);
    console.log('PASS: completed cast survived a suppressed reply and the same interaction did not cast twice.');
  } finally { wire.restore(); }
  if (keep) {
    await writeFile(browserState, JSON.stringify({ cookies: [], origins: [{
      origin: 'http://127.0.0.1:5191',
      localStorage: [{ name: `fishbound:${server}:${database}:identity`, value: playerToken }],
    }] }), { mode: 0o600 });
    console.log(`Synthetic browser session saved to ${browserState}.`);
  }
  completed = true;
} finally {
  for (const c of connections) c.disconnect();
  if (published && (!keep || !completed)) {
    command(['delete', database, '--yes']);
    assert.equal((await metadata()).status, 404);
  }
}
