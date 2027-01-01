// velixar_export must be complete, or say exactly how it is not.
//
// THE DEFECT (ADR-0052 D4, found 2027-01-01 by reading the code): the tool read ONE
// /memory/list page (at most 1,000 rows, no cursor), shipped chunked memories as their
// head chunk with no marker (validateListResponse strips total_chunks), and dropped any
// row without content during validation. Every one of those outputs looked like a whole
// export. These tests drive the real handler against a fake backend that pages by cursor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleLifecycleTool } from '../dist/tools/lifecycle.js';

const config = {
  apiKey: 'vlx_test', apiBase: 'https://api.test.invalid',
  workspaceId: 'ws-test', timeoutMs: 1000, debug: false,
};

const mem = (i, o = {}) => ({ id: `m${i}`, content: `memory ${i}`, tags: [], tier: 2,
                              created_at: '2026-12-01T00:00:00Z', ...o });

/** A backend that pages `rows` by an integer cursor, like Qdrant offsets. */
function fakeApi(rows, { full = {}, expected, failList = false, stuckCursor = false } = {}) {
  const calls = [];
  return {
    calls,
    async post() { throw new Error('unexpected POST'); },
    async get(path) {
      calls.push(path);
      if (path.startsWith('/memory/list')) {
        if (failList) return { error: 'store unavailable' };
        const q = new URLSearchParams(path.split('?')[1]);
        const start = q.get('cursor') ? Number(q.get('cursor')) : 0;
        const limit = Number(q.get('limit'));
        const page = rows.slice(start, start + limit);
        const next = start + limit < rows.length ? start + limit : null;
        return {
          memories: page, count: page.length,
          cursor: stuckCursor ? (q.get('cursor') || 0) : next,
          coverage: { expected: expected ?? rows.length, complete: next === null },
        };
      }
      if (path.startsWith('/memory/search')) return { memories: rows.slice(0, 3), count: 3 };
      const m = path.match(/^\/memory\/([^/?]+)$/);
      if (m) {
        const id = decodeURIComponent(m[1]);
        if (!(id in full)) throw new Error('not found');
        return { memory: { id, content: full[id] } };
      }
      throw new Error(`unexpected GET ${path}`);
    },
  };
}

async function exportWith(api, args) {
  const res = await handleLifecycleTool('velixar_export', args, api, config);
  const body = JSON.parse(res.text);
  return body.data ?? body;
}

test('THE DEFECT: all:true pages past 1,000 and says it is complete', async () => {
  const rows = Array.from({ length: 2500 }, (_, i) => mem(i));
  const api = fakeApi(rows);
  const d = await exportWith(api, { all: true });
  assert.equal(d.count, 2500);
  assert.equal(d.complete, true);
  assert.equal(d.stopped_at_limit, false);
  assert.equal(d.pages, 13);
  assert.deepEqual(d.memories.map(m => m.id), rows.map(r => r.id));
  for (const p of api.calls) assert.match(p, /sort=tier/, 'time sorts would skip rows when paged');
});

test('a chunked memory is exported whole, fetched through GET /memory/{id}', async () => {
  const rows = [mem(0), mem(1, { content: 'head', total_chunks: 3, is_chunked: true })];
  const d = await exportWith(fakeApi(rows, { full: { m1: 'head and the rest of it' } }), { all: true });
  assert.equal(d.memories[1].content, 'head and the rest of it');
  assert.equal(d.memories[1].content_partial, undefined);
  assert.equal(d.reassembled, 1);
  assert.equal(d.complete, true);
});

test('a chunked memory that cannot be reassembled is marked, and the export is not complete', async () => {
  const rows = [mem(0, { content: 'head', total_chunks: 2 })];
  const d = await exportWith(fakeApi(rows), { all: true });
  assert.equal(d.memories[0].content, 'head');
  assert.ok(d.memories[0].content_partial, 'a head chunk must never pass for the whole memory');
  assert.deepEqual(d.partial_ids, ['m0']);
  assert.equal(d.complete, false);
});

test('a row without content is reported by id, not dropped', async () => {
  const rows = [mem(0), { id: 'locked-1', content: '', tags: [] }, mem(2)];
  const d = await exportWith(fakeApi(rows), { all: true });
  assert.equal(d.count, 2);
  assert.deepEqual(d.unreadable_ids, ['locked-1']);
  assert.equal(d.complete, false);
});

test('fewer rows than the store counts is not complete', async () => {
  const rows = [mem(0), mem(1)];
  const d = await exportWith(fakeApi(rows, { expected: 40 }), { all: true });
  assert.equal(d.store_expected, 40);
  assert.equal(d.complete, false);
});

test('a limit below the workspace size says it stopped at the limit', async () => {
  const rows = Array.from({ length: 300 }, (_, i) => mem(i));
  const d = await exportWith(fakeApi(rows), { limit: 250 });
  assert.equal(d.count, 250);
  assert.equal(d.stopped_at_limit, true);
  assert.equal(d.complete, false);
});

test('a list error fails the export instead of returning a short one', async () => {
  await assert.rejects(exportWith(fakeApi([mem(0)], { failList: true }), { all: true }), /store unavailable/);
});

test('a cursor that does not advance stops with an error, not a loop', async () => {
  const rows = Array.from({ length: 500 }, (_, i) => mem(i));
  await assert.rejects(exportWith(fakeApi(rows, { stuckCursor: true }), { all: true }), /did not advance/);
});

test('a query export says it is a ranked top-N, never complete', async () => {
  const rows = [mem(0), mem(1), mem(2)];
  const d = await exportWith(fakeApi(rows), { query: 'anything' });
  assert.equal(d.ranked_top_n, true);
  assert.equal(d.complete, false);
});

test('markdown carries the same accounting', async () => {
  const rows = [mem(0, { content: 'head', total_chunks: 2 })];
  const d = await exportWith(fakeApi(rows), { all: true, format: 'markdown' });
  assert.equal(d.complete, false);
  assert.deepEqual(d.partial_ids, ['m0']);
  assert.match(d.content, /partial: full content via velixar_inspect/);
});
