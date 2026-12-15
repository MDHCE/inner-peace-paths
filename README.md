# Zuglói Pszichológiai Központ & Gellérthegyi Rendelő

One React/Vite app serving two clinic sites from a shared Express API:

| Site | Path | API prefix |
|------|------|------------|
| Zuglói Pszichológiai Központ | `/` | `/api` |
| Gellérthegyi Rendelő | `/gellert/` | `/api/gellert` |

Colleagues live in a single `data/therapists.json`; the `sites` array on each
entry (`"zuglo"`, `"gellert"`) decides which site shows them.

## Admin

The content editor is at `/admin` (Zugló) and `/gellert/admin` (Gellérthegyi).
Both are password-protected, as is every `/api/admin/*` endpoint.

### Setting the password

```bash
node scripts/hash-admin-password.mjs 'a-long-password-you-choose'
```

Put the printed `ADMIN_PASSWORD_HASH=...` line into `.env` locally, and into the
environment variables of the production host. Set `ADMIN_USER` too if you want
something other than `admin`. The plain password is never stored — only the
scrypt hash, so the `.env` file leaking does not hand over the password.

The hash is `scrypt:<salt>:<key>` — colon-separated on purpose, so it passes
through docker-compose variable interpolation and shell quoting unchanged.

Visiting the admin then produces the browser's own username/password dialog.
Signing in sets a 12-hour session cookie; `/admin/logout` ends it.

**Without `ADMIN_PASSWORD_HASH` set, the admin is locked in production** (it
fails closed rather than open). The public site keeps serving normally. Locally
— `npm run server` without `NODE_ENV=production` — the admin stays open for
convenience.

A reverse proxy that injects `x-forwarded-user` (Cloudflare Access, Pomerium)
also counts as signed in, so adding one later needs no code change.

## Content persistence

Admin edits are written to JSON files in `DATA_DIR`. **That directory must be a
mounted volume in production**, or every redeploy silently reverts the site to
whatever is committed in git.

The Docker image sets this up:

- `DATA_DIR=/app/data` — mount the volume here
- `SEED_DIR=/app/data-seed` — the committed defaults baked into the image

On boot, any file missing from `DATA_DIR` is copied from `SEED_DIR`, so a brand
new empty volume comes up with the current content rather than an empty site.
Existing files are never overwritten, so your edits survive redeploys.

```bash
docker run -v rendelo-data:/app/data --env-file .env -p 3001:3001 <image>
```

Writes go through a temp file and an atomic rename, so an interrupted write
cannot leave an unparseable JSON file behind.

To pull production content back into git: copy the files out of the volume into
`data/` and commit.

## Search engines and AI assistants

The sites are React apps, so on their own every URL would return the same
empty `<div id="root"></div>` — which is all that AI crawlers (GPTBot,
ClaudeBot, PerplexityBot) see, since they don't run JavaScript. `seo.js` fixes
this on the server: for every page it writes the page's own title,
description, canonical, Open Graph tags, schema.org structured data and a plain
HTML version of its content into the HTML. React replaces that HTML on load,
so visitors see the normal app.

Content is read from the live data on every request, so an admin edit is
visible to crawlers immediately. The server also generates, from the same data:

| URL | |
|-----|-|
| `/robots.txt` | allows all crawlers, blocks the admin, lists both sitemaps |
| `/sitemap.xml`, `/gellert/sitemap.xml` | every service and colleague page |
| `/llms.txt`, `/gellert/llms.txt` | Markdown summary for language models ([llmstxt.org](https://llmstxt.org)) |

Unknown URLs, colleagues and services return a real `404` with `noindex`.

**Domains.** Canonical URLs and structured data use these origins:

| Variable | Default | |
|----------|---------|-|
| `ZUGLO_ORIGIN` | `https://zugloirendelo.hu` | the Zugló site's public address |
| `GELLERT_ORIGIN` | same as `ZUGLO_ORIGIN` | the Gellérthegyi site's public address |

The Gellérthegyi pages are served at `/gellert/` on this host, so by default
they canonicalise there. Only set `GELLERT_ORIGIN` to
`https://www.gellerthegyirendelo.hu` once that domain actually serves this app —
pointing canonicals at a site that serves different pages tells search engines
these pages are duplicates of those.

**Shared facts.** Default contact details, footer links and service tiles live
in `src/content/site-defaults.json`, read by both the React components and the
server, so the page and its structured data cannot drift apart. Admin-edited
content overrides them in both places.

**Checking.** `bash scripts/aeo-check.sh https://zugloirendelo.hu` fetches
every sitemap URL as GPTBot does and checks each has its own title, a
self-referencing canonical, structured data and readable text, plus the 404s
and the known data errors. Run it against the live site after a deploy.

## Development

```bash
npm install
npm run dev          # Zugló site (Vite dev server)
npm run dev:gellert  # Gellérthegyi site
npm run server       # Express API + built SPA on :3001
npm run build
npm test
npm run lint
```

Copy `.env.example` to `.env` first. `.env` is gitignored and must stay that way.
