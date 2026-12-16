# WA Reach

WhatsApp marketing software built on the [OpenWA](https://github.com/rmyndharis/OpenWA) gateway.
OpenWA connects your WhatsApp numbers. WA Reach adds everything a marketing team needs on top of them. It runs as a **multi-business SaaS**: you host one install and sell monthly access to business owners from an admin panel.

Each business gets:

- contacts with consent tracking
- segments
- campaigns with A/B tests
- drip sequences
- keyword auto-replies
- a shared inbox
- delivery, read, reply and click analytics

![Dashboard](docs/screenshots/dashboard.png)

## Selling it as a service

One install serves many businesses. As the platform owner you sign in to the **admin panel**. Each business owner signs in to their own workspace and sees only their own numbers, contacts, campaigns and inbox.

![Admin panel](docs/screenshots/admin-businesses.png)

| Admin panel | What it does |
| --- | --- |
| **Overview** | Monthly recurring revenue, money collected this month, businesses expiring in the next 7 days, and businesses that need attention (expired, suspended, or with a disconnected number). |
| **Businesses** | Add a business: name, contact, monthly price (default ₹1,000), number of WhatsApp numbers allowed and trial days. You get the owner's login and a temporary password to send them. From a business's page you can edit the plan, record a payment, suspend or reactivate, reset a password, add logins, open their workspace to help them, or delete the business. |
| **Payments** | Record a payment received by UPI, cash, bank transfer or card. Each payment extends "paid until" by the months paid, starting from the current end date so early renewals are never lost. All payments are listed with the period they cover. |
| **Settings** | Your brand name (shown on the login page and sidebar), the support contact shown to businesses when they need to renew, currency symbol, default price, default number limit, trial length and grace period. |

How a subscription behaves:

| State | When | What the business can do |
| --- | --- | --- |
| **Active** | Paid until a future date. A reminder banner shows in the last 5 days. | Everything |
| **Grace** | Up to 3 days (configurable) after the paid-until date | Everything, with a "renew now" banner |
| **Expired** | After the grace period | Sign in and view data. Sending stops and changes are blocked until you record a payment. |
| **Suspended** | You suspended it | Same as expired, whatever the paid-until date |

Recording a payment or reactivating a business resumes its campaigns and automations within a minute.

Business owners can manage their own team logins, change their password, create an API key and see their payment history under **Account & billing**.

Numbers are isolated per business. All businesses share one OpenWA gateway, and each business's numbers are stored in OpenWA with the business id as a prefix. A business can only list, use or receive webhooks for its own numbers, up to its plan limit.

## Features

| Area | What you get |
| --- | --- |
| **Contacts** | CSV import from Excel, Sheets or a CRM (comma, semicolon and tab files). Column mapping is detected automatically. Phone numbers are normalized to E.164 with a default country. Also: tags, custom fields, bulk actions, export, and an optional check that each number is on WhatsApp. Every number is tagged **Indian** (or the business's own country) or **International**, and Contacts and Leads filter by it (Settings can turn the tags off; the filter keeps working). |
| **Consent** | Opt-in and opt-out are recorded with a source and timestamp. Replies of STOP, UNSUBSCRIBE and similar (configurable) unsubscribe the contact and send a confirmation. START and JOIN subscribe them. An import or API call can never re-subscribe someone who opted out. |
| **Segments** | Live audiences built from tags, custom fields (`city = Pune`, `last_order > 2500`), consent, WhatsApp status and activity dates. **Retargeting** on campaign engagement, e.g. "read the Diwali offer but didn't reply". |
| **Campaigns** | A four-step wizard: audience → message → sending → review. Other capabilities: <ul><li>Personalization with `{{first_name\|there}}`-style fallbacks</li><li>Image, video, audio and document attachments</li><li>WhatsApp formatting</li><li>A live phone preview</li><li>A/B/C variants with weighted splits</li><li>Scheduling</li><li>Test sends</li><li>Pause, resume, cancel and duplicate</li></ul> |
| **Analytics** | A per-campaign funnel (sent → delivered → read → replied → clicked) and unsubscribes attributed to the campaign that caused them. Also: A/B results with a leading version, hourly send timeline, per-recipient status and CSV export. The **Dashboard** answers "how are we doing?" in plain words for any range of days (today, 7, 14 or 30 days, or chosen dates), compared with the days just before: a one-line summary; a **Needs attention** list (unread chats, leads not contacted, leads not given to anyone, callers without the call app, phones that stopped sending); a score board of contacts (on WhatsApp or not), leads by stage, chats waiting for a reply and calls to leads; WhatsApp message numbers (sent, delivered, read, failed, received, opted out) with a day-by-day chart and who sent the messages (Inbox replies, auto-replies, the phone, campaigns); the lead funnel; top lead sources with their share and how each is doing; each caller's leads, calls, talk time and call-app status; and a set-up check. Every box says what its numbers mean, and **Download** saves it all as a spreadsheet. |
| **Link tracking** | URLs in a campaign become short per-recipient links (`/r/abc1234/…`), so you see who clicked. Link-preview bots are filtered out. |
| **Drip sequences** | Multi-step follow-ups with delays in minutes, hours or days. A sequence starts on a tag being added, on opt-in, or manually (also from an auto-reply). By default it stops when the contact replies or opts out. |
| **Auto-replies** | Rules that match messages exactly, by contains, by starts-with, by regex, or as a catch-all. They can reply (with media), add or remove tags, record consent and start a drip sequence. Each rule has a priority and a per-contact cooldown. |
| **Inbox** | Every message on each number from the moment it is linked, like WhatsApp Web: what customers send, and replies typed on the phone itself (labelled "From your phone"; they trigger no auto-replies and add nobody to Contacts). Old chats already on the phone are not brought in. Photos open full-screen, videos and voice notes play in the chat, and documents show as cards with type, name and size and download with one click (never opened inside the page). Each file is downloaded once when the chat is opened and kept on the server, outside the daily backups. Each message shows its source label (campaign, drip, auto-reply, phone) and read ticks, and you can reply with attachments. People who message in but aren't contacts yet show as **New** with an **Add to contacts** button; they stay out of Contacts, segments, campaigns and reports until added (or until they fill a lead form, opt in, or send a keyword whose auto-reply tags them). Catch-all auto-replies only answer saved contacts, so a connected personal number doesn't auto-reply to friends and family. |
| **Safety** | Account-protection controls: <ul><li>Per-number caps per minute and per day</li><li>Per-campaign pacing with jitter</li><li>Quiet hours in your time zone</li><li>An optional frequency cap</li><li>Automatic campaign pause after repeated failures</li><li>Backoff when OpenWA's own warm-up pacing refuses a send</li></ul> |
| **Official WhatsApp API** | Besides QR-linked numbers, a business can connect its own number through **Meta's official WhatsApp Cloud API** (WhatsApp numbers → Add number → Official WhatsApp Business API). The connect form sits next to a step-by-step guide (and an optional YouTube video the platform admin sets in Admin → Settings). Campaigns on official numbers send Meta-approved templates with personalized variables; replies, auto-replies and drips work inside WhatsApp's 24-hour window. Replies, delivered/read ticks and failures arrive through a signed webhook (`/webhooks/meta/<business>`). Access tokens and app secrets are stored encrypted and never shown again. Needs `PUBLIC_URL` so Meta can reach the webhook. **Paying Meta:** Account & billing → **Money for WhatsApp messages** explains in plain words where a business adds money in Meta (Billing & payments → Messaging accounts, not Ad accounts: Add funds with UPI to pay in advance, or a card), shows the Messaging account ID of each official number so the right row is easy to find, and lists what costs money. The WhatsApp numbers page and the campaign review step link to it, and the review shows a rough cost (about ₹1 per marketing message with GST). Meta has no API for the balance, so WA Reach can't show it. |
| **Leads** | A Leads page with a score board (total leads by stage), the top performing channels (leads, warm, closed and closed rate per source), a lead funnel and a date range. Each lead has a stage (**Untouched**, **Warm**, **Cold**, **Closed**) and one shared **remark**, e.g. what was said on the call. The remark shows who wrote it and when, to everyone on the business's team. **One number, one lead:** a number already saved is never added twice or overwritten, whether it comes from a form, a Google Sheet or a CSV import. Repeats are logged as duplicates. |
| **Lead sources** | Automations → Lead sources: a business connects a **Google Sheet**, a **Wix** form or **any website form** itself. Each source gets a private lead link. It shows setup steps for that kind of source (a ready-to-paste Apps Script for Sheets: paste, Save, click Run once and the script switches on its own every-minute check; the sheet's tabs then show under **Sheet tabs**, where the business unticks any tab it doesn't want (new tabs can be read automatically or not), and rows already in a tab are never messaged in bulk: they are left alone or added quietly without messages), a "waiting for your first lead" state and a log of every lead received. Each new lead becomes a contact with the source's tags (tags added later also apply to leads already received) and opt-in. It can start a welcome drip and notify the owner on WhatsApp. Links are random 32-character tokens, rate limited, and can be reset at any time. Columns are recognised by name ("Student Name", "Email ID", "Mob. No.", a separate country-code column, Facebook lead exports). Each source has a **Columns** screen where the business says what any column is (name, email, phone, custom field or don't save); saving it also fixes leads already received. Every other column becomes a **custom field** that Contacts can show as a column and filter on, and messages can use as `{{field}}`. The Columns screen shows an example value per column and warns when leads arrive without a name (forms that send coded names like `text-870`). In Contacts, **Columns** picks which fields (built-in or custom) to show and in what order, and **Manage custom fields** renames a field everywhere (contacts, saved messages, segments, future leads and imports), moves it into Name or Email, or deletes it. |
| **Meta templates** | Templates → Meta templates: businesses with an official number create WhatsApp templates without leaving WA Reach. Standard messages, **carousels** (2–10 swipeable cards with a photo or video each) and **limited-time offers** (headline, countdown, copy-code button). Headers can be text, image, video, PDF or a map location; the message has WhatsApp formatting and named blanks such as {{first_name}} with examples; footer; buttons for quick replies, “Stop promotions” (automatic unsubscribe), website links (fixed, changing ending, or counted taps), calls and offer codes. A live phone preview and checks for Meta's common rejection causes (blanks at the start or end or side by side, too few words, missing examples, header emojis, button limits, image types and sizes) run as you type. Save drafts, submit for review, then follow the status (In review, Approved with quality rating, Rejected with Meta's reason in plain words and how to fix it, Paused, Disabled); it updates from Meta's webhook and a check every 10 minutes. Edit and resubmit, add another language, duplicate or delete. Example images are uploaded to Meta automatically. In campaigns, blanks named first_name, city and so on fill themselves, and carousel photos, map locations and offer end times are chosen per campaign. A template's own photo, video or PDF (the one Meta approved it with) is sent by default, so a campaign or follow-up only picks one to send something different; for templates made in Meta's own tools, WA Reach copies that example from Meta's servers into the media library when templates sync. Previews show photos at their real shape, so a square photo shows square. |
| **Team and callers** | Account & billing → Team: the business's **Admin** has full access and is the only one who adds people and sets their passwords. **Team members** use everything but billing and the team. **Callers** sign in to a single page, **Your leads**, where they set the stage, write the call remark and tap to call or WhatsApp. A caller sees the leads given to them, all leads, or only the leads carrying one tag (e.g. only `website` leads). The server refuses everything else. On the Leads page the admin gives leads to people one by one or many at once. |
| **Auto-assign new leads** | Account & billing → Auto-assign new leads: share every new lead out evenly between the callers, round-robin — all callers (new ones join automatically) or a chosen few. A lead source that names its own people still wins; otherwise every new form, sheet or website lead is given to the next caller in turn. Removing a caller takes them out of the rotation and hands their leads back. |
| **Inbox cleanup** | Settings → Inbox cleanup: delete chat messages (and their photos and documents) older than a set number of days, so hosting space stays in check. A conversation with no message for that long drops out of the Inbox. Contacts, leads, remarks, tags and call history are always kept — only the message log is trimmed. On by default at 30 days; set it to any number of days, or turn it off to keep everything. |
| **Call tracking** | The **WA Reach Calls** Android app (Calls → Get the app: scan the QR code on the phone) reads the phone's call history and sends WA Reach the calls with leads: number, time, how long, answered or not. Calls with anyone who isn't a lead are dropped on arrival and never stored. Each lead shows its last call ("📞 Called today 10:42 · 3m 12s"), and a remark written with no call before it is flagged **No call before this remark**. Calls shows per person calls made, answered, talk time, average call, leads called and remarks without a call, which phones are connected and when each last sent, and every call with its recording. Recordings come from the phone's own dialer (Samsung, Xiaomi, OnePlus, Oppo, Vivo and Realme dialers record calls; Android doesn't let other apps record), are kept on the server outside the daily backups, and are deleted after 30 days (a business can choose 7 to 30), so they never pile up on the server. The phone signs in with the person's WA Reach email and password and keeps only its own secret, which can only send calls; changing the password, removing the person, **Remove from call app** or **Sign out this phone** on the Calls page stops it. Only the business's admin (or the platform admin inside the business) adds people to the call app and removes them. Each phone checks in every 15 minutes, so the Calls page shows when one stops: **Working**, **Nothing for a few hours** (phone off or offline), **Stopped** (nothing for a day: the app was removed or signed out, or the phone is off) or **Call history access is off**, with a warning at the top listing the phones to check and callers with no phone connected. If the app ever closes unexpectedly, it shows the reason on the phone and sends it to the Calls page. Android only: iPhones don't share their call history. |
| **Extra columns on Leads** | **Columns** on the Leads page lets the business show its own lead details as columns (up to 6), such as the course a lead asked about, the budget or the city: any custom field from its sheets, forms or imports. The choice is the business's, so everyone sees the same columns, callers included. A renamed field keeps its column; a deleted one drops out. |
| **Calls from a calling service** | For teams who call through a virtual number (Superfone, Exotel, MyOperator, Knowlarity, Tata Smartflo, Acefone, Ozonetel or any service that can send a webhook after each call), whose calls the phone's call log can't show. Calls → **Connect a calling service** gives the business a private link and a secret header (`Authorization: Bearer …`) to paste into the service: Superfone has a step-by-step guide (Automations → **All calls** and **Recording available**); any other service sends one test call and WA Reach guesses which field is the customer's number, the staff member, the start time, the talk time, came in or went out, answered or not, the recording link and the call id. As with the phone app, only calls with a saved lead's number are kept; nothing about any other call is stored, not even its number. Missed calls from leads are kept; one nobody picked up goes to the person the lead is given to. **Who is who** matches each of the service's staff to a team member once (an exact, unique name match is picked automatically); calls from staff not matched yet wait, up to 30 days, and are kept the moment the admin chooses. A call sent twice is kept once, and Superfone's recording can arrive before the call. Recordings are downloaded straight away (the service's links expire) from public https addresses only, and follow the same 7 to 30 day retention. Service calls show beside phone-app calls on the Calls page ("via Superfone"), next to each lead and on the dashboard; a **Delivery log** shows what arrived and what became of it. The link can be switched off, replaced or disconnected; only the business's admin sees it. Click-to-call stays in the service's own app. |
| **Button click tracking** | On official numbers, taps on a template's URL button are counted per recipient, like text links. In Meta, set the button URL to `https://<your domain>/t/<business id>/r/{{1}}` (type: Dynamic); the template picker shows the exact value. |
| **Health alerts** | The platform admin gets a WhatsApp message when a number disconnects, a campaign pauses itself, a renewal is due, a backup fails, the gateway is down, or the server runs low on memory or disk. Set it up in Admin → Settings; the admin overview lists current problems. |
| **Integrations** | A REST API with `X-API-Key`, e.g. to add leads from a website form, a CRM or n8n. |

## How it fits together

```mermaid
flowchart LR
  subgraph You
    UI[WA Reach dashboard]
    API[Website / CRM / n8n]
  end
  subgraph Server
    R[WA Reach<br/>Node + SQLite]
    O[OpenWA gateway]
  end
  WA((WhatsApp))
  UI --> R
  API -- X-API-Key --> R
  R -- REST, X-API-Key --> O
  O -- signed webhooks<br/>acks, replies, status --> R
  O <--> WA
```

WA Reach never talks to WhatsApp directly. It sends through OpenWA's REST API. OpenWA reports delivery receipts, read receipts, inbound messages and session changes back through a webhook signed with HMAC-SHA256.

WA Reach registers that webhook on every OpenWA session automatically, including sessions created in OpenWA's own dashboard.

Keeping OpenWA as a separate, unmodified service means you can upgrade it independently. This version was built and tested against **OpenWA 0.23**.

## Quick start

### Try it without WhatsApp (demo mode)

Requires Node 22.13+.

```bash
cd wa-reach
npm install
npm run demo          # http://localhost:3000
```

Sign in with any of these (password `demo-password` for all):

| Login | What you see |
| --- | --- |
| `admin@demo.local` | The admin panel with three businesses and their payments |
| `owner@chaico.demo` | A business workspace full of sample data |
| `priya@sharmasalon.demo` | A business whose subscription ends in 3 days |
| `hello@greenleaf.demo` | A business whose subscription expired (sending blocked) |

The demo runs a simulated OpenWA gateway with sample contacts, templates, automations, two weeks of campaign history and a campaign sending live. Receipts and customer replies arrive over real signed webhooks. Nothing is sent to WhatsApp.

### Try it with real WhatsApp in your browser (GitHub Codespaces)

No install needed. On GitHub, open the repository, then **Code → Codespaces → Create codespace**. The setup starts WA Reach and OpenWA, opens the dashboard, and prints an admin login in the terminal (also saved in `.env`). Scan the QR code from **WhatsApp numbers** as usual.

A codespace stops after 30 minutes idle and the WhatsApp link pauses with it. It's meant for testing; use a server to run it for customers.

### Run for real (Docker)

```bash
cd wa-reach
cp .env.example .env
# Set ADMIN_EMAIL, ADMIN_PASSWORD and OPENWA_API_KEY (32+ random chars).
docker compose up -d --build
```

Then:

1. Open http://localhost:3000 and sign in with `ADMIN_EMAIL` / `ADMIN_PASSWORD`. You land in the admin panel.
2. **Businesses → Add business**. Note the owner's email and temporary password.
3. Sign out and sign in as that owner, or click **Open workspace** in the admin panel.
4. Go to **WhatsApp numbers → Add number**, and scan the QR code from *WhatsApp → Settings → Linked devices*. You can also link with a pairing code.
5. Import contacts, then send a test campaign to yourself from the campaign's **Review** step.

The compose file runs the official OpenWA image with the settings WA Reach relies on:

| OpenWA setting | Why |
| --- | --- |
| `API_MASTER_KEY` | Shared with WA Reach as `OPENWA_API_KEY` |
| `SSRF_ALLOWED_HOSTS=wa-reach` | OpenWA refuses webhooks to private addresses otherwise |
| `SEND_PACING_ENABLED=true` | Adds OpenWA's warm-up ramp and cold-outreach caps |
| `RESOLVE_LID_TO_PHONE=true` | Maps privacy ids so replies reach the right contact |
| `ENGINE_TYPE=whatsapp-web.js` | The lower ban-risk engine |

OpenWA's own dashboard is published on `127.0.0.1:2785` only.

For click tracking and secure cookies, run it behind HTTPS and set `PUBLIC_URL` (see below).

If Docker Hub rate-limits you, use `OPENWA_IMAGE=ghcr.io/rmyndharis/openwa:0.23` and `docker compose build --build-arg NODE_IMAGE=mirror.gcr.io/library/node:22-alpine`.

### Go live on your own server

You need a Linux VPS (Ubuntu 22.04+ works well) and a domain or subdomain, e.g. `app.yourbrand.com`.

**Quickest way** (fresh Ubuntu server, logged in as root): point the domain's DNS A record at the server, then run

```bash
git clone https://github.com/eeatminds/Whatsapp ~/whatsapp
cd ~/whatsapp && bash deploy/install.sh
```

`install.sh` asks for the domain and your admin email. It installs Docker, writes `.env` with random secrets and a memory limit sized to the server, opens the firewall for HTTPS, starts everything and prints your admin password. The steps below do the same by hand.

1. **Size the server.** On the `whatsapp-web.js` engine each connected number runs a headless browser that uses about 300–500 MB of RAM. Plan for 2 GB of RAM for up to about 3 numbers, 4 GB for about 8, and 8 GB for about 15–20. Set `OPENWA_MEM_LIMIT` to match.
2. **Point DNS.** Create an `A` record for `app.yourbrand.com` pointing to the server's IP address.
3. **Install Docker.** `curl -fsSL https://get.docker.com | sh`
4. **Get the code and configure it.**

   ```bash
   git clone <this repository> && cd <repository>/wa-reach
   cp .env.example .env
   nano .env
   ```

   Set these values:

   ```ini
   ADMIN_EMAIL=you@yourbrand.com
   ADMIN_PASSWORD=<a strong password>
   OPENWA_API_KEY=<output of: openssl rand -base64 36>
   DOMAIN=app.yourbrand.com
   PUBLIC_URL=https://app.yourbrand.com
   ```

5. **Open the firewall** for ports 80 and 443 (e.g. `ufw allow 80,443/tcp`), plus SSH.
6. **Start it.**

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
   ```

   Caddy gets an HTTPS certificate automatically. Open `https://app.yourbrand.com` and sign in.

7. **Back up daily** to Google Drive. See [Daily backups](#daily-backups).

To update later: `git pull`, then run the same `docker compose … up -d --build` command.

### Daily backups

`deploy/backup.sh` takes a consistent snapshot of every business's database and media while the app keeps running. It then packs the snapshot with a copy of `.env`, optionally encrypts it, and uploads it to Google Drive with [rclone](https://rclone.org). Old uploads are deleted after 14 days, and the server keeps the last 3. The admin overview shows the last backup, and a failed or missed backup triggers a health alert.

**Keep backups only on this server** (no Google Drive, no rclone): copies go to `backups/` in the WA Reach folder, and the newest 7 are kept.

```bash
cd ~/whatsapp && echo 'BACKUP_REMOTE=local' >> .env && bash deploy/backup.sh
(crontab -l 2>/dev/null; echo "30 20 * * * cd $PWD && bash deploy/backup.sh >> backup.log 2>&1") | crontab -
```

(20:30 server time is 02:00 in India when the server clock is UTC.) These copies sit on the same disk, so also keep your host's own server backups switched on. At Hostinger, weekly backups are on by default (VPS → Manage → Snapshots & Backups), and they include this folder.

**Or upload to Google Drive.** One-time setup on the server:

1. **Install rclone.** `curl https://rclone.org/install.sh | sudo bash`
2. **Connect Google Drive.** Run `rclone config` and answer:
   - `n` (new remote), name `gdrive`, storage `drive`
   - leave client id and secret empty, scope `1` (full access)
   - leave the rest as default; when asked "Use auto config?" answer `n`
3. **Authorize it from your own computer.** A server has no browser, so:
   - Install rclone on your PC ([downloads](https://rclone.org/downloads/)).
   - Run the `rclone authorize "drive" "…"` command the server prints.
   - Sign in to Google in the browser that opens.
   - Paste the token it prints back into the server prompt.
   - Answer `n` to "team drive", then `y` to confirm and `q` to quit.
4. **(Recommended) Encrypt backups.** Add `BACKUP_PASSPHRASE=<a long random phrase>` to `.env` and store the phrase somewhere safe, e.g. a password manager. Without it a backup cannot be opened.
5. **Test it.** `bash deploy/backup.sh`. A `WA-Reach-backups` folder appears in your Drive.
6. **Schedule it** for 02:30 every night:

   ```bash
   (crontab -l 2>/dev/null; echo "30 2 * * * cd $PWD && bash deploy/backup.sh >> backup.log 2>&1") | crontab -
   ```

Optional `.env` settings:

| Setting | Default | What it does |
| --- | --- | --- |
| `BACKUP_REMOTE` | `gdrive:WA-Reach-backups` | The rclone remote and folder to upload to. |
| `BACKUP_KEEP_DAYS` | `14` | Uploads older than this are deleted. |
| `BACKUP_WHATSAPP_SESSIONS` | `no` | Set to `yes` to include WhatsApp logins, so numbers don't need their QR code scanned again after a restore. Much larger. |

**Restore** (e.g. onto a new server with the same `docker compose` setup):

```bash
rclone copy gdrive:WA-Reach-backups/wa-reach-<date>.tar.gz.enc .
openssl enc -d -aes-256-cbc -pbkdf2 -in wa-reach-<date>.tar.gz.enc -out restore.tar.gz   # asks for the passphrase
tar xzf restore.tar.gz            # creates a folder named after the date, e.g. 20260928-023000/
docker compose -f docker-compose.yml -f docker-compose.prod.yml stop wa-reach
docker run --rm -v wa-reach_wa-reach-data:/to -v "$PWD/<date>/data":/from alpine sh -c 'cp -a /from/. /to/'
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d
```

Use the `env.txt` inside the backup as your `.env` on a new server. The app secret that unlocks saved Meta access tokens is restored with the data folder, or comes from `APP_SECRET` in `.env` if you set one. Skip the `openssl` line for backups without a passphrase.

### Switching a running server to this repository

For a server set up from the earlier repository (folder `~/Shreyas/wa-reach`). Data, WhatsApp logins and the HTTPS certificate stay where they are: they live in Docker volumes named after the project (`wa-reach`), not in the folder. WA Reach is offline for the minute the rebuild takes.

```bash
git clone https://github.com/eeatminds/Whatsapp ~/whatsapp && bash ~/whatsapp/deploy/switch-repo.sh
```

It copies `.env` (and local backups) from the old folder, rebuilds from `~/whatsapp`, and points the automatic update and backup jobs at the new folder. Once the dashboard works, the old folder can go: `rm -rf ~/Shreyas`.

### The WA Reach Calls phone app

The app's code is in `android/` (plain Java, no libraries; Android 8 and later). WA Reach serves the APK from `web/public/downloads/wa-reach-calls.apk`, so it updates with the server. To build it yourself (JDK 17+ and the Android SDK):

```bash
cd android
WA_REACH_KEYSTORE=/path/to/wa-reach-calls.jks WA_REACH_KEYSTORE_PASSWORD=... ./gradlew assembleRelease
cp app/build/outputs/apk/release/app-release.apk ../web/public/downloads/wa-reach-calls.apk
```

Every version must be signed with the same key, or phones refuse to install it as an update. Keep the key file and its password private and backed up: anyone with them can sign an app that installs over yours. To have GitHub build and ship new versions, save the key as two repository secrets (Settings → Secrets and variables → Actions): `WA_REACH_KEYSTORE_B64` (the .jks file, base64-encoded) and `WA_REACH_KEYSTORE_PASSWORD`. The **Android app** workflow then signs each change under `android/` and commits the APK to `web/public/downloads`. When you change the app, raise `versionCode` and `versionName` in `android/app/build.gradle` and `CALL_APP_VERSION` in `server/services/calls.ts`; phones on an older version show "A new version is available".

### Moving to a new server

`deploy/migrate.sh` moves everything: every business's data, `.env`, the WhatsApp logins (so QR-linked numbers usually don't need scanning again), the HTTPS certificate, the Google Drive backup login and the cron jobs. Do it at a quiet time; WA Reach is offline for the 10–30 minutes the move takes.

1. **New server:** Ubuntu 22.04 or 24.04 with nothing else on ports 80/443 (no control panel). Install Docker: `curl -fsSL https://get.docker.com | sh`
2. **Old server:**

   ```bash
   cd ~/whatsapp && bash deploy/update.sh   # gets the move script
   bash deploy/migrate.sh export
   scp ~/wa-reach-move.tar.gz root@NEW_SERVER_IP:~/
   ```

   `export` stops WA Reach on the old server and switches off its cron jobs, so nothing is sent twice. It then prints the exact commands for the new server.
3. **New server:** run the two commands `export` printed (a `git clone` and `bash deploy/migrate.sh import`).
4. **DNS:** point the domain's A record at the new server's IP. Meta webhooks, lead links and tracked links keep working because they use the domain, not the IP.

To go back, run `bash deploy/migrate.sh restart` on the old server and point DNS back. Once everything works, delete `wa-reach-move.tar.gz` on both servers; it holds passwords and customer data.

### Run without Docker

Start OpenWA however you like, then:

```bash
cd wa-reach
npm install && npm run build
OPENWA_URL=http://localhost:2785 OPENWA_API_KEY=... ADMIN_EMAIL=... ADMIN_PASSWORD=... npm start
```

`WEBHOOK_URL` must be an address OpenWA can reach. It defaults to `$PUBLIC_URL/webhooks/openwa`, or to `http://localhost:3000/webhooks/openwa` when `PUBLIC_URL` is unset. Each business's webhook is that URL plus `/<business id>`. If that host is private, add it to OpenWA's `SSRF_ALLOWED_HOSTS`.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `OPENWA_URL` | `http://localhost:2785` | OpenWA base URL |
| `OPENWA_API_KEY` | – | OpenWA API key (operator or admin) |
| `ADMIN_EMAIL` | `admin@example.com` | Platform admin login, created on first boot |
| `ADMIN_PASSWORD` | generated | Platform admin password on first boot. If unset, one is generated into `DATA_DIR/admin-password` and logged. Change it later in the admin panel's Settings. |
| `PUBLIC_URL` | – | Public URL of WA Reach. Enables click tracking and secure cookies (for `https`). |
| `WEBHOOK_URL` | `$PUBLIC_URL/webhooks/openwa` | Where OpenWA posts events |
| `OPENWA_WEBHOOK_SECRET` | generated | HMAC secret registered on OpenWA webhooks |
| `APP_SECRET` | generated | Cookie signing key |
| `DATA_DIR` | `./data` | Platform database, one SQLite database and media folder per business under `tenants/`, and generated secrets |
| `DOMAIN` | – | Your domain, for the HTTPS add-on (`docker-compose.prod.yml`) |
| `WA_REACH_BIND` | `127.0.0.1` | Address port 3000 is published on. The default keeps it private, so people reach the app only through HTTPS (Caddy). |
| `DEFAULT_TIMEZONE` / `DEFAULT_COUNTRY` | `Asia/Kolkata` / `IN` | Defaults for a new install. Both can be changed in Settings. |
| `TRUST_PROXY` | private networks | Which reverse proxies may set `X-Forwarded-*` |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Listen address |

Each business edits its own settings in its workspace under **Settings**:

- time zone and default country
- quiet hours
- per-number limits
- frequency cap
- failure threshold
- opt-in and opt-out keywords, confirmation replies and the unsubscribe line
- reply attribution window

## Sending safety

WA Reach connects through OpenWA's unofficial WhatsApp Web clients, not Meta's Cloud API. WhatsApp can restrict a number that looks like spam, so the defaults are conservative.

- **One message at a time per number.** Each number is capped per minute (default 10) and per day (default 250 marketing messages; replies don't count). Sends are jittered. Several campaigns on one number take turns.
- **Priorities.** Replies to people who just wrote to you go first, then due drip steps, then campaigns.
- **Quiet hours.** Default 21:00–09:00. Campaigns wait and continue afterwards.
- **Consent at send time.** Opt-outs, missing opt-in (when required), invalid numbers and the frequency cap are re-checked right before each message.
- **Self-pausing.** After 5 rejected sends in a row a campaign pauses with the reason shown. When OpenWA's pacing refuses a send (HTTP 429), the number backs off for the time OpenWA asks and nothing is marked failed.
- **No double sends.** A message is marked *sending* before the API call. After a crash, anything left mid-send is marked *unknown* and never retried.

Practical guidance:

- Use a dedicated number.
- Warm it up for a few days before bulk sending.
- Message people who opted in.
- For regulated or high-volume use, prefer Meta's official WhatsApp Cloud API.

## REST API

Every dashboard action is a JSON endpoint under `/api`. A business owner creates an API key under **Account & billing**; requests with `X-API-Key: <key>` act on that business only. Send it from a server, never from browser code.

```bash
# Add or update a lead (tags are created on the fly; consent is recorded with its source)
curl -X POST https://reach.example.com/api/contacts \
  -H "X-API-Key: $WA_REACH_API_KEY" -H "Content-Type: application/json" \
  -d '{"phone":"+919876543210","name":"Priya","tags":["website-lead"],"consent":"opted_in","consentSource":"website form"}'
```

Useful endpoints:

| Endpoint | Purpose |
| --- | --- |
| `GET /api/contacts?q=&tagId=&consent=&segmentId=` | Search contacts |
| `POST /api/contacts/bulk` | Bulk actions: tag, consent, delete, verify on WhatsApp |
| `POST /api/campaigns` then `POST /api/campaigns/:id/launch` | Create and send (or schedule) a campaign |
| `GET /api/campaigns/:id/report` | Campaign results |
| `GET /api/campaigns/:id/recipients.csv` | Per-recipient export |
| `POST /api/sequences/:id/enroll` | Start a drip sequence for contacts |
| `GET /api/inbox`, `POST /api/inbox/:contactId/send` | Read and reply to conversations |

## Screenshots

| Campaign report with A/B results | Shared inbox |
| --- | --- |
| ![Campaign report](docs/screenshots/campaign-report.png) | ![Inbox](docs/screenshots/inbox.png) |
| **Campaign editor with live preview** | **Auto-replies** |
| ![Campaign editor](docs/screenshots/campaign-editor.png) | ![Automations](docs/screenshots/automations.png) |

Dark mode follows the operating system:

![Dashboard, dark mode](docs/screenshots/dashboard-dark.png)

## Development

```bash
npm run dev        # API on :3000 with reload + Vite on :5173 (proxying /api)
npm test           # 67 unit + integration tests against an in-process fake OpenWA
npm run typecheck  # server, web, tests and scripts
npm run build      # dist/server + dist/web
```

The integration tests drive the real HTTP stack against `test/fake-openwa.ts`, which speaks OpenWA's HTTP contract: `X-API-Key` auth, session and webhook routes, error bodies, and 429 pacing refusals. They cover:

- CSV import, personalization and link tracking
- pacing and quiet hours
- the daily cap and the failure breaker
- crash recovery
- STOP and START handling
- reply and opt-out attribution
- auto-reply cooldowns
- drip timing
- webhook signature checks and deduplication
- auth and CSRF
- multi-business isolation, subscriptions (grace, expiry, suspension), payments and admin impersonation

```
server/
  services/     dispatcher (sending engine), campaigns, contacts, segments, sequences,
                auto-replies, inbound (webhooks), sessions (OpenWA numbers), analytics
  openwa/       typed OpenWA REST client
  lib/          phone normalization, templating, CSV, time zones, links, crypto
  db/           SQLite schema (node:sqlite, no native dependencies)
  platform/     businesses, logins, subscriptions and payments; one runtime per business
  routes/       REST API, admin panel and account endpoints
web/src/        React dashboard (Vite)
test/           vitest suites + fake OpenWA gateway
scripts/demo.ts demo mode
```

## License

WA Reach runs OpenWA as a separate service and contains none of its code. OpenWA is MIT-licensed.
`package.json` declares MIT for WA Reach; change it there if you prefer another license.
