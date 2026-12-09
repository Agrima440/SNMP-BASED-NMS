import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import fs from 'node:fs/promises';
import path from 'node:path';
import https from 'node:https';
import { createHash, createHmac, timingSafeEqual, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import './config/env.js';
import { branchIndex, inventoryIndex, mibIndex, metricsIndex, organizationIndex, os, osUrl, profileIndex, rawObservationIndex, targetIndex, trapIndex, userIndex } from './config/database.js';
import { createOrganizationController } from './controllers/organizationController.js';
import { createDeviceController } from './controllers/deviceController.js';
import { createDeviceRouter } from './routes/deviceRoutes.js';
import { createOrganizationRouter } from './routes/organizationRoutes.js';
import { createUserController } from './controllers/userController.js';
import { createUserRouter } from './routes/userRoutes.js';
import { createUserService } from './services/userService.js';
import { ensureUserIndex, getUser, listUsers, saveUser } from './repositories/userRepository.js';
import { createDeviceService } from './services/deviceService.js';
import { createOrganizationService } from './services/organizationService.js';
import { initializeDeviceTargetIndex, listDeviceTargets, removeDeviceTarget, saveDeviceTarget } from './repositories/deviceTargetRepository.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = Number(process.env.PORT || 5001);
const apiHost = process.env.HOST || '127.0.0.1';
const tlsCert = process.env.NMS_TLS_CERT_FILE || '';
const tlsKey = process.env.NMS_TLS_KEY_FILE || '';
if (Boolean(tlsCert) !== Boolean(tlsKey)) throw new Error('Configure both NMS_TLS_CERT_FILE and NMS_TLS_KEY_FILE to enable API TLS.');
app.set('trust proxy', 'loopback');
const legacyTargetsPath = path.resolve(here, process.env.SNMP_LEGACY_TARGETS_FILE || process.env.SNMP_TARGETS_FILE || '../../collector/devices.json');
const credentialsPath = path.resolve(here, '../../collector/credentials.json');
const osUser = process.env.OPENSEARCH_USERNAME;
const osPassword = process.env.OPENSEARCH_PASSWORD;
const inventory = inventoryIndex;
const metrics = metricsIndex;
const penLookupCache = new Map([[37831, { name: 'TechRoutes Network Pvt. Ltd.', checkedAt: Date.now() }], [47700, { name: 'Systrome Networks', checkedAt: Date.now() }], [8072, { name: 'Net-SNMP', checkedAt: Date.now() }]]);
const penLookupPending = new Map();

function plainText(value) {
  return value.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code))).trim();
}

async function lookupPenOwner(number) {
  if (!Number.isInteger(number) || number <= 0 || number >= 4294967295) return null;
  const cached = penLookupCache.get(number);
  if (cached && Date.now() - cached.checkedAt < 7 * 24 * 60 * 60 * 1000) return cached.name;
  if (penLookupPending.has(number)) return penLookupPending.get(number);
  const lookup = (async () => {
    try {
      const response = await fetch(`https://www.iana.org/assignments/enterprise-numbers/?q=${number}`, { signal: AbortSignal.timeout(2000) });
      if (!response.ok) throw new Error(`IANA lookup returned ${response.status}`);
      const html = await response.text();
      const escapedNumber = String(number).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = html.match(new RegExp(`<td[^>]*>\\s*${escapedNumber}\\s*</td>\\s*<td[^>]*>([\\s\\S]*?)</td>`, 'i'));
      const name = match ? plainText(match[1]) : null;
      penLookupCache.set(number, { name, checkedAt: Date.now() });
      return name;
    } catch {
      penLookupCache.set(number, { name: null, checkedAt: Date.now() });
      return null;
    } finally { penLookupPending.delete(number); }
  })();
  penLookupPending.set(number, lookup);
  return lookup;
}

function isOpenSearchUnavailable(error) {
  return error?.name === 'ConnectionError' || error?.code === 'ECONNREFUSED' || error?.cause?.code === 'ECONNREFUSED';
}

app.use(helmet());
app.use(cors({ origin: process.env.FRONTEND_ORIGIN?.split(',').map((origin) => origin.trim()) || ['http://localhost:5173'] }));
app.use(express.json({ limit: '32kb' }));

const authUsers = (() => {
  try { return JSON.parse(process.env.NMS_AUTH_USERS || '{}'); }
  catch { throw new Error('NMS_AUTH_USERS must be valid JSON'); }
})();
const tokenSecret = process.env.NMS_AUTH_TOKEN_SECRET || '';
const credentialKey = process.env.NMS_CREDENTIAL_ENCRYPTION_KEY ? Buffer.from(process.env.NMS_CREDENTIAL_ENCRYPTION_KEY, 'base64') : null;
if (Object.keys(authUsers).length > 0 && tokenSecret.length < 32) throw new Error('NMS_AUTH_TOKEN_SECRET must contain at least 32 characters whenever API users are configured.');
for (const [username, user] of Object.entries(authUsers)) {
  if (!username || !user || !['viewer', 'operator', 'admin'].includes(user.role) || !/^[0-9a-f]{32}$/i.test(user.salt || '') || !/^[0-9a-f]{128}$/i.test(user.password_hash || '')) {
    throw new Error(`Invalid scrypt user record for ${username || '(empty username)'} in NMS_AUTH_USERS.`);
  }
}
if (process.env.NODE_ENV === 'production' && (tokenSecret.length < 32 || credentialKey?.length !== 32 || !osUrl.startsWith('https://') || !osUser || !osPassword)) {
  throw new Error('Production requires a 32-character token secret, a base64 32-byte credential key, and authenticated HTTPS OpenSearch.');
}
const loginAttempts = new Map();
let authenticationEnabled = process.env.NODE_ENV === 'production' || Object.keys(authUsers).length > 0;
const audit = (event, details = {}) => console.info(JSON.stringify({ at: new Date().toISOString(), type: 'audit', event, ...details }));
const userService = createUserService({ os, index: userIndex, audit, onAccountsEnabled: () => { authenticationEnabled = true; } });
function issueToken(username, role, authVersion = 0) {
  const payload = Buffer.from(JSON.stringify({ sub: username, role, auth_version: authVersion, exp: Math.floor(Date.now() / 1000) + 4 * 3600 })).toString('base64url');
  const signature = createHmac('sha256', tokenSecret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}
function verifyToken(token) {
  const [payload, signature] = String(token || '').split('.');
  if (!payload || !signature) return null;
  const expected = createHmac('sha256', tokenSecret).update(payload).digest();
  let received;
  try { received = Buffer.from(signature, 'base64url'); } catch { return null; }
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return claims.exp > Math.floor(Date.now() / 1000) ? claims : null;
  } catch { return null; }
}
app.post('/api/auth/login', async (req, res) => {
  const ip = req.ip || 'unknown';
  const attempt = loginAttempts.get(ip) || { count: 0, resetAt: Date.now() + 5 * 60_000 };
  if (Date.now() > attempt.resetAt) { attempt.count = 0; attempt.resetAt = Date.now() + 5 * 60_000; }
  if (attempt.count >= 10) return res.status(429).json({ error: 'Too many login attempts. Try again in five minutes.' });
  attempt.count += 1; loginAttempts.set(ip, attempt);
  const { username: rawUsername, password } = req.body || {};
  const username = typeof rawUsername === 'string' ? rawUsername.trim().toLowerCase() : '';
  const record = authenticationEnabled ? await getUser(os, userIndex, username) : null;
  let valid = false;
  if (record && typeof password === 'string' && typeof record.salt === 'string' && typeof record.password_hash === 'string') {
    try { valid = await userService.verifyPassword(record, password); } catch { valid = false; }
  }
  if (!valid || record.active === false || !['viewer', 'operator', 'admin'].includes(record.role)) {
    audit('login_failed', { ip, username: typeof username === 'string' ? username.slice(0, 80) : '' });
    return res.status(401).json({ error: 'Username or password is incorrect.' });
  }
  loginAttempts.delete(ip);
  const updated = { ...record, last_login_at: new Date().toISOString() };
  delete updated.username;
  await saveUser(os, userIndex, username, updated).catch(() => {});
  audit('login_succeeded', { username, role: record.role, ip });
  res.json({ token: issueToken(username, record.role, record.auth_version || 0), role: record.role, full_name: record.full_name || username, expires_in: 14400 });
});
app.get('/api/auth/mode', (_req, res) => res.json({ authentication: authenticationEnabled }));
app.use('/api', async (req, res, next) => {
  if (!authenticationEnabled && process.env.NODE_ENV !== 'production') { req.user = { sub: 'local-development', role: 'admin' }; return next(); }
  const claims = verifyToken(req.get('authorization')?.replace(/^Bearer\s+/i, ''));
  if (!claims) return res.status(401).json({ error: 'Authentication required or session expired.' });
  try {
    const account = await getUser(os, userIndex, claims.sub);
    if (!account || account.active === false || account.role !== claims.role || (account.auth_version || 0) !== (claims.auth_version || 0)) return res.status(401).json({ error: 'Authentication required or session expired.' });
    req.user = { ...claims, full_name: account.full_name || claims.sub };
    next();
  } catch (error) { next(error); }
});
const requireRole = (...roles) => (req, res, next) => req.user && roles.includes(req.user.role)
  ? next() : res.status(403).json({ error: 'Your role cannot perform this action.' });
app.get('/api/auth/me', (req, res) => res.json({ username: req.user.sub, full_name: req.user.full_name || req.user.sub, role: req.user.role }));
app.use('/api/accounts', createUserRouter({ controller: createUserController(userService), requireRole }));

const validOid = (value) => {
  if (typeof value !== 'string' || !/^\.?\d+(?:\.\d+){1,127}$/.test(value)) return false;
  const arcs = value.replace(/^\./, '').split('.').map(Number);
  return arcs.every((arc) => Number.isSafeInteger(arc) && arc >= 0 && arc <= 4294967295)
    && arcs[0] <= 2 && (arcs[0] === 2 || arcs[1] <= 39);
};
function inspectMib(source) {
  const module = source.match(/^\s*([A-Za-z][A-Za-z0-9-]*)\s+DEFINITIONS\s*::=\s*BEGIN\b/im);
  if (!module || !/\bEND\s*(?:--[^\r\n]*)?\s*$/im.test(source)) throw Object.assign(new Error('File is not a complete ASN.1 MIB module (expected MODULE DEFINITIONS ::= BEGIN ... END).'), { status: 400 });
  const objects = [];
  const objectPattern = /^\s*([A-Za-z][A-Za-z0-9-]*)\s+OBJECT-TYPE\b([\s\S]*?)::=\s*\{([^}]+)\}/gm;
  for (const match of source.matchAll(objectPattern)) {
    const body = match[2];
    objects.push({ name: match[1], syntax: body.match(/\bSYNTAX\s+([^\n]+)/)?.[1]?.trim() || null,
      access: body.match(/\b(?:MAX-ACCESS|ACCESS)\s+(\S+)/)?.[1] || null,
      status: body.match(/\bSTATUS\s+(\S+)/)?.[1] || null,
      oid_assignment: match[3].trim().replace(/\s+/g, ' ') });
  }
  const identityBody = source.match(/\b[A-Za-z][A-Za-z0-9-]*\s+MODULE-IDENTITY\b([\s\S]*?)::=/i)?.[1] || '';
  const revisions = [...identityBody.matchAll(/REVISION\s+"([^"]+)"([\s\S]*?)(?=\bREVISION\s+"|$)/gi)].map((item) => ({ revision: item[1], description: item[2].match(/DESCRIPTION\s+"([^"]*)"/i)?.[1] || null }));
  return { module_name: module[1], module_last_updated: identityBody.match(/LAST-UPDATED\s+"([^"]+)"/i)?.[1] || null,
    revisions, object_count: objects.length, objects };
}
function validateProfileDocument(profile) {
  if (!profile || typeof profile !== 'object' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(profile.id || '') ||
      typeof profile.name !== 'string' || !profile.name.trim() || !Array.isArray(profile.metrics) || !profile.metrics.length) {
    throw Object.assign(new Error('Profile needs a valid id, name and at least one metric.'), { status: 400 });
  }
  const match = profile.match;
  if (!match || typeof match.vendor !== 'string' || !match.vendor.trim() || !validOid(match.sys_object_id_prefix) ||
      typeof match.model_regex !== 'string' || typeof match.firmware_regex !== 'string' ||
      match.model_regex.length > 256 || match.firmware_regex.length > 256) {
    throw Object.assign(new Error('Profile compatibility must specify vendor, model_regex, numeric sys_object_id_prefix and firmware_regex.'), { status: 400 });
  }
  try { new RegExp(match.model_regex, 'i'); new RegExp(match.firmware_regex, 'i'); }
  catch { throw Object.assign(new Error('Profile model/firmware selector is not a valid regular expression.'), { status: 400 }); }
  if (['.*', '.+', '^.*$', '^.+$'].includes(match.firmware_regex.trim()) || match.firmware_regex.includes('REPLACE_AFTER_LAB_TEST')) {
    throw Object.assign(new Error('Firmware compatibility must name a tested firmware pattern; wildcard/placeholders are not approvable.'), { status: 400 });
  }
  const seen = new Set();
  for (const metric of profile.metrics) {
    if (!metric || !/^[a-z][a-z0-9_]{0,63}$/.test(metric.key || '') || seen.has(metric.key) || !validOid(metric.oid) ||
        !['get', 'walk'].includes(metric.operation || 'get') || !['number', 'text', 'enum'].includes(metric.value_type || 'number') ||
        !['custom', 'cpu_percent', 'memory_percent'].includes(metric.role || 'custom')) {
      throw Object.assign(new Error(`Invalid or duplicate metric definition: ${metric?.key || '(missing key)'}.`), { status: 400 });
    }
    seen.add(metric.key);
    for (const field of ['multiplier', 'offset']) if (metric[field] !== undefined && (!Number.isFinite(metric[field]))) throw Object.assign(new Error(`${metric.key}.${field} must be finite.`), { status: 400 });
    if (metric.status !== 'verified') throw Object.assign(new Error(`Metric ${metric.key} must be explicitly verified before approval.`), { status: 400 });
  }
  return profile;
}

function importedModules(source) {
  const uncommented = source.replace(/--[^\r\n]*/g, '');
  const importSection = uncommented.match(/\bIMPORTS\b([\s\S]*?);/i)?.[1] || '';
  return [...new Set([...importSection.matchAll(/\bFROM\s+([A-Za-z][A-Za-z0-9-]*)/g)].map((item) => item[1]))];
}
async function mibSourcesWithDependencies(moduleName, source) {
  const sources = { [moduleName]: source };
  let pending = importedModules(source).filter((name) => name !== moduleName);
  for (let depth = 0; depth < 12 && pending.length && Object.keys(sources).length < 50; depth += 1) {
    const names = [...new Set(pending)].filter((name) => !sources[name]);
    if (!names.length) break;
    pending = [];
    try {
      const { body } = await os.search({ index: mibIndex, size: Math.min(100, names.length), _source: ['module_name', 'source'],
        body: { query: { terms: { module_name: names } } } });
      for (const hit of body.hits.hits) {
        const mib = hit._source;
        if (mib.module_name && mib.source && Buffer.byteLength(mib.source) <= 2 * 1024 * 1024) {
          sources[mib.module_name] = mib.source;
          pending.push(...importedModules(mib.source));
        }
      }
    } catch (error) { if (error.statusCode !== 404) throw error; }
  }
  const totalBytes = Object.values(sources).reduce((sum, value) => sum + Buffer.byteLength(value), 0);
  if (totalBytes > 8 * 1024 * 1024) throw Object.assign(new Error('MIB and dependency source total exceeds 8 MiB.'), { status: 413 });
  return sources;
}
function validateMibCompile(moduleName, sources) {
  const python = process.env.SNMP_MIB_VALIDATOR || path.resolve(here, '../../collector/.venv/bin/python');
  const script = path.resolve(here, '../../collector/mib_validator.py');
  return new Promise((resolve, reject) => {
    const child = spawn(python, [script], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    let stdout = ''; let stderr = ''; let settled = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); if (stdout.length > 2_000_000) child.kill('SIGKILL'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); if (stderr.length > 100_000) child.kill('SIGKILL'); });
    child.on('error', (error) => { if (!settled) { settled = true; clearTimeout(timer); reject(Object.assign(new Error(`MIB compiler is unavailable: ${error.message}`), { status: 503 })); } });
    child.on('close', (code) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      try {
        const result = JSON.parse(stdout.trim().split('\n').at(-1));
        if (code !== 0 || !result.valid) return reject(Object.assign(new Error(result.error || `MIB parse/dependency validation failed: ${stderr.slice(-500)}`), { status: 400 }));
        resolve(result);
      } catch { reject(Object.assign(new Error(`MIB parser failed: ${stderr.slice(-500) || stdout.slice(-500)}`), { status: 400 })); }
    });
    child.stdin.end(JSON.stringify({ module_name: moduleName, sources }));
  });
}

app.put('/api/mibs/:filename', requireRole('admin'), express.raw({ type: ['text/plain', 'application/octet-stream'], limit: '2mb' }), async (req, res, next) => {
  try {
    const { vendor = '', model = '', sys_object_id_prefix = '', firmware_regex = '', firmware = '', notes = '', device_id = '', profile_id = '' } = req.query;
    if (![vendor, model, sys_object_id_prefix, firmware_regex, firmware, notes, device_id, profile_id].every((value) => typeof value === 'string')) return res.status(400).json({ error: 'MIB metadata parameters must each be provided once as plain text.' });
    const hasCompatibility = Boolean(sys_object_id_prefix || firmware_regex.trim());
    if (hasCompatibility && (!vendor.trim() || !model.trim() || !validOid(sys_object_id_prefix) || !firmware_regex.trim() || firmware_regex.length > 256)) {
      return res.status(400).json({ error: 'Compatibility metadata must include vendor, exact model, numeric sysObjectID prefix, and firmware_regex together. Otherwise omit all four and keep the MIB unverified.' });
    }
    if (hasCompatibility) {
      try { new RegExp(firmware_regex, 'i'); } catch { return res.status(400).json({ error: 'firmware_regex is invalid.' }); }
      if (['.*', '.+', '^.*$', '^.+$'].includes(firmware_regex.trim())) return res.status(400).json({ error: 'firmware_regex must identify tested firmware versions, not match every release.' });
    }
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Upload the MIB file as the raw request body.' });
    const source = req.body.toString('utf8');
    if (source.includes('\u0000') || source.includes('\uFFFD')) return res.status(400).json({ error: 'MIB must be valid UTF-8 or ASCII text.' });
    const info = inspectMib(source);
    const requestedName = path.basename(req.params.filename).replace(/\.(txt|mib)$/i, '');
    if (requestedName !== info.module_name) return res.status(400).json({ error: `Filename module ${requestedName} does not match declared module ${info.module_name}.` });
    const sources = await mibSourcesWithDependencies(info.module_name, source);
    const compileResult = await validateMibCompile(info.module_name, sources);
    if (vendor.length > 120 || model.length > 120 || firmware.length > 120 || notes.length > 1000 || device_id.length > 128 || profile_id.length > 80) return res.status(400).json({ error: 'Compatibility metadata exceeds allowed length.' });
    let profileLink = null;
    if (profile_id) {
      try { profileLink = (await os.get({ index: profileIndex, id: profile_id })).body._source; }
      catch (error) { if (error.statusCode === 404) return res.status(400).json({ error: 'The requested vendor profile does not exist.' }); throw error; }
      const match = profileLink.match || {};
      if (String(profileLink.vendor || match.vendor || '').toLowerCase() !== vendor.toLowerCase() || String(profileLink.model || match.model || '').toLowerCase() !== model.toLowerCase() ||
          String(match.sys_object_id_prefix || '').replace(/^\./, '') !== sys_object_id_prefix.replace(/^\./, '') || String(match.firmware_regex || '') !== firmware_regex) {
        return res.status(400).json({ error: 'MIB compatibility fields must match the linked vendor profile exactly.' });
      }
    }
    const id = createHash('sha256').update(`${info.module_name}\0${vendor.trim()}\0${model.trim()}\0${sys_object_id_prefix}\0${firmware_regex}\0${firmware.trim()}\0${createHash('sha256').update(req.body).digest('hex')}`).digest('hex');
    const doc = { ...info, vendor: vendor.trim() || null, model: model.trim() || null, firmware: firmware.trim(),
      device_id: device_id || null, vendor_profile_id: profile_id || null,
      sys_object_id_prefix: sys_object_id_prefix ? sys_object_id_prefix.replace(/^\./, '') : null, firmware_regex: firmware_regex || null, notes: notes.trim(), source,
      source_sha256: createHash('sha256').update(req.body).digest('hex'),
      compatibility_status: hasCompatibility ? 'pending' : 'unverified', lifecycle_state: 'pending', parser_status: 'valid', resolved_dependencies: compileResult.resolved_dependencies,
      oid_definitions: compileResult.oid_definitions || [], oid_lookup: (compileResult.oid_definitions || []).map((definition) => definition.oid),
      created_by: req.user.sub, uploaded_at: new Date().toISOString() };
    const exists = await os.indices.exists({ index: mibIndex });
    const mibProperties = {
      module_name: { type: 'keyword' }, vendor: { type: 'keyword' }, model: { type: 'keyword' }, firmware: { type: 'keyword' },
      device_id: { type: 'keyword' }, vendor_profile_id: { type: 'keyword' },
      sys_object_id_prefix: { type: 'keyword' }, compatibility_status: { type: 'keyword' }, lifecycle_state: { type: 'keyword' }, uploaded_at: { type: 'date' },
      source_sha256: { type: 'keyword' }, source: { type: 'text', index: false }, objects: { type: 'object', enabled: false }, object_count: { type: 'integer' },
      revisions: { type: 'object', enabled: false }, module_last_updated: { type: 'keyword' },
      oid_definitions: { type: 'object', enabled: false }, oid_lookup: { type: 'keyword' }
    };
    if (!exists.body) await os.indices.create({ index: mibIndex, body: { mappings: { properties: mibProperties } } });
    else await os.indices.putMapping({ index: mibIndex, body: { properties: mibProperties } });
    await os.index({ index: mibIndex, id, body: doc, refresh: true });
    audit('mib_uploaded', { username: req.user.sub, module: doc.module_name, vendor: doc.vendor, model: doc.model, source_sha256: doc.source_sha256 });
    res.status(201).json({ saved: true, registry_id: id, module_name: doc.module_name, vendor: doc.vendor, model: doc.model, object_count: doc.object_count,
      compatibility_status: doc.compatibility_status, resolved_dependencies: doc.resolved_dependencies,
      note: hasCompatibility ? 'Syntax and dependencies validated. Compatibility remains pending until a matching device and firmware are verified.' : 'Syntax and dependencies validated. Device compatibility is unverified; no vendor OIDs will be activated.' });
  } catch (error) { if (error.statusCode === 409) return res.status(409).json({ error: 'MIB registry index is being created; retry the upload.' }); next(error); }
});

app.get('/api/mibs', requireRole('operator', 'admin'), async (req, res, next) => {
  try {
    const { vendor, model } = req.query;
    if ((vendor && typeof vendor !== 'string') || (model && typeof model !== 'string')) return res.status(400).json({ error: 'Vendor/model filters must be plain text.' });
    const filters = [];
    if (vendor?.trim()) filters.push({ term: { vendor: vendor.trim() } });
    if (model?.trim()) filters.push({ term: { model: model.trim() } });
    const { body } = await os.search({ index: mibIndex, size: 200, body: { query: filters.length ? { bool: { filter: filters } } : { match_all: {} }, sort: [{ uploaded_at: 'desc' }] } });
    res.json(body.hits.hits.map(({ _id, _source }) => ({ ..._source, registry_id: _id, source: undefined })));
  } catch (error) { if (error.statusCode === 404) return res.json([]); next(error); }
});

async function deviceMatchesCompatibility(device, spec) {
  if (!device) return false;
  const objectId = String(device.sys_object_id || '').replace(/^iso\./i, '1.').replace(/^enterprises\./i, '1.3.6.1.4.1.');
  const prefix = String(spec.sys_object_id_prefix || '').replace(/^\./, '');
  const modelOk = String(device.model || '').toLowerCase() === String(spec.model || '').toLowerCase();
  const reportedVendor = device.vendor_name || await lookupPenOwner(Number(device.enterprise_number));
  const vendorOk = String(reportedVendor || '').toLowerCase() === String(spec.vendor || '').toLowerCase();
  let firmwareOk = false;
  try { firmwareOk = new RegExp(spec.firmware_regex, 'i').test(String(device.firmware || device.sys_descr || '')); } catch { firmwareOk = false; }
  return vendorOk && modelOk && (objectId === prefix || objectId.startsWith(`${prefix}.`)) && firmwareOk;
}
async function transitionRegistryDoc(indexName, id, requestedState, req) {
  const allowed = { pending: 'tested', tested: 'approved', approved: 'active' };
  if (!Object.hasOwn(allowed, requestedState)) throw Object.assign(new Error('Only tested, approved or active are valid next states.'), { status: 400 });
  const { body } = await os.get({ index: indexName, id });
  const doc = body._source;
  if (allowed[doc.lifecycle_state] !== requestedState) throw Object.assign(new Error(`Invalid lifecycle transition: ${doc.lifecycle_state} to ${requestedState}.`), { status: 409 });
  const { device_id, evidence = '', change_ticket = '' } = req.body || {};
  if (typeof evidence !== 'string' || evidence.trim().length < 30) throw Object.assign(new Error('Record at least 30 characters of device/version test evidence.'), { status: 400 });
  if (requestedState === 'tested') {
    if (doc.created_by === req.user.sub) throw Object.assign(new Error('A different operator must record the device compatibility test.'), { status: 403 });
    if (typeof device_id !== 'string' || !device_id) throw Object.assign(new Error('Supply a real device_id for compatibility validation.'), { status: 400 });
    let device;
    try { device = (await os.get({ index: inventory, id: device_id })).body._source; }
    catch (error) { if (error.statusCode === 404) throw Object.assign(new Error('The referenced device has no successful inventory record yet.'), { status: 400 }); throw error; }
    if (!await deviceMatchesCompatibility(device, doc.match ? { ...doc.match, model: doc.match.model } : doc)) throw Object.assign(new Error('Device vendor, exact model, sysObjectID prefix or firmware did not match this registry entry.'), { status: 400 });
    doc.tested_by = req.user.sub; doc.tested_device_id = device_id; doc.test_evidence = evidence.trim(); doc.tested_at = new Date().toISOString();
  } else if (requestedState === 'approved') {
    if (doc.tested_by === req.user.sub) throw Object.assign(new Error('Approval must be performed by someone other than the tester.'), { status: 403 });
    if (typeof change_ticket !== 'string' || change_ticket.trim().length < 3) throw Object.assign(new Error('An approval/change reference is required.'), { status: 400 });
    doc.approved_by = req.user.sub; doc.approval_reference = change_ticket.trim(); doc.approved_at = new Date().toISOString();
  } else {
    if (doc.approved_by === req.user.sub) throw Object.assign(new Error('Activation must be performed by someone other than the approver.'), { status: 403 });
    doc.activated_by = req.user.sub; doc.activated_at = new Date().toISOString();
  }
  doc.lifecycle_state = requestedState;
  if (indexName === mibIndex) doc.compatibility_status = requestedState;
  doc.audit_history = [...(doc.audit_history || []), { state: requestedState, by: req.user.sub, at: new Date().toISOString(), evidence: evidence.trim(), device_id: device_id || null, change_ticket: change_ticket || null }];
  await os.index({ index: indexName, id, body: doc, refresh: true });
  audit('registry_transition', { username: req.user.sub, index: indexName, id, to: requestedState });
  return doc;
}
app.post('/api/mibs/:id/transition', requireRole('admin'), async (req, res, next) => {
  try { res.json(await transitionRegistryDoc(mibIndex, req.params.id, req.body?.to_state, req)); }
  catch (error) { if (error.statusCode === 404) return res.status(404).json({ error: 'MIB registry record was not found.' }); next(error); }
});
app.post('/api/mibs/:id/deactivate', requireRole('admin'), async (req, res, next) => {
  try {
    const result = await os.get({ index: mibIndex, id: req.params.id });
    const doc = result.body._source;
    if (doc.lifecycle_state !== 'active') return res.status(409).json({ error: 'Only active MIB records can be deactivated.' });
    doc.lifecycle_state = 'disabled'; doc.updated_at = new Date().toISOString();
    doc.compatibility_status = 'disabled';
    doc.audit_history = [...(doc.audit_history || []), { state: 'disabled', by: req.user.sub, at: new Date().toISOString(), reason: String(req.body?.reason || '').slice(0, 1000) }];
    await os.index({ index: mibIndex, id: req.params.id, body: doc, refresh: true });
    audit('mib_deactivated', { username: req.user.sub, module: doc.module_name, id: req.params.id });
    res.json({ registry_id: req.params.id, lifecycle_state: 'disabled' });
  } catch (error) { if (error.statusCode === 404) return res.status(404).json({ error: 'MIB registry record was not found.' }); next(error); }
});

async function initializeRegistries() {
  await ensureUserIndex(os, userIndex);
  const userCount = await os.count({ index: userIndex, body: { query: { match_all: {} } } });
  if (!userCount.body.count) {
    for (const [rawUsername, user] of Object.entries(authUsers)) {
      const username = rawUsername.trim().toLowerCase();
      await saveUser(os, userIndex, username, { ...user, username, full_name: user.full_name || username,
        active: true, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }, true);
    }
  }
  const storedUsers = await listUsers(os, userIndex);
  authenticationEnabled = storedUsers.length > 0;
  if (process.env.NODE_ENV === 'production' && !storedUsers.some((user) => user.active && user.role === 'admin')) {
    throw new Error('Production needs at least one active admin in nms-users; seed the first admin with NMS_AUTH_USERS.');
  }
  const targetMigration = await initializeDeviceTargetIndex(os, targetIndex, legacyTargetsPath);
  if (targetMigration.imported) audit('legacy_targets_imported', { count: targetMigration.imported, index: targetIndex });
  await organizationService.initialize();
  await readCredentials(); // Migrates an existing plaintext credential file when the vault key is configured.
  const exists = await os.indices.exists({ index: profileIndex });
  if (!exists.body) {
    try { await os.indices.create({ index: profileIndex, body: { mappings: { properties: {
      id: { type: 'keyword' }, name: { type: 'keyword' }, vendor: { type: 'keyword' }, model: { type: 'keyword' },
      lifecycle_state: { type: 'keyword' }, created_by: { type: 'keyword' }, tested_by: { type: 'keyword' }, approved_by: { type: 'keyword' },
      updated_at: { type: 'date' }, profile: { type: 'object', enabled: false }, audit_history: { type: 'object', enabled: false }
    } } } }); } catch (error) { if (error.statusCode !== 409) throw error; }
  }
  const examplePath = path.resolve(here, '../../collector/vendor_profiles.example.json');
  let example;
  try { example = JSON.parse(await fs.readFile(examplePath, 'utf8')); } catch { example = { profiles: [] }; }
  for (const profile of example.profiles || []) {
    const existsDoc = await os.exists({ index: profileIndex, id: profile.id });
    if (existsDoc.body) continue;
    const migrated = { id: profile.id, name: profile.name, vendor: profile.match?.vendor || 'Unknown',
      model: profile.match?.model || 'Unknown', match: profile.match, metrics: profile.metrics,
      profile, lifecycle_state: 'pending', created_by: 'system-migration', source_file: 'vendor_profiles.example.json',
      audit_history: [{ state: 'pending', by: 'system-migration', at: new Date().toISOString(), note: 'Migrated from JSON; requires model validation and approval.' }],
      updated_at: new Date().toISOString() };
    await os.index({ index: profileIndex, id: profile.id, body: migrated, refresh: true });
  }
  audit('profile_registry_initialized', { index: profileIndex });
}

app.get('/api/vendor-profiles', requireRole('operator', 'admin'), async (req, res, next) => {
  try {
    const state = typeof req.query.state === 'string' ? req.query.state : null;
    const query = state ? { term: { lifecycle_state: state } } : { match_all: {} };
    const { body } = await os.search({ index: profileIndex, size: 500, body: { query, sort: [{ updated_at: 'desc' }] } });
    res.json(body.hits.hits.map(({ _id, _source }) => ({ ..._source, id: _id, profile: undefined })));
  } catch (error) { if (error.statusCode === 404) return res.json([]); next(error); }
});
app.post('/api/vendor-profiles', requireRole('admin'), async (req, res, next) => {
  try {
    const profile = validateProfileDocument(req.body);
    const doc = { id: profile.id, name: profile.name, vendor: profile.match.vendor.trim(), model: profile.match.model.trim(),
      match: profile.match, metrics: profile.metrics, profile, lifecycle_state: 'pending', created_by: req.user.sub,
      audit_history: [{ state: 'pending', by: req.user.sub, at: new Date().toISOString() }], updated_at: new Date().toISOString() };
    await os.index({ index: profileIndex, id: profile.id, body: doc, op_type: 'create', refresh: true });
    audit('profile_created', { username: req.user.sub, profile_id: profile.id });
    res.status(201).json({ id: profile.id, lifecycle_state: 'pending' });
  } catch (error) { if (error.statusCode === 409) return res.status(409).json({ error: 'A profile with this ID already exists.' }); next(error); }
});
app.put('/api/vendor-profiles/:id', requireRole('admin'), async (req, res, next) => {
  try {
    const profile = validateProfileDocument(req.body);
    if (profile.id !== req.params.id) return res.status(400).json({ error: 'Profile ID is immutable.' });
    const current = await os.get({ index: profileIndex, id: req.params.id });
    if (current.body._source.lifecycle_state !== 'pending') return res.status(409).json({ error: 'Only pending profiles can be edited; create a new profile revision after testing begins.' });
    const doc = { ...current.body._source, id: profile.id, name: profile.name, vendor: profile.match.vendor.trim(), model: profile.match.model.trim(),
      match: profile.match, metrics: profile.metrics, profile, updated_at: new Date().toISOString(),
      audit_history: [...(current.body._source.audit_history || []), { state: 'pending', by: req.user.sub, at: new Date().toISOString(), note: 'Pending profile updated.' }] };
    await os.index({ index: profileIndex, id: profile.id, body: doc, refresh: true });
    audit('profile_updated', { username: req.user.sub, profile_id: profile.id });
    res.json({ id: profile.id, lifecycle_state: 'pending' });
  } catch (error) { if (error.statusCode === 404) return res.status(404).json({ error: 'Vendor profile was not found.' }); next(error); }
});
app.post('/api/vendor-profiles/:id/transition', requireRole('admin'), async (req, res, next) => {
  try {
    if (req.body?.to_state === 'active') {
      const current = await os.get({ index: profileIndex, id: req.params.id });
      validateProfileDocument(current.body._source.profile || current.body._source);
    }
    const doc = await transitionRegistryDoc(profileIndex, req.params.id, req.body?.to_state, req);
    if (doc.lifecycle_state === 'active') {
      doc.profile.lifecycle_state = 'active';
      await os.index({ index: profileIndex, id: req.params.id, body: doc, refresh: true });
    }
    res.json({ id: doc.id, lifecycle_state: doc.lifecycle_state, audit_history: doc.audit_history });
  } catch (error) { if (error.statusCode === 404) return res.status(404).json({ error: 'Vendor profile was not found.' }); next(error); }
});
app.post('/api/vendor-profiles/:id/deactivate', requireRole('admin'), async (req, res, next) => {
  try {
    const result = await os.get({ index: profileIndex, id: req.params.id });
    const doc = result.body._source;
    if (doc.lifecycle_state !== 'active') return res.status(409).json({ error: 'Only active profiles can be deactivated.' });
    doc.lifecycle_state = 'disabled'; doc.profile.lifecycle_state = 'disabled'; doc.updated_at = new Date().toISOString();
    doc.audit_history = [...(doc.audit_history || []), { state: 'disabled', by: req.user.sub, at: new Date().toISOString(), evidence: String(req.body?.reason || '').slice(0, 1000) }];
    await os.index({ index: profileIndex, id: req.params.id, body: doc, refresh: true });
    audit('profile_deactivated', { username: req.user.sub, profile_id: req.params.id });
    res.json({ id: doc.id, lifecycle_state: 'disabled' });
  } catch (error) { if (error.statusCode === 404) return res.status(404).json({ error: 'Vendor profile was not found.' }); next(error); }
});

async function readTargets() {
  try { return await listDeviceTargets(os, targetIndex); }
  catch (error) { if (error.statusCode === 404) return []; throw error; }
}
async function readCredentials() {
  try {
    const value = JSON.parse(await fs.readFile(credentialsPath, 'utf8'));
    if (value?._encrypted === 'aes-256-gcm-v1') {
      if (!credentialKey || credentialKey.length !== 32) throw new Error('Credential encryption key is unavailable or invalid.');
      const decipher = createDecipheriv('aes-256-gcm', credentialKey, Buffer.from(value.nonce, 'base64'));
      decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(value.data, 'base64')), decipher.final()]).toString('utf8'));
    }
    if (credentialKey && value && typeof value === 'object' && !value._encrypted) await writeCredentials(value);
    return value;
  }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}
async function writeCredentials(credentials) {
  await fs.mkdir(path.dirname(credentialsPath), { recursive: true });
  const tmp = `${credentialsPath}.tmp`;
  let stored = credentials;
  if (credentialKey) {
    if (credentialKey.length !== 32) throw new Error('NMS_CREDENTIAL_ENCRYPTION_KEY must decode to exactly 32 bytes.');
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', credentialKey, nonce);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(credentials)), cipher.final()]);
    stored = { _encrypted: 'aes-256-gcm-v1', nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ciphertext.toString('base64') };
  }
  await fs.writeFile(tmp, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 });
  await fs.chmod(tmp, 0o600);
  await fs.rename(tmp, credentialsPath);
}

const organizationService = createOrganizationService({
  os, organizationIndex, branchIndex, readTargets,
  saveTarget: (target) => saveDeviceTarget(os, targetIndex, target),
});
app.use('/api/organizations', createOrganizationRouter({
  controller: createOrganizationController(organizationService), requireRole,
}));
const deviceService = createDeviceService({ os, inventoryIndex: inventory, metricsIndex: metrics,
  targetIndex, organizationService, readTargets,
  saveTarget: (target, create = false) => saveDeviceTarget(os, targetIndex, target, create),
  removeTarget: (id) => removeDeviceTarget(os, targetIndex, id),
  readCredentials, writeCredentials, audit,
});
app.use('/api/devices', createDeviceRouter({ controller: createDeviceController(deviceService), requireRole }));

app.get('/health', async (_req, res) => {
  try { const { body } = await os.cluster.health(); res.json({ api: 'ok', opensearch: body.status }); }
  catch (error) { res.status(503).json({ api: 'ok', opensearch: 'unavailable', error: 'OpenSearch is unavailable. Start OpenSearch and try again.' }); }
});
app.get('/health/ready', async (_req, res) => {
  try {
    const [{ body: cluster }, { body: registryExists }, { body: organizationsExist }, { body: branchesExist }, { body: targetsExist }, { body: usersExist }, { body: adminCount }] = await Promise.all([
      os.cluster.health(), os.indices.exists({ index: profileIndex }),
      os.indices.exists({ index: organizationIndex }), os.indices.exists({ index: branchIndex }),
      os.indices.exists({ index: targetIndex }), os.indices.exists({ index: userIndex }),
      os.count({ index: userIndex, body: { query: { bool: { filter: [{ term: { role: 'admin' } }, { term: { active: true } }] } } } }),
    ]);
    const userRegistryReady = usersExist && (!authenticationEnabled || adminCount.count > 0);
    const ready = cluster.status !== 'red' && registryExists && organizationsExist && branchesExist && targetsExist && userRegistryReady;
    res.status(ready ? 200 : 503).json({ api: ready ? 'ready' : 'starting', opensearch: cluster.status,
      profileRegistry: registryExists ? 'ready' : 'starting', organizationRegistry: organizationsExist && branchesExist ? 'ready' : 'starting', targetRegistry: targetsExist ? 'ready' : 'starting', userRegistry: userRegistryReady ? 'ready' : 'starting' });
  } catch {
    res.status(503).json({ api: 'starting', opensearch: 'unavailable', profileRegistry: 'starting' });
  }
});

app.get('/api/status', async (_req, res, next) => {
  try {
    const [{ body: cluster }, targets] = await Promise.all([os.cluster.health(), readTargets()]);
    let lastPoll = null;
    if (targets.length) {
      try {
        const { body } = await os.search({ index: inventory, size: 1, body: { query: { terms: { device_id: targets.map((target) => target.id) } }, sort: [{ last_attempt: { order: 'desc', unmapped_type: 'date' } }] } });
        lastPoll = body.hits.hits[0]?._source?.last_attempt || null;
      } catch (error) { if (error.statusCode !== 404) throw error; }
    }
    const ageMs = lastPoll ? Date.now() - Date.parse(lastPoll) : Infinity;
    const collector = !targets.length ? 'no-targets' : !lastPoll ? 'waiting' : ageMs < 180000 ? 'recent' : 'stale';
    res.json({ api: 'ok', openSearch: cluster.status, configuredTargets: targets.length, collector, lastPoll });
  } catch (error) { next(error); }
});

app.get('/api/devices', async (_req, res, next) => {
  try {
    const targets = await readTargets();
    if (!targets.length) return res.json([]);
    const from = Math.max(0, Number.parseInt(_req.query.from || '0', 10) || 0);
    const size = Math.min(10000, Math.max(1, Number.parseInt(_req.query.size || '10000', 10) || 10000));
    const { body } = await os.search({ index: inventory, from, size, body: { query: { terms: { device_id: targets.map((target) => target.id) } }, sort: [{ last_seen: { order: 'desc', unmapped_type: 'date' } }] } });
    const targetById = new Map(targets.map((target) => [target.id, target]));
    const records = await Promise.all(body.hits.hits.map(async ({ _id, _source }) => {
      const configured = targetById.get(_id) || {};
      const match = String(_source.sys_object_id || '').match(/(?:1\.3\.6\.1\.4\.1\.|enterprises\.)(\d+)/i);
      const enterpriseNumber = _source.enterprise_number ?? (match ? Number(match[1]) : null);
      const vendorName = _source.vendor_name || await lookupPenOwner(enterpriseNumber);
      return { ...configured, ..._source, id: _id, enterprise_number: enterpriseNumber,
        vendor_name: vendorName || (enterpriseNumber != null ? `IANA PEN ${enterpriseNumber}` : 'Unknown'),
        organization_id: configured.organization_id || _source.organization_id || '',
        branch_id: configured.branch_id || _source.branch_id || '',
        organization: configured.organization ?? _source.organization ?? '',
        branch: configured.branch ?? _source.branch ?? '', region: configured.region ?? _source.region ?? '',
        zone: configured.zone ?? _source.zone ?? '', latitude: Object.hasOwn(configured, 'latitude') ? configured.latitude : (_source.latitude ?? null),
        longitude: Object.hasOwn(configured, 'longitude') ? configured.longitude : (_source.longitude ?? null),
        site_address: configured.site_address ?? _source.site_address ?? '' };
    }));
    res.json(records);
  } catch (error) { if (error.statusCode === 404) return res.json([]); next(error); }
});

app.get('/api/devices/:id/metrics', async (req, res, next) => {
  try {
    const { body } = await os.search({ index: metrics, size: 50, body: { query: { term: { device_id: req.params.id } }, sort: [{ collected_at: 'desc' }] } });
    res.json(body.hits.hits.map(({ _source }) => _source));
  } catch (error) { if (error.statusCode === 404) return res.json([]); next(error); }
});

app.get('/api/devices/:id/observations', requireRole('viewer', 'operator', 'admin'), async (req, res, next) => {
  try {
    const { body } = await os.search({ index: rawObservationIndex, size: 1, body: { query: { term: { device_id: req.params.id } }, sort: [{ collected_at: 'desc' }] } });
    const latest = body.hits.hits[0]?._source;
    res.json(latest || null);
  } catch (error) { if (error.statusCode === 404) return res.json(null); next(error); }
});

app.get('/api/metrics', async (req, res, next) => {
  try {
    const targets = await readTargets();
    if (!targets.length) return res.json([]);
    const configuredIds = targets.map((target) => target.id);
    const requestedId = req.query.deviceId;
    if (requestedId && !configuredIds.includes(requestedId)) return res.json([]);
    const limit = Math.min(500, Math.max(1, Number.parseInt(req.query.limit || '240', 10) || 240));
    const query = requestedId ? { term: { device_id: requestedId } } : { terms: { device_id: configuredIds } };
    const { body } = await os.search({ index: metrics, size: limit, body: { query, sort: [{ collected_at: { order: 'desc' } }] } });
    res.json(body.hits.hits.map(({ _source }) => _source).reverse());
  } catch (error) { if (error.statusCode === 404) return res.json([]); next(error); }
});

app.get('/api/traps', requireRole('viewer', 'operator', 'admin'), async (req, res, next) => {
  try {
    const limit = Math.min(500, Math.max(1, Number.parseInt(req.query.limit || '100', 10) || 100));
    const query = req.query.source ? { term: { source_ip: req.query.source } } : { match_all: {} };
    const { body } = await os.search({ index: trapIndex, size: limit, body: { query, sort: [{ received_at: 'desc' }] } });
    res.json(body.hits.hits.map(({ _id, _source }) => ({ id: _id, ..._source })));
  } catch (error) { if (error.statusCode === 404) return res.json([]); next(error); }
});

app.use((error, _req, res, _next) => {
  if (isOpenSearchUnavailable(error)) {
    console.warn('OpenSearch is unavailable; request could not be completed.');
    return res.status(503).json({ error: 'OpenSearch is unavailable. Start OpenSearch and try again.' });
  }
  console.error(error.message || error);
  res.status(error.status || 500).json({ error: error.status ? error.message : 'NMS API request failed.' });
});

export async function startApi() {
  const listening = () => console.log(`SNMP NMS API listening on ${tlsCert ? 'https' : 'http'}://${apiHost}:${port}`);
  if (tlsCert) https.createServer({ key: await fs.readFile(tlsKey), cert: await fs.readFile(tlsCert) }, app).listen(port, apiHost, listening);
  else app.listen(port, apiHost, listening);
  const initialize = async () => {
    try { await initializeRegistries(); }
    catch (error) {
      console.error(`OpenSearch registry initialization failed; retrying: ${error.message}`);
      const timer = setTimeout(initialize, 10000); timer.unref();
    }
  };
  await initialize();
}
