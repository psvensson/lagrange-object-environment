import test from 'node:test';
import assert from 'node:assert/strict';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

test('concurrent application reads and writes see only completed SQLite transactions, including rollback', async () => {
  const runtime = createSqliteApplicationRuntime();
  await runtime.start();
  try {
    const db = runtime.openApplicationDatabase();
    await db.query('CREATE TABLE counter (value INTEGER)');
    let release, entered;
    const holding = new Promise(resolve => { release = resolve; });
    const running = new Promise(resolve => { entered = resolve; });
    const first = db.transaction(async tx => {
      await tx.query('INSERT INTO counter VALUES (1)');
      entered();
      await holding;
      throw new Error('roll back');
    });
    await running;
    const seen = db.query('SELECT value FROM counter');
    const next = db.transaction(tx => tx.query('INSERT INTO counter VALUES (2)'));
    release();
    await assert.rejects(first, /roll back/);
    assert.deepEqual((await seen).rows, []);
    await next;
    assert.deepEqual((await db.query('SELECT value FROM counter')).rows.map(row => row.value), [2]);
  } finally { await runtime.stop(); }
});
