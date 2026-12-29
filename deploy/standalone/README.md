# XFinance Standalone Deployment Guide

## Prerequisites
- Ubuntu 20.04+ server
- Docker and Docker Compose installed
- Domain name pointed to this server
- Cloudinary account (free at cloudinary.com)
- Resend account (free at resend.com)

## First Time Setup

**1. Login to GHCR** with the token provided by the XFinance team:
```bash
echo YOUR_TOKEN | docker login ghcr.io -u YOUR_USERNAME --password-stdin
```

**2. Copy and fill the env file:**
```bash
cp .env.example .env
nano .env   # fill every value, including STANDALONE_GROUP_NAME and STANDALONE_GROUP_EMAIL
```

**3. Start services:**
```bash
docker compose up -d
```
On first start the API applies the database migrations, loads the reference data
(permissions, administrator role, modules, account types) and creates your company
and its first administrator. Nothing else needs running. Watch it with
`docker compose logs -f api` - it prints the administrator login once:
```
Admin login: admin@yourdomain.com
Password:    <random, shown once - change it after logging in>
```
(Set `STANDALONE_ADMIN_PASSWORD` in `.env` beforehand if you would rather choose it.)

If a step fails, the container stops and restarts, and the log says why - the app
never starts on a half-migrated database.

**4. Set up Nginx and SSL** (see Nginx section below).

**5. Login** at your domain with the details from step 3.

---

## Nginx Configuration

```nginx
server {
    listen 80;
    server_name finance.clientdomain.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name finance.clientdomain.com;

    ssl_certificate     /etc/letsencrypt/live/finance.clientdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/finance.clientdomain.com/privkey.pem;

    # API proxy
    location /backend/ {
        rewrite ^/backend/(.*)$ /api/v1/$1 break;
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # WebSocket proxy
    location /cache/ {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # Frontend
    location / {
        proxy_pass http://localhost:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

**Install SSL with Certbot:**
```bash
sudo apt install certbot python3-certbot-nginx
sudo certbot --nginx -d finance.clientdomain.com
sudo systemctl reload nginx
```

---

## How To Update

When the XFinance team releases an update:
```bash
docker compose pull
docker compose up -d
```
Migrations run automatically when the container starts (a no-op when there is
nothing new), so this is the whole update.

Some releases also need a one-off backfill so existing data picks up new
defaults. Each is idempotent (safe to re-run) and new entities get these
automatically. Run them after the update, in this order - the release notes say
which ones a release needs:
```bash
# Payroll payable accounts, then link statutory deductions to them
docker compose exec api npm run backfill:payroll-accounts
docker compose exec api npm run backfill:statutory-deductions
# Default fixed-asset categories (skips entities that already have any)
docker compose exec api npm run backfill:asset-categories
# Fixed-asset accounts: adds the Office Equipment & Computers account and links
# each default category to its asset account (needed to post assets to the ledger)
docker compose exec api npm run backfill:asset-accounts
```

---

## Automatic backups and updates

The compose file includes a `backup` service: a compressed database dump every night at
02:30 (server clock, UTC) into `./backups`, keeping `BACKUP_KEEP_DAYS` days (default 14).
Updates (Watchtower) are applied at 03:30, i.e. always right after a fresh backup.
**Copy `./backups` off the server** (another machine or a storage bucket) - a backup on
the same disk does not survive losing the server. To approve updates yourself instead of
automatically, remove the `watchtower` service and run `docker compose pull && docker compose up -d`
when you are ready.

To see what a server is running (useful when asking for support):
```bash
curl -s http://localhost:3000/api/v1/version    # {"build":"<commit>","migration":"<latest>","mode":"standalone"}
```

## Manual Backup

```bash
docker compose exec -T postgres pg_dump \
  -U postgres xfinance > backup_$(date +%Y%m%d).sql
```

## Restore From Backup

```bash
docker compose exec -T postgres psql \
  -U postgres xfinance < backup_file.sql
```

---

## Support

Contact the XFinance team for support.
Include your domain and a description of the issue.
