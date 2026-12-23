import { DatabaseSync } from 'node:sqlite';
import { readFileSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export function openDatabase(path) {
  const db = new DatabaseSync(path);
  try {
    // Refuse newer stores before changing journal mode or issuing any DDL.
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version > 1) throw new Error('unsupported-schema');
    if(version===0&&db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().n>0){
      // SQLite includes committed WAL pages; copying only the main file would not.
      // Unique, closed snapshot remains available even if migration rolls back.
      const backup=path+'.pre-schema-1-'+randomUUID()+'.sqlite';
      db.prepare('VACUUM INTO ?').run(backup);
      const fd=openSync(backup,'r+');try{fsyncSync(fd);}finally{closeSync(fd);}
    }
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
    const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8').replace(/^PRAGMA[^;]*;\s*/gm, '');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    // A complete current store needs no durable write just to be opened.
    if (version === 0 || [...schema.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].some(([, name]) => !tables.has(name))) {
      transaction(db, () => { db.exec(schema); db.exec('PRAGMA user_version=1'); });
    }
    return db;
  } catch (error) { db.close(); throw error; }
}
export function transaction(db, callback) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = callback(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

// A dedicated SQLite lock is released by the OS on crash; no stale PID guessing.
// Keep it separate from WAL metadata so readers can inspect committed history.
export function acquireWriter(path) {
  const lock = new DatabaseSync(path);
  try { lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); }
  catch (error) { lock.close(); throw new Error('host-already-open', { cause: error }); }
  return () => lock.close();
}
