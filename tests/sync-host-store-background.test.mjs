// The desktop observes only the files each operation touches. Every durability and
// conflict guarantee of the host store must hold in that mode too.
process.env.PM_TEST_BACKGROUND_INDEX = '1';
await import('./sync-host-store.test.mjs');
