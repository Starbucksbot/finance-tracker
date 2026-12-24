// Manage accounts. Run on the server:  docker compose exec finance node dist/tools/users.js <command>
// (on a computer:  npm run users -- <command>)
//
//   add                 create an account (asks for name, display name, password)
//   list                show accounts
//   password <name>     set a new password (signs that person out everywhere)
//
// add and password ask whether the password is temporary. A temporary one works for one
// sign-in: the app then makes that person choose their own before showing anything else.
//   signout <name>      sign that person out everywhere
//   remove <name>       delete the account and ALL its data (asks you to type the name again)
//
// Passwords are typed into a hidden prompt and stored only as bcrypt hashes.
import { createInterface } from 'node:readline/promises';
import {
  hashPassword,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  normalizeUsername,
  USERNAME_RE,
} from '../src/auth.js';
import { openDb } from '../src/db/index.js';
import { createAuthRepo } from '../src/db/repo.js';

// Files this creates (a snapshot before an upgrade) are readable by their owner only.
process.umask(0o077);

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

/** Read a line from the terminal without echoing it. */
function promptHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      reject(new Error('Run this in a terminal (it needs a hidden password prompt).'));
      return;
    }
    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          resolve(buf);
          return;
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** Yes unless they answer no. */
async function askTemporary(): Promise<boolean> {
  const a = (await ask('Is this a temporary password they must change when they first sign in? [Y/n]: ')).toLowerCase();
  return !(a === 'n' || a === 'no');
}

async function newPasswordHash(): Promise<string> {
  let first: string;
  try {
    first = await promptHidden(`Password (${MIN_PASSWORD_LENGTH}+ characters, hidden): `);
  } catch (err) {
    fail((err as Error).message);
  }
  if (first.length < MIN_PASSWORD_LENGTH || first.length > MAX_PASSWORD_LENGTH) {
    fail(`Use ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} characters.`);
  }
  if ((await promptHidden('Same password again: ')) !== first) fail("Those didn't match. Nothing changed.");
  return hashPassword(first);
}

const [command, arg] = process.argv.slice(2);
const db = openDb(process.env['DB_PATH'] ?? './data/finance.db', {
  snapshotDir: process.env['BACKUP_DIR'] ?? './data/backups',
});
const repo = createAuthRepo(db);

const userOrFail = (name: string | undefined) => {
  if (!name) fail(`Say which account, e.g.: users ${command ?? ''} sam`);
  const user = repo.getUserByUsername(normalizeUsername(name));
  if (!user) fail(`No account called "${name}". See: users list`);
  return user;
};

try {
  switch (command) {
    case 'add': {
      const username = normalizeUsername(await ask('Sign-in name (lowercase, like "sam"): '));
      if (!USERNAME_RE.test(username)) {
        fail('Use 2–32 lowercase letters or digits (dots, dashes and underscores are fine too).');
      }
      if (repo.getUserByUsername(username)) fail(`"${username}" already exists.`);
      const displayName = (await ask(`Name to show in the app [${username}]: `)) || username;
      if (displayName.length > 40) fail('Keep the display name under 40 characters.');
      const passwordHash = await newPasswordHash();
      const mustChangePassword = await askTemporary();
      const r = repo.createUser({ username, displayName, passwordHash, mustChangePassword });
      if (!r.ok) fail(`"${username}" already exists.`);
      console.log(
        r.adoptedExisting
          ? `Created "${username}". The data that was already in the app now belongs to this account.`
          : `Created "${username}" with the starter categories.`,
      );
      if (mustChangePassword) console.log('They will choose their own password the first time they sign in.');
      break;
    }
    case 'list': {
      const users = repo.listUsers();
      if (users.length === 0) console.log('No accounts yet. Add one with: users add');
      for (const u of users) {
        const note = u.mustChangePassword ? '  (still on a temporary password)' : '';
        console.log(`${u.username.padEnd(20)} ${u.displayName.padEnd(24)} ${u.entries} entries${note}`);
      }
      break;
    }
    case 'password': {
      const user = userOrFail(arg);
      const hash = await newPasswordHash();
      const temporary = await askTemporary();
      repo.setPasswordHash(user.id, hash, { temporary });
      console.log(`New password set for "${user.username}". They're signed out everywhere.`);
      if (temporary) console.log('They will choose their own password the next time they sign in.');
      break;
    }
    case 'signout': {
      const user = userOrFail(arg);
      const n = repo.destroyUserSessions(user.id);
      console.log(`Signed "${user.username}" out of ${n} session(s).`);
      break;
    }
    case 'remove': {
      const user = userOrFail(arg);
      console.log(`This deletes "${user.username}" and ALL of their entries, budgets and categories.`);
      console.log('Backups in data/backups still hold the old data.');
      if ((await ask(`Type ${user.username} to confirm: `)) !== user.username) fail('Not removed.');
      repo.deleteUser(user.id);
      console.log(`Removed "${user.username}".`);
      break;
    }
    default:
      console.log('Commands: add · list · password <name> · signout <name> · remove <name>');
      if (command) process.exitCode = 1;
  }
} finally {
  db.close();
}
