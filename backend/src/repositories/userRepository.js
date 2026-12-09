export async function ensureUserIndex(os, index) {
  const mappings = { properties: {
    username: { type: 'keyword' }, full_name: { type: 'keyword' }, role: { type: 'keyword' },
    active: { type: 'boolean' }, salt: { type: 'keyword', index: false }, password_hash: { type: 'keyword', index: false },
    auth_version: { type: 'integer' }, created_at: { type: 'date' }, updated_at: { type: 'date' }, last_login_at: { type: 'date' },
  } };
  const exists = await os.indices.exists({ index });
  if (exists.body) { await os.indices.putMapping({ index, body: mappings }); return; }
  try {
    await os.indices.create({ index, body: { mappings } });
  } catch (error) { if (error.statusCode !== 409) throw error; }
}

export async function getUser(os, index, username) {
  try {
    const result = await os.get({ index, id: username });
    return { ...result.body._source, username: result.body._id };
  } catch (error) { if (error.statusCode === 404) return null; throw error; }
}

export async function listUsers(os, index) {
  const result = await os.search({ index, size: 1000, body: { query: { match_all: {} }, sort: [{ username: 'asc' }] } });
  return result.body.hits.hits.map(({ _id, _source }) => ({
    username: _id, full_name: _source.full_name || '', role: _source.role,
    active: _source.active !== false, created_at: _source.created_at, updated_at: _source.updated_at,
    last_login_at: _source.last_login_at || null,
  }));
}

export async function countActiveAdmins(os, index) {
  const result = await os.count({ index, body: { query: { bool: { filter: [
    { term: { role: 'admin' } }, { term: { active: true } },
  ] } } } });
  return result.body.count;
}

export async function saveUser(os, index, username, record, create = false) {
  await os.index({ index, id: username, body: record, refresh: true, ...(create ? { op_type: 'create' } : {}) });
}

export async function deleteUser(os, index, username) {
  await os.delete({ index, id: username, refresh: true });
}
