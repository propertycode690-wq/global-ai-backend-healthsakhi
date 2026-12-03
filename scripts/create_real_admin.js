import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { pool } from '../config/db.js';
import { hashPassword } from '../utils/realAuthUtils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '../.env') });

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1].trim() : '';
}

function promptHiddenPassword(promptText) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    stdout.write(promptText);

    if (!stdin.isTTY) {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (chunk) => { data += chunk; });
      stdin.on('end', () => resolve(data.trim()));
      stdin.on('error', reject);
      return;
    }

    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let password = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        stdout.write('\n');
        resolve(password.trim());
      } else if (ch === '\u0003') {
        stdin.setRawMode(false);
        stdout.write('\n');
        process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') {
        if (password.length > 0) password = password.slice(0, -1);
      } else {
        password += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function main() {
  const email = getArg('--email').toLowerCase();
  const name = getArg('--name') || 'Clinical Administrator';
  let password = process.env.ADMIN_SETUP_PASSWORD || '';

  if (!email) {
    console.error('Usage: node scripts/create_real_admin.js --email "admin@domain.com" [--name "Name"]');
    process.exit(1);
  }

  if (!password) {
    password = await promptHiddenPassword('Enter strong admin password (min 12 chars, hidden): ');
  }

  if (password.length < 12) {
    console.error('Admin password must be at least 12 characters.');
    process.exit(1);
  }

  const passwordHash = hashPassword(password);
  await pool.query(
    `INSERT INTO real_users (name, email, password_hash, role, auth_provider)
     VALUES (?, ?, ?, 'admin', 'local')
     ON DUPLICATE KEY UPDATE
       name = VALUES(name),
       password_hash = VALUES(password_hash),
       role = 'admin',
       auth_provider = 'local'`,
    [name, email, passwordHash]
  );

  console.log(`[RealAuth] Admin account provisioned for ${email} (role = admin).`);
  await pool.end();
}

main().catch(async (err) => {
  console.error('[RealAuth] Failed to provision admin:', err.message);
  await pool.end().catch(() => {});
  process.exit(1);
});
