import { branchMapping, organizationMapping } from '../models/organizationSchema.js';

async function ensureIndex(os, index, mappings) {
  const result = await os.indices.exists({ index });
  if (result.body) { await os.indices.putMapping({ index, body: mappings }); return; }
  try { await os.indices.create({ index, body: { mappings } }); }
  catch (error) { if (error.statusCode !== 409) throw error; }
}

function sourceRows(response) {
  return response.body.hits.hits.map((hit) => ({ ...hit._source, id: hit._id }));
}

export async function ensureOrganizationIndexes(os, organizationIndex, branchIndex) {
  await ensureIndex(os, organizationIndex, organizationMapping);
  await ensureIndex(os, branchIndex, branchMapping);
}

export async function findOrganizationByName(os, index, normalized) {
  const response = await os.search({ index, size: 1, body: { query: { term: { normalized_name: normalized } } } });
  return sourceRows(response)[0] || null;
}

export async function findBranchByName(os, index, organizationId, normalized) {
  const response = await os.search({ index, size: 1, body: { query: { bool: { filter: [
    { term: { organization_id: organizationId } }, { term: { normalized_name: normalized } },
  ] } } } });
  return sourceRows(response)[0] || null;
}

export async function getOrganization(os, index, id) {
  try {
    const response = await os.get({ index, id });
    return { ...response.body._source, id: response.body._id };
  } catch (error) { if (error.statusCode === 404) return null; throw error; }
}

export async function getBranch(os, index, id) {
  try {
    const response = await os.get({ index, id });
    return { ...response.body._source, id: response.body._id };
  } catch (error) { if (error.statusCode === 404) return null; throw error; }
}

export async function listOrganizations(os, index) {
  const response = await os.search({ index, size: 1000, body: { query: { term: { status: 'active' } }, sort: [{ name: 'asc' }] } });
  return sourceRows(response);
}

export async function listAllOrganizations(os, index) {
  const response = await os.search({ index, size: 1000, body: { query: { match_all: {} }, sort: [{ name: 'asc' }] } });
  return sourceRows(response);
}

export async function listAllBranches(os, index) {
  const response = await os.search({ index, size: 5000, body: { query: { match_all: {} }, sort: [{ organization_name: 'asc' }, { name: 'asc' }] } });
  return sourceRows(response);
}

export async function listBranches(os, index, organizationId) {
  const response = await os.search({ index, size: 5000, body: { query: { bool: { filter: [
    { term: { organization_id: organizationId } }, { term: { status: 'active' } },
  ] } }, sort: [{ name: 'asc' }] } });
  return sourceRows(response);
}

export async function createDocument(os, index, id, document) {
  try {
    await os.index({ index, id, body: document, op_type: 'create', refresh: true });
  } catch (error) { if (error.statusCode !== 409) throw error; }
  const response = await os.get({ index, id });
  return { ...response.body._source, id: response.body._id };
}

export async function saveDocument(os, index, id, document) {
  await os.index({ index, id, body: document, refresh: true });
  return { ...document, id };
}

export async function deleteDocument(os, index, id) {
  await os.delete({ index, id, refresh: true });
}
