# Money

A small finance tracker for our household. Each of us logs income and spending, sets monthly
budgets and checks where the money went. Everyone has their own account and sees only their
own numbers. It's built for phones (add it to your home screen), uses a dark theme and counts
in US dollars.

It runs as one Docker container with one SQLite file on a home server, reachable from
anywhere through a single Tailscale Funnel address. Nothing goes to a cloud service.

Built with Node.js 22, TypeScript, Express 4, EJS, htmx, better-sqlite3 and Chart.js.

## What's in it

| Screen | What it does |
|---|---|
| Overview | Pick a month to see income, spending and what's left over, a donut chart by category and a bar chart of the last 12 months |
| Entries | Add, edit and delete entries (it asks before deleting). Switching between Expense and Income shows the matching categories |
| Budgets | Set a monthly limit per spending category and watch the bar fill up: green under 80 %, amber up to 100 %, red when you're over. "Copy last month" carries the limits forward |
| Categories | Add, rename, recolor or hide categories. Hiding keeps past entries |
| Export | Pick a range of months and download a CSV |

Amounts are stored as whole cents. `CURRENCY` sets the symbol and defaults to `USD`.

## Running it locally

```bash
npm install
cp .env.example .env
```

In `.env`, change these:

- `NODE_ENV=development`
- `DB_PATH=./data/finance.db` and `BACKUP_DIR=./data/backups`
- `SESSION_SECRET=` followed by the output of `openssl rand -hex 32`

Then create an account. The first command asks for a sign-in name, a display name and a
password (hidden as you type):

```bash
npm run users -- add
npm run dev          # http://localhost:5070
npm test             # Vitest + supertest
npm run typecheck
npm run lint
npm run build        # compiles to dist/
```

### Before deploying

```bash
npm run verify
```

This runs the typecheck, lint, tests, `npm audit` and the build. Then it builds the Docker
image, starts a container and checks it from the outside: health, security headers, cookie
flags, CSRF, signing in, every page, adding an entry, the CSV formula guard, that the
container is read-only and not running as root, the startup backup, the account tools and
a clean shutdown. It also makes two test accounts and confirms neither can see the other's
data.

The check uses a throwaway password and data folder on port 5071, so it leaves `.env`,
`data/` and any running container alone. If everything works, the last line says "All checks
passed." To skip the container part, run `npm run verify -- --no-docker`.

## Setting it up on the home server

Run these on the server as your normal user (with sudo). Keep the session secret and
passwords out of chat apps and email.

1. **Copy the project over.** From your computer:
   ```bash
   rsync -av --exclude node_modules --exclude data --exclude .env --exclude dist \
     ~/Documents/finance-tracker/ <server>:/tmp/finance/
   ```
   then on the server:
   ```bash
   sudo mkdir -p /opt/finance && sudo rsync -a /tmp/finance/ /opt/finance/ && sudo chown -R $USER: /opt/finance
   ```
2. **Create the data folder.** The container runs as user id 1000, so that user needs to
   own it:
   ```bash
   mkdir -p /opt/finance/data/backups && sudo chown -R 1000:1000 /opt/finance/data
   ```
3. **Create the settings file:**
   ```bash
   cd /opt/finance && cp .env.example .env && chmod 600 .env
   ```
4. **Add a session secret.** Run `openssl rand -hex 32` and paste the result after
   `SESSION_SECRET=` in `.env` (`nano .env`).
5. **Set `TZ` and `CURRENCY`** in `.env`. `TZ` decides when a month starts and what "today"
   is. Leave `NODE_ENV=production`, which turns on the `Secure` cookie and HSTS.
6. **Build and start it:**
   ```bash
   docker compose up -d --build
   ```
   Within about 30 seconds `docker compose ps` should say `healthy`, and
   `curl -s http://127.0.0.1:5070/healthz` should print `ok`.
7. **Create the accounts,** one per person. Each run asks for a sign-in name (like `sam`), the
   name the app should show, and a password typed twice:
   ```bash
   docker compose exec finance node dist/tools/users.js add
   ```
   Run it three times. Whatever is already in the app goes to the **first** account you
   create; the others start empty with the default categories. Ideally each person types
   their own password. If you set one for them, they can get a new one later (see "Day to
   day"). To see who has an account:
   `docker compose exec finance node dist/tools/users.js list`
8. **Allow Funnel on this machine** (only needed once). In the Tailscale admin console, go to
   Access controls and check that the `funnel` node attribute includes this machine. If it
   doesn't, the CLI prints a link to fix it the first time you try.
9. **Pick a public port.** Funnel only accepts **443, 8443 or 10000**. Check which are in use:
   ```bash
   tailscale funnel status
   ```
   and choose a free one. These steps use 8443.
10. **Publish it:**
    ```bash
    sudo tailscale funnel --bg --https=8443 http://127.0.0.1:5070
    ```
11. **Get the address.** `tailscale funnel status` shows it as
    `https://<machine>.<tailnet>.ts.net:8443`. Turn off Wi-Fi on your phone and open it to
    make sure the login page loads over HTTPS.
12. **Send everyone the address and their sign-in name,** in person or in a private message.
    On each phone: open the link, sign in, then Share → Add to Home Screen. Everyone uses the
    same address; the name you sign in with decides whose money you see.

### Day to day

To **update**, copy the new code over (step 1) and run
`cd /opt/finance && docker compose up -d --build`. Your data and `.env` stay as they are.

To **take it off the internet** but keep it running at home:
`sudo tailscale funnel --https=8443 off`. To stop it completely: `docker compose down`.

**Accounts** are managed with `docker compose exec finance node dist/tools/users.js …`:

| Command | What it does |
|---|---|
| `add` | Creates a new account |
| `list` | Lists accounts and how many entries each has |
| `password sam` | Sets a new password for sam and signs sam out on every phone |
| `signout sam` | Signs sam out everywhere, for example after losing a phone |
| `remove sam` | Deletes sam and **all** of sam's data (you have to type the name again to confirm) |

To sign everyone out at once:
`docker compose exec finance node dist/tools/clear-sessions.js`

**If it won't start,** `docker compose logs` gives the reason in one line, usually a missing
`.env` value or "Cannot open the database … sudo chown -R 1000:1000 data".

`docker compose logs -f` follows the log. It records logins (successful and failed, with the
name and IP) and errors, but never passwords or what anyone typed into a form.

## Backups

Every night at `BACKUP_HOUR_UTC` (03:00 UTC unless you change it) the app saves a copy of
the database to `data/backups/finance-YYYY-MM-DD.db`. It uses SQLite's online backup, so the
copy is consistent even while people are using the app. It keeps the newest `BACKUP_KEEP`
copies (30 by default), and also makes one at startup if today's is missing. If a backup
fails, it's logged and the app carries on.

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
  inline scripts or styles, and htmx and Chart.js are served by the app itself rather than a
  CDN.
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
| `CURRENCY` | Three-letter currency code, default `USD` |
| `TZ` | Time zone for "today" and month boundaries |

## Project layout

```
src/        app.ts, auth.ts, backup.ts, csv.ts, money.ts, months.ts, db/, routes/
views/      EJS pages and partials
public/     app.css, app.js, charts.js, icons
tools/      users.ts (accounts), clear-sessions.ts
tests/      Vitest + supertest
```

All the SQL is in `src/db/repo.ts`, and all the browser code is in `public/app.js` and
`public/charts.js`; pages have no inline scripts.
