import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildIdbDumpScript, buildIdbImportScript, readMigrationMarker, runSparkLocalStorageMigration,
  type SparkIdbDatabaseSnapshot, type SparkLocalStorageMigrationDeps } from '../src/sparkIdbMigration.ts';

const fixture = fileURLToPath(new URL('./fixtures/idb-renderer.cjs', import.meta.url));
const electron = createRequire(import.meta.url)('electron') as string;
type Step = { side: 'source' | 'secondary' | 'target'; script: string };
type Result = { ok: true; value: unknown } | { ok: false; error: string };

function rendererRun(root: string, steps: Step[]): Result[] {
  const output = path.join(root, 'results.json');
  fs.rmSync(output, { force: true });
  fs.writeFileSync(path.join(root, 'steps.json'), JSON.stringify(steps));
  const env: NodeJS.ProcessEnv = { ...process.env, FLINT_TEST_IDB_ROOT: root };
  delete env.ELECTRON_RUN_AS_NODE;
  const p = spawnSync(electron, [fixture], { encoding: 'utf8', windowsHide: true, timeout: 45_000, env });
  if (p.error) throw p.error;
  const failure = path.join(root, 'error.txt');
  assert.equal(p.status, 0, fs.existsSync(failure) ? fs.readFileSync(failure, 'utf8') : p.stderr);
  return JSON.parse(fs.readFileSync(output, 'utf8'));
}

function value(r: Result) {
  assert.ok(r.ok, !r.ok && r.error || 'missing result');
  return r.value;
}

const inFrame = (body: string) => `(async () => {
  const open = (version, setup) => new Promise((resolve, reject) => {
    const req = version ? indexedDB.open('photos', version) : indexedDB.open('photos');
    if (setup) req.onupgradeneeded = () => setup(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const done = tx => new Promise((resolve, reject) => {
    tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
  });
  const read = (db, store, key) => new Promise((resolve, reject) => {
    const req = db.transaction(store).objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
  });
  const compound = [new Date(1700000000000), new Uint8Array([9, 4]).buffer];
  ${body}
})()`;

const seed = (source: boolean) => inFrame(`
  const db = await open(${source ? 3 : 2}, db => {
    db.createObjectStore('a', { keyPath: 'id', autoIncrement: true });
    db.createObjectStore('b');
    db.createObjectStore('c', { keyPath: 'id' }).createIndex('tag', 'tag', { unique: true });
    if (${source}) db.createObjectStore('fresh').createIndex('name', 'name');
  });
  try {
    const tx = db.transaction(Array.from(db.objectStoreNames), 'readwrite');
    const completed = done(tx);
    const b = tx.objectStore('b'), c = tx.objectStore('c');
    if (${source}) {
      tx.objectStore('a').add({ id: 17, data: 'legacy' });
      tx.objectStore('fresh').add({ name: 'added' }, 1);
      const buf = new Uint8Array([255, 2, 0, 127]).buffer;
      const photo = { buf, view: new Uint8Array(buf, 1, 2), blob: new Blob([buf], { type: 'image/png' }),
        date: new Date(123456789), amount: 9007199254740993n, absent: undefined };
      Object.defineProperty(photo, '__proto__', { value: 'user field', enumerable: true });
      photo.self = photo; photo.references = new Map([[photo, 'self']]);
      b.add(photo, compound);
      b.add({ text: 'old' }, 'shared');
      c.add({ id: 'a', tag: 'free' });
      c.add({ id: 'b', tag: 'occupied' });
    } else {
      b.add({ text: 'new' }, 'shared');
      b.add({ text: 'target only' }, 'extra');
      c.add({ id: 'owner', tag: 'occupied' });
    }
    await completed;
  } finally { db.close(); }
  return true;
`);

test('real Chromium: per-key merge, binary/Date graph round trip, strict rollback and replay after restart', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-idb-v2-'));
  try {
    fs.writeFileSync(path.join(root, 'blank.html'), '<!doctype html><title>IDB test</title>');
    const seeded = rendererRun(root, [
      { side: 'source', script: seed(true) }, { side: 'target', script: seed(false) },
      { side: 'source', script: buildIdbDumpScript() },
    ]);
    seeded.forEach(value);
    const [db] = value(seeded[2]) as SparkIdbDatabaseSnapshot[];
    assert.deepEqual(db.stores.map(s => s.name), ['a', 'b', 'c', 'fresh']);
    const merge = (store: string): Step => ({ side: 'target', script: buildIdbImportScript(db, store) });
    const check = inFrame(`
      const db = await open();
      try {
        const p = await read(db, 'b', compound);
        return {
          version: db.version, a: await read(db, 'a', 17), shared: await read(db, 'b', 'shared'),
          extra: await read(db, 'b', 'extra'), fresh: await read(db, 'fresh', 1),
          buffer: p.buf instanceof ArrayBuffer && [...new Uint8Array(p.buf)],
          view: p.view instanceof Uint8Array && [p.view.byteOffset, ...p.view],
          sharedBuffer: p.view.buffer === p.buf, date: p.date instanceof Date && p.date.getTime(),
          blob: p.blob instanceof Blob && [p.blob.type, ...new Uint8Array(await p.blob.arrayBuffer())],
          graph: p.self === p && p.references.get(p) === 'self' && p.amount === 9007199254740993n &&
            Object.hasOwn(p, 'absent') && p.absent === undefined && p.__proto__ === 'user field',
          rolledBack: (await read(db, 'c', 'a')) === undefined,
          owner: await read(db, 'c', 'owner'),
        };
      } finally { db.close(); }
    `);
    const merged = rendererRun(root, [merge('a'), merge('b'), merge('c'), merge('fresh'), { side: 'target', script: check }]);
    assert.deepEqual(value(merged[0]), [{ status: 'verified', store: 'a', inserted: 1, retained: 0 }]);
    assert.deepEqual(value(merged[1]), [{ status: 'verified', store: 'b', inserted: 1, retained: 1 }]);
    assert.equal(merged[2].ok, false, 'secondary index conflict must abort, not produce a receipt');
    value(merged[3]);
    assert.deepEqual(value(merged[4]), {
      version: 3, a: { id: 17, data: 'legacy' }, shared: { text: 'new' }, extra: { text: 'target only' },
      fresh: { name: 'added' }, buffer: [255, 2, 0, 127], view: [1, 2, 0], sharedBuffer: true,
      blob: ['image/png', 255, 2, 0, 127], date: 123456789, graph: true, rolledBack: true,
      owner: { id: 'owner', tag: 'occupied' },
    });
    // Model a normal edit releasing the unique slot. No clearing/reset of the target.
    const retry = rendererRun(root, [{ side: 'target', script: inFrame(`
      const db = await open();
      const tx = db.transaction('c', 'readwrite');
      const finished = done(tx);
      tx.objectStore('c').put({ id: 'owner', tag: 'updated' });
      await finished; db.close();
    `) }, merge('c'), merge('b')]);
    value(retry[0]);
    assert.deepEqual(value(retry[1]), [{ status: 'verified', store: 'c', inserted: 2, retained: 0 }]);
    assert.deepEqual(value(retry[2]), [{ status: 'verified', store: 'b', inserted: 0, retained: 2 }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v1 is re-probed; only committed and verified stores survive restart, independently per partition and database', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-idb-ledger-'));
  try {
    fs.writeFileSync(path.join(root, 'blank.html'), '<!doctype html><title>Ledger test</title>');
    const legacyRoot = path.join(root, 'legacy');
    const profileKey = path.join('product', 'EBWebView', 'Default');
    const profile = path.join(legacyRoot, profileKey);
    const originDir = 'http_spark.demo.localhost_0.indexeddb';
    fs.mkdirSync(path.join(profile, 'IndexedDB', originDir + '.leveldb'), { recursive: true });
    const blobs = path.join(profile, 'IndexedDB', originDir + '.blob');
    fs.mkdirSync(blobs);
    fs.writeFileSync(path.join(blobs, 'fixture'), 'copied');
    const sparksRoot = path.join(root, 'sparks');
    fs.mkdirSync(path.join(sparksRoot, 'demo'), { recursive: true });
    const markerPath = path.join(root, 'marker.json');
    const v1 = JSON.stringify({ version: 1, updatedAt: '', reads: { [profileKey]: {
      at: '', sparkIds: ['demo'], databases: 1, records: 2,
    } }, imports: { demo: { at: '', databases: 1, records: 2 } } });
    fs.writeFileSync(markerPath, v1);
    value(rendererRun(root, [{ side: 'source', script: inFrame(`
      const db = await open(1, db => { db.createObjectStore('a'); db.createObjectStore('b'); });
      const tx = db.transaction(['a', 'b'], 'readwrite'); const finish = done(tx);
      tx.objectStore('a').add('A', 1); tx.objectStore('b').add('B', 1);
      await finish; db.close();
    `) }])[0]);

    const origin = 'http://spark.demo.localhost';
    type Mode = 'load-fails' | 'verification-fails' | 'normal';
    const deps = (mode: Mode): SparkLocalStorageMigrationDeps => ({
      localAppData: legacyRoot, sparksRoot, markerPath, targetProfile: 'fixture-target', tmpRoot: root,
      timeouts: { findFrameMs: 0 },
      sessionFromPath(dir) {
        assert.equal(fs.readFileSync(path.join(dir, 'IndexedDB', originDir + '.blob', 'fixture'), 'utf8'), 'copied');
        return { protocol: { handle() {} } };
      },
      createHiddenWindow({ webPreferences }) {
        // Simulate discovery/navigation only. Every DB request, cross-frame return and
        // transaction below runs in real Chromium and survives fresh Electron processes.
        const probe = !!webPreferences?.session;
        let side: Step['side'] = probe ? 'source' : 'target';
        const executeJavaScript = async (code: string) => {
          if (!probe && mode === 'verification-fails') {
            // Model a key disappearing between commit and the readback for store b.
            code = `const get = IDBObjectStore.prototype.getKey;
              IDBObjectStore.prototype.getKey = function(key) {
                return get.call(this, this.transaction.mode === 'readonly' && this.name === 'b' ? 'absent' : key);
              };\n` + code;
          }
          const [r] = rendererRun(root, [{ side, script: code }]);
          if (!r.ok) throw new Error(r.error);
          return r.value;
        };
        const child = { url: 'about:blank', framesInSubtree: [], executeJavaScript };
        const mainFrame = { url: '', framesInSubtree: [child], executeJavaScript };
        return {
          webContents: { mainFrame, on() {}, once() {}, isDestroyed: () => false },
          async loadURL(url) {
            mainFrame.url = url;
            if (!probe) {
              if (mode === 'load-fails') throw new Error('Temporary target load failure');
              child.url = 'spark://demo.localhost/__flint-migrate-frame';
            } else if (url.startsWith('http://openbitfun-ui.localhost/')) {
              side = 'secondary';
              child.url = origin + '/?__flint_idb_probe=1';
            }
          },
          destroy() {},
        };
      },
    });
    const first = await runSparkLocalStorageMigration(deps('load-fails'));
    assert.equal(first.recordsRead, 2);
    assert.match(first.errors.join(' '), /Temporary target load failure/);
    assert.equal(fs.readFileSync(markerPath, 'utf8'), v1, 'probing is not completion');

    const partial = await runSparkLocalStorageMigration(deps('verification-fails'));
    assert.match(partial.errors.join(' '), /Committed primary key missing/);
    const partition = JSON.stringify(['fixture-target', profileKey, origin, origin]);
    const bucket = () => readMigrationMarker(markerPath)!.completedStores!;
    const a = JSON.stringify(['photos', 'a']), b = JSON.stringify(['photos', 'b']);
    assert.equal(readMigrationMarker(markerPath)?.version, 2);
    assert.deepEqual(Object.keys(bucket()[partition]), [a]);
    const restarted = await runSparkLocalStorageMigration(deps('normal'));
    assert.deepEqual(restarted.errors, []);
    assert.equal(restarted.recordsRead, 1, 'completed a was not dumped again');
    assert.equal(bucket()[partition][b].retained, 1, 'b had committed, but was retried after failed verification');
    assert.equal(bucket()[partition][a].inserted, 1);

    // Same Spark, profile, DB and store under another top-level site. A second DB
    // also uses the same store name. Neither may inherit the first receipt.
    fs.mkdirSync(path.join(profile, 'WebStorage'));
    fs.writeFileSync(path.join(profile, 'WebStorage', 'QuotaManager'),
      origin + '/^0http://openbitfun-ui.localhost');
    value(rendererRun(root, [{ side: 'secondary', script: inFrame(`
      for (const name of ['photos', 'notes']) {
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open(name, 1);
          req.onupgradeneeded = () => req.result.createObjectStore('b');
          req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
        });
        const tx = db.transaction('b', 'readwrite'); const finish = done(tx);
        tx.objectStore('b').add(name, 2); await finish; db.close();
      }
    `) }])[0]);
    const second = await runSparkLocalStorageMigration(deps('normal'));
    assert.deepEqual(second.errors, []);
    assert.equal(second.recordsRead, 2);
    const other = JSON.stringify(['fixture-target', profileKey, origin, 'http://openbitfun-ui.localhost']);
    assert.equal(bucket()[other][b].inserted, 1);
    assert.equal(bucket()[other][JSON.stringify(['notes', 'b'])].inserted, 1);
    assert.deepEqual((await runSparkLocalStorageMigration(deps('normal'))).imports, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
