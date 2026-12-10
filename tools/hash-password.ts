import bcrypt from 'bcryptjs';

const MAX = 200;

/** Read a line from the TTY without echoing it. */
function promptHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) return reject(new Error('Run this in a terminal (needs a hidden prompt).'));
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
          return resolve(buf);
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

let first: string;
try {
  first = await promptHidden('Password: ');
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
if (first.length < 8 || first.length > MAX) {
  console.error(`Use 8–${MAX} characters.`);
  process.exit(1);
}
const second = await promptHidden('Again: ');
if (first !== second) {
  console.error("Those didn't match.");
  process.exit(1);
}
const hash = await bcrypt.hash(first, 12);
console.log('\nPaste this into .env (keep the single quotes):\n');
console.log(`APP_PASSWORD_HASH='${hash}'`);
