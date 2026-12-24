# Money

A budget tracker for our house. We each log what we earn and spend, set a monthly limit per
spending category, and look back at where it all went. We each have our own login, and nobody can see
anyone else's money.

It's built for phones. You open it in the browser and add it to your home screen. Dark theme
only. Amounts show in US dollars unless you switch yours to Canadian dollars or euros in
Settings.

It runs on a computer at home as one Docker container with one SQLite file, and none of it
touches a cloud service. Tailscale Funnel gives it an HTTPS address you can reach from
anywhere, and you don't have to open any ports on the router.

## Screens

| Screen | What's on it |
|---|---|
| Overview | For the month you pick: income, spending, what's left over, a breakdown by category, and the last 12 months as bars you can tap |
| Entries | Add, edit or delete entries (it asks first before deleting). An entry is an Expense, a Refund or Income, and the category list follows that. A refund is money back on something you bought: it takes that much off the category's spending and its budget, and it doesn't count as income. If you have a credit card set up under Money, "Paid with" lets you put a purchase on it. Search notes and category names, and filter by type, categories, amount and dates (Filters); the address keeps the search, so Back returns to it. One purchase can be split across 2 to 6 categories (Split on the add form): the parts must add up to the total, each part is its own entry, and editing or deleting one changes that part only. Rows from a bank CSV import aren't split in the preview; split them afterwards by deleting the row and adding it again as a split |
| Budgets | A monthly limit for each spending category, with a bar that goes green under 80 %, amber up to 100 % and red past it. A limit holds from the month it is set until you change or remove it, and a category can roll over what it did not spend into the next month |
| Money | Savings & investments, and Cards & loans. Savings accounts and investments: Give a savings account its APY and interest gets added on the 1st of each month, compounding to the APY over a year. For a 401k or brokerage account you type in the value when you check it, and it shows how much it's up or down. Money you put in or take out here isn't counted as spending or income. Goals show a target, an optional date, and how much a month gets you there. Cards & loans: what's owed on each credit card or loan (a car loan, say), its rate, minimum and due day, how much is paid off since you added it and roughly when it will be paid off. Record payments there, from outside the app or from a savings account; a card's interest is typed in from the statement, a loan's is added on the 1st. A payoff goal works like a savings goal. Due payments show up in the Bills calendar and in Home's "Coming up" |
| Categories | Add, rename, recolor or hide them. Hiding one doesn't touch its old entries |
| Import from bank | More → Import from bank: pick the CSV file your bank lets you download (2 MB and 5,000 lines at most). It is read on the phone and sent only to this app. You check every line before anything is added: lines imported before, likely duplicates of entries you typed (same type and amount within 3 days) and transfers start unticked; you can flip the date order or the sign, or pick the columns yourself, and it remembers that bank's layout. A category you change is remembered for that shop next time. Unfinished imports are dropped after 24 hours |
| Progress | Your streak, the no-spend calendar and badges. The streak counts days you logged something yourself or tapped "Nothing spent today"; repeating entries and lines from a bank import don't count. Weekly challenges (up to 3 at a time, Monday to Sunday in your time zone): no spending in a category, a category under an amount, a number of no-spend days, or logging every day. Started mid-week, a challenge counts from that day. A win earns a badge. Household streaks: if you turn on "Show my streak to the others" in Settings, you see the names and streaks (current and longest, nothing else) of everyone else who turned it on |
| Year in review | More → Year in review: income, spending, saved and savings rate for a year, the best and toughest month, top 5 categories, the biggest single expense, the longest streak, no-spend days, badges, challenges won and entries logged. This year shows from Dec 1 ("so far"); Home offers it from Dec 26 to Jan 31 |
| Export | A CSV for whatever range of months you choose |
| Settings | Your currency (USD, CAD or EUR), time zone, whether others see your streak, and notifications |

## Setup

Give it about half an hour the first time. Everything below runs in a terminal on the
server unless I say otherwise.

### The pieces

```
your phone ──HTTPS──▶ Tailscale Funnel ──▶ home server (127.0.0.1:5070) ──▶ the app in Docker
```

Funnel gets the server a public `https://…ts.net` address and takes care of the
certificate. The app only listens on 127.0.0.1, so from outside, that Funnel address is the
one way in.

### Before you start

- A Linux box that stays switched on: Ubuntu, Debian, Raspberry Pi OS, whatever you've got.
  I'll call it the server. Anything with 1 GB of free memory has room to spare.
- A way to type commands on it, at the keyboard or over `ssh you@server-name`.
- A free [tailscale.com](https://tailscale.com) account (a Google, Microsoft or GitHub login
  works).
- Git on the server, to download the code. On Ubuntu, Debian or Raspberry Pi OS that's
  `sudo apt-get install -y git`.

You'll create a session secret and a few passwords as you go. Keep them out of chat apps and
email.

### 1. Docker

Already have it? If `docker compose version` prints a version, skip ahead.

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER
```

Log out and back in (or reconnect your SSH session) before the second line counts, then
check:

```bash
docker compose version
```

### 2. Tailscale

Skip this one if `tailscale status` already shows the server.

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

Open the link `tailscale up` prints, sign in and approve the machine. The phones don't need
Tailscale; anyone with a Funnel address can open it.

### 3. Get the code

The usual way is to copy it over from the laptop with rsync. Put your own SSH login in place
of `you@server-name`:

```bash
rsync -av --delete --exclude node_modules --exclude data --exclude .env --exclude dist \
  --exclude .claude --exclude prototypes --exclude CLAUDE.md \
  ~/Documents/finance-tracker/ you@server-name:/tmp/finance/
```

Then on the server:

```bash
sudo mkdir -p /opt/finance
sudo rsync -a --delete --exclude data --exclude .env /tmp/finance/ /opt/finance/
sudo chown -R $USER: --from=root /opt/finance
cd /opt/finance
```

`--delete` removes files that were deleted from the code, so nothing old ends up in the build.
The `--exclude data --exclude .env` on the second line is what keeps your data and settings
safe from it; don't leave those out.

If the code is on GitHub you can clone it instead. Push from the laptop first, because the
server only gets what was pushed:

```bash
sudo git clone https://github.com/Starbucksbot/finance-tracker.git /opt/finance
sudo chown -R $USER: /opt/finance
cd /opt/finance
```

### 4. Data folder

Inside the container the app runs as user 1000, which has to own the database folder. The
second line makes it readable by that user alone, since the database holds everyone's money
and password hashes:

```bash
mkdir -p /opt/finance/data/backups && sudo chown -R 1000:1000 /opt/finance/data
sudo chmod -R go-rwx /opt/finance/data
```

The app also creates its own files (database, backups) readable by user 1000 only. Because
of that, commands below that touch `data/` start with `sudo`.

### 5. Settings

Copy the example file and make it readable by you alone:

```bash
cd /opt/finance && cp .env.example .env && chmod 600 .env
```

Generate a secret for signing cookies:

```bash
openssl rand -hex 32
```

and open the file:

```bash
nano .env
```

Change these three and nothing else:

| Line | Put |
|---|---|
| `SESSION_SECRET=` | The 64 characters you just generated, right after the `=` |
| `TZ=` | Your zone, e.g. `America/Chicago` or `America/Los_Angeles`. It sets what counts as "today" and when a month starts. People can set their own later in Settings |
| `CURRENCY=` | `USD`, unless you use something else. People can pick USD, CAD or EUR for themselves in Settings too |

Ctrl+O, Enter to save, Ctrl+X to quit. Leave `NODE_ENV=production` alone; it turns on the
secure cookie settings HTTPS needs.

### 6. Start it

```bash
docker compose build --pull && docker compose up -d
```

`--pull` fetches the newest Node base image, which brings its security fixes. The first build
takes a few minutes. Then:

```bash
docker compose ps
curl -s http://127.0.0.1:5070/healthz
```

You want `healthy` from the first one within about 30 seconds and `ok` from the second. Not
getting that? Go to [When something goes wrong](#when-something-goes-wrong).

### 7. Accounts

Run this once for each person:

```bash
docker compose exec finance node dist/tools/users.js add
```

It asks for:

1. A sign-in name, short and lowercase (`sam`). That's what goes on the login page.
2. A display name (`Sam`). Enter just reuses the sign-in name.
3. A password, twice, 8 characters minimum. Nothing shows while you type.
4. Whether it's temporary. Enter means yes.

For your own account, use your real password and say `n`.

For everyone else, make one up, say yes, and tell them what it is in person or on the phone,
not in a text or email. The first time they sign in, the app won't show them anything until
they've picked their own, and after that you won't know it.

If there's data from before accounts existed, it goes to the **first** account you make.
Everyone after that starts empty with the default categories. To check who's set up:

```bash
docker compose exec finance node dist/tools/users.js list
```

### 8. Funnel

Funnel only works on public ports 443, 8443 and 10000. On our server 443 and 8443 already
belong to other services, so this app uses **10000**. Never point 443 or 8443 at it: that
would take the other service off the internet. Check first:

```bash
tailscale funnel status
```

10000 should not be in the list (or already point at `http://127.0.0.1:5070`). Then:

```bash
sudo tailscale funnel --bg --https=10000 http://127.0.0.1:5070
```

On the first run Tailscale might say Funnel isn't enabled and give you a link. Open it, turn
Funnel on (HTTPS certificates for your account get switched on at the same time) and run the
command again.

### 9. Test the address

```bash
tailscale funnel status
```

You'll get something like `https://server-name.tail1234.ts.net:10000`. Switch Wi-Fi off on
your phone, so you're testing from outside the house, and open it. The login page should come
up with a padlock in the address bar. A brand-new Funnel address sometimes needs a few
minutes before it works everywhere.

### 10. Phones

Send each person the address and their sign-in name, either in person or in a private
message. On the phone, open the address in Safari (iPhone) or Chrome (Android) and sign in.
iPhone: Share, then Add to Home Screen. Android: the ⋮ menu, then Add to Home screen.

Everybody uses the same address. Whose money shows up depends on who signs in.

Under More there's Settings (currency and time zone) and Change password. Changing currency
just swaps the symbol, so a $40 entry turns into €40. Nothing gets converted.

Notifications (Chrome on Android): More, then Settings, then Notifications, then Turn on and
Allow. Each person picks what they get: a daily reminder at their chosen hour (only if they
haven't logged anything that day), budget alerts at 80% and 100%, goal milestones and badges
(weekly challenges won included), the monthly recap on the 1st (and the year in review on
Jan 1), and (off by default) a daily list of repeating entries that were
added. Messages never show balances or amounts, except that last one. Nothing to set up on the
server: the app makes its own push keys the first time, and it has to be opened through the
https Funnel address for notifications to work. If they were blocked, the page says how to
allow them again in Chrome's site settings.

## Day to day

Updating: copy the new code over the same way as in step 3 (both rsync lines, with
`--delete`), then on the server:

```bash
cd /opt/finance && docker compose build --pull && docker compose up -d
```

If you cloned with git, push from the laptop first and run `git pull` before that line. Your
data and `.env` stay as they are. Run the build line once a month even when there's no new
code: `--pull` is how Node and Debian security fixes get in.

Taking it off the internet but leaving it running at home:

```bash
tailscale funnel status
sudo tailscale funnel --https=10000 off
```

Always 10000. Never turn off 443 or 8443: those are the other services on this server.

`docker compose down` in `/opt/finance` shuts it off completely. If you don't do that, it
starts again by itself after the server reboots.

### Accounts

Each of these goes after `docker compose exec finance node dist/tools/users.js`, run from
`/opt/finance`:

| Command | Does |
|---|---|
| `add` | Makes a new account |
| `list` | Shows the accounts, how many entries each one has, and who's still on a temporary password |
| `password sam` | New password for sam, and sam gets signed out on every phone. Say yes to "temporary" and sam picks a fresh one at the next sign-in |
| `signout sam` | Signs sam out everywhere (lost phone, say) |
| `remove sam` | Deletes sam and **all** of sam's data. You type the name a second time to confirm |

Signing everyone out at once:

```bash
docker compose exec finance node dist/tools/clear-sessions.js
```

### When something goes wrong

Check the log first. Usually one line in it tells you what happened:

```bash
cd /opt/finance && docker compose logs --tail 50
```

| You see | Try |
|---|---|
| "Cannot open the database" or "permission denied" | `sudo chown -R 1000:1000 /opt/finance/data`, then `docker compose up -d` |
| "Upgrading the database to v… failed" | The update has a problem; chown won't fix it. The database wasn't changed. Go back to the previous version of the code ([Undo an update](#undo-an-update)) and tell whoever wrote the update what the log says |
| "This database was upgraded by a newer version" | You're running older code than the database. Put the newer code back, or follow [Undo an update](#undo-an-update) all the way, restoring the copy it names |
| `docker compose ps` says `unhealthy` | `curl -s http://127.0.0.1:5070/healthz` says why. `backup failed` or `backup overdue`: look for "backup failed" in the log; usually the disk is full (`df -h`) or `data/` lost its owner (`sudo chown -R 1000:1000 /opt/finance/data`). It goes back to healthy after the next good backup, or restart it to try one now: `docker compose restart`. `database unavailable`: same two checks |
| A setting missing or invalid, like `SESSION_SECRET` | Fix that line in `.env` (step 5), then `docker compose up -d` |
| "port is already allocated" on start | 5070 is in use. `docker ps` shows by what. A container called `finance` means the app is already up. Anything else: change the first `5070` in `docker-compose.yml` to a free port (leave the `127.0.0.1:` in front), and use the new port in the `curl` and Funnel commands. From then on, update with `git stash && git pull && git stash pop` instead of plain `git pull` |
| "permission denied" running `docker` | Log out and back in after step 1 (docker group membership only applies to new logins), or put `sudo` in front |
| `curl` says `ok` but the Funnel address won't load | Run `tailscale funnel status` and check the port. A new Funnel can take a few minutes |
| Funnel isn't enabled | Open the link it prints, turn Funnel on, run the command again |
| "Too many attempts. Try again later." on the login page | Too many wrong passwords. Wait 15 minutes. If it was 10 wrong tries for one name within an hour, that name waits up to an hour; the others can still sign in |
| Someone forgot their password | `docker compose exec finance node dist/tools/users.js password their-name` with a temporary password. They choose a new one when they sign in |

`docker compose logs -f` watches the log live. It has logins in it (successful and failed, with
the name and IP) plus errors. A failed login shows the name only if it's a real account,
otherwise `user=?`, so a password typed into the name box never ends up there. It never has
passwords or anything typed into a form.

## Backups

Every night at `BACKUP_HOUR_UTC` (3am UTC unless you change it) the app copies the database
to `data/backups/finance-YYYY-MM-DD.db`. It uses SQLite's online backup, so the copy comes out
consistent even if someone's using the app right then. It holds on to the newest
`BACKUP_KEEP` (30 by default). On startup it makes one if today's is missing.

A failed backup doesn't stop the app, but you'll notice: the log says `backup failed`, and
`/healthz` answers `backup failed` (or `backup overdue` if there's been no good backup for 2
days), so `docker compose ps` shows the container as `unhealthy`. See the `unhealthy` line in
[When something goes wrong](#when-something-goes-wrong).

### Keep a copy somewhere else

The backups live on the same disk as the database, so one dead disk takes both. Once a week or
so, copy them off the server. From the laptop, two lines: the first makes a copy you can read
in your home folder on the server (it asks for your sudo password), the second brings it over:

```bash
ssh -t you@server-name 'sudo rsync -a --delete --chown=$(id -un): /opt/finance/data/backups/ ~/finance-backups/'
rsync -av you@server-name:finance-backups/ ~/finance-backups/
```

Or, on the server, to a USB disk or a NAS folder that's mounted there (put its path in place
of `/mnt/usb`):

```bash
sudo rsync -a /opt/finance/data/backups/ /mnt/usb/finance-backups/
```

The copies hold everyone's data and password hashes; keep them somewhere only you can get at.

### Undo an update

Updates that change how the database is stored save a copy first, named
`data/backups/finance-pre-v<N>-YYYY-MM-DD.db` (N is the version it was upgraded to). Nothing
deletes those automatically. If the app can't write that copy, it won't start, the log says
why, and nothing is changed.

To go back:

1. Put the previous code back. With rsync: copy the older version from the laptop as in step 3.
   With git: `git log --oneline` shows the versions; then `git checkout <the one before>`.
2. Build it, without starting it: `docker compose build --pull`. Do this before restoring:
   the restore steps below run the app's image (`clear-sessions.js` opens the database), and
   the newer image would upgrade the restored copy straight back.
3. If the update upgraded the database (the log said so, and there's a new `finance-pre-v…`
   file from that day), restore that file with the steps below (they start the app at the
   end). If an update jumped several versions, pick the `finance-pre-v<N>` copy with the lowest
   N above the version the old code knows (its error message names the range).
   Otherwise just `docker compose up -d`.

Versions from this one on refuse to run on a database a newer version upgraded, and say so.
Older versions (before database v10) don't check: started on a newer database they run on it
as if nothing had changed, so always restore the copy when going back past an upgrade.

### Restoring

```bash
cd /opt/finance
docker compose down
for f in finance.db finance.db-wal finance.db-shm; do      # keep the current one, just in case
  sudo test -e data/$f && sudo mv data/$f data/$f.before-restore
done
sudo cp data/backups/finance-YYYY-MM-DD.db data/finance.db
sudo chown 1000:1000 data/finance.db && sudo chmod 600 data/finance.db
docker compose run --rm finance node dist/tools/clear-sessions.js
docker compose up -d
```

The `clear-sessions` line signs everybody out. Without it, phones that were signed out after
the backup was made (a lost phone, say) would be signed in again. Anyone who changed their
password after the backup date is back on the old one; set a new one with `users.js password`.

Once the restored data looks right, delete the `data/finance.db*.before-restore` files.

## Security

Anyone on the internet can reach the login page.

- Passwords are only stored as bcrypt hashes, one per account.
- Failed logins: 5 per IP per 15 minutes, and 10 an hour per sign-in name (only that name has to
  wait; the others can still sign in). There's also a limit of 200 an hour across everyone, in
  case of a big attack from many addresses. Each miss gets a short pause. A made-up name gets
  the same reply as a wrong password, takes the same time and is limited the same way, so you
  can't use the page to find out who has an account.
- Every database query is tied to whoever's signed in and won't run if nobody is. The tests try
  to read, edit and delete other people's entries and only pass if that fails.
- The session cookie is `HttpOnly` and `SameSite=Strict`, plus `Secure` in production. It
  lasts 30 days from the last time you used the app (each visit renews it) and is kept in the
  database, which is why a restart doesn't sign anybody out.
- Browsers don't keep cookies apart by port, so a phone also sends this app's cookie to the
  other services on the same Funnel address (ports 443 and 8443 here). The cookie names start
  with `__Host-` in production, so nothing else can set or replace them for this address, but
  the other services could still see the cookie. Only run services you trust on the other
  ports of this machine.
- Each form and htmx request carries a CSRF token. The Content-Security-Policy blocks inline
  scripts and styles, and the app serves htmx itself instead of pulling it from a CDN.
- `trust proxy` is exactly one hop. **That's only safe while the port is published on
  `127.0.0.1` alone**, like it is in `docker-compose.yml`. Don't change it to `0.0.0.0`.
- In the CSV, any cell starting with `=`, `+`, `-`, `@`, tab or CR gets a `'` in front so a
  spreadsheet won't treat it as a formula.
- The container runs as a non-root user on a read-only filesystem with no Linux capabilities
  and `no-new-privileges`. It can only write to `data/` and `/tmp`.
- Opening the login page stores nothing on the server: its CSRF token is a signed cookie that
  expires after 2 hours. A session is only made when someone signs in, so bots can't fill the
  database. `robots.txt` and `X-Robots-Tag` keep search engines away.
- The database and backups are readable by the app's user only (mode 600).

## Configuration

Everything's in `.env`; [.env.example](.env.example) has the full list. A missing or invalid
value stops the app from starting, and the log says which one.

| Variable | Meaning |
|---|---|
| `PORT` | Port inside the container (default 5070) |
| `DB_PATH`, `BACKUP_DIR` | Where the database and backups go |
| `BACKUP_KEEP`, `BACKUP_HOUR_UTC` | How many backups to keep, and what hour to make them |
| `SESSION_SECRET` | 32 characters at least |
| `SESSION_TTL_DAYS` | How long a sign-in lasts without being used |
| `CURRENCY` | Three-letter currency code, `USD` by default. People can override it in Settings |
| `TZ` | Time zone for "today" and where months begin. People can override it in Settings |

Amounts are kept as whole cents.

## Working on the code

Needs Node.js 22.9 or later. It's TypeScript, Express 4, EJS, htmx and better-sqlite3.

```bash
npm install
cp .env.example .env
```

In `.env`, set `NODE_ENV=development`, `DB_PATH=./data/finance.db` and
`BACKUP_DIR=./data/backups`, and paste the output of `openssl rand -hex 32` after
`SESSION_SECRET=`.

`npm run users -- add` makes an account. It asks for a sign-in name, display name, password
(hidden) and whether the password is temporary. Say `n` for your own, otherwise you'll be
asked for a new password as soon as you sign in.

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

That runs typecheck, lint, the tests, `npm audit` and the build. After that it builds the
Docker image, starts a container and pokes at it from outside: health, security headers,
cookie flags, CSRF, signing in, every page, adding an entry, the CSV formula guard, that it's
read-only and not root, the startup backup, the account tools and a clean shutdown. It also
makes two test accounts and checks neither can see the other's data.

Docker needs to be running. It uses a throwaway password and data folder on port 5071, so your
`.env`, `data/` and any running container aren't touched. If it all works, the last line says
"All checks passed." `npm run verify -- --no-docker` skips the container part.

### Layout

```
src/        app.ts, auth.ts, backup.ts, notifier.ts, webpush.ts, csv.ts, money.ts, months.ts, db/, routes/
views/      EJS pages and partials
public/     app.css, app.js, sw.js (push notifications), icons
tools/      users.ts (accounts), clear-sessions.ts
tests/      Vitest + supertest
```

All the SQL is in `src/db/` (one module per part of the data, put together in `src/db/repo.ts`) and all the browser code is in `public/app.js` (plus the service worker, `public/sw.js`). No page
has inline scripts. The bars on Overview and Budgets are plain `<progress>` elements.

## License

[MIT](LICENSE). Use it, change it, share it. No warranty; you run it at your own risk.
