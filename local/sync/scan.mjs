import { readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { safeNativePath, publicPath } from './paths.mjs';

/** Observe the vault. With an index, unchanged files are not read again.
 * `defer(file)` may postpone copying a new or changed file; it is then listed in
 * `found.deferred`, meaning "present but not observed yet", never "deleted".
 * `wanted` (path keys) restricts the walk to those entries and their ancestors;
 * everything else beside them is listed as deferred.
 * `turn()` lets a background scan yield the disk to the user's own work. */
const identityOf = info => ({ dev: String(info.dev), ino: String(info.ino), birth: String(info.birthtimeNs) });

export async function scanVault(vaultRoot, objects, { index = null, defer = () => false, concurrency = 1, stopped = () => false, turn = null, wanted = null } = {}) {
  const found = [];
  const diagnostics = [];
  const deferred = new Set();
  const pending = [];
  const leadsToWanted = key => [...wanted].some(path => path === key || path.startsWith(key + '/'));
  async function walk(directory, prefix = '') {
    let children;
    try { children = await readdir(directory, { withFileTypes: true }); }
    catch (error) { diagnostics.push({ path: prefix, code: error.code || error.message }); return; }
    children = children.filter(entry => !entry.name.startsWith('.') && entry.name !== 'node_modules');
    // Every ancestor was checked on the way down; only the entries are new.
    // Reading them together matters a lot on a slow or busy disk.
    const observations = await Promise.all(children.map(async entry => {
      const raw = prefix ? `${prefix}/${entry.name}` : entry.name;
      try {
        const { path, pathKey } = publicPath(raw);
        if (wanted && !leadsToWanted(pathKey)) return { raw, skipped: true };
        const full = join(directory, entry.name);
        return { raw, path, pathKey, full, info: await lstat(full, { bigint: true }) };
      } catch (error) { return { raw, error }; }
    }));
    for (const { raw, path, pathKey, full, info, skipped, error: failure } of observations) {
      if (skipped) { deferred.add(raw); continue; }
      try {
        if (failure) throw failure;
        if (info.isSymbolicLink()) throw new Error('symlink');
        if (info.isDirectory()) {
          found.push({ path, nativePath: raw, nativeIdentity: identityOf(info), kind: 'directory', blobHash: null, byteLength: 0 });
          if (!wanted || !wanted.has(pathKey)) await walk(full, raw);
          else deferred.add(raw);
        } else if (info.isFile()) {
          const file = { path, nativePath: raw, nativeIdentity: null, kind: path.toLowerCase().endsWith('.md') ? 'note' : 'asset' };
          const known = index?.lookup(raw, info);
          if (known) found.push({ ...file, ...known });
          else {
            const position = found.push(null) - 1;
            pending.push({ file, full, info, position, pathKey });
          }
        } else throw new Error('unsupported-file');
      } catch (error) { diagnostics.push({ path: raw, code: error.code || error.message }); }
    }
  }
  await safeNativePath(vaultRoot, '__root_check__');
  await walk(vaultRoot);
  // Notes first: they are small and what the user is most likely to edit next.
  pending.sort((a, b) => Number(a.file.kind === 'asset') - Number(b.file.kind === 'asset'));
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (next < pending.length && !stopped()) {
      if (turn) { await turn(); if (next >= pending.length || stopped()) break; }
      const { file, full, info, position, pathKey } = pending[next++];
      if (defer({ ...file, pathKey, size: Number(info.size) })) { deferred.add(file.nativePath); continue; }
      try { found[position] = { ...file, ...await (index ? index.capture(file.nativePath, full, info) : objects.capture(full)) }; }
      catch (error) { diagnostics.push({ path: file.nativePath, code: error.code || error.message }); }
    }
  }));
  for (; next < pending.length; next++) deferred.add(pending[next].file.nativePath);
  const observed = found.filter(Boolean);
  observed.diagnostics = diagnostics;
  observed.deferred = deferred;
  return observed;
}
