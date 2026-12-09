import { randomBytes, timingSafeEqual, scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import { countActiveAdmins, deleteUser, getUser, listUsers, saveUser } from '../repositories/userRepository.js';

const scryptAsync = promisify(scrypt);
const validRole = (role) => ['viewer', 'operator', 'admin'].includes(role);
const validUsername = (value) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._@+-]{2,79}$/.test(value);
function fail(status, message) { throw Object.assign(new Error(message), { status }); }

export function createUserService({ os, index, audit, onAccountsEnabled = () => {} }) {
  async function verifyPassword(record, password) {
    if (!record || typeof password !== 'string') return false;
    const derived = await scryptAsync(password, Buffer.from(record.salt, 'hex'), 64);
    const expected = Buffer.from(record.password_hash, 'hex');
    return expected.length === derived.length && timingSafeEqual(expected, derived);
  }

  async function create(input, actor) {
    const username = String(input?.username || '').trim().toLowerCase();
    const fullName = String(input?.full_name || '').trim();
    const { role, password } = input || {};
    if (!validUsername(username)) fail(400, 'Username must be 3–80 characters using letters, numbers, dot, underscore, @, + or hyphen.');
    if (fullName.length > 120) fail(400, 'Full name cannot exceed 120 characters.');
    if (!validRole(role)) fail(400, 'Choose viewer, operator or admin role.');
    if (typeof password !== 'string' || password.length < 12 || password.length > 256) fail(400, 'A new account password must be at least 12 characters.');
    if (await getUser(os, index, username)) fail(409, 'This username already exists.');
    if (role !== 'admin' && await countActiveAdmins(os, index) === 0) fail(409, 'The first account must be an active administrator.');
    const salt = randomBytes(16);
    const passwordHash = await scryptAsync(password, salt, 64);
    const now = new Date().toISOString();
    await saveUser(os, index, username, { username, full_name: fullName, role, active: true,
      salt: salt.toString('hex'), password_hash: passwordHash.toString('hex'), created_at: now, updated_at: now }, true);
    onAccountsEnabled();
    audit('account_created', { actor, username, role });
    return (await listUsers(os, index)).find((user) => user.username === username);
  }

  async function update(username, input, actor) {
    const record = await getUser(os, index, username);
    if (!record) fail(404, 'Account was not found.');
    const role = input?.role ?? record.role;
    const active = input?.active ?? record.active !== false;
    const fullName = input?.full_name ?? record.full_name ?? '';
    const password = input?.password;
    if (!validRole(role)) fail(400, 'Choose viewer, operator or admin role.');
    if (typeof active !== 'boolean') fail(400, 'Account active state must be true or false.');
    if (typeof fullName !== 'string' || fullName.trim().length > 120) fail(400, 'Full name cannot exceed 120 characters.');
    if (username === actor && (!active || role !== 'admin')) fail(400, 'You cannot deactivate or demote your own administrator account.');
    if (record.role === 'admin' && record.active !== false && (!active || role !== 'admin') && await countActiveAdmins(os, index) <= 1) {
      fail(409, 'The last active administrator cannot be demoted or deactivated.');
    }
    const updated = { ...record, username, full_name: fullName.trim(), role, active, updated_at: new Date().toISOString() };
    let revokeSessions = role !== record.role || active !== (record.active !== false);
    if (password !== undefined && password !== '') {
      if (typeof password !== 'string' || password.length < 12 || password.length > 256) fail(400, 'A new password must be at least 12 characters.');
      const salt = randomBytes(16);
      const passwordHash = await scryptAsync(password, salt, 64);
      updated.salt = salt.toString('hex'); updated.password_hash = passwordHash.toString('hex');
      revokeSessions = true;
    }
    if (revokeSessions) updated.auth_version = (record.auth_version || 0) + 1;
    await saveUser(os, index, username, updated);
    audit('account_updated', { actor, username, role, active, password_changed: Boolean(password) });
    return (await listUsers(os, index)).find((user) => user.username === username);
  }

  async function remove(username, actor) {
    const record = await getUser(os, index, username);
    if (!record) fail(404, 'Account was not found.');
    if (username === actor) fail(400, 'You cannot delete your own account.');
    if (record.role === 'admin' && record.active !== false && await countActiveAdmins(os, index) <= 1) fail(409, 'The last active administrator cannot be deleted.');
    await deleteUser(os, index, username);
    audit('account_deleted', { actor, username });
    return { deleted: true };
  }

  return { list: () => listUsers(os, index), get: (username) => getUser(os, index, username), verifyPassword, create, update, remove };
}
