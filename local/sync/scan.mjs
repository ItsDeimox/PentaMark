import { readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { safeNativePath, publicPath } from './paths.mjs';
import { directoryIdentity } from './file-journal.mjs';

/** Observe the vault. With an index, unchanged files are not read again.
 * `defer(file)` may postpone copying a new or changed file; it is then listed in
 * `found.deferred`, meaning "present but not observed yet", never "deleted". */
export async function scanVault(vaultRoot, objects, { index = null, defer = () => false, concurrency = 1, stopped = () => false } = {}) {
  const found = [];
  const diagnostics = [];
  const deferred = new Set();
  const pending = [];
  async function walk(directory, prefix = '') {
    let children;
    try { children = await readdir(directory, { withFileTypes: true }); }
    catch (error) { diagnostics.push({ path: prefix, code: error.code || error.message }); return; }
    for (const entry of children) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const raw = prefix ? `${prefix}/${entry.name}` : entry.name;
      try {
        const { path, pathKey } = publicPath(raw);
        // Every ancestor was checked on the way down; only this entry is new.
        const full = join(directory, entry.name);
        const info = await lstat(full, { bigint: true });
        if (info.isSymbolicLink()) throw new Error('symlink');
        if (info.isDirectory()) {
          found.push({ path, nativePath: raw, nativeIdentity: await directoryIdentity(full), kind: 'directory', blobHash: null, byteLength: 0 });
          await walk(full, raw);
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
