import fs from 'node:fs/promises';

const targetMapping = { properties: {
  id: { type: 'keyword' }, record_type: { type: 'keyword' }, name: { type: 'keyword' }, host: { type: 'ip' }, port: { type: 'integer' },
  version: { type: 'keyword' }, credential_id: { type: 'keyword' }, role: { type: 'keyword' },
  timeout: { type: 'float' }, retries: { type: 'integer' }, context_name: { type: 'keyword' },
  vendor: { type: 'keyword' }, model: { type: 'keyword' }, firmware: { type: 'keyword' },
  organization_id: { type: 'keyword' }, organization: { type: 'keyword' },
  branch_id: { type: 'keyword' }, branch: { type: 'keyword' },
  region: { type: 'keyword' }, zone: { type: 'keyword' }, latitude: { type: 'float' }, longitude: { type: 'float' },
  site_address: { type: 'text' }, tags: { type: 'keyword' }, poll_seconds: { type: 'integer' },
  created_at: { type: 'date' }, updated_at: { type: 'date' },
} };

export async function initializeDeviceTargetIndex(os, index, legacyFile) {
  const exists = await os.indices.exists({ index });
  if (!exists.body) {
    try { await os.indices.create({ index, body: { mappings: targetMapping } }); }
    catch (error) { if (error.statusCode !== 409) throw error; }
  } else {
    await os.indices.putMapping({ index, body: targetMapping });
  }

  if ((await os.exists({ index, id: '_legacy-json-import-v1' })).body) return { imported: 0, skipped: true };
  let targets;
  try { targets = JSON.parse(await fs.readFile(legacyFile, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') targets = []; else throw error; }
  if (!Array.isArray(targets)) throw new Error('Legacy SNMP target file must contain a JSON array.');
  let imported = 0;
  for (const target of targets) {
    if (!target || typeof target.id !== 'string' || typeof target.host !== 'string') continue;
    try {
      await os.index({ index, id: target.id, body: { ...target, record_type: 'device', updated_at: new Date().toISOString() }, op_type: 'create', refresh: false });
      imported += 1;
    } catch (error) { if (error.statusCode !== 409) throw error; }
  }
  await os.index({ index, id: '_legacy-json-import-v1', body: { record_type: 'migration', completed_at: new Date().toISOString(), imported }, refresh: false });
  await os.indices.refresh({ index });
  return { imported, skipped: false };
}

export async function listDeviceTargets(os, index) {
  const response = await os.search({ index, size: 10000, body: { query: { term: { record_type: 'device' } }, sort: [{ id: 'asc' }] } });
  return response.body.hits.hits.map((hit) => ({ ...hit._source, id: hit._id }));
}

export async function saveDeviceTarget(os, index, target, create = false) {
  await os.index({ index, id: target.id, body: { ...target, record_type: 'device' }, refresh: true, ...(create ? { op_type: 'create' } : {}) });
}

export async function removeDeviceTarget(os, index, id) {
  await os.delete({ index, id, refresh: true });
}
