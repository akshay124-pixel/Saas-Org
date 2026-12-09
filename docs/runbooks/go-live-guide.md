# Go-live guide (Hinglish) — Vercel dashboard + VPS backend

Setup ka structure:

```
Browser ──► hq.yourdomain.com (Vercel, Next.js dashboard)
                 │   /api/* requests ko rewrite karta hai
                 ▼
            api.yourdomain.com (VPS: Caddy/Nginx HTTPS)
                 ▼
            127.0.0.1:4100 → Docker: api, worker, scheduler, postgres, redis
```

Browser sirf Vercel wale domain se baat karta hai. Cookies first-party rehti hain. Database, Redis aur vault key sirf VPS par rehte hain.

Neeche `hq.yourdomain.com` aur `api.yourdomain.com` ki jagah apne real domains daalo.

---

## Step 0 — Code ko GitHub par daalo (local machine)

Repo mein abhi tak koi commit nahi hai. `.env` already `.gitignore` mein hai, toh commit nahi hogi.

```sh
git add .
git commit -m "Initial commit"
# GitHub par ek PRIVATE repo banao, phir:
git remote add origin git@github.com:<your-user>/<repo>.git
git push -u origin main
```

## Step 1 — DNS

Domain provider ke DNS panel mein:

| Record | Name | Value |
|---|---|---|
| A | `api` | VPS ka public IP |
| CNAME | `hq` | Vercel batayega (Step 4 mein), aam taur par `cname.vercel-dns.com` |

## Step 2 — VPS tayyar karo (Ubuntu 22.04/24.04)

Kam se kam 2 vCPU, 4 GB RAM aur 30 GB disk chahiye. Worker image badi hai, kyunki usme Claude Code aur Codex CLI install hote hain.

```sh
# Docker + Compose v2
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER && newgrp docker

# Node 24 (sirf init script ke liye)
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs git

# Firewall: sirf SSH + HTTP/HTTPS
sudo ufw allow OpenSSH && sudo ufw allow 80 && sudo ufw allow 443 && sudo ufw enable
```

> Postgres (5433), Redis (6380) aur API (4100) sirf `127.0.0.1` par bind hote hain. Inhe kabhi bhi firewall mein open mat karna.

## Step 3 — Backend start karo (VPS)

```sh
git clone git@github.com:<your-user>/<repo>.git hq && cd hq

# .env banata hai: random DB password, vault key, bootstrap token
node scripts/init-production.mjs https://hq.yourdomain.com

sudo install -d -o 1000 -g 1000 -m 0750 var/workspaces

docker compose -f docker-compose.yml -f compose.vercel-vps.yml --profile app \
  up -d --build postgres redis api worker scheduler

docker compose -f docker-compose.yml -f compose.vercel-vps.yml ps
curl -fsS http://127.0.0.1:4100/health
# Expected: {"status":"ok","checks":{"database":"ok","redis":"ok"}}
```

**ZAROORI:** `.env` ki ek copy kahin safe jagah rakho, jaise password manager. Usme `HQ_MASTER_KEY` hai. Yeh key gayi toh saved credentials hamesha ke liye recover nahi ho payenge.

```sh
grep HQ_BOOTSTRAP_TOKEN .env   # Step 5 mein lagega
```

Migrations API start hote hi apne aap chal jaati hain.

## Step 4 — HTTPS for the API (VPS, Caddy)

Caddy SSL certificate apne aap le leta hai, isliye yeh sabse aasaan option hai:

```sh
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy
```

`/etc/caddy/Caddyfile`:

```caddyfile
api.yourdomain.com {
    reverse_proxy 127.0.0.1:4100 {
        flush_interval -1
    }
}
```

`flush_interval -1` realtime (SSE) updates ke liye zaroori hai.

```sh
sudo systemctl reload caddy
curl -fsS https://api.yourdomain.com/health
```

## Step 5 — Dashboard on Vercel

1. Vercel → **Add New → Project** → apna GitHub repo import karo.
2. **Root Directory:** `apps/web`, aur "Include files outside the root directory" ko **ON** rakho.
3. Framework: **Next.js** (yeh auto-detect hona chahiye).
4. **Settings → General → Node.js Version:** `24.x`
5. **Environment Variables** (Production):
   - `API_INTERNAL_URL` = `https://api.yourdomain.com`
   - `ENABLE_EXPERIMENTAL_COREPACK` = `1` (isse Vercel repo mein pinned pnpm 12 use karta hai)
6. **Deploy** karo.
7. **Settings → Domains** → `hq.yourdomain.com` add karo, aur Vercel jo DNS record bataye wahi DNS mein daalo.

> `API_INTERNAL_URL` build ke time `next.config.ts` mein fix ho jaata hai. Isko baad mein badla toh **Redeploy** karna padega.
> Database, Redis, `HQ_MASTER_KEY` jaisi cheezein Vercel par **mat** daalna. Vercel ko sirf ek URL chahiye.

## Step 6 — Pehla login

1. `https://hq.yourdomain.com/setup` kholo.
2. Email, ek naya strong password aur `HQ_BOOTSTRAP_TOKEN` (Step 3 wala) daalo.
3. Onboarding complete karo. Pehle account ke baad registration apne aap band ho jaata hai.

## Step 7 — AI provider connect karo (VPS)

Subscription CLI use karne ke liye ek baar login karna hoga:

```sh
docker compose -f docker-compose.yml -f compose.vercel-vps.yml exec -it worker claude   # phir /login
docker compose -f docker-compose.yml -f compose.vercel-vps.yml exec -it worker codex login
```

Ya fir dashboard ke **Providers** page par API key daalo. Woh encrypted vault mein save hoti hai.

Phir ek chhota read-only mission chalao aur dekho ki log aur result aa rahe hain.

## Step 8 — Go-live checklist

- [ ] `https://hq.yourdomain.com` par login aur logout ho raha hai (cookie `Secure` hai)
- [ ] Mission banane par status live update hota hai (realtime)
- [ ] Providers page par provider healthy dikh raha hai
- [ ] `.env` aur `HQ_MASTER_KEY` ka backup VPS ke bahar hai
- [ ] Postgres ka daily backup set hai:
  ```sh
  # crontab -e
  0 3 * * * cd ~/hq && docker compose exec -T postgres pg_dump -U hq start_now_hq | gzip > ~/backups/hq-$(date +\%F).sql.gz
  ```
- [ ] Backup ko ek baar restore karke test kiya hai

## Update kaise karein

```sh
cd ~/hq && git pull
docker compose -f docker-compose.yml -f compose.vercel-vps.yml --profile app \
  up -d --build api worker scheduler
```

Vercel `main` branch par push hote hi dashboard ko apne aap redeploy kar deta hai.

## Common problems

| Problem | Wajah / Fix |
|---|---|
| Login par "Cross-origin request rejected" | VPS `.env` ka `APP_ORIGIN` exactly `https://hq.yourdomain.com` hona chahiye (end mein `/` nahi). Badalne ke baad `up -d api` chalao. |
| Dashboard par API errors / 404 | Vercel ka `API_INTERNAL_URL` galat hai, ya env set karne ke baad redeploy nahi kiya. |
| Vercel preview URL par login fail | Yeh expected hai. Origin check sirf production domain allow karta hai. |
| `/health` → `degraded` | `docker compose ... logs postgres redis api` |
| Realtime update nahi aa rahe | Caddy mein `flush_interval -1` hai ya nahi check karo. Browser khud reconnect karta hai. |
| Build ke beech Docker crash | Disk full hai: `df -h` aur `docker system prune` |
