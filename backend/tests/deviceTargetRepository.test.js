import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import osPath from 'node:os';
import path from 'node:path';
import { initializeDeviceTargetIndex, listDeviceTargets } from '../src/repositories/deviceTargetRepository.js';

class MemoryOpenSearch {
  constructor() {
    this.docs = new Map();
    this.indices = {
      exists: async ({ index }) => ({ body: this.docs.has(index) }),
      create: async ({ index }) => { this.docs.set(index, new Map()); return { body: { acknowledged: true } }; },
      putMapping: async () => ({ body: { acknowledged: true } }),
      refresh: async () => ({ body: { _shards: { successful: 1 } } }),
    };
  }
  async exists({ index, id }) { return { body: this.docs.get(index)?.has(id) || false }; }
  async index({ index, id, body, op_type }) {
    const docs = this.docs.get(index);
    if (op_type === 'create' && docs.has(id)) throw Object.assign(new Error('exists'), { statusCode: 409 });
    docs.set(id, structuredClone(body));
    return { body: { _id: id } };
  }
  async search({ index, size }) {
    const hits = [...(this.docs.get(index)?.entries() || [])]
      .filter(([id]) => id !== '_legacy-json-import-v1')
      .map(([id, _source]) => ({ _id: id, _source: structuredClone(_source) }));
    return { body: { hits: { hits: hits.slice(0, size) } } };
  }
}

test('legacy target JSON imports once into OpenSearch and remains untouched as a migration copy', async () => {
  const dir = await fs.mkdtemp(path.join(osPath.tmpdir(), 'snmp-targets-'));
  const sourceFile = path.join(dir, 'devices.json');
  const source = [{ id: 'device-1', host: '192.0.2.4', version: '3', organization: 'Example', branch: 'Lab', credential_id: 'device-1' }];
  await fs.writeFile(sourceFile, JSON.stringify(source));
  try {
    const os = new MemoryOpenSearch();
    const first = await initializeDeviceTargetIndex(os, 'nms-device-targets', sourceFile);
    const second = await initializeDeviceTargetIndex(os, 'nms-device-targets', sourceFile);
    const targets = await listDeviceTargets(os, 'nms-device-targets');
    assert.equal(first.imported, 1);
    assert.equal(second.skipped, true);
    assert.deepEqual(targets.map(({ id, host, organization, branch }) => ({ id, host, organization, branch })),
      [{ id: 'device-1', host: '192.0.2.4', organization: 'Example', branch: 'Lab' }]);
    assert.deepEqual(JSON.parse(await fs.readFile(sourceFile, 'utf8')), source);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
