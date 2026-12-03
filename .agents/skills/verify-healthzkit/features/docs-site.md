# Documentation site

Mintlify site in `apps/docs`: MDX pages with YAML frontmatter, navigation and branding in `docs.json`. Read `apps/docs/AGENTS.md` for terminology and content rules before judging wording changes.

Source: `apps/docs/docs.json` (navigation groups), `apps/docs/index.mdx`, `apps/docs/guide/*.mdx`, `apps/docs/adapter/*.mdx`, `apps/docs/style.css`, `apps/docs/logo/**`. Recipe check: `tools/check-docs.mjs` (`vp run -r build && vp run test:docs`).

## Sub-features

- **DOC-1** Page renders with its title and body (no MDX error overlay).
- **DOC-2** Navigation: Guide links and collapsible Adapter groups (`Queues`, `Databases`, `Storage`, `Search`, `Runtime`, `Platforms`, `HTTP`) reach every page in `docs.json`.
- **DOC-3** Code blocks and tabs (`tablist "Code examples"` with `tab "pnpm"` / `tab "npm"`).
- **DOC-4** Canonical integration recipe stays valid (`vp run test:docs`).

## How to get to it (user POV)

- `http://127.0.0.1:3333/` → sidebar → page; or a direct route such as `/guide/getting-started`, `/guide/responses-and-http`, `/adapter/postgres`. Routes are the MDX paths without the extension.

## Driving it with control-healthzkit

Preconditions: `$H prepare docs` (first run downloads Mintlify; then ~7 s). `browser_navigate` to `http://127.0.0.1:3333/guide/getting-started` and confirm `navigation "Pages"` and `heading "Getting started"`.

Navigate via the sidebar (proven):

```js
const nav = page.getByRole("navigation", { name: "Pages" });
await nav.getByRole("button", { name: "Databases" }).click();
await nav.getByRole("link", { name: "Postgres" }).click();
await expect(page).toHaveURL("/adapter/postgres");
await expect(page.getByRole("heading", { name: "Postgres adapter", exact: true })).toBeVisible();
```

Then `$H capture doc-postgres` (title `Postgres adapter - Healthzkit` in the `.aria.txt`). For a changed page, navigate straight to its route and assert its frontmatter `title` as the heading. HTTP-only check: `$H api GET /guide/getting-started --target docs` (200; page HTML).

DOC-4: `vp run -r build && vp run test:docs` (no server needed).

## Gotchas

- MDX edits hot-reload; after editing `docs.json` reload the page.
- Pages contain many headings; always pass `exact: true` with the title.
- Mintlify adds an `alert` live region with the page title on client-side navigation; it is not an error.
- Mintlify generates `llms.txt`; do not expect or add custom overrides (repository rule).
