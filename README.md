# Money

A small finance tracker for our household. Each of us logs income and spending, sets monthly
budgets and checks where the money went. Everyone has their own account and sees only their
own numbers. It's built for phones (add it to your home screen), uses a dark theme and counts
in US dollars.

It runs on a computer at home and stays private: one Docker container and one database file.
Tailscale Funnel gives it a single web address you can open from anywhere, without opening
ports on your router. Nothing goes to a cloud service.

## What's in it

| Screen | What it does |
|---|---|
| Overview | Pick a month to see income, spending and what's left over, where the money went by category, and the last 12 months as bars you can tap |
| Entries | Add, edit and delete entries (it asks before deleting). Switching between Expense and Income shows the matching categories |
| Budgets | Set a monthly limit per spending category and watch the bar fill up: green under 80 %, amber up to 100 %, red when you're over. "Copy last month" carries the limits forward |
| Categories | Add, rename, recolor or hide categories. Hiding keeps past entries |
| Export | Pick a range of months and download a CSV |

## Setting it up

This takes about 30 minutes the first time. You type every command below into a terminal on
the home server, unless a step says otherwise.

### How it fits together

```
your phone ──HTTPS──▶ Tailscale Funnel ──▶ home server (127.0.0.1:5070) ──▶ the app in Docker
```

Tailscale Funnel gives the server a public `https://…ts.net` address and handles the HTTPS
certificate. The app itself only listens on the server's own loopback address, so the Funnel
address is the only way in from outside.

### What you need

- **A computer that stays on**, running Linux (Ubuntu, Debian, Raspberry Pi OS and so on). We
  call it "the server" below. Any machine with 1 GB of free memory is plenty.
- **A way to type commands on it**, either sitting at it or over SSH from your laptop
  (`ssh you@server-name`).
- **A free Tailscale account** from [tailscale.com](https://tailscale.com). Signing in with
  Google, Microsoft or GitHub is fine.
- **This project's folder** on your laptop, or on GitHub.

Keep the session secret and everyone's passwords out of chat apps and email. You never need
to send them to anyone.

### Step 1: Install Docker on the server

Skip this if `docker compose version` already prints a version number.

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER
```

Log out and back in (or close and reopen SSH) so the second line takes effect. Check it:

```bash
docker compose version
```

### Step 2: Install Tailscale on the server

Skip this if `tailscale status` already lists the server.

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

`tailscale up` prints a link. Open it in a browser, sign in to your Tailscale account and
approve the machine. Your phones don't need Tailscale; Funnel addresses work for anyone with
the link.

### Step 3: Copy the project to the server

From your laptop (change `you@server-name` to however you SSH into the server):

```bash
rsync -av --exclude node_modules --exclude data --exclude .env --exclude dist \
  ~/Documents/finance-tracker/ you@server-name:/tmp/finance/
```

Then on the server:

```bash
sudo mkdir -p /opt/finance && sudo rsync -a /tmp/finance/ /opt/finance/ && sudo chown -R $USER: /opt/finance
```

If the project is on GitHub instead, you can clone it straight into `/opt/finance` on the
server and skip the rsync.

### Step 4: Make the data folder

The app runs as user id 1000 inside the container, so that user has to own the folder where
the database lives:

```bash
mkdir -p /opt/finance/data/backups && sudo chown -R 1000:1000 /opt/finance/data
```

### Step 5: Fill in the settings

Make the settings file from the example and lock it so only you can read it:

```bash
cd /opt/finance && cp .env.example .env && chmod 600 .env
```

Make a random secret for signing cookies:

```bash
openssl rand -hex 32
```

Open the settings file:

```bash
nano .env
```

Change these three lines and leave the rest alone:

| Line | What to put |
|---|---|
| `SESSION_SECRET=` | The 64-character secret you just generated, right after the `=` |
| `TZ=` | Your time zone, like `America/Chicago` or `America/Los_Angeles`. It decides when a month starts and what "today" is. It's only the starting value: each person can pick their own under **More → Settings** |
| `CURRENCY=` | Leave `USD` unless you count in something else. Also just the starting value: each person can switch to USD, CAD or EUR under **More → Settings** |

Save with Ctrl+O, then Enter, and exit with Ctrl+X. Leave `NODE_ENV=production`; it turns
on the secure cookie settings that HTTPS needs.

### Step 6: Start the app

```bash
docker compose up -d --build
```

The first build takes a few minutes. Then check it:

```bash
docker compose ps
curl -s http://127.0.0.1:5070/healthz
```

Within about 30 seconds `docker compose ps` should say `healthy`, and the second command
should print `ok`. If not, see [When something goes wrong](#when-something-goes-wrong).

### Step 7: Create an account for each person

Run this once per person:

```bash
docker compose exec finance node dist/tools/users.js add
```

It asks four things:

1. **Sign-in name**: short and lowercase, like `sam`. This is what they type on the login
   page.
2. **Name to show in the app**: like `Sam`. Press Enter to reuse the sign-in name.
3. **Password**, twice: at least 8 characters. Nothing shows on screen while you type.
4. **Is this a temporary password?** Press Enter for yes.

For someone else's account, make up a temporary password and say yes. Give it to them in
person or over the phone, not in a text or email. The first time they sign in, the app asks
them to choose their own password and won't show anything else until they do. After that,
only they know it.

For your own account, type your real password and answer `n`.

Anyone can change their password later in the app under **More → Change password**, and their currency (USD, CAD or EUR) and time zone under **More → Settings**. Changing the currency only changes the symbol; amounts aren't converted.

Anything already in the app goes to the **first** account you create. The others start empty
with the default categories. To see who has an account:

```bash
docker compose exec finance node dist/tools/users.js list
```

### Step 8: Put it on the internet with Funnel

Funnel only works on three public ports: **443, 8443 and 10000**. See which ones are already
taken on this server:

```bash
tailscale funnel status
```

Pick a free one. These steps use 8443. Then publish the app:

```bash
sudo tailscale funnel --bg --https=8443 http://127.0.0.1:5070
```

The first time, Tailscale may say Funnel isn't enabled and print a link. Open the link, click
to enable it (this also turns on HTTPS certificates for your account), then run the same
command again.

### Step 9: Get the address and test it

```bash
tailscale funnel status
```

It shows the address, something like `https://server-name.tail1234.ts.net:8443`. Turn off
Wi-Fi on your phone so you're testing from outside the house, and open it. You should see the
login page with a padlock in the address bar. A brand-new Funnel address can take a few
minutes before it works everywhere.

### Step 10: Add it to everyone's phone

Send each person the address and their sign-in name, in person or in a private message. On
each phone:

1. Open the address in Safari (iPhone) or Chrome (Android) and sign in.
2. iPhone: tap Share, then **Add to Home Screen**. Android: tap the ⋮ menu, then **Add to
   Home screen**.

Everyone uses the same address. The name you sign in with decides whose money you see.

## Day to day

**Updating:** copy the new code over (step 3), then:

```bash
cd /opt/finance && docker compose up -d --build
```

Your data and `.env` stay as they are.

**Taking it off the internet** while it keeps running at home:

```bash
sudo tailscale funnel --https=8443 off
```

To stop it completely, run `docker compose down` in `/opt/finance`. It starts again by
itself when the server reboots, unless you stopped it this way.

### Accounts

Run these in `/opt/finance` as `docker compose exec finance node dist/tools/users.js …`:

| Command | What it does |
|---|---|
| `add` | Creates a new account |
| `list` | Lists accounts, how many entries each has, and who is still on a temporary password |
| `password sam` | Sets a new password for sam and signs sam out on every phone. Say yes to "temporary" and sam picks a new one at the next sign-in |
| `signout sam` | Signs sam out everywhere, for example after losing a phone |
| `remove sam` | Deletes sam and **all** of sam's data (you have to type the name again to confirm) |

To sign everyone out at once:

```bash
docker compose exec finance node dist/tools/clear-sessions.js
```

### When something goes wrong

Start with the log, which usually names the problem in one line:

```bash
cd /opt/finance && docker compose logs --tail 50
```

| What you see | What to do |
|---|---|
| "Cannot open the database" or "permission denied" | `sudo chown -R 1000:1000 /opt/finance/data`, then `docker compose up -d` |
| A setting is missing or invalid, like `SESSION_SECRET` | Fix that line in `.env` (step 5), then `docker compose up -d` |
| "permission denied" when running `docker` | Log out and back in after step 1, or put `sudo` in front |
| `curl` prints `ok` but the Funnel address doesn't load | Run `tailscale funnel status` and check the port. Wait a few minutes if Funnel is brand new |
| Funnel says it isn't enabled | Open the link it prints, enable Funnel, run the command again |
| "Too many attempts. Try again later." on the login page | Too many wrong passwords. Wait 15 minutes (or up to an hour if many people got it wrong) |
| Someone forgot their password | `docker compose exec finance node dist/tools/users.js password their-name`, give them a temporary password, and they choose a new one when they sign in |

`docker compose logs -f` follows the log live. It records logins (successful and failed,
with the name and IP) and errors, but never passwords or what anyone typed into a form.

## Backups

Every night at `BACKUP_HOUR_UTC` (03:00 UTC unless you change it) the app saves a copy of
the database to `data/backups/finance-YYYY-MM-DD.db`. It uses SQLite's online backup, so the
copy is consistent even while people are using the app. It keeps the newest `BACKUP_KEEP`
copies (30 by default), and also makes one at startup if today's is missing. If a backup
fails, it's logged and the app carries on.

Updates that change how the database is stored also save a copy first, as
`data/backups/finance-pre-v<N>-YYYY-MM-DD.db`. These are never deleted automatically, so an
update can always be undone: restore that file the same way as below, and go back to the
previous version of the code. If the copy can't be saved, the app doesn't start and the log
says why; nothing is changed.

To restore one:

```bash
cd /opt/finance
docker compose down
mv data/finance.db data/finance.db.before-restore        # keep the current one, just in case
rm -f data/finance.db-wal data/finance.db-shm             # leftovers would corrupt the restored file
cp data/backups/finance-YYYY-MM-DD.db data/finance.db
sudo chown 1000:1000 data/finance.db
docker compose up -d
```

Once the restored data looks right, delete `data/finance.db.before-restore`.

The backups live on the same disk as the database, so a dead disk takes both. Copy
`data/backups` to another disk or computer now and then.

## Security

The login page is on the public internet, so:

- Passwords are stored only as bcrypt hashes, one per account. Failed logins are limited to
  5 per IP every 15 minutes and 20 per hour across everyone, with a short pause after each
  one. A wrong name gets the same reply, in the same time, as a wrong password, so the page
  doesn't give away which names exist.
- Every database query is limited to the signed-in account and won't run without one. The
  tests try to read, edit and delete other people's entries and check that it fails.
- The session cookie is `HttpOnly`, `SameSite=Strict` and `Secure` in production. It lasts 30
  days and is stored in the database, so restarting the app doesn't sign anyone out.
- Every form and htmx request carries a CSRF token. The Content-Security-Policy is strict: no
  inline scripts or styles, and htmx is served by the app itself rather than a CDN.
- `trust proxy` is set to exactly one hop. **That's only safe while the port is published on
  `127.0.0.1` alone**, as it is in `docker-compose.yml`. Don't change it to `0.0.0.0`.
- The CSV export puts a `'` in front of any cell starting with `=`, `+`, `-`, `@`, tab or CR,
  so a spreadsheet won't run it as a formula.
- The container runs as a non-root user on a read-only filesystem, with no Linux capabilities
  and `no-new-privileges`. Only `data/` and `/tmp` are writable.
- Bots that only load the login page get a session that expires after 2 hours, so they can't
  fill up the database. `robots.txt` and `X-Robots-Tag` keep the site out of search engines.

## Configuration

Settings live in `.env`; [.env.example](.env.example) lists them. If one is missing or
invalid, the app won't start and tells you which.

| Variable | Meaning |
|---|---|
| `PORT` | Port inside the container (default 5070) |
| `DB_PATH`, `BACKUP_DIR` | Where the database and backups are stored |
| `BACKUP_KEEP`, `BACKUP_HOUR_UTC` | How many backups to keep, and the hour to make one |
| `SESSION_SECRET` | At least 32 characters |
| `SESSION_TTL_DAYS` | How long you stay signed in |
| `CURRENCY` | Three-letter currency code, default `USD`. Each person can override it in Settings |
| `TZ` | Time zone for "today" and month boundaries. Each person can override it in Settings |

Amounts are stored as whole cents.

## Working on the code

Built with Node.js 22 (22.9 or newer), TypeScript, Express 4, EJS, htmx and better-sqlite3.

```bash
npm install
cp .env.example .env
```

In `.env`, change these:

- `NODE_ENV=development`
- `DB_PATH=./data/finance.db` and `BACKUP_DIR=./data/backups`
- `SESSION_SECRET=` followed by the output of `openssl rand -hex 32`

Then create an account. The first command asks for a sign-in name, a display name, a
password (hidden as you type), and whether the password is temporary. Answer `n` for your own
account, or the app will ask you to pick a new password when you sign in:

```bash
npm run users -- add
npm run dev          # http://localhost:5070
npm test             # Vitest + supertest
npm run typecheck
npm run lint
npm run build        # compiles to dist/
```

### Checking everything before deploying

```bash
npm run verify
```

This runs the typecheck, lint, tests, `npm audit` and the build. Then it builds the Docker
image, starts a container and checks it from the outside: health, security headers, cookie
flags, CSRF, signing in, every page, adding an entry, the CSV formula guard, that the
container is read-only and not running as root, the startup backup, the account tools and
a clean shutdown. It also makes two test accounts and confirms neither can see the other's
data.

Docker has to be running. The check uses a throwaway password and data folder on port 5071,
so it leaves `.env`, `data/` and any running container alone. If everything works, the last
line says "All checks passed." To skip the container part, run
`npm run verify -- --no-docker`.

### Project layout

```
src/        app.ts, auth.ts, backup.ts, csv.ts, money.ts, months.ts, db/, routes/
views/      EJS pages and partials
public/     app.css, app.js, icons
tools/      users.ts (accounts), clear-sessions.ts
tests/      Vitest + supertest
```

All the SQL is in `src/db/repo.ts`, and all the browser code is in `public/app.js`; pages
have no inline scripts. The bars on Overview and Budgets are plain `<progress>` elements.

## License

[MIT](LICENSE). You can use, change and share this code freely. It comes with no warranty:
you run it at your own risk.
