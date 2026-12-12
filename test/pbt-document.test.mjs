import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, realpath, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DocumentStore } from '../src/client/document-store.mjs';
import { StateStorage, sourceHash } from '../src/host/storage.mjs';
import { tableRowIdentities } from '../src/runtime/table-selection.mjs';
import { valueIdentity } from '../src/runtime/identity.mjs';

const source = 'root = Stack([Input("x","x","zero"),Input("y","y","zero")])';
const session = 'properties', block = '1:1:0:0';
const digest = value => createHash('sha256').update(value).digest('hex');
const remote = (revision, state, text = source) => ({
  revision, state, session, block, source: text, sourceRevision: digest(text), protocolVersion: 1, componentsVersion: 4,
});
const tick = () => new Promise(resolve => setImmediate(resolve));
async function open(store, text = source) {
  store.update(text, false, { reload: true });
  for (let i = 0; i < 50 && store.snapshot.status === 'loading'; i++) await tick();
  assert.ok(store.editable, store.snapshot.error);
}
function memory(t, mode) {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage'), map = new Map();
  const storage = { getItem: key => map.get(key) ?? null, removeItem: key => map.delete(key),
    setItem(key, value) { if (mode === 'quota') throw new Error('full'); map.set(key, value); } };
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: mode === 'offline' ? undefined : storage });
  t.after(() => old ? Object.defineProperty(globalThis, 'sessionStorage', old) : delete globalThis.sessionStorage);
}

for (const mode of ['offline', 'quota', 'normal']) {
  // 29fc3483, 40ddee5b. A read refreshes both the CAS number and the document
  // used to merge. Neither the journal nor a stale conflict owns other fields.
  test(`reloading preserves edit intent and the latest untouched fields with ${mode} storage`, async t => {
    memory(t, mode);
    for (const previousConflict of [false, true]) for (const value of [null, false, 0, '', 'later']) {
      let current = remote(1, { x: 'old', y: 'old' });
      const writes = [];
      const store = new DocumentStore(session, block, { hash: digest, read: async (_s, _b, input) => {
        if (!input) return structuredClone(current);
        if (input.expectedRevision !== current.revision) throw Object.assign(new Error('conflict'), { status: 409, record: structuredClone(current) });
        writes.push(structuredClone(input)); return current = remote(current.revision + 1, input.state);
      } });
      try {
        await open(store);
        store.set('x', value);
        if (previousConflict) {
          current = remote(2, { x: 'intervening', y: 'intervening' });
          await store.save(); assert.equal(store.snapshot.status, 'conflict');
        }
        current = remote(3, { x: 'new', y: 'new', extra: [0, false, 'new'] });
        await open(store);
        await store.save();
        assert.equal(writes.length, 0, 'a reload cannot silently authorize replacement');
        assert.equal(store.snapshot.status, 'conflict');
        await store.save({ resolveConflict: true });
        assert.equal(writes.length, 1);
        assert.equal(writes[0].expectedRevision, 3);
        assert.deepEqual(writes[0].state, { ...current.state, x: value, y: 'new', extra: [0, false, 'new'] });
        assert.equal(store.dirty.size, 0);
      } finally { store.dispose(); }
    }
  });
}

// 5b346079, 238c7cf8, d96fe487. The source can retire synchronously in a
// subscriber. A stale writer may neither post the new draft nor change its status.
test('retiring at any save notification preserves the new generation', async t => {
  memory(t, 'normal');
  const next = source.replaceAll('zero', 'next');
  for (const stage of ['saving', 'lost-receipt', 'recovery-read']) {
    let text = source, retire = false, oldReads = 0;
    const posts = [];
    const store = new DocumentStore(session, block, { hash: digest, read: async (_s, _b, input) => {
      if (!input) {
        if (text === source && ++oldReads > 1) retire = true;
        return remote(1, { x: text === source ? 'old' : 'next' }, text);
      }
      posts.push(input);
      if (stage !== 'saving' && posts.length === 1) throw new Error('lost');
      return remote(2, input.state, input.source);
    } });
    try {
      await open(store); store.set('x', 'draft');
      store.subscribe(() => {
        const status = store.snapshot.status;
        if (text !== source || !(stage === 'saving' && status === 'saving' || stage === 'lost-receipt' && status === 'save-error' || stage === 'recovery-read' && retire)) return;
        text = next; store.update(text, false);
      });
      await store.save();
      if (stage === 'recovery-read') await store.save();
      await tick();
      assert.equal(store.snapshot.source, next);
      assert.equal(store.state.x, 'next');
      assert.equal(posts.length, stage === 'saving' ? 0 : 1, stage);
      assert.equal(store.attempt, null);
      assert.equal(store.snapshot.previousDraft.state.x, 'draft');
    } finally { store.dispose(); }
  }
});

// bf08a136, 40ddee5b. The writer increments exactly once. A response from a
// later revision must be reconciled even if all edited values happen to match.
test('the real request accepts only the exact CAS successor', async t => {
  memory(t, 'normal');
  const old = globalThis.fetch;
  t.after(() => { globalThis.fetch = old; });
  for (const offset of [1, 0, -1, 2, 19]) {
    globalThis.fetch = async (_url, options) => {
      const input = options.body && JSON.parse(options.body);
      return Response.json(input ? remote(input.expectedRevision + offset, input.state) : remote(8, { x: 'a' }));
    };
    const store = new DocumentStore(session, block, { hash: digest });
    try {
      await open(store);
      store.set('x', 'b');
      await store.save();
      assert.equal(store.snapshot.status, offset === 1 ? 'saved' : 'save-error', String(offset));
      assert.equal(store.dirty.has('x'), offset !== 1);
      assert.equal(store.revision, offset === 1 ? 9 : 8);
    } finally { store.dispose(); }
  }
});

test('storage never writes a revision it cannot read back', async t => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'iui-cas-'));
  const storage = new StateStorage(join(dir, 'state'));
  t.after(async () => { await storage.close(); await rm(dir, { recursive: true, force: true }); });
  await storage.initialize();
  const record = remote(Number.MAX_SAFE_INTEGER - 1, { x: 'before' });
  const file = storage.path(session, block);
  await writeFile(file, JSON.stringify(record), { mode: 0o600 });
  const input = { session, block, source, sourceRevision: sourceHash(source), state: { x: 'after' } };
  const last = await storage.save({ ...input, expectedRevision: record.revision });
  assert.equal(last.revision, Number.MAX_SAFE_INTEGER);
  const bytes = await readFile(file);
  await assert.rejects(async () => storage.save({ ...input, expectedRevision: last.revision }), /revision/i);
  assert.deepEqual(await readFile(file), bytes);
  assert.deepEqual(await storage.get(session, block), last);
});

// 1ab7d100. Independent encoding for persisted values. Include numeric-looking
// field names (JSON emits integer keys first), surrogate boundaries and aliases.
test('typed identities and the selected record survive exactly the matching permutations', async t => {
  memory(t, 'normal');
  const values = [1, '1', true, 'true', false, 0, '0', '', '😀', 'e\u0301', '\ud800'];
  const sorted = (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item;
  for (const value of [...values, null, undefined, { type: [false, null, 7], 2: 'a', 10: 'b' }]) {
    assert.equal(valueIdentity(value), JSON.stringify([typeof value, value], sorted));
  }
  const records = values.map((id, index) => ({ id, name: String(index) }));
  const keys = tableRowIdentities(records);
  assert.deepEqual(keys, values.map(id => 'key:' + digest(JSON.stringify([typeof id, id]))));
  const text = '$records = []\nroot = Table(["name"],$records,"Records","picked")';
  const store = new DocumentStore(session, block, { hash: digest, read: async () => remote(1, { records }, text) });
  try {
    await open(store, text);
    for (let index = 0; index < records.length; index++) for (let shift = 0; shift < records.length; shift++) {
      const rows = [...records.slice(shift), ...records.slice(0, shift)].map(row => ({ ...row, name: 'edited' }));
      store.action([{ type: 'set', name: 'records', value: records }, { type: 'set', name: 'picked', value: { selected: index, selectedIdentity: keys[index], extra: true } }]);
      let sent;
      store.action([{ type: 'set', name: 'records', value: rows }, { type: 'submit', fields: ['picked'], text: 'send' }],
        payload => { sent = JSON.parse(payload.slice(payload.indexOf('\n{'))).picked; });
      assert.deepEqual(sent, store.state.picked);
      assert.equal(sent.selected, shift === 0 ? index : null);
      assert.equal(sent.extra, true);
    }
  } finally { store.dispose(); }
});

// 40ddee5b. Closing during an in-progress reload must keep the witness for a
// lost receipt together with any subsequent edit.
test('an interrupted reload keeps the original CAS witness', async t => {
  memory(t, 'normal');
  let current = remote(1, { x: 'old', y: 'old' });
  const options = { hash: digest, read: async (_s, _b, input) => {
    if (!input) return structuredClone(current);
    current = remote(current.revision + 1, input.state);
    throw new Error('lost receipt');
  } };
  for (const value of ['', false, 0, null, 'latest']) {
    const store = new DocumentStore(session, block, options);
    await open(store);
    store.set('x', 'attempt'); await store.save();
    store.set('x', value); store.update(source, false, { reload: true }); store.dispose();
    const next = new DocumentStore(session, block, options);
    try {
      await open(next);
      assert.equal(next.snapshot.status, 'unsaved');
      assert.equal(next.state.x, value);
      assert.equal(next.revision, current.revision);
      next.set('x', 'attempt'); await next.save(); await next.save();
      assert.equal(next.snapshot.status, 'saved');
    } finally { next.dispose(); }
  }
});

// 1ab7d100, 29fc3483. The source of the selection owns the previous
// projection. The other edit can invalidate the index before a single render.
test('a conflict merge cannot retarget an existing numeric or typed selection', async t => {
  memory(t, 'normal');
  const text = '$records = []\nroot = Table(["name"],$records,"Records","picked")';
  const records = [{ id: 1, name: 'first' }, { id: '1', name: 'second' }];
  for (const localPick of [true, false]) for (const reorder of [true, false]) for (const typed of [false, true]) for (const reload of [true, false]) {
    const picked = { selected: 0, extra: 7, ...(typed ? { selectedIdentity: tableRowIdentities(records)[0] } : {}) };
    const rows = reorder ? records.toReversed() : records.map(row => ({ ...row, name: 'edited' }));
    let current = remote(1, { records, picked: { selected: null } }, text);
    const store = new DocumentStore(session, block, { hash: digest, read: async (_s, _b, input) => {
      if (!input) return structuredClone(current);
      if (input.expectedRevision !== current.revision) throw Object.assign(new Error('conflict'), { status: 409, record: current });
      return current = remote(current.revision + 1, structuredClone(input.state), text);
    } });
    try {
      await open(store, text);
      if (localPick) store.set('picked', picked);
      else store.set('records', rows);
      current = remote(2, localPick ? { records: rows, picked: { selected: null } } : { records, picked }, text);
      await store.save();
      if (reload) await open(store, text);
      await store.save({ resolveConflict: true });
      assert.equal(store.snapshot.status, 'saved', JSON.stringify({ localPick, reorder, typed, reload }));
      assert.equal(current.state.picked.selected, reorder ? null : 0, JSON.stringify({ localPick, reorder, typed, reload }));
      assert.equal(current.state.picked.extra, 7);
      assert.deepEqual(current.state.records, rows);
      assert.deepEqual(current.state, store.state);
    } finally { store.dispose(); }
  }
});
