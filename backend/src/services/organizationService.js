import { createHash } from 'node:crypto';
import {
  createDocument, deleteDocument, ensureOrganizationIndexes, findBranchByName, findOrganizationByName,
  getBranch, getOrganization, listAllBranches, listAllOrganizations, listBranches, listOrganizations, saveDocument,
} from '../repositories/organizationRepository.js';
import { normalizedName } from '../models/organizationSchema.js';

function stableId(kind, key) {
  return `${kind}-${createHash('sha256').update(key).digest('hex').slice(0, 24)}`;
}

function notFound(message) { return Object.assign(new Error(message), { status: 404 }); }
function optionalSiteValue(value, label) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string') throw Object.assign(new Error(`${label} must be text.`), { status: 400 });
  const normalized = value.normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (normalized.length > 120 || /[\u0000-\u001f]/.test(normalized)) throw Object.assign(new Error(`${label} must be at most 120 printable characters.`), { status: 400 });
  return normalized;
}

export function createOrganizationService({ os, organizationIndex, branchIndex, readTargets, saveTarget }) {
  async function organizationForName(value, source = 'api') {
    const parsed = normalizedName(value, 'Organization name');
    const existing = await findOrganizationByName(os, organizationIndex, parsed.normalized);
    if (existing) return existing;
    const now = new Date().toISOString();
    const id = stableId('org', parsed.normalized);
    return createDocument(os, organizationIndex, id, {
      id, name: parsed.name, normalized_name: parsed.normalized, status: 'active',
      created_at: now, updated_at: now, source,
    });
  }

  async function branchForName(organization, value, source = 'api', details = {}) {
    const parsed = normalizedName(value, 'Branch name');
    const existing = await findBranchByName(os, branchIndex, organization.id, parsed.normalized);
    if (existing) return existing;
    const now = new Date().toISOString();
    const id = stableId('branch', `${organization.id}\0${parsed.normalized}`);
    return createDocument(os, branchIndex, id, {
      id, organization_id: organization.id, organization_name: organization.name,
      name: parsed.name, normalized_name: parsed.normalized, status: 'active',
      region: optionalSiteValue(details.region, 'Region'), zone: optionalSiteValue(details.zone, 'Zone'),
      created_at: now, updated_at: now, source,
    });
  }

  async function initialize() {
    await ensureOrganizationIndexes(os, organizationIndex, branchIndex);
    const targets = await readTargets();
    let changed = false;
    for (const target of targets) {
      const orgName = String(target.organization || '').trim();
      if (!orgName) continue;
      const organization = await organizationForName(orgName, 'device-config-migration');
      let branch = null;
      const branchName = String(target.branch || '').trim();
      if (branchName) branch = await branchForName(organization, branchName, 'device-config-migration');
      if (target.organization_id !== organization.id || (branch && target.branch_id !== branch.id)) {
        target.organization_id = organization.id;
        if (branch) target.branch_id = branch.id;
        else delete target.branch_id;
        changed = true;
      }
    }
    if (changed) {
      for (const target of targets) {
        if (target.organization_id) await saveTarget(target);
      }
    }
  }

  async function createOrganization(name) {
    const parsed = normalizedName(name, 'Organization name');
    if (await findOrganizationByName(os, organizationIndex, parsed.normalized)) {
      throw Object.assign(new Error('An organization with this name already exists.'), { status: 409 });
    }
    return organizationForName(parsed.name);
  }

  async function createBranch(organizationId, name, details = {}) {
    const organization = await getOrganization(os, organizationIndex, organizationId);
    if (!organization || organization.status !== 'active') throw notFound('Organization was not found or is inactive.');
    const parsed = normalizedName(name, 'Branch name');
    if (await findBranchByName(os, branchIndex, organization.id, parsed.normalized)) {
      throw Object.assign(new Error('This branch already exists in the selected organization.'), { status: 409 });
    }
    return branchForName(organization, parsed.name, 'api', details);
  }

  async function updateOrganization(id, name) {
    const current = await getOrganization(os, organizationIndex, id);
    if (!current) throw notFound('Organization was not found.');
    const parsed = normalizedName(name, 'Organization name');
    const duplicate = await findOrganizationByName(os, organizationIndex, parsed.normalized);
    if (duplicate && duplicate.id !== id) throw Object.assign(new Error('An organization with this name already exists.'), { status: 409 });
    const updated = { ...current, name: parsed.name, normalized_name: parsed.normalized, updated_at: new Date().toISOString() };
    await saveDocument(os, organizationIndex, id, updated);
    const branches = await listAllBranches(os, branchIndex);
    for (const branch of branches.filter((item) => item.organization_id === id)) {
      await saveDocument(os, branchIndex, branch.id, { ...branch, organization_name: parsed.name, updated_at: updated.updated_at });
    }
    for (const target of await readTargets()) if (target.organization_id === id) {
      target.organization = parsed.name;
      await saveTarget(target);
    }
    return updated;
  }

  async function deleteOrganization(id) {
    const current = await getOrganization(os, organizationIndex, id);
    if (!current) throw notFound('Organization was not found.');
    const [branches, targets] = await Promise.all([listAllBranches(os, branchIndex), readTargets()]);
    const linkedBranches = branches.filter((item) => item.organization_id === id);
    const linkedDevices = targets.filter((item) => item.organization_id === id);
    if (linkedBranches.length || linkedDevices.length) throw Object.assign(new Error(`Cannot delete this organization while it has ${linkedBranches.length} branch(es) and ${linkedDevices.length} device(s). Remove or reassign them first.`), { status: 409 });
    await deleteDocument(os, organizationIndex, id);
    return { deleted: true };
  }

  async function updateBranch(id, name, details = {}) {
    const current = await getBranch(os, branchIndex, id);
    if (!current) throw notFound('Branch was not found.');
    const organization = await getOrganization(os, organizationIndex, current.organization_id);
    if (!organization) throw notFound('Parent organization was not found.');
    const parsed = normalizedName(name, 'Branch name');
    const duplicate = await findBranchByName(os, branchIndex, organization.id, parsed.normalized);
    if (duplicate && duplicate.id !== id) throw Object.assign(new Error('This branch already exists in the selected organization.'), { status: 409 });
    const updated = { ...current, name: parsed.name, normalized_name: parsed.normalized,
      region: optionalSiteValue(details.region ?? current.region, 'Region'),
      zone: optionalSiteValue(details.zone ?? current.zone, 'Zone'), updated_at: new Date().toISOString() };
    await saveDocument(os, branchIndex, id, updated);
    for (const target of await readTargets()) if (target.branch_id === id) {
      target.branch = parsed.name;
      if (updated.region) target.region = updated.region;
      if (updated.zone) target.zone = updated.zone;
      await saveTarget(target);
    }
    return updated;
  }

  async function deleteBranch(id) {
    const current = await getBranch(os, branchIndex, id);
    if (!current) throw notFound('Branch was not found.');
    const linkedDevices = (await readTargets()).filter((item) => item.branch_id === id);
    if (linkedDevices.length) throw Object.assign(new Error(`Cannot delete this branch while ${linkedDevices.length} device(s) are assigned to it. Reassign them first.`), { status: 409 });
    await deleteDocument(os, branchIndex, id);
    return { deleted: true };
  }

  async function managementData() {
    const [organizations, branches, targets] = await Promise.all([
      listAllOrganizations(os, organizationIndex), listAllBranches(os, branchIndex), readTargets(),
    ]);
    const branchCounts = new Map(); const deviceCounts = new Map(); const onlineCounts = new Map();
    for (const branch of branches) branchCounts.set(branch.organization_id, (branchCounts.get(branch.organization_id) || 0) + 1);
    for (const target of targets) {
      if (target.organization_id) deviceCounts.set(target.organization_id, (deviceCounts.get(target.organization_id) || 0) + 1);
      if (target.branch_id) deviceCounts.set(target.branch_id, (deviceCounts.get(target.branch_id) || 0) + 1);
    }
    let inventory = [];
    if (targets.length) {
      try {
        const result = await os.search({ index: process.env.SNMP_INVENTORY_INDEX || 'nms-device-inventory', size: 10000,
          body: { query: { terms: { device_id: targets.map((target) => target.id) } }, _source: ['device_id', 'status'] } });
        inventory = result.body.hits.hits.map(({ _source }) => ({ id: _source.device_id, online: _source.status === 'online' }));
      } catch (error) { if (error.statusCode !== 404) throw error; }
    }
    const targetById = new Map(targets.map((target) => [target.id, target]));
    for (const device of inventory) {
      if (!device.online) continue;
      const target = targetById.get(device.id);
      if (target?.organization_id) onlineCounts.set(target.organization_id, (onlineCounts.get(target.organization_id) || 0) + 1);
      if (target?.branch_id) onlineCounts.set(target.branch_id, (onlineCounts.get(target.branch_id) || 0) + 1);
    }
    return {
      organizations: organizations.map((organization) => ({ ...organization,
        branch_count: branchCounts.get(organization.id) || 0,
        device_count: deviceCounts.get(organization.id) || 0,
        online_count: onlineCounts.get(organization.id) || 0 })),
      branches: branches.map((branch) => ({ ...branch,
        device_count: deviceCounts.get(branch.id) || 0,
        online_count: onlineCounts.get(branch.id) || 0 })),
    };
  }

  async function resolveSelection(organizationId, branchId, legacyOrganization = '', legacyBranch = '') {
    if (!organizationId && !branchId && !legacyOrganization && !legacyBranch) {
      return { organization_id: '', organization: '', branch_id: '', branch: '', region: '', zone: '' };
    }
    let organization = organizationId ? await getOrganization(os, organizationIndex, organizationId) : null;
    if (!organization && legacyOrganization) {
      const parsed = normalizedName(legacyOrganization, 'Organization name');
      organization = await findOrganizationByName(os, organizationIndex, parsed.normalized);
    }
    if (!organization || organization.status !== 'active') throw notFound('Select an active organization.');

    let branch = branchId ? await getBranch(os, branchIndex, branchId) : null;
    if (!branch && legacyBranch) {
      const parsed = normalizedName(legacyBranch, 'Branch name');
      branch = await findBranchByName(os, branchIndex, organization.id, parsed.normalized);
    }
    if (branchId || legacyBranch) {
      if (!branch || branch.status !== 'active' || branch.organization_id !== organization.id) {
        throw Object.assign(new Error('Select a branch belonging to the selected organization.'), { status: 400 });
      }
    }
    return { organization_id: organization.id, organization: organization.name,
      branch_id: branch?.id || '', branch: branch?.name || '', region: branch?.region || '', zone: branch?.zone || '' };
  }

  return {
    initialize,
    listOrganizations: () => listOrganizations(os, organizationIndex),
    managementData,
    listBranches: async (organizationId) => {
      const organization = await getOrganization(os, organizationIndex, organizationId);
      if (!organization || organization.status !== 'active') throw notFound('Organization was not found.');
      return listBranches(os, branchIndex, organization.id);
    },
    createOrganization,
    createBranch,
    updateOrganization,
    deleteOrganization,
    updateBranch,
    deleteBranch,
    resolveSelection,
  };
}
