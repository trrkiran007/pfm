# PropSquare

Multi-tenant property and facility management SaaS. Requirements: [docs/brd](docs/brd/).
Engineering rules: [CLAUDE.md](CLAUDE.md). Decisions: [docs/adr](docs/adr/README.md).
Open items: [docs/OPEN_QUESTIONS.md](docs/OPEN_QUESTIONS.md). Iteration plans: [docs/iterations](docs/iterations/).

## Local development

Requires Node 24, pnpm 11 and Docker.

```bash
cp env.example .env        # development-only values
pnpm install
docker compose up -d --wait
pnpm db:migrate
pnpm build
pnpm dev                   # api :3000, web :3001, worker
```

Checks: `pnpm lint`, `pnpm typecheck`, `pnpm arch:check`, `pnpm test`, `pnpm test:int` (Testcontainers),
`pnpm openapi:generate`.
