import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHostService } from '../local/sync/host-service.mjs';

async function fixture(t, count = 6, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pm-index-'));
  const vaultRoot = join(root, 'vault'), dataRoot = join(root, 'private');
  await mkdir(join(vaultRoot, 'pasta'), { recursive: true });
  for (let i = 0; i < count; i++) await writeFile(join(vaultRoot, 'pasta', `n${i}.md`), `nota ${i}`);
  // Signatures include the change time, so settled files need a real pause.
  await new Promise(done => setTimeout(done, 2700));
  const f = { root, vaultRoot, dataRoot };
  f.open = async extra => { await f.host?.close(); f.host = await createHostService({ vaultRoot, dataRoot, backgroundIndex: true, ...options, ...extra });
    f.captures = []; const capture = f.host.objects.capture; f.host.objects.capture = file => { f.captures.push(file); return capture(file); }; return f.host; };
  t.after(async () => { await f.host?.close(); await rm(root, { recursive: true, force: true }); });
  await f.open();
  return f;
}
const live = snapshot => snapshot.entries.filter(e => !e.deleted && e.kind === 'note').map(e => e.path).sort();

test('opening copies nothing, indexing copies once and later scans and launches copy nothing', async t => {
  const f = await fixture(t);
  assert.equal(await f.host.read(async () => 'legível'), 'legível');
  assert.equal(f.captures.length, 0);
  await f.host.rescan(); assert.equal(f.captures.length, 6);
  await f.host.rescan(); assert.equal(f.captures.length, 6);
  await f.open(); await f.host.rescan();
  assert.equal(f.captures.length, 0);
  assert.equal(live(await f.host.openSnapshot()).length, 6);
});

test('an external edit with the same size and restored date is still observed', async t => {
  const f = await fixture(t, 1); const file = join(f.vaultRoot, 'pasta/n0.md');
  await f.host.rescan();
  const before = await stat(file);
  await writeFile(file, 'NOTA 0'); await utimes(file, before.atime, before.mtime);
  await f.host.rescan();
  const entry = (await f.host.openSnapshot()).entries.find(e => e.path === 'pasta/n0.md');
  assert.equal(await readFile(f.host.objects.path(entry.blobHash), 'utf8'), 'NOTA 0');
});

test('saving before the vault is indexed keeps every other note and its history', async t => {
  const f = await fixture(t);
  await f.host.mutate({ kind: 'put', path: 'pasta/n3.md', content: 'editada' });
  await f.host.mutate({ kind: 'put', path: 'nova.md', content: 'nova' });
  assert.equal(await readFile(join(f.vaultRoot, 'pasta/n3.md'), 'utf8'), 'editada');
  const snapshot = await f.host.openSnapshot();
  assert.deepEqual(live(snapshot), ['nova.md', ...Array.from({ length: 6 }, (_, i) => `pasta/n${i}.md`)]);
  assert.equal(snapshot.entries.some(e => e.deleted), false);
  const edited = snapshot.entries.find(e => e.path === 'pasta/n3.md');
  assert.equal(f.host.history(edited.entryId).length, 2);
});

test('an external change made since indexing still blocks a stale save', async t => {
  const f = await fixture(t, 1); await f.host.rescan();
  const revision = (await f.host.openSnapshot()).entries.find(e => e.path === 'pasta/n0.md').blobHash.slice(0, 20);
  await writeFile(join(f.vaultRoot, 'pasta/n0.md'), 'feita no Obsidian');
  await assert.rejects(f.host.mutate({ kind: 'put', path: 'pasta/n0.md', content: 'antiga', expectedRevision: revision }), /Conflict/);
  assert.equal(await readFile(join(f.vaultRoot, 'pasta/n0.md'), 'utf8'), 'feita no Obsidian');
});

test('moving a folder before indexing carries every child', async t => {
  const f = await fixture(t);
  await f.host.mutate({ kind: 'move', path: 'pasta', newPath: 'destino' });
  assert.deepEqual(live(await f.host.openSnapshot()), Array.from({ length: 6 }, (_, i) => `destino/n${i}.md`));
  for (let i = 0; i < 6; i++) assert.equal(await readFile(join(f.vaultRoot, `destino/n${i}.md`), 'utf8'), `nota ${i}`);
});

test('an almost full disk is never filled by copies and no note is reported deleted', async t => {
  const f = await fixture(t, 3, { reserveBytes: Number.MAX_SAFE_INTEGER });
  await f.host.rescan(); const snapshot = await f.host.openSnapshot();
  assert.equal(f.captures.length, 0);
  assert.equal(snapshot.entries.some(e => e.deleted), false);
  await f.host.mutate({ kind: 'put', path: 'pasta/n1.md', content: 'salva' });
  assert.equal(await readFile(join(f.vaultRoot, 'pasta/n1.md'), 'utf8'), 'salva');
});
