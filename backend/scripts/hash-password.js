import { randomBytes, scryptSync } from 'node:crypto';
import { stdin, stdout } from 'node:process';

const [username, role] = process.argv.slice(2);
if (!username || !['viewer', 'operator', 'admin'].includes(role)) {
  console.error('Usage: node scripts/hash-password.js <username> <viewer|operator|admin>');
  process.exit(2);
}
if (!stdin.isTTY) { console.error('Run this command in an interactive terminal.'); process.exit(2); }
stdout.write('Password: ');
stdin.setRawMode(true); stdin.resume();
const password = await new Promise((resolve) => {
  let value = '';
  stdin.on('data', (chunk) => {
    for (const char of chunk.toString()) {
      if (char === '\u0003') { stdin.setRawMode(false); process.exit(130); }
      if (char === '\r' || char === '\n') { stdin.setRawMode(false); stdin.pause(); stdout.write('\n'); resolve(value); return; }
      if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
      else if (char >= ' ') value += char;
    }
  });
});
if (password.length < 14) { console.error('Use at least 14 characters.'); process.exit(2); }
const salt = randomBytes(16);
console.log(JSON.stringify({ [username]: { role, salt: salt.toString('hex'), password_hash: scryptSync(password, salt, 64).toString('hex') } }));
