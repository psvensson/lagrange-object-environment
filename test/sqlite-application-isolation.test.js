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

test('SQLite shutdown retires admitted work and fences the old application handle across reopening', async () => {
  const runtime = createSqliteApplicationRuntime();
  await runtime.start();
  try {
    const db = runtime.openApplicationDatabase();
    let release, entered;
    const holding = new Promise(resolve => { release = resolve; });
    const running = new Promise(resolve => { entered = resolve; });
    const first = db.transaction(async tx => {
      entered();
      await holding;
      await tx.query('CREATE TABLE admitted (value INTEGER)');
    });
    await running;
    const seen = db.query('SELECT value FROM admitted');
    const stopping = runtime.stop();
    release();
    await assert.rejects(db.query('SELECT value FROM admitted'), /closed/);
    await first;
    assert.deepEqual((await seen).rows, []);
    await stopping;
    await runtime.start();
    await assert.rejects(db.query('SELECT 1'), /closed/);
    assert.equal((await runtime.openApplicationDatabase().query('SELECT 1 AS one')).rows[0].one, 1);
  } finally { await runtime.stop(); }
});
