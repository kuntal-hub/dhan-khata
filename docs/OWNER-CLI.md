# Owner CLI — adding and managing clients (operator guide)

One deployment serves many clients. Each client is an **owner** with their own independent
business: their own Golas, entries, staff and settings. Other owners never see any of it.

There is **no sign-up page**. Only you create owners, by running a script from this project folder
on your own computer. This page is everything you need; you don't have to remember any command.

| I want to… | Command (details below) |
|---|---|
| Add a new client | `pnpm owner:create … ` then the same with `--apply` |
| See all clients | `pnpm owner:list` |
| Client forgot the password | `pnpm admin:reset-password --mobile=…` |
| Move a client's existing data in | `pnpm restore --file=… --owner-phone=…` |

---

## 1. One-time setup on your computer

1. Open a terminal (PowerShell or Git Bash) in the project folder (`dhan_khata`).
2. Install the packages once: `pnpm install`
3. Make sure the file `.env.local` in the project folder points at the deployment's database:
   ```
   MONGODB_URI=mongodb+srv://<user>:<password>@cluster0.xxxx.mongodb.net/
   MONGODB_DB=dhankhata
   ```
   **The scripts write to whatever database this file names.** If it is the production database,
   new owners are created on the live app (which is what you want for a real client). Every
   script prints the target before it does anything — always look at it.

> Never share `.env.local` or paste it anywhere: it contains the database password.

---

## 2. Add a new client (create an owner)

Collect from the client: **mobile number**, **name**, **business name**, and (optional) the name
of their first Gola and a short code for it.

### Step 1 — dry run (writes nothing)

```powershell
pnpm owner:create --phone=9830012345 --name="Ramesh Mondal" --business="Mondal Traders" --godown-name="Rampur" --godown-code=RP
```

You'll see:
```
Target:    cluster0.ozzz7xj.mongodb.net / dhankhata
Owner:     Ramesh Mondal · 9830012345
Business:  Mondal Traders
First Gola: Rampur [RP]

Dry run: nothing was written. Add --apply to create this owner.
```

Check:
- **Target** is the right database (the live one for a real client).
- Name, mobile, business and Gola are spelled right.

If something is wrong it says so and stops — see [Problems](#6-problems-and-what-they-mean).

### Step 2 — create it

Run **exactly the same command** with `--apply` at the end:

```powershell
pnpm owner:create --phone=9830012345 --name="Ramesh Mondal" --business="Mondal Traders" --godown-name="Rampur" --godown-code=RP --apply
```

```
Created business 0193… and owner 0193….
Created Gola Rampur [RP] (0193…).

Share with the owner (the password is shown only now):
  Mobile:   9830012345
  Password: k7m2pqx9ra  (temporary)
At the first login the app asks them to choose their own password.
```

**Copy the password now — it is never shown again.** (Lost it before sharing? Use
[reset password](#4-client-forgot-the-password).)

### Step 3 — check it

```powershell
pnpm owner:list
```
The new business should be listed with `must change password` next to the owner.

### Step 4 — give the client their login

Send the client:
- the app link,
- their mobile number,
- the temporary password.

What the client sees:
1. Logs in with the mobile number and the temporary password.
2. **"নিজের পাসওয়ার্ড দিন / Choose your own password"** — they must set a new password (at least
   8 characters, not the temporary one). Nothing else in the app opens before this.
3. Sets a PIN for this phone (used to open the app offline).
4. The app opens with their business. If you didn't create a Gola, it asks them to create the
   first one.

Then they can log in on any other phone or computer with the mobile number and **their own**
password. Their language, digits and dark / light theme follow them to every device.

Tell the client to make a **recovery code** in Profile → "নতুন রিকভারি কোড নিন" and keep it on paper:
with it they can reset a forgotten password themselves. Without it they call you
([section 4](#4-client-forgot-the-password)).

### All options

| Option | Needed? | What it is |
|---|---|---|
| `--phone=9830012345` | **yes** | The owner's 10-digit mobile (a leading `+91` / `0` is fine). Login ID. **One account per mobile number on the whole deployment** (owners and staff). |
| `--name="…"` | **yes** | Owner's name (up to 80 characters). Use quotes if it has spaces. |
| `--business="…"` | no | Business name printed on receipts and reports. Default: the owner's name. The owner can change it later in the app. |
| `--address="…"` | no | Business address for receipts. Can be added later in the app. |
| `--language=bn` / `--language=en` | no | Starting language. Default `bn`. The owner can switch any time. |
| `--godown-name="…"` | no* | First Gola's name. |
| `--godown-code=RP` | no* | First Gola's code: 2–6 capital letters or digits, starting with a letter (`RP`, `SP2`, `MAIN`). It appears in every voucher number (`RP-A-PUR-000001`) and **can never be changed**. Lowercase is turned into capitals. Only needs to be unique **within this client's business** — two clients may both use `RP`. |
| `--password=…` | no | Choose the temporary password yourself (at least 8 characters). Default: a generated 10-character one without look-alike letters (no `0/o`, `1/l/i`). The owner must change it at first login either way. |
| `--db=…` | no | Use a different database name than `MONGODB_DB` in `.env.local` (e.g. a test copy). |
| `--apply` | — | Actually create. **Without it nothing is written.** |

\* Give `--godown-name` and `--godown-code` together, or leave both out.

Quick help: `pnpm owner:create --help`

---

## 3. See all clients

```powershell
pnpm owner:list
```
Read-only. One block per business, oldest first:
```
database: dhankhata · 2 business(es)

Mondal Traders  (0193…)
  owner:   Ramesh Mondal · 9830012345 · must change password
  golas:   Rampur [RP]
  staff:   0 · records: 0 · created: 2026-11-29
```
- `must change password` — the owner hasn't logged in and set their own password yet.
- `INACTIVE` — the account is switched off.
- `records` — how many entries the business has (a quick sign they're using the app).

---

## 4. Client forgot the password

If the client has their recovery code, they can do it themselves on the login screen
("পাসওয়ার্ড ভুলে গেছেন?"). Otherwise:

```powershell
pnpm admin:reset-password --mobile=9830012345
```
```
Password reset for Ramesh Mondal (9830012345).
Temporary password (shown once): u4hz8kq2wn
New recovery code (shown once):  DG-7KQ2-M9XA-3PRT
Every session was signed out. At the next login the app asks for a new password.
```
- Send the client the temporary password (and the recovery code to keep on paper).
- All their phones are logged out; **their data on the server and on the phones is not touched**.
- At the next login they must choose a new password again.

Works for staff accounts too (any mobile number on the deployment). It changes only that one
account.

---

## 5. Move a client's existing data in

For a client who already has a JSON backup (Settings → Backup → full backup), e.g. from their own
older deployment:

1. Create the owner **without** a Gola (leave out `--godown-name` / `--godown-code`), with `--apply`.
2. Restore the backup into that owner's business:
   ```powershell
   pnpm restore --file="C:\path\to\dhan-gola-backup-all-2026-11-29.json" --owner-phone=9830012345
   ```
3. `pnpm owner:list` — the business now shows its Golas and record count.

Rules: the owner must have no Gola yet; nothing of any other business is touched; if the backup's
records already exist in this database (e.g. the original business is still here) the restore is
refused and **nothing** is written. Staff accounts are not in backups — the owner re-adds them.

---

## 6. Problems and what they mean

| Message | What to do |
|---|---|
| `phone: already used by an account (business …)` | That mobile already has an account (owner or staff) on this deployment. Check `pnpm owner:list`; use another number, or reset that account's password if it's the same client. |
| `phone: not a 10-digit Indian mobile number` | Use the 10-digit number (starting 6–9). |
| `name: required` / `name: at most 80 characters` | Give `--name="…"`, shorter. |
| `business: at most 120 characters` | Shorten `--business`. |
| `password: at least 8 characters` | Your `--password` is too short — or leave it out to get a generated one. |
| `godown-code: 2–6 capital letters / digits, starting with a letter (e.g. RP)` | Fix the code. |
| `--godown-name and --godown-code go together` | Give both or neither. |
| `--language must be bn or en` | Use `bn` or `en`. |
| `Usage: pnpm owner:create …` | `--phone` or `--name` is missing. |
| `Missing or invalid environment variable: MONGODB_URI` | `.env.local` is missing or doesn't have the connection string. |
| Connection timeout / `querySrv` / `ENOTFOUND` | No internet, or the database isn't reachable from your computer (Atlas → Network Access must allow your IP or `0.0.0.0/0`). |
| `No user with mobile …` (reset password) | Wrong number, or the wrong database in `.env.local`. |
| Restore: `not-empty` | The owner already has a Gola: restore only into a fresh owner. |
| Restore: `ids-exist` | Those records are already in this database (the source business still exists here). Nothing was written. |

Something went wrong after `--apply`? Run `pnpm owner:list` to see what exists before trying again
— running `--apply` twice with the same mobile number is refused, so it can't create a duplicate.

---

## 7. Safety checklist

- ☐ Always do the **dry run** first and read the **Target** line.
- ☐ Copy the temporary password the moment it is shown.
- ☐ Send login details only to the client, privately.
- ☐ After creating, check with `pnpm owner:list`.
- ☐ Never edit the database by hand, and never point local development (`pnpm dev`) at the live
  database — use a separate database for testing.
- ☐ Before big changes, take a backup (Settings → full backup, or the nightly archive;
  `docs/RESTORE.md`).

Technical background: `docs/DECISIONS.md` D57, `docs/OPERATIONS.md` §4 and §6c.
