# Vercel dashboard and VPS backend

Use a dedicated private checkout and fresh database for the first deployment. The commands below assume a Linux VPS, Docker Engine with Compose v2, Git, Node 24, and an existing HTTPS reverse proxy. Replace both example domains. The API, worker, and single scheduler share PostgreSQL with pgvector, Redis, and persistent workspaces. DNS for the API points to the VPS. The dashboard domain points to Vercel.

## Start the backend

From the repository root on the VPS, run these commands as the deployment user. The initializer creates a private .env and refuses to overwrite an existing file. Keep a separate encrypted backup of HQ_MASTER_KEY. For an existing installation, preserve its vault key and database password.

```sh
node scripts/init-production.mjs https://hq.example.com
sudo install -d -o 1000 -g 1000 -m 0750 var/workspaces
docker compose -f docker-compose.yml -f compose.vercel-vps.yml --profile app up -d --build postgres redis api worker scheduler
docker compose -f docker-compose.yml -f compose.vercel-vps.yml ps
curl -fsS http://127.0.0.1:4100/health
```

Wait for both database and Redis to report ok. The API applies migrations on startup. Keep a single scheduler. The workspace directory must be accessible to container UID 1000. A dedicated Compose project and unused host ports are required when another instance is running on the same server.

Add an HTTPS route in the existing reverse proxy for api.example.com pointing to 127.0.0.1:4100. For a host-installed Caddy instance the site block is below. A containerized proxy needs a private Docker network route to api:4000 instead. Preserve other sites on the VPS. Keep database and Redis ports private.

```caddyfile
api.example.com {
    reverse_proxy 127.0.0.1:4100
}
```

## Connect Vercel

Import the private repository as a new Next.js project. Select apps/web as Root Directory, enable workspace source outside the root, and use Node 24 with the pnpm version in the root package.json. Set production API_INTERNAL_URL to https://api.example.com before building. Leave database, CLI credentials and vault keys on the VPS. Attach hq.example.com and follow Vercel's DNS instructions. APP_ORIGIN on the backend must exactly match the HTTPS dashboard origin. Use a separate backend for previews that need authenticated access.

Visit /setup on the dashboard. Use your personal email, a new password, and the HQ_BOOTSTRAP_TOKEN generated in the VPS .env. The API serializes first registration. Subsequent registration is closed. Complete onboarding and select an execution provider.

## Enable and verify real execution

Use the provider UI to check availability. For subscription CLIs, authenticate as the worker's node user with the provider's supported login flow. Docker Compose preserves its home directory.

```sh
docker compose exec worker claude
docker compose exec worker codex login
```

Choose the provider you use. Configure an organization budget and paid fallback preference. Submit a small read-only mission, follow its approval policy, and check its execution log and final artifact. Verify cancellation on a second test mission. Connect the intended GitHub repository and Vercel project with scoped credentials. Check that refresh displays the real repository, commit and deployment history.

## Run offline Node QA

The QA host uses a Docker client on the VPS host, the local database, and the same var/workspaces directory as the API. Install the repository dependencies with the pinned pnpm version using pnpm install --frozen-lockfile. Refresh the product checkout and select a mission for that product. Cache a trusted, minimal Linux image with Node, Git, sh, cp and GNU timeout on the VPS. The test must run using files already in the snapshot or image. Use an image without application secrets. Set HQ_QA_IMAGE to its local name and HQ_QA_ENABLED=true in the VPS .env. Recreate the API with the same Compose options used above. Run pnpm qa:worker in the repository root on the host under a process supervisor. Give the QA supervisor Docker access; the API and AI worker containers do not need the Docker socket.

In the dashboard open the product mission, choose Artifacts, enter a relative test file and select the snapshot or a proposed patch. Queue test records the founder request. The host claims one run at a time and the mission displays its status and log. A failed run can be retried from the same form. The equivalent operator command is below.

```sh
HQ_QA_IMAGE=my-local-qa-image pnpm qa:mission ORGANIZATION_UUID MISSION_UUID test/example.test.mjs
```

To test a proposed change, append its diff artifact UUID after the test filename. QA applies that mission?s patch to a temporary copy of its recorded base commit. The report records both the commit and the patch digest.

Open the mission's Artifacts tab for the redacted output, commit, exit status and log. Test code runs in a temporary writable filesystem with a read-only source mount, resource limits, and loopback-only networking. Cancellation and the organization stop switch interrupt active runs. This command covers an operator-selected Node test file. Online dependency installation, automatic PR creation and releases require additional implementation.

## Before public traffic

Check HTTPS sign-in, secure cookies, realtime updates, provider health, queue processing and scheduled delivery on your deployed domains. Exercise a database restore with the matching vault key in a separate environment. Back up PostgreSQL, the vault key and worker credentials securely. Test infrastructure changes on staging before updating the live Start Now SaaS.
