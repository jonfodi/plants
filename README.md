# Planting back office

Clients, their Google Drive folders and documents, and a connector so Claude can create and edit those documents for you. Runs as one Cloudflare Worker on the free plan.

**To set it up, follow [SETUP.md](SETUP.md).**

## What works now (Phases 1–2 core)

- **Claude connector (MCP)** at `/mcp`, protected by OAuth. Only your Gmail can complete sign-in.
- **Tools:** `search_clients`, `get_client`, `create_client`, `update_client`, `add_property`, `list_documents`, `create_document`, `read_document`, `edit_document` (append, insert after a heading, find and replace, rewrite), `link_document`, `unlink_document`, `connection_status`.
- **Drive:** `create_client` makes `Clients/<Last, First> - <street>` in your Drive. `create_document` writes a Google Doc there from Markdown, with headings, lists, bold, links and tables.
- **Admin screen** at `/admin`: dashboard with Google status and the connector URL, client list and search, add client, client page with documents, properties and details.

Coming next: picking existing Drive files, uploads from your phone, then intake, booking and calendar (Phase 3).

## How it fits together

```
src/
  index.ts              routes
  oauth/server.ts       OAuth 2.1 server for the connector (discovery, client registration, PKCE, rotating refresh tokens)
  auth/google-signin.ts Google sign-in, owner-only, shared by the connector and the admin screen
  auth/session.ts       admin session cookie
  mcp/server.ts         MCP over Streamable HTTP (stateless JSON-RPC)
  mcp/tools.ts          tool definitions -> core functions
  core/                 clients and documents (shared by admin and Claude)
  google/               Drive and Docs API calls, token storage and refresh
  admin/                admin pages
migrations/             database schema (Cloudflare D1)
test/                   end-to-end tests with local stand-ins for Cloudflare and Google
```

- **Data:** everything lives in one D1 database: clients, properties, appointments, document links, OAuth records (codes and tokens stored only as SHA-256 hashes) and the encrypted Google refresh token.
- **Google access:** the `drive.file` scope only, so the app sees files it created and nothing else in your Drive.
- **No runtime dependencies** besides `marked` (Markdown to HTML).

## Commands

| Command | Does |
| --- | --- |
| `npm run setup` | One-time Cloudflare setup and first deploy |
| `npm run deploy` | Deploy changes |
| `npm run migrate` | Apply new database migrations |
| `npm run logs` | Stream live logs from the Worker |
| `npm run typecheck` | Type-check |
| `npm test` | End-to-end tests (needs [Bun](https://bun.sh)) |

## Configuration

`wrangler.jsonc` vars: `OWNER_EMAIL`, `BUSINESS_NAME`, `GOOGLE_CLIENT_ID`, `ALLOWED_REDIRECT_HOSTS` (OAuth redirect hosts allowed for connector clients; default `claude.ai,claude.com`, plus localhost).
Secrets (`wrangler secret put`): `GOOGLE_CLIENT_SECRET`, `APP_SECRET` (random, 32+ characters; changing it signs you out and requires reconnecting Google).
