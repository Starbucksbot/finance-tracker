# Money — a small personal finance tracker for a household

Income and expenses with categories, monthly totals, per-category budgets, two charts and
CSV export. Built mobile-first (add it to your phone's home screen), dark theme, US dollars.
Each person has their own account and sees only their own money. No cloud: one container,
one SQLite file, one Tailscale Funnel address for everyone.

**Stack:** Node.js 22, TypeScript, Express 4, EJS, htmx, better-sqlite3, Chart.js.

## What's in it

| Screen | What it does |
|---|---|
| Overview | Month picker, Income / Spent / Left over, donut of spending by category, 12-month bars |
| Entries | Add, edit, delete (with a confirmation). Expense/Income toggle filters the category chips |
| Budgets | A limit per spending category per month, a progress bar (green under 80 %, amber to 100 %, red over), "copy last month" |
| Categories | Add, rename, recolor, hide (past entries are kept) |
| Export | Pick months, download a CSV |

All money is stored as integer cents. The currency symbol comes from `CURRENCY` (default `USD`).

## Run it on your computer

```bash
npm install
cp .env.example .env
```

Edit `.env`:

- `NODE_ENV=development`
- `DB_PATH=./data/finance.db` and `BACKUP_DIR=./data/backups`
- `SESSION_SECRET=` the output of `openssl rand -hex 32`

Then make an account (it asks for a sign-in name, a display name and a hidden password):

```bash
npm run users -- add
npm run dev          # http://localhost:5070
npm test             # Vitest + supertest
npm run typecheck
npm run lint
npm run build        # compiles to dist/
```

### Before every deploy

```bash
npm run verify
```

One command runs typecheck, lint, tests, `npm audit`, the build, then builds the Docker image and
smoke-tests the running container: health, security headers, cookie flags, CSRF, sign-in,
every page, adding an entry, the CSV formula guard, read-only filesystem, non-root user,
startup backup, the tools and a graceful stop. It uses a throwaway password and data folder on
port 5071, so it never touches `.env`, `data/` or a running container. It ends with
"All checks passed." (`npm run verify -- --no-docker` skips the Docker part.)

## Put it on the home server

Do these on the home server as your normal sudo user. Never paste secrets into chat.

1. **Copy the project to the server.** From your computer:
   ```bash
   rsync -av --exclude node_modules --exclude data --exclude .env --exclude dist \
     ~/Documents/finance-tracker/ <server>:/tmp/finance/
   ```
   then on the server:
   ```bash
   sudo mkdir -p /opt/finance && sudo rsync -a /tmp/finance/ /opt/finance/ && sudo chown -R $USER: /opt/finance
   ```
2. **Create the data folder** (the container runs as user id 1000):
   ```bash
   mkdir -p /opt/finance/data/backups && sudo chown -R 1000:1000 /opt/finance/data
   ```
3. **Make the secrets file:**
   ```bash
   cd /opt/finance && cp .env.example .env && chmod 600 .env
   ```
4. **Session secret:** run `openssl rand -hex 32` and paste the output after `SESSION_SECRET=`
   in `.env` (`nano .env`).
5. **Set `TZ` and `CURRENCY`** in `.env`. Leave `NODE_ENV=production`: it turns on the
   `Secure` cookie and HSTS. `TZ` decides where month boundaries and "today" fall.
6. **Build and start:**
   ```bash
   docker compose up -d --build
   ```
   `docker compose ps` should show `healthy` within about 30 seconds, and
   `curl -s http://127.0.0.1:5070/healthz` prints `ok`.
7. **Make the accounts**, one per person. Each run asks for a sign-in name (like `sam`), the
   name to show in the app, and a password (typed twice, hidden):
   ```bash
   docker compose exec finance node dist/tools/users.js add
   ```
   Run it three times. The **first** account you make keeps anything already in the app; the
   others start empty with the starter categories. Best if each person types their own
   password; otherwise pick one and let them change it later (see "Day to day").
   `docker compose exec finance node dist/tools/users.js list` shows who exists.
8. **Allow Funnel for this machine** (once): Tailscale admin console → Access controls → make
   sure the `funnel` node attribute covers this machine. The CLI prints a link the first
   time if it is missing.
9. **Pick the public port.** Funnel only accepts **443, 8443 or 10000**. See what's taken:
   ```bash
   tailscale funnel status
   ```
   Use one that isn't listed. The steps below use 8443.
10. **Publish it:**
    ```bash
    sudo tailscale funnel --bg --https=8443 http://127.0.0.1:5070
    ```
11. **Get the address:** `tailscale funnel status` shows `https://<machine>.<tailnet>.ts.net:8443`.
    Open it on your phone off Wi-Fi to confirm the login page loads over HTTPS.
12. **Give everyone the address and their own sign-in name** (in person or a private message).
    On each phone: open it → sign in → Share → Add to Home Screen. One address for everyone;
    the name you sign in with decides whose money you see.

### Day to day

- **Update:** copy the new code over (step 1), then
  `cd /opt/finance && docker compose up -d --build`. Data and `.env` are untouched.
- **Turn it off from the internet:** `sudo tailscale funnel --https=8443 off` (the app keeps
  running locally). Stop entirely: `docker compose down`.
- **Accounts** (`docker compose exec finance node dist/tools/users.js …`):

  | Command | Does |
  |---|---|
  | `add` | Make a new account |
  | `list` | Show accounts and how many entries each has |
  | `password sam` | New password for sam; signs sam out on every phone |
  | `signout sam` | Sign sam out everywhere (lost phone) |
  | `remove sam` | Delete sam and **all** of sam's data (asks you to type the name again) |

  Sign everyone out at once: `docker compose exec finance node dist/tools/clear-sessions.js`.
- **If it won't start:** `docker compose logs` says why in one line (a missing `.env` value,
  or "Cannot open the database … sudo chown -R 1000:1000 data").
- **Logs:** `docker compose logs -f`. Logins (success and failure, with name and IP) and errors
  are logged. Passwords and request bodies are not.

## Backups

Every night at `BACKUP_HOUR_UTC` (default 03:00 UTC) the app copies its database to
`data/backups/finance-YYYY-MM-DD.db` using SQLite's online backup, which is consistent while the
app runs. The newest `BACKUP_KEEP` (default 30) are kept. It also makes one at startup if
today's is missing. A failed backup is logged and never stops the app.

**Restore:**

```bash
cd /opt/finance
docker compose down
mv data/finance.db data/finance.db.before-restore        # keep the current one, just in case
rm -f data/finance.db-wal data/finance.db-shm             # leftovers would corrupt the restored file
cp data/backups/finance-YYYY-MM-DD.db data/finance.db
sudo chown 1000:1000 data/finance.db
docker compose up -d
```

Delete `data/finance.db.before-restore` once you're happy with the restored data.

Backups sit on the same disk as the data. Copy `data/backups` to another disk or computer
once in a while.

## Security, in short

- Login is public on the internet, so: a bcrypt hash per account (passwords are never stored),
  5 failed tries per IP per 15 minutes, 20 failed tries per hour for everyone, a short pause
  after each failure. A wrong name and a wrong password get the same answer in the same time,
  so the page doesn't reveal which names exist.
- Accounts are walled off in the database layer: every query is limited to the signed-in
  account and refuses to run without one. Tests try to read, edit and delete across accounts.
- Session cookie is `HttpOnly`, `SameSite=Strict`, `Secure` in production, 30 days, stored in
  the database (a restart doesn't sign you out).
- CSRF token on every form and htmx request. Strict Content-Security-Policy: no inline
  scripts or styles, htmx and Chart.js are served from this app, not a CDN.
- `trust proxy` is set to exactly one hop. **That is only safe while the port stays published
  on `127.0.0.1` only** (it is in `docker-compose.yml`; don't change it to `0.0.0.0`).
- CSV export guards against spreadsheet formula injection (cells starting with `=`, `+`, `-`,
  `@`, tab or CR get a leading `'`).
- The container runs as a non-root user with a read-only filesystem, no Linux capabilities and
  `no-new-privileges`. Only `data/` and `/tmp` are writable.
- Sessions made by bots that only open the login page expire after 2 hours, so the public
  login page can't fill the database. `robots.txt` and `X-Robots-Tag` keep it out of search
  engines.

## Configuration

See [.env.example](.env.example). The app refuses to start if a value is missing or invalid
and says which one.

| Variable | Meaning |
|---|---|
| `PORT` | Port inside the container (default 5070) |
| `DB_PATH`, `BACKUP_DIR` | Where the database and backups live |
| `BACKUP_KEEP`, `BACKUP_HOUR_UTC` | How many backups to keep, and when to make one |
| `SESSION_SECRET` | At least 32 characters |
| `SESSION_TTL_DAYS` | How long a sign-in lasts |
| `CURRENCY` | 3-letter code, default `USD` |
| `TZ` | Time zone for "today" and month boundaries |

## Project layout

```
src/        app.ts, auth.ts, backup.ts, csv.ts, money.ts, months.ts, db/, routes/
views/      EJS pages and partials
public/     app.css, app.js, charts.js, icons
tools/      users.ts (accounts), clear-sessions.ts
tests/      Vitest + supertest
```

All SQL lives in `src/db/repo.ts`. Page behaviour lives in `public/app.js` (no inline scripts).
