import test from 'node:test';
import assert from 'node:assert/strict';
import { createUserService } from '../src/services/userService.js';

class MemoryOpenSearch {
  constructor() { this.records = new Map(); }
  async get({ id }) {
    if (!this.records.has(id)) throw Object.assign(new Error('missing'), { statusCode: 404 });
    return { body: { _id: id, _source: structuredClone(this.records.get(id)) } };
  }
  async index({ id, body, op_type }) {
    if (op_type === 'create' && this.records.has(id)) throw Object.assign(new Error('exists'), { statusCode: 409 });
    this.records.set(id, structuredClone(body));
  }
  async search() {
    return { body: { hits: { hits: [...this.records.entries()].map(([_id, _source]) => ({ _id, _source: structuredClone(_source) })) } } };
  }
  async count({ body }) {
    const filters = body.query.bool.filter;
    const count = [...this.records.values()].filter((record) => filters.every(({ term }) => Object.entries(term).every(([key, value]) => record[key] === value))).length;
    return { body: { count } };
  }
  async delete({ id }) { this.records.delete(id); }
}

function fixture() {
  const os = new MemoryOpenSearch();
  const events = [];
  const service = createUserService({ os, index: 'users', audit: (...args) => events.push(args) });
  return { os, events, service };
}

test('account passwords are scrypt hashed, hidden from list output and verified', async () => {
  const { os, service } = fixture();
  await service.create({ username: 'root.admin', role: 'admin', password: 'bootstrap-password-long' }, 'bootstrap');
  const account = await service.create({ username: 'ops.viewer', full_name: 'Ops Viewer', role: 'viewer', password: 'a-long-test-password' }, 'root');
  assert.equal(account.username, 'ops.viewer');
  assert.equal(account.role, 'viewer');
  assert.equal('password_hash' in account, false);
  const stored = os.records.get('ops.viewer');
  assert.notEqual(stored.password_hash, 'a-long-test-password');
  assert.equal(await service.verifyPassword(stored, 'a-long-test-password'), true);
  assert.equal(await service.verifyPassword(stored, 'wrong-password'), false);
});

test('account role updates work and the last active administrator cannot be removed', async () => {
  const { os, service } = fixture();
  await service.create({ username: 'root.admin', full_name: 'Root', role: 'admin', password: 'a-long-test-password' }, 'bootstrap');
  await assert.rejects(service.update('root.admin', { active: false }, 'support.admin'), (error) => error.status === 409);
  await assert.rejects(service.remove('root.admin', 'another-admin'), (error) => error.status === 409);
  const user = await service.create({ username: 'network.ops', role: 'viewer', password: 'another-long-password' }, 'root.admin');
  const updated = await service.update(user.username, { role: 'operator' }, 'root.admin');
  assert.equal(updated.role, 'operator');
  assert.equal(os.records.get(user.username).auth_version, 1);
});
