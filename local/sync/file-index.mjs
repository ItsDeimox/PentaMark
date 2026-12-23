import { lstat, readdir } from 'node:fs/promises';
import { transaction } from './database.mjs';

// A write landing in the same clock tick as the hash could keep the signature
// unchanged. Files touched this recently are hashed again on the next scan.
const SETTLE_MS = 2500;
const signatureOf = info => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
const settled = info => Date.now() - Number((info.mtimeNs > info.ctimeNs ? info.mtimeNs : info.ctimeNs) / 1000000n) > SETTLE_MS;

/** Remembers which on-disk file produced which stored blob, so an unchanged
 * file is never copied again. Only an optimization for observing the vault:
 * every mutation still verifies the target bytes in the file journal. */
export async function createFileIndex({ db, objects }) {
  db.exec('CREATE TABLE IF NOT EXISTS file_index (native_path TEXT PRIMARY KEY, signature TEXT NOT NULL, blob_hash TEXT NOT NULL, byte_length INTEGER NOT NULL)');
  const stored = new Set(await readdir(objects.root));
  const rows = new Map(db.prepare('SELECT native_path,signature,blob_hash,byte_length FROM file_index').all()
    .map(row => [row.native_path, { signature: row.signature, blobHash: row.blob_hash, byteLength: row.byte_length }]));
  const changed = new Set();
  function lookup(nativePath, info) {
    const row = rows.get(nativePath);
    return row && row.signature === signatureOf(info) && stored.has(row.blobHash)
      ? { blobHash: row.blobHash, byteLength: row.byteLength } : null;
  }
  async function capture(nativePath, full, info) {
    const ref = await objects.capture(full);
    stored.add(ref.blobHash);
    const after = await lstat(full, { bigint: true });
    if (settled(info) && signatureOf(after) === signatureOf(info) && ref.byteLength === Number(info.size)) {
      rows.set(nativePath, { signature: signatureOf(info), ...ref }); changed.add(nativePath);
    }
    return ref;
  }
  function save(present) {
    if (present) for (const path of rows.keys()) if (!present.has(path)) { rows.delete(path); changed.add(path); }
    if (!changed.size) return;
    transaction(db, () => {
      const put = db.prepare('INSERT OR REPLACE INTO file_index VALUES (?,?,?,?)');
      const remove = db.prepare('DELETE FROM file_index WHERE native_path=?');
      for (const path of changed) {
        const row = rows.get(path);
        if (row) put.run(path, row.signature, row.blobHash, row.byteLength); else remove.run(path);
      }
    });
    changed.clear();
  }
  return { lookup, capture, save };
}
