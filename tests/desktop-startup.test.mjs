import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const { createLog, availablePort, waitForReady, explain, confirmUnpackedApp } = createRequire(import.meta.url)('../desktop/startup.cjs');
const temporary = t => { const root = mkdtempSync(join(tmpdir(), 'pentamark-startup-')); t.after(() => rmSync(root, { recursive: true, force: true })); return root; };
const child = () => Object.assign(new EventEmitter(), { exitCode: null });

test('a slow local service is reported but never abandoned while it is alive', async () => {
  const process = child(); let slow = 0;
  const ready = waitForReady(process, { slowMs: 5, onSlow: () => { if (++slow === 3) process.emit('message', { type: 'pentamark:server-ready' }); } });
  await ready;
  assert.equal(slow, 3);
});

test('a service that ends reports its own reason', async () => {
  const process = child(); const ready = waitForReady(process);
  process.emit('message', { type: 'pentamark:sync:result' });
  process.emit('message', { type: 'pentamark:server-failed', error: 'host-already-open' });
  await assert.rejects(ready, /host-already-open/);
  assert.match(explain(new Error('host-already-open')), /Outro PentaMark/);
  await assert.rejects(waitForReady(Object.assign(new EventEmitter(), { exitCode: 3 })), /código 3/);
});

test('an occupied port moves this session to the next free one', async t => {
  const owner = createServer(); await new Promise(done => owner.listen(0, '127.0.0.1', done)); t.after(() => owner.close());
  const { port } = owner.address();
  const result = await availablePort(port, '127.0.0.1', { waitMs: 200 });
  assert.ok(result.port > port); assert.equal(result.reason, 'EADDRINUSE');
  assert.ok((await availablePort(port, '0.0.0.0', { waitMs: 200 })).port > port, 'a port held only on the loopback address is not free');
  await new Promise(done => owner.close(done));
  assert.deepEqual(await availablePort(port, '127.0.0.1'), { port, reason: '' });
  const closing = createServer(); await new Promise(done => closing.listen(port, '127.0.0.1', done));
  setTimeout(() => closing.close(), 300);
  assert.deepEqual(await availablePort(port, '127.0.0.1', { waitMs: 10_000 }), { port, reason: '' });
});

test('the log records failures and an unwritable log never throws', t => {
  const root = temporary(t); const log = createLog(join(root, 'logs'));
  log.error(new Error('falha de teste'));
  assert.match(readFileSync(log.path, 'utf8'), /ERRO Error: falha de teste/);
  writeFileSync(join(root, 'arquivo'), '');
  assert.doesNotThrow(() => createLog(join(root, 'arquivo')).info('sem disco'));
});

test('only the running unpacked copy can be confirmed for reuse', t => {
  const root = temporary(t); const exe = join(root, 'PentaMark.exe');
  assert.equal(confirmUnpackedApp({}, exe), false);
  assert.equal(confirmUnpackedApp({ PENTAMARK_READY_FILE: join(root, 'outra', '.pronto') }, exe), false);
  assert.equal(confirmUnpackedApp({ PENTAMARK_READY_FILE: join(root, '.pronto') }, exe), true);
  assert.ok(existsSync(join(root, '.pronto')));
});
