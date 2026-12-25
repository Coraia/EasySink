# EasySink Public-Domain Direct Source & Community Rating Relay (Phase 2)

A lightweight, compliant `easysink-source-v1` service that accelerates public-domain EPUB downloads (Standard Ebooks, CCEL, Project Gutenberg) with local edge caching and aggregates anonymous 1–5★ community quality ratings.

## Endpoints

- `GET /manifest.json` — EasySink Source Manifest v1 (paste into EasySink「书源插件中心」to install)
- `GET /v1/health` — liveness & catalog counts
- `GET /v1/search?q=...&limit=12` — aggregated search with `rating` & `rating_count`
- `GET /v1/download/{source_id}/{edition_key}` — allowlisted, cached EPUB stream with `Content-Length`
- `POST /v1/rate` — anonymous per-client 1–5★ rating upsert

## Run Locally

```bash
PYTHONPATH=src:. .venv/bin/uvicorn services.public_source_relay.app:app --host 0.0.0.0 --port 8787
```

## Deploy with Docker (VPS / Fly.io / Railway / Cloud Run)

```bash
docker build -f services/public_source_relay/Dockerfile -t easysink-public-relay .
docker run -d -p 8787:8787 -v easysink_relay_data:/data \
  -e EASYSINK_RELAY_PUBLIC_URL=https://books.example.com \
  easysink-public-relay
```
