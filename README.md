
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/badge/Missive-Communication_Intelligence_Layer-6366f1?style=for-the-badge&logo=data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iNDgiIGhlaWdodD0iNDgiIHZpZXdCb3g9IjAgMCA0OCA0OCIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48cmVjdCB3aWR0aD0iNDgiIGhlaWdodD0iNDgiIHJ4PSIxMiIgZmlsbD0iIzYzNjZmMSIvPjxwYXRoIGQ9Ik0xNCAxOEwyNCAyNkwzNCAxOE0xNCAzMEwyNCAyMkwzNCAzMCIgc3Ryb2tlPSJ3aGl0ZSIgc3Ryb2tlLXdpZHRoPSIzIiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiLz48L3N2Zz4="/>
  <img src="https://img.shields.io/badge/Missive-Communication_Intelligence_Layer-6366f1?style=for-the-badge&logo=data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iNDgiIGhlaWdodD0iNDgiIHZpZXdCb3g9IjAgMCA0OCA0OCIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48cmVjdCB3aWR0aD0iNDgiIGhlaWdodD0iNDgiIHJ4PSIxMiIgZmlsbD0iIzYzNjZmMSIvPjxwYXRoIGQ9Ik0xNCAxOEwyNCAyNkwzNCAxOE0xNCAzMEwyNCAyMkwzNCAzMCIgc3Ryb2tlPSJ3aGl0ZSIgc3Ryb2tlLXdpZHRoPSIzIiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiLz48L3N2Zz4=" alt="Missive"/>
</picture>

<h1 align="center">Missive</h1>
<p align="center">
  <strong>Communication Intelligence Layer</strong><br>
  Unify, search, and reason over all your communications — from any channel, with AI.
</p>

<p align="center">
  <a href="#features">Features</a> •
  <a href="#architecture">Architecture</a> •
  <a href="#quick-start">Quick Start</a> •
  <a href="#configuration">Configuration</a> •
  <a href="#roadmap">Roadmap</a> •
  <a href="#contributing">Contributing</a>
</p>

<br>

<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white"/>
  <img src="https://img.shields.io/badge/NestJS-E0234E?style=flat-square&logo=nestjs&logoColor=white"/>
  <img src="https://img.shields.io/badge/React-20232A?style=flat-square&logo=react&logoColor=61DAFB"/>
  <img src="https://img.shields.io/badge/PostgreSQL-316192?style=flat-square&logo=postgresql&logoColor=white"/>
  <img src="https://img.shields.io/badge/IMAP-FF6B35?style=flat-square&logo=maildotru&logoColor=white"/>
  <img src="https://img.shields.io/badge/LM_Studio-FF6F00?style=flat-square&logo=llama&logoColor=white"/>
  <img src="https://img.shields.io/badge/shadcn/ui-000000?style=flat-square&logo=shadcnui&logoColor=white"/>
  <img src="https://img.shields.io/badge/TanStack_Query-FF4154?style=flat-square&logo=reactquery&logoColor=white"/>
</p>

---

## Overview

Missive is an open-source **Communication Intelligence Layer** that treats communication as knowledge rather than messages. It ingests emails and messages from multiple providers, normalizes them into a unified data model, and applies AI to classify, summarize, and surface what matters.

Instead of jumping between Gmail, Outlook, Slack, and your CRM, Missive gives you a single pane of glass — with an AI layer that learns how you work.

## Features

### Universal Inbox
| Provider | Method | Status |
|----------|--------|--------|
| **Gmail** | OAuth 2.0 (read, send, modify) | ✅ |
| **Outlook / Microsoft 365** | OAuth 2.0 (read, send, IMAP access) | ✅ |
| **Any IMAP/POP3 server** | Direct IMAP + XOAUTH2 | ✅ |

### AI Intelligence
- **Auto-classification** — Batch AI classification of incoming messages (invoice, support, newsletter, notification, meeting, personal, spam, other) with heuristic fallbacks
- **Smart Digest** — AI-generated executive summaries highlighting what needs attention, with importance scoring
- **Semantic Search** — Ask natural-language questions about your communications via LM Studio
- **Folder Organization** — AI suggests and moves emails to appropriate folders
- **Rule Engine** — Custom evaluation rules for auto-handling messages

### Modern UI
- **Inbox with infinite scroll** — Folder-based views with pagination
- **Thread view** — Full conversation timeline with HTML email rendering
- **Search** — Combined keyword + AI semantic search with smart debouncing
  - Operators, as in Gmail: `from:`, `to:`, `subject:`, `body:` (or `desc:`), `has:attachment`, `filename:`, `category:`, `is:unread`, `after:`/`before:` (YYYY-MM-DD), `in:<folder>`. A value with spaces goes in quotes: `subject:"weekly report"`.
  - Suggestions as you type: the people, subjects, attachment names and categories your mail has for the letters typed (the few most relevant, from `GET /api/v1/search/suggest?q=`), plain words read as operators ("invoices from dana with attachments" → `category:invoice from:dana has:attachment`), and recent searches (kept in the browser).
- **Notification panel** — Real-time bell icon with unread count, toasts, and browser notifications
- **Dark mode** — System-aware theme with manual toggle
- **Connection status** — Sync timestamps and account management in Settings

### Technical
- **Monorepo** — `pnpm` workspaces, shared TypeScript configs
- **Type-driven** — Zod schemas, shared `@theaiinc/missive-core` types
- **Robust error handling** — Global JSON exception filter, graceful AI fallbacks
- **No vendor lock-in** — LM Studio for local AI inference (OpenAI-compatible API)

## Architecture

```
missive/
├── packages/
│   ├── core/           # Shared types, Zod schemas, API contracts
│   ├── backend/        # NestJS REST API server
│   │   ├── src/
│   │   │   ├── connector.controller.ts   # OAuth + IMAP connection endpoints
│   │   │   ├── connector.store.ts         # Credential & token management
│   │   │   ├── imap-sync.service.ts       # IMAP/POP3 sync engine
│   │   │   ├── sync.service.ts            # Gmail + Outlook sync
│   │   │   ├── sync-scheduler.ts          # Periodic auto-sync (5min)
│   │   │   ├── organizer.service.ts       # AI classification + digest
│   │   │   ├── search.service.ts          # Full-text search
│   │   │   ├── chat.service.ts            # AI chat + rule proposals
│   │   │   ├── missive.controller.ts      # Message CRUD
│   │   │   ├── digest.controller.ts       # Digest endpoints
│   │   │   ├── folder.controller.ts       # Folder management
│   │   │   ├── rule.controller.ts         # Rule engine
│   │   │   ├── json-exception.filter.ts   # Global error handler
│   │   │   └── storage/                   # PostgreSQL + migrations
│   │   └── .env.example
│   ├── connectors/      # Provider connector interfaces
│   ├── ai/              # AI service abstractions
│   └── web/             # React + Vite frontend
│       └── src/
│           ├── components/
│           │   ├── Layout.tsx             # App shell, sidebar, nav
│           │   ├── NotificationPanel.tsx  # Bell icon + digest + toasts
│           │   ├── ChatWidget.tsx          # Floating AI assistant
│           │   └── ui/                    # shadcn/ui components
│           ├── hooks/
│           │   ├── useNotifications.ts    # Polling, digest, toast mgmt
│           │   └── useTheme.tsx           # Dark mode persistence
│           └── pages/
│               ├── Inbox.tsx              # Infinite-scroll inbox with search
│               ├── ThreadView.tsx         # Email thread reader
│               ├── Search.tsx             # Dedicated search page
│               └── Settings.tsx           # Account connections, presets
├── docker-compose.yml   # PostgreSQL + pg_trgm
├── tsconfig.base.json   # Shared TS configuration
└── package.json         # Workspace root
```

### Data Flow

```
Email Providers (Gmail, Outlook, IMAP)
        │
        ▼
  Sync Services ───► PostgreSQL
        │                │
        ▼                ▼
  Organizer Service ──► Classifications & Digests
  (AI via LM Studio)     │
                         ▼
              API ───► React Frontend
```

## Quick Start

### Prerequisites

- **Node.js** >= 20
- **pnpm** >= 9
- **Docker** (for PostgreSQL)
- **LM Studio** (for AI features) — [Download](https://lmstudio.ai/)

### 1. Start PostgreSQL

```bash
docker compose up -d
```

### 2. Start LM Studio

```bash
# Open LM Studio, load a model (e.g., google/gemma-4-26b-a4b-qat),
# and start the local inference server on port 1234
```

### 3. Configure environment

```bash
cp .env.example .env
# Edit .env with your OAuth credentials (Gmail, Outlook) if desired
# The defaults work for IMAP-only usage
```

### 4. Install & run

```bash
pnpm install
pnpm dev
```

- **Frontend:** http://localhost:5173
- **Backend:** http://localhost:4000
- **AI Server:** http://127.0.0.1:1234 (LM Studio)

## Configuration

### Environment Variables (`.env`)

| Variable | Default | Description |
|----------|---------|-------------|
| `DATABASE_URL` | `postgresql://postgres:postgres@localhost:5432/missive` | PostgreSQL connection string |
| `CORS_ORIGIN` | `http://localhost:5173` | Allowed CORS origin |
| `PORT` | `4000` | Backend API port |
| `AUTO_SYNC_INTERVAL_MS` | `300000` | Auto-sync interval (ms) |
| `LM_STUDIO_BASE_URL` | `http://127.0.0.1:1234/v1` | LM Studio API endpoint |
| `LM_STUDIO_MODEL` | `google/gemma-4-26b-a4b-qat` | Model name for AI operations |
| `LM_STUDIO_TIMEOUT_MS` | `120000` | AI request timeout (ms) |
| `GMAIL_CLIENT_ID` | — | Google OAuth client ID |
| `GMAIL_CLIENT_SECRET` | — | Google OAuth client secret |
| `OUTLOOK_CLIENT_ID` | — | Microsoft OAuth client ID |
| `OUTLOOK_CLIENT_SECRET` | — | Microsoft OAuth client secret |
| `OUTLOOK_TENANT` | `common` | Microsoft OAuth tenant |

### Connecting Email Accounts

**Gmail/Outlook (OAuth):** Click "Add account" in Settings → authorize via OAuth.

**IMAP/POP3:** Use the IMAP form in Settings with:
- **Presets:** One-click fill for Gmail, Outlook.com, Yahoo, iCloud
- **Test Connection:** Validate credentials before saving
- **XOAUTH2:** Quick-connect using an already-authorized OAuth account

### Calling the API from another app (personal API tokens)

Another app can call the Missive API server-to-server as you with a personal API token.

1. Sign in, open **Settings → API tokens**, enter a name (e.g. `Simasis`) and click **Create**.
2. Copy the token (`msv_…`). It is shown once; only its SHA-256 hash is stored.
3. Send it as a bearer token:

```bash
curl -H "Authorization: Bearer msv_..." "https://missive.theaiinc.com/api/v1/search?query=invoice&limit=20"
```

A token acts as you on the API, e.g. `GET /api/v1/me`, `/search`, `/thread/:id`, `/thread/:id/missives`,
`/missive/:id`, `/recent-missives`, `/digest`, `/organizations`, `/projects`. Unknown or revoked tokens get
`401 {"error":"Sign in required"}`. A token can't manage tokens (`/api/v1/api-tokens`) or use the admin
console API (`/api/v1/admin/*`): those return 403 and need the signed-in session. The one exception is an
admin token from `missive-admin login` (below), which reaches only the hosted-domain and group routes.

Token endpoints (session cookie only): `GET /api/v1/api-tokens` lists your live tokens (name, prefix, created,
last used), `POST /api/v1/api-tokens` with `{"name": "..."}` creates one and returns the token once, and
`DELETE /api/v1/api-tokens/:id` revokes one.

#### Straight into Arcana (no copying)

`arcana secret import-missive-token` stores a token in Arcana without it passing through a clipboard. It opens

```
https://missive.theaiinc.com/api/v1/api-tokens/grant?callback=http://127.0.0.1:51824/callback&state=<random>&app=Arcana&name=Arcana
```

Signed out, Missive sends you through the normal sign-in and back. The page asks "Allow Arcana to use your
Missive account?", naming the token and your account; **Allow** creates the token (a same-origin POST to the same
path, carrying a signed 10-minute grant bound to you, the callback, the state and the name) and sends the browser
to `http://127.0.0.1:51824/callback?state=…#token=msv_…&state=…`; **Deny** sends `#error=access_denied&state=…`.
The token is only ever in the URL fragment, which browsers don't send to a server. Only Arcana's loopback
callback (`http://127.0.0.1:51824/callback`, exactly) is accepted, and only a signed-in session can grant: an API
token or an Aegis token can't (`src/auth/api-token-grant.ts`). The token shows up in **Settings → API tokens** like
any other and is revoked there.

### Connecting through Aegis (no token to paste)

An app on Aegis (Simasis) can instead connect Missive with OAuth: it sends you to Aegis with
`resource=https://missive.theaiinc.com/api` and the scope `missive:read`, and calls the API with the access
token Aegis returns (a JWT, `Authorization: Bearer eyJ…`).

- Missive checks the token's signature against Aegis's `/jwks`, then the issuer, the audience (the resource
  above, or `MISSIVE_API_RESOURCE`), the expiry and the `missive:read` scope.
- It runs as the Missive account your Aegis subject signs in to. It never creates one: you need to have
  signed in to Missive once.
- It is read-only: `GET` on `/api/v1/me`, `/search`, `/missive/:id`, `/thread/:id`, `/thread/:id/missives`,
  `/recent-missives` and `/digest`. Everything else gets 403.

Aegis needs the resource in its `OIDC_RESOURCE_SERVERS`:
`{"resource":"https://missive.theaiinc.com/api","scope":"missive:read","name":"Missive"}`. The connecting
app's Aegis client must be in Missive's tenant, so your Aegis account there is the one that signs in.

### Managing hosted mail from a terminal or an agent (`missive-admin`)

`packages/admin-cli` is a command line and an MCP server for the hosted-mail part of the admin console:
hosted domains, and email groups (shared inboxes such as `hey@loftcheck.com`) and their members. It does what
the console does, with the same limits: you only see and change the organizations you administer in Aegis.

```bash
pnpm install && pnpm --filter @theaiinc/missive-admin build
alias missive-admin="node $PWD/packages/admin-cli/dist/cli.js"

missive-admin login                                   # browser: Aegis sign-in, then Allow
missive-admin domains                                 # list hosted domains
missive-admin domains add loftcheck.com               # host a domain (platform admins)
missive-admin groups                                  # groups and their members
missive-admin groups create hey@loftcheck.com --name "Loftcheck support"
missive-admin members add hey@loftcheck.com ann@theaiinc.com --role owner
missive-admin members role hey@loftcheck.com ann@theaiinc.com moderator
missive-admin members remove hey@loftcheck.com ann@theaiinc.com
missive-admin groups rename hey@loftcheck.com --name "Support"
missive-admin groups delete hey@loftcheck.com --yes
missive-admin logout                                  # revoke the token and forget it
```

A group is named by its address or its id. A person is named by their sign-in email, one of their mailbox
addresses, or their id; they need to have signed in to Missive once. Roles: `owner` and `moderator` may send
as the group, `member` only receives its mail. Add `--json` to any command for the API's JSON, and `--url` (or
`MISSIVE_URL`) for another deployment, such as staging.

**Signing in.** There is no password. `missive-admin login` opens
`/api/v1/api-tokens/grant?callback=http://127.0.0.1:51825/callback&state=…&scope=admin&name=Missive%20admin%20CLI`.
You sign in with Aegis as usual; the page is only offered to an admin and asks to allow an **admin token**.
Allow hands the token to the command line's loopback listener in the URL fragment, the same way as Arcana's flow
above (only that exact callback is accepted for an admin token). It is saved in
`~/.config/missive/admin.json` (mode 0600), or set `MISSIVE_ADMIN_TOKEN` instead, for example from Arcana. It
appears in **Settings → API tokens** and is revoked there or with `missive-admin logout`.

An admin token (scope `admin`, migration `045_api_token_admin_scope.sql`) can only call:

| Route | What it does |
| --- | --- |
| `GET /api/v1/admin/domains` | hosted domains in your organizations |
| `POST /api/v1/admin/domains` `{"name"}` | host a domain; platform admins only |
| `GET /api/v1/admin/groups` | groups in your organizations, with members |
| `POST /api/v1/admin/groups` `{"address","name"?}` | create a group |
| `PATCH /api/v1/admin/groups/:group` `{"name"}` | rename a group |
| `DELETE /api/v1/admin/groups/:group` | delete a group |
| `PUT /api/v1/admin/groups/:group/members/:person` `{"role"}` | add a member or change their role |
| `DELETE /api/v1/admin/groups/:group/members/:person` | remove a member |
| `DELETE /api/v1/token` | revoke itself |

Everything else, reading mail included, gets 403. Every call checks again that the token's owner is still an
admin, and of the domain's organization (`AdminAccess.coversDomain`, as the console does). The console uses
the same routes with its session. Hosting a domain only adds it to Missive. Mail reaches it once Cloudflare
Email Routing sends the domain's addresses to the `missive` Worker and Email Sending is on for it.

**As MCP tools.** `missive-admin mcp` serves the same operations over stdio: `list_domains`, `add_domain`,
`list_groups`, `create_group`, `set_group_member`, `remove_group_member` and `delete_group`. Log in first, then:

```bash
claude mcp add missive-admin -- node /path/to/missive/packages/admin-cli/dist/cli.js mcp
```

## Architecture Philosophy

Missive is designed as a **read-heavy, event-emitting layer** within a larger AI platform:

| Capability | Owned By |
|-----------|----------|
| Raw comms ingest, normalize, serve | **Missive** |
| Full-text search | **Missive** |
| AI classification & summarization | **Missive** |
| Entity extraction (→ events) | **Missive** |
| Graph relationships, entity store | **Pathway** |
| Memory (thread, decisions, org) | **Pathway** |
| Agent reasoning & action | **Cognition** |

Missive **emits events** → Pathway **ingests, relates, stores** → Cognition **reasons and acts**.

## Roadmap

See [ROADMAP.md](./ROADMAP.md) for the full plan.

### Phase 1 — Foundation (Current)
- [x] Monorepo & TypeScript setup
- [x] Gmail + Outlook + IMAP sync
- [x] PostgreSQL storage with migrations
- [x] Unified inbox with infinite scroll
- [x] AI classification, folder organization, digest
- [x] Dark mode, notifications, search
- [ ] Additional connectors (Messenger, Slack, Discord)
- [ ] Entity extraction → Pathway event pipeline

### Phase 2 — Intelligence
- [ ] Deep Pathway integration (bidirectional)
- [ ] Webhook support
- [ ] Auto-classification rules engine
- [ ] Smart notifications
- [ ] Cross-entity graph queries

### Phase 3 — Autonomous
- [ ] Autonomous communication agents
- [ ] Team knowledge network
- [ ] Proactive insights
- [ ] Cross-platform conversation continuity

## Contributing

Please read [CONTRIBUTION_GUIDELINES.md](./CONTRIBUTION_GUIDELINES.md) for conventions on:

- Project structure & naming
- API design patterns
- Database migrations
- Connector development

### Quick Tips

```bash
# Build all packages
pnpm build

# Test all packages
pnpm test

# Format code
pnpm format
```

## Tech Stack

| Layer | Technology |
|-------|-----------|
| **Runtime** | Node.js 20+, TypeScript 5.7+ |
| **Backend** | NestJS (express platform) |
| **Frontend** | React 19, Vite 6, TanStack Query |
| **UI** | shadcn/ui, Tailwind CSS 4, Lucide icons |
| **Database** | PostgreSQL 16 (docker), custom migration system |
| **AI** | LM Studio (local, OpenAI-compatible API) |
| **Email (Gmail)** | `googleapis`, OAuth 2.0 |
| **Email (Outlook)** | Microsoft Graph API, OAuth 2.0 |
| **Email (IMAP)** | `imapflow`, `mailparser`, XOAUTH2 |
| **Auth** | OAuth 2.0 (Google, Microsoft), IMAP App Passwords |

## License

MIT — see [LICENSE](./LICENSE) for details.

---

<p align="center">
  <sub>Built with ❤️ by <a href="https://theaiinc.com">The AI Inc</a></sub>
</p>
