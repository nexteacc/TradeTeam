# TradeTeam

English | [中文](README.zh.md) · [Architecture Plan (ZH)](docs/plans/2026-12-25-trade-team-workspace.md) · [Docs](docs/README.md) · [Contributing](CONTRIBUTING.md)

![Base](https://img.shields.io/badge/DS_Bot-v0.4.15-blue) ![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-4D6BFE) ![License](https://img.shields.io/badge/license-Apache_2.0-green)

**TradeTeam** is a self-hosted, multi-human + multi-Agent collaboration workspace for foreign-trade teams, built on [DS Bot](https://github.com/Fei-Craft/DS-Bot) and [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH).

It brings human colleagues, shared company Agents (such as **Chief** and **Sourcing**), personal Agents, and a server-side 3-tier workspace into one web-first app—so communication, supplier materials, and formal deliverables live in the same permissioned workspace.

> **Upstream mode preserved**: TradeTeam defaults to the team edition (`ds-bot/src/shared/edition.js`). Set `TRADETEAM_EDITION=0` or `config.edition = 'ds-bot'` to switch back to upstream DS Bot mode.

![TradeTeam 3-section sidebar and 1-step business project creation with human teammates and Agents](docs/images/tradeteam-sidebar-create.png)

## What's built right now

### 1. Multi-human accounts, roles & invite onboarding
- **One-instance team access**: First-run Admin setup, one-time invite links, HttpOnly session cookies, and a member directory under **Settings → Team → Members**.
- **3 human role presets**: **Admin**, **Lead**, and **Member**.
- **Message attribution & RBAC**: Messages record the real human sender in SQLite (`message_senders`). API endpoints and Main Agent tools enforce RBAC, group whitelists, and personal Agent isolation.
- **Role-scoped project details**: Members see project essentials (human members, Agent members with Coordinator tag, shared to-dos); Leads manage teammates/Agents/reply mode; destructive operations (deleting projects, server folders, permissions, stopping room work, clearing to-dos) are restricted to **Admin** on both backend and UI.

![Multi-human project group showing Admin, Lead, and Member alongside Chief and Sourcing](docs/images/tradeteam-group-roles.png)

### 2. 3-tier server workspace & soft-delete protection
- **Isolated workspace root**: `/workspace/{company,projects,users}` with server-side path guards in `ds-bot/src/host/workspace-guard.js`.
  - **Company (`company/`)**: Admin-managed shared assets, read-only to regular members and Agents by default.
  - **Project (`projects/<id>/`)**: Auto-initialized with 4 stage folders when a business project is created: `01-原始资料` (raw materials), `02-在制初稿` (drafts), `03-待审核` (pending review), and `04-正式成果` (final deliverables).
  - **Personal (`users/<id>/`)**: Private to each human colleague and their personal Agents.
- **3 anti-deletion rules**: Hard root lock, personal Agent boundary ≤ owner's permissions, and a 30-day soft trash bin (`.trash/`) with restore support.
- **Right-panel file browser**: Segmented **Project / Company / Personal** switcher with upload, new folder, soft-delete, and restore actions.

![Right-panel 3-tier workspace showing 4-stage project folders and soft-trash context menu](docs/images/tradeteam-workspace-panel.png)

### 3. Focused TradeTeam UI & navigation
- **3-section sidebar**: Wide sidebar groups conversations into **Business projects**, **Company Agents** (admin), and **Personal Agents**.
- **1-step project creation**: Pick human teammates and participating Agents together when creating a new business project.
- **Trimmed 5-group Settings**: Focused on **Overview**, **Team** (Agents / Projects / Members / Scheduled tasks), **Plugins**, **Models**, and **Appearance**, plus **About**.
- **Unified `Agent` terminology**: User-facing `Bot → Agent` copy in TradeTeam mode across all 6 locales (`zh`, `ja`, `ko`, `es`, `fr`, `de`), keeping upstream DS Bot copy untouched.
- **Desktop/personal surface trimmed**: Local coding CLIs, computer use, phone relay, cloud auth, telemetry, personal ChatGPT/xAI plan logins, terminal, and git changes tabs are disabled (returning HTTP `403` on backend). Bot Browser defaults to off while web search stays available.

![Trimmed TradeTeam Settings dialog showing Team, Plugins, Models, and Appearance](docs/images/tradeteam-settings-team.png)

## Roadmap (next)

Planned in [`docs/plans/2026-12-25-trade-team-workspace.md`](docs/plans/2026-12-25-trade-team-workspace.md), not yet implemented:
- Role templates, preset project teams, and workflow templates
- Deterministic cost/quotation tooling and `artifacts.json` version index (`03-待审核 → 04-正式成果` atomic approval flow)
- First-class `waiting` external-reply task status with Chief timeout patrol
- Optional Feishu / WeCom SSO and external notifications

## Development & checks

Requires Node.js `22.19+` and pnpm. Follow [`AGENTS.md`](AGENTS.md) and [`CONTRIBUTING.md`](CONTRIBUTING.md) before modifying code.

```sh
# Install & prepare harness
cd ds-bot && npm ci && npm ci --prefix ../link && npm run harness

# Build generated bundles (client.js, office.js, etc.)
npm run build

# Run unit tests & lint
npm test
npm run lint

# Desktop UI package checks
cd ../app && ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci && npm run build && npm test && node ../scripts/check-desktop-selectors.mjs
```

Key TradeTeam source files:
- Edition boundary: [`ds-bot/src/shared/edition.js`](ds-bot/src/shared/edition.js)
- Multi-human auth & RBAC: [`ds-bot/src/host/team-auth.js`](ds-bot/src/host/team-auth.js)
- 3-tier workspace guard: [`ds-bot/src/host/workspace-guard.js`](ds-bot/src/host/workspace-guard.js)
- Member management UI: [`ds-bot/src/client/team-members-page.js`](ds-bot/src/client/team-members-page.js)
- Right-panel workspace UI: [`app/ui/src/right-panel.js`](app/ui/src/right-panel.js)
- TradeTeam tests: `ds-bot/test/trade-team-edition.test.js`, `ds-bot/test/team-auth.test.js`, `ds-bot/test/workspace-guard.test.js`, `app/test/trade-team-ui.test.mjs`

## Repository map

| Path | Description |
|---|---|
| `ds-bot/` | Core DSH plugin (TradeTeam edition logic, host modules, React client UI, tests) |
| `app/` | Desktop shell & right-panel UI (`app/ui/src/right-panel.js`) |
| `docs/` | Architecture plan (`docs/plans/2026-12-25-trade-team-workspace.md`), UI standard, screenshots |
| `taste/` | TradeTeam visual direction canvas (`taste/trade-desk/`) |
| `link/`, `mobile/`, `cloud-auth/`, `telemetry/` | Upstream DS Bot packages retained from baseline (disabled in TradeTeam mode) |

## Acknowledgments & license

TradeTeam is built on top of [DS Bot](https://github.com/Fei-Craft/DS-Bot) (`v0.4.15`) and [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`0.2.2-rc.5`).

Licensed under the [Apache License 2.0](LICENSE). Third-party notices are listed in [NOTICE](NOTICE). This is an independent project and is not an official DeepSeek product.
