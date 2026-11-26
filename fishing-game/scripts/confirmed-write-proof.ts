import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DbConnection } from '../packages/generated/src';

const bin = join(process.env.LOCALAPPDATA!, 'SpacetimeDB/bin/2.16.3');
const database = `fishbound-proof-confirmed-${Date.now()}`;
const root = await mkdtemp(resolve('.local/confirmed-write-'));
let child: ChildProcess | undefined;
let connection: DbConnection | undefined;

async function stop() {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }
}

try {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address() as { port: number };
  await new Promise<void>((yes, no) => reservation.close(error => error ? no(error) : yes()));
  const server = `http://127.0.0.1:${port}`;
  async function start() {
    const proc = spawn(join(bin, 'spacetimedb-standalone.exe'), [
      'start', '--listen-addr', `127.0.0.1:${port}`, '--data-dir', join(root, 'data'),
      '--jwt-pub-key-path', join(root, 'id.pub'), '--jwt-priv-key-path', join(root, 'id'),
    ], { cwd: root, stdio: 'ignore', windowsHide: true });
    child = proc;
    await once(proc, 'spawn');
    for (let i = 0; i < 100; i++) {
      assert.equal(proc.exitCode, null, 'Isolated standalone exited before readiness');
      const response = await fetch(`${server}/v1/ping`, { signal: AbortSignal.timeout(500) }).catch(() => null);
      if (response?.ok && proc.exitCode === null) return;
      await sleep(100);
    }
    throw Error('Isolated standalone did not become ready');
  }

  await start();
  execFileSync(join(bin, 'spacetimedb-cli.exe'), [
    'publish', database, '--server', server, '--no-config', '--anonymous', '--yes=skip-login',
    '--delete-data=never', '--bin-path', resolve('.local/rust-artifacts/fishing_game_module.wasm'),
  ], { stdio: 'pipe', timeout: 60_000, windowsHide: true });
  const identity = await fetch(`${server}/v1/identity`, { method: 'POST', signal: AbortSignal.timeout(5000) });
  assert.ok(identity.ok);
  const { token } = await identity.json() as { token: string };
  const write = await fetch(`${server}/v1/database/${database}/call/begin_link_challenge?confirmed=true`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: '[]',
    signal: AbortSignal.timeout(10000),
  });
  assert.ok(write.ok, `Confirmed reducer returned ${write.status}`);
  await stop();
  const downtime = performance.now();
  await start();
  const challengeCount = await new Promise<bigint>((yes, no) => {
    const timer = setTimeout(() => no(Error('Post-restart subscription timed out')), 10000);
    connection = DbConnection.builder().withUri(server).withDatabaseName(database).withToken(token)
      .onConnect(client => {
        client.subscriptionBuilder().onApplied(() => {
          clearTimeout(timer);
          yes(client.db.myLinkChallenge.count());
        }).onError(ctx => { clearTimeout(timer); no(ctx.event); }).subscribe('SELECT * FROM my_link_challenge');
      }).onConnectError((_ctx, error) => { clearTimeout(timer); no(error); }).build();
  });
  assert.equal(challengeCount, 1n, 'The confirmed write must survive termination after acknowledgement');
  console.log(`PASS: HTTP ${write.status} confirmed write survived forced termination and restart (${Math.round(performance.now() - downtime)} ms).`);
} finally {
  connection?.disconnect();
  await stop();
  await rm(root, { recursive: true, maxRetries: 5, retryDelay: 100 });
}
