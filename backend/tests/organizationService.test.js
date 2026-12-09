import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrganizationService } from '../src/services/organizationService.js';

class MemoryOpenSearch {
  constructor() {
    this.data = new Map();
    this.indices = {
      exists: async ({ index }) => ({ body: this.data.has(index) }),
      create: async ({ index }) => { this.data.set(index, new Map()); return { body: { acknowledged: true } }; },
      putMapping: async () => ({ body: { acknowledged: true } }),
    };
  }
  async index({ index, id, body, op_type }) {
    const rows = this.data.get(index);
    if (op_type === 'create' && rows.has(id)) throw Object.assign(new Error('exists'), { statusCode: 409 });
    rows.set(id, structuredClone(body));
    return { body: { _id: id } };
  }
  async get({ index, id }) {
    const doc = this.data.get(index)?.get(id);
    if (!doc) throw Object.assign(new Error('missing'), { statusCode: 404 });
    return { body: { _id: id, _source: structuredClone(doc) } };
  }
  async delete({ index, id }) { this.data.get(index)?.delete(id); }
  async search({ index, body, size }) {
    let docs = [...(this.data.get(index)?.entries() || [])].map(([id, doc]) => ({ _id: id, _source: structuredClone(doc) }));
    const query = body.query;
    if (query?.term) docs = docs.filter(({ _source }) => Object.entries(query.term).every(([key, value]) => _source[key] === value));
    if (query?.bool?.filter) docs = docs.filter(({ _source }) => query.bool.filter.every((filter) => {
      const [key, value] = Object.entries(filter.term)[0]; return _source[key] === value;
    }));
    if (body.sort?.length) docs.sort((a, b) => String(a._source.name).localeCompare(String(b._source.name)));
    return { body: { hits: { hits: docs.slice(0, size) } } };
  }
}

function fixture(targets) {
  const os = new MemoryOpenSearch();
  const options = { os, organizationIndex: 'orgs', branchIndex: 'branches', targetsPath: '/unused/devices.json',
    readTargets: async () => structuredClone(targets), saveTarget: async (target) => {
      const index = targets.findIndex((item) => item.id === target.id);
      if (index >= 0) targets[index] = structuredClone(target);
    } };
  return { os, targets, service: createOrganizationService(options) };
}

test('legacy device organization/branch names migrate to linked OpenSearch records and stable IDs', async () => {
  const { targets, service, os } = fixture([{ id: 'device-1', organization: ' North  Region ', branch: 'Gurgaon' }]);
  await service.initialize();
  const orgs = await service.listOrganizations();
  const branches = await service.listBranches(orgs[0].id);
  assert.equal(orgs.length, 1);
  assert.equal(orgs[0].name, 'North Region');
  assert.equal(branches[0].name, 'Gurgaon');
  assert.equal(targets[0].organization_id, orgs[0].id);
  assert.equal(targets[0].branch_id, branches[0].id);
  assert.ok(os.data.has('orgs') && os.data.has('branches'));
});

test('organization selection rejects a branch owned by another organization', async () => {
  const { service } = fixture([]);
  await service.initialize();
  const first = await service.createOrganization('North');
  const second = await service.createOrganization('South');
  const branch = await service.createBranch(first.id, 'Gurgaon');
  await assert.rejects(service.resolveSelection(second.id, branch.id), /belonging to the selected organization/);
});

test('branch names are scoped to an organization and duplicate organizations are rejected', async () => {
  const { service } = fixture([]);
  await service.initialize();
  const north = await service.createOrganization('North');
  const south = await service.createOrganization('South');
  await service.createBranch(north.id, 'Central');
  await service.createBranch(south.id, 'Central');
  await assert.rejects(service.createOrganization(' north '), (error) => error.status === 409);
  assert.equal((await service.listBranches(north.id)).length, 1);
});

test('organization and branch renames sync target metadata, and linked records cannot be deleted', async () => {
  const { targets, service, os } = fixture([{ id: 'device-1', organization: 'North', branch: 'Central' }]);
  await service.initialize();
  const org = (await service.listOrganizations())[0];
  const branch = (await service.listBranches(org.id))[0];
  const updatedOrg = await service.updateOrganization(org.id, 'North Networks');
  assert.equal(updatedOrg.name, 'North Networks');
  assert.equal(targets[0].organization, 'North Networks');
  const updatedBranch = await service.updateBranch(branch.id, 'Central Office', { region: 'North', zone: 'Delhi NCR' });
  assert.equal(updatedBranch.name, 'Central Office');
  assert.equal(targets[0].branch, 'Central Office');
  assert.equal(targets[0].region, 'North');
  assert.equal(targets[0].zone, 'Delhi NCR');
  assert.deepEqual(await service.resolveSelection(org.id, branch.id), {
    organization_id: org.id, organization: 'North Networks', branch_id: branch.id,
    branch: 'Central Office', region: 'North', zone: 'Delhi NCR',
  });
  await assert.rejects(service.deleteBranch(branch.id), (error) => error.status === 409);
  await assert.rejects(service.deleteOrganization(org.id), (error) => error.status === 409);
  targets.length = 0;
  await service.deleteBranch(branch.id);
  await service.deleteOrganization(org.id);
  assert.equal(await os.get({ index: 'orgs', id: org.id }).catch(() => null), null);
});
