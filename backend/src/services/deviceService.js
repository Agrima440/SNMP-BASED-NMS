import { randomUUID } from 'node:crypto';
import { isIPv4 } from 'node:net';

function invalid(message) { throw Object.assign(new Error(message), { status: 400 }); }
function notFound() { throw Object.assign(new Error('Device was not found.'), { status: 404 }); }

export function createDeviceService({ os, inventoryIndex, metricsIndex, targetIndex, organizationService,
  readTargets, saveTarget, removeTarget, readCredentials, writeCredentials, audit }) {
  async function create(input, actor) {
    const { name, host, version = '2c', community, username, security_level = 'authPriv',
      auth_protocol = 'SHA', auth_password, priv_protocol = 'AES', privacy_password,
      role = 'network-device', organization_id = '', branch_id = '', organization = '', branch = '',
      region = '', zone = '', latitude = null, longitude = null, site_address = '', tags = [], poll_seconds = 60,
      vendor = '', model = '', firmware = '', port = 161, timeout = 2, retries = 1, context_name = '' } = input || {};
    if (![name, host].every((value) => typeof value === 'string' && value.trim())) invalid('Hostname and management IPv4 address are required.');
    if (!isIPv4(host.trim())) invalid('Enter a valid numeric IPv4 address.');
    if (!['1', '2c', '3'].includes(version)) invalid('Supported SNMP versions are v1, v2c and v3.');
    if (version === '3') {
      if (typeof username !== 'string' || username.trim().length < 1 || username.length > 128) invalid('SNMPv3 username is required (maximum 128 characters).');
      if (!['noAuthNoPriv', 'authNoPriv', 'authPriv'].includes(security_level)) invalid('Invalid SNMPv3 security level.');
      if (security_level !== 'noAuthNoPriv' && (!['SHA', 'SHA224', 'SHA256', 'SHA384', 'SHA512'].includes(auth_protocol) || typeof auth_password !== 'string' || auth_password.length < 8)) invalid('SNMPv3 authentication requires a supported SHA/SHA-2 protocol and a passphrase of at least 8 characters.');
      if (security_level === 'authPriv' && (!['AES', 'AES192', 'AES256'].includes(priv_protocol) || typeof privacy_password !== 'string' || privacy_password.length < 8)) invalid('SNMPv3 authPriv requires AES privacy and a passphrase of at least 8 characters.');
    } else if (typeof community !== 'string' || !community.trim()) invalid('A read-only SNMP community is required for v1/v2c.');
    if (!Number.isInteger(Number(poll_seconds)) || Number(poll_seconds) < 5 || Number(poll_seconds) > 86400) invalid('Poll interval must be an integer from 5 to 86400 seconds.');
    if (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) invalid('SNMP port must be between 1 and 65535.');
    if (!Number.isFinite(Number(timeout)) || Number(timeout) < 0.2 || Number(timeout) > 60) invalid('SNMP timeout must be between 0.2 and 60 seconds.');
    if (!Number.isInteger(Number(retries)) || Number(retries) < 0 || Number(retries) > 10) invalid('SNMP retry count must be between 0 and 10.');
    if (![role, organization, branch, region, zone, site_address, vendor, model, firmware, context_name].every((value) => typeof value === 'string') || [vendor, model, firmware].some((value) => value.length > 120) || context_name.length > 128 || !Array.isArray(tags) || tags.some((tag) => typeof tag !== 'string')) invalid('Device and site fields must be text; vendor/model/firmware max 120 and SNMP context max 128 characters.');
    if (latitude !== null && (!Number.isFinite(Number(latitude)) || Number(latitude) < -90 || Number(latitude) > 90)) invalid('Latitude must be between -90 and 90.');
    if (longitude !== null && (!Number.isFinite(Number(longitude)) || Number(longitude) < -180 || Number(longitude) > 180)) invalid('Longitude must be between -180 and 180.');

    const organizationAssignment = await organizationService.resolveSelection(organization_id, branch_id, organization, branch);
    if (!organizationAssignment.organization_id || !organizationAssignment.branch_id) invalid('Select an organization and a branch belonging to that organization.');
    const targets = await readTargets();
    if (targets.some((target) => target.host === host.trim())) throw Object.assign(new Error('This management IP is already configured. Open the existing device to edit it.'), { status: 409 });
    let id = randomUUID();
    while (targets.some((target) => target.id === id)) id = randomUUID();

    const credentials = await readCredentials();
    credentials[id] = version === '3'
      ? { username: username.trim(), security_level, auth_protocol, auth_password: auth_password || '', priv_protocol, privacy_password: privacy_password || '' }
      : { community: community.trim() };
    await writeCredentials(credentials);
    const now = new Date().toISOString();
    const target = { id, record_type: 'device', name: name.trim(), host: host.trim(), port: Number(port), version,
      timeout: Number(timeout), retries: Number(retries), context_name: context_name.trim(),
      credential_id: id, role: role.trim(), vendor: vendor.trim(), model: model.trim(), firmware: firmware.trim(), ...organizationAssignment,
      region: organizationAssignment.region || region.trim(), zone: organizationAssignment.zone || zone.trim(),
      latitude: latitude === null ? null : Number(latitude), longitude: longitude === null ? null : Number(longitude),
      site_address: site_address.trim(), tags: tags.map((tag) => tag.trim()).filter(Boolean),
      poll_seconds: Number(poll_seconds), created_at: now, updated_at: now };
    try { await saveTarget(target, true); }
    catch (error) { delete credentials[id]; await writeCredentials(credentials); throw error; }
    audit('device_created', { username: actor, device_id: id, host: host.trim(), snmp_version: version });
    return { saved: true, id, note: 'Device and credentials saved. Monitoring will begin automatically.' };
  }

  async function update(id, input, actor) {
    const targets = await readTargets();
    const index = targets.findIndex((target) => target.id === id);
    if (index < 0) notFound();
    const current = targets[index];
    const { name = current.name, host = current.host, role = current.role,
      vendor = current.vendor || '', model = current.model || '', firmware = current.firmware || '',
      organization_id = current.organization_id || '', branch_id = current.branch_id || '',
      organization = current.organization || '', branch = current.branch || '',
      region = current.region || '', zone = current.zone || '', latitude = current.latitude ?? null,
      longitude = current.longitude ?? null, site_address = current.site_address || '',
      tags = current.tags || [], poll_seconds = current.poll_seconds || 60, port = current.port || 161,
      timeout = current.timeout ?? 2, retries = current.retries ?? 1, context_name = current.context_name || '' } = input || {};
    if (![name, host, role, organization, branch, region, zone, site_address, vendor, model, firmware, context_name].every((value) => typeof value === 'string') || [vendor, model, firmware].some((value) => value.length > 120) || context_name.length > 128) invalid('Device and site fields must be text; vendor/model/firmware are limited to 120 characters.');
    if (!name.trim() || !isIPv4(host.trim())) invalid('Enter a device name and valid IPv4 address.');
    if (!Number.isInteger(Number(poll_seconds)) || Number(poll_seconds) < 5 || Number(poll_seconds) > 86400) invalid('Poll interval must be an integer from 5 to 86400 seconds.');
    if (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535 || !Number.isFinite(Number(timeout)) || Number(timeout) < 0.2 || Number(timeout) > 60 || !Number.isInteger(Number(retries)) || Number(retries) < 0 || Number(retries) > 10) invalid('SNMP port, timeout or retry count is outside the allowed range.');
    if (targets.some((target, i) => i !== index && target.host === host.trim())) throw Object.assign(new Error('Another device already uses this target IP.'), { status: 409 });
    if (latitude !== null && (!Number.isFinite(Number(latitude)) || Number(latitude) < -90 || Number(latitude) > 90)) invalid('Latitude must be between -90 and 90.');
    if (longitude !== null && (!Number.isFinite(Number(longitude)) || Number(longitude) < -180 || Number(longitude) > 180)) invalid('Longitude must be between -180 and 180.');
    if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== 'string')) invalid('Tags must be a list of text values.');
    const organizationAssignment = await organizationService.resolveSelection(organization_id, branch_id, organization, branch);
    if (!organizationAssignment.organization_id || !organizationAssignment.branch_id) invalid('Select an organization and a branch belonging to that organization.');
    const target = { ...current, name: name.trim(), host: host.trim(), role: role.trim(), vendor: vendor.trim(), model: model.trim(), firmware: firmware.trim(), ...organizationAssignment,
      region: organizationAssignment.region || region.trim(), zone: organizationAssignment.zone || zone.trim(), latitude: latitude === null ? null : Number(latitude),
      longitude: longitude === null ? null : Number(longitude), site_address: site_address.trim(),
      tags: tags.map((tag) => tag.trim()).filter(Boolean), poll_seconds: Number(poll_seconds), port: Number(port), timeout: Number(timeout), retries: Number(retries), context_name: context_name.trim(), updated_at: new Date().toISOString() };
    await saveTarget(target);
    audit('device_updated', { username: actor, device_id: id });
    return { saved: true, note: 'Device details updated.' };
  }

  async function remove(id, actor) {
    const targets = await readTargets();
    const target = targets.find((item) => item.id === id);
    if (!target) notFound();
    await removeTarget(id);
    const credentials = await readCredentials();
    delete credentials[target.credential_id || target.id];
    await writeCredentials(credentials);
    for (const index of [inventoryIndex, metricsIndex]) {
      try { await os.deleteByQuery({ index, body: { query: { term: { device_id: id } } }, conflicts: 'proceed', refresh: true }); }
      catch (error) { if (![404, 400].includes(error.statusCode)) throw error; }
    }
    audit('device_deleted', { username: actor, device_id: id });
    return { deleted: true, note: 'Device and stored telemetry were removed.' };
  }

  return { create, update, remove };
}
