# Aaroh — End-to-End Containerization, AWS EC2 Deployment & CI/CD Documentation

This document details the architecture, approach, Docker concepts, AWS EC2 deployment steps, GitHub Actions CI/CD automation, and end-to-end verification for the **Aaroh Court Judgment Intelligence Platform**.

---

## 1. Architecture & Approach Overview

Aaroh is containerized as a **3-tier application stack** orchestrated by **Docker Compose** over an isolated bridge network (`aaroh-net`):

1. **Web / Reverse-Proxy Tier (`frontend`)** — Multi-stage build compiling the React 19 + Vite 8 Single-Page Application (SPA) with `node:22-alpine` and serving static assets + reverse-proxying `/api/*` via `nginx:1.27-alpine` on port `80`.
2. **Application Tier (`backend`)** — Node.js 22 + Express 5 REST API running as an unprivileged `node` user (`:3000`), processing court judgment PDFs via Google Gemini AI (`gemini-2.5-flash` / `gemini-1.5-flash`) and persisting verified cases to PostgreSQL.
3. **Database Tier (`db`)** — `postgres:16-alpine` storing `approved_cases` (with edit audit trails and Action Center checklists) and `extraction_logs`, backed by a persistent named Docker volume (`pgdata`) and initialized via `db/init.sql`.

```
Browser (:80) ──► [ frontend: Nginx ] ──(/api/*)──► [ backend: Express :3000 ] ──► [ db: PostgreSQL :5432 ]
                         │                                      │                           │
                  Static React SPA                       Google Gemini API          Named Volume (pgdata)
```

### Key Design Decisions
- **Single Public Entrypoint (Zero CORS / Zero Hardcoded IPs):** Only `frontend` publishes port `80` to the EC2 host. `backend` (`3000`) and `db` (`5432`) stay private inside `aaroh-net`. Because Nginx forwards `/api/*` to `http://backend:3000/api/`, the browser uses same-origin `/api/...` URLs that work on any EC2 public IP or domain without rebuilding the frontend image.
- **Multi-Stage Frontend Image:** Node.js, Vite, and `node_modules` (~500 MB) exist only in Stage 1 (`builder`). Stage 2 copies only `/app/dist` into `nginx:1.27-alpine`, producing a ~45 MB production image with a minimal attack surface.
- **Deterministic Startup Ordering:** `db` runs `pg_isready` healthchecks; `backend` waits for `db` (`condition: service_healthy`) and exposes `GET /api/health` (which runs `SELECT 1` on PostgreSQL); `frontend` waits until `backend` is healthy.
- **CI/CD Off-Host Builds:** GitHub Actions builds and pushes immutable SHA-tagged images to **GitHub Container Registry (`ghcr.io`)**, then SSHes into EC2 to pull prebuilt images and run `docker compose up -d` — avoiding out-of-memory crashes on small EC2 instances (`t2.micro` / `t3.micro`).

---

## 2. Project Containerization Files

| File | Purpose |
|---|---|
| `db/init.sql` | Initializes `approved_cases` and `extraction_logs` tables on first PostgreSQL boot |
| `backend/Dockerfile` | Builds the Node 22 Alpine Express API image, configures non-root `node` user & healthcheck |
| `backend/.dockerignore` | Excludes host `node_modules`, `.env`, and temp `uploads/` from Docker build context |
| `frontend/Dockerfile` | Multi-stage `node:22-alpine` build → `nginx:1.27-alpine` static server |
| `frontend/nginx.conf` | Configures SPA fallback (`try_files`), `50M` PDF upload limit, `180s` AI timeout, and `/api/` proxy |
| `frontend/.dockerignore` | Excludes `node_modules`, `dist`, and `.env` from frontend build context |
| `docker-compose.yml` | Orchestrates `db`, `backend`, `frontend`, `pgdata` volume, `aaroh-net` network, and healthchecks |
| `.env.example` | Template for environment variables (`POSTGRES_*`, `GEMINI_API_KEY`, `APP_PORT`) |
| `.github/workflows/deploy.yml` | Automated CI/CD pipeline building images to `ghcr.io` and deploying to EC2 on push to `main` |

---

## 3. Running Locally with Docker Compose

```bash
# 1. Copy environment template and add your GEMINI_API_KEY
cp .env.example .env

# 2. Build and start all 3 containers in detached mode
docker compose up -d --build

# 3. Check container health status
docker compose ps

# 4. Verify backend + PostgreSQL connectivity
curl http://localhost/api/health
```

Open `http://localhost` (or `http://localhost:<APP_PORT>`) and sign in with demo credentials (`vaanya.agarwal` / `12345`).

---

## 4. Deploying on AWS EC2

### Step 1: Launch EC2 Instance
- **AMI:** Ubuntu Server 24.04 LTS (64-bit x86)
- **Instance Type:** `t3.small` (recommended) or `t2.micro`
- **Security Group Inbound Rules:**
  - `SSH` (TCP `22`) — Your IP / GitHub Actions
  - `HTTP` (TCP `80`) — `0.0.0.0/0`

### Step 2: Install Docker Engine & Compose Plugin on EC2
```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker $USER
newgrp docker
```

### Step 3: Clone Repo & Configure `.env` on EC2
```bash
mkdir -p ~/aaroh && cd ~/aaroh
git clone https://github.com/varunrajeshcs25-2819/aaroh.git .
cp .env.example .env
nano .env   # Set strong POSTGRES_PASSWORD and your GEMINI_API_KEY

docker compose up -d --build
```

---

## 5. GitHub Actions CI/CD Setup

The workflow in `.github/workflows/deploy.yml` runs automatically on every push to `main`:
1. **Build & Push Job:** Uses Docker Buildx with GitHub Actions layer caching (`type=gha`) to build `aaroh-backend` and `aaroh-frontend` and push both `:latest` and `:<git-sha>` tags to `ghcr.io` using the built-in `GITHUB_TOKEN`.
2. **Deploy Job:** Connects to EC2 over SSH (`appleboy/ssh-action`), syncs `docker-compose.yml`, pulls the newly built images from `ghcr.io`, restarts updated services via `docker compose up -d --remove-orphans`, prunes dangling images, and polls `http://localhost/api/health` to verify a healthy rollout.

### Required GitHub Repository Secrets (`Settings → Secrets and variables → Actions`)
| Secret | Description |
|---|---|
| `EC2_HOST` | Public IPv4 address or public DNS of your EC2 server |
| `EC2_USER` | SSH username (e.g., `ubuntu`) |
| `EC2_SSH_KEY` | Full contents of your EC2 `.pem` private key |

---

## 6. End-to-End Verification Checklist

1. **Container & Health Status:**
   ```bash
   docker compose ps
   ```
   Confirm `aaroh-db`, `aaroh-backend`, and `aaroh-frontend` all show `Up ... (healthy)`.

2. **API + Database Healthcheck via Nginx Proxy:**
   ```bash
   curl -i http://<EC2_PUBLIC_IP>/api/health
   # Expected: {"ok":true,"service":"aaroh-backend","database":"connected",...}
   ```

3. **Application Workflow Test:**
   - Open `http://<EC2_PUBLIC_IP>` in a browser.
   - Sign in as `vaanya.agarwal` / `12345`.
   - Upload a judgment from `samples/test1.pdf`, review extracted directions, edit a field with a reason, and click **Verify & Approve**.
   - Confirm the approved case appears on the **Dashboard** and its status/checklist updates persist on page reload.

4. **Volume Persistence Verification:**
   ```bash
   docker compose down
   docker compose up -d
   docker compose exec db psql -U aaroh -d aaroh_db -c "SELECT id, status, verified_by FROM approved_cases;"
   ```
   Confirm all cases remain intact after destroying and recreating containers.
