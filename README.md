# Orbit — Cloud-Native X (Twitter) Growth & Organic Promotion Platform

A cloud-native, multi-account X (Twitter) operations platform running on **Cloudflare Workers + D1**, **Buffer API**, and a **two-stage Gemini AI editorial pipeline** (Writer -> Independent Chief Editor) via Antigravity CLI (`agy`).

## Architecture

- **Control Plane (`platform/`)**: Cloudflare Worker + D1 SQLite database + minimalist web dashboard (`platform/public/`).
  - Multi-account publisher management (Buffer GraphQL API, encrypted per-account links, staggered peak-hour scheduling).
  - Outlier-driven organic promotion engine (`platform/promo-engine.js`) with Multi-Armed Bandit pattern weighting, 21-day evergreen recycling, anti-copy-paste guards, and daily X Article promotion.
  - High-traffic social growth workflows (`platform/posting-sources.js`, `platform/social-stock.js`) with launch-boost support.
- **Two-Stage Cloud AI Runner (`platform/scripts/cloud_agent.py`)**:
  - **Stage 1 (Writer)**: Powered by Antigravity CLI (`agy --model gemini-4-neon-medium`), with universal rule-free `SKIP` authority.
  - **Stage 2 (Independent Chief Editor)**: Separate adversarial review pass checking plagiarism/duplicate risk, account ground-truth consistency, standalone readability, and anti-ad tone.
- **Isolated Low-Speed Scrapers (`platform/scripts/collect_social_inventory.py`)**:
  - Strictly isolated read-only OS users, 90–150s randomized per-request spacing, daily query caps, and automatic per-reader halt on rate limits.

## Quick Start

1. Configure `platform/wrangler.jsonc` with your Cloudflare D1 database ID and deploy:
   ```bash
   cd platform
   npx wrangler d1 execute x-operations-private --remote --file=schema.sql
   npx wrangler deploy
   ```
2. Set Worker secrets (`OWNER_PASSWORD`, `SESSION_SECRET`, `AI_SEAL`, `RUNNER_TOKEN`, `BUFFER_API_KEY`).
3. Run tests locally:
   ```bash
   cd platform
   node --test *.test.mjs
   python3 -m unittest discover -s scripts -p "test_*.py"
   ```
