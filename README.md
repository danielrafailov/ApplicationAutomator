# AutoApply

An AI job-application assistant. Users create an account, fill in their profile and job preferences, and AutoApply:

1. **Discovers** new postings on the job boards of companies the user follows (Greenhouse, Lever, Ashby public APIs)
2. **Pre-filters** them with the user's explicit rules (titles, excluded words, location, remote). This step is free and deterministic.
3. **Scores** the survivors with Claude against the user's resume, profile and priorities
4. **Applies**: once the user approves (or automatically, if they chose that), a headless browser fills out the application form using only facts from the profile, uploads the resume, writes a cover letter if asked, and submits. In dry-run mode it stops before submitting.
5. **Tracks** everything on a dashboard with a sortable table, the exact answers submitted, screenshots and CSV export.

## Architecture

```
apps/web        Next.js 16 dashboard: auth, Profile / Job Preferences / Automation / Applications tabs, driver.js tour
apps/worker     Node process: pg-boss queues, cron, ATS discovery, Claude scoring, Playwright form filler
packages/db     Drizzle schema + zod settings schemas + ATS fetchers (shared by web and worker)
Postgres        app data AND the job queue (pg-boss); no Redis needed
```

Queues: `discover-all` (cron every 15 min, finds users whose search interval is due) → `discover-user` → `score` (one per new posting) → `apply`.

Application lifecycle (`applications.status`):
`new → skipped | pending_review → approved → applying → applied | dry_run | needs_attention | failed`, plus `dismissed`.

### Making things configurable

All user settings are JSON columns validated by zod schemas in `packages/db/src/types.ts`. To add a setting:
1. Add it to the schema **with a default** (old rows then pick up the default automatically via `readProfile`/`readPreferences`/`readAutomation`).
2. Add an input for it in the matching form component under `apps/web/src/components/`.
3. Use it in the worker.

No database migration is needed for new settings.

## Running locally

Requirements: Node 22+, pnpm, Docker.

```bash
pnpm install
cp .env.example .env              # defaults to LLM_PROVIDER=claude-code (see below)
pnpm db:up                        # Postgres in Docker on port 5433
pnpm db:push                      # create tables
pnpm --filter @autoapply/worker exec playwright install chromium
pnpm dev                          # web on http://localhost:3000 + worker
```

Then sign up, fill in your profile, add target companies on **Job Preferences** (paste a careers URL such as `https://boards.greenhouse.io/stripe`), and press **Search now** on the **Automation** tab.

### AI provider: your Claude plan or an API key

`LLM_PROVIDER` in `.env` picks where the AI calls go:

- **`claude-code`** (default, for personal use): runs prompts through the Claude Code CLI installed on this machine (`claude -p`), using the account it's logged in with, e.g. your Claude Pro plan. No API key is needed. Requirements: Claude Code is installed, and you've run `claude` once and signed in. The worker must run on that same machine. Calls count against your plan's usage limits, so keep "New postings the AI scores per search" (Automation tab) modest. Not for hosting AutoApply for other people.
- **`api`**: uses `ANTHROPIC_API_KEY` with the Anthropic SDK. Adds prompt caching and server-side refusal fallback. Required when you deploy to a server or open the service to other users.

Switching is just changing the variable and restarting the worker.

### Submitting applications

Two settings work together:

- **`SUBMIT_APPLICATIONS`** in `.env` is the server's master switch. While `false`, nothing is ever sent to an employer: applications stop at **Ready to submit**. Restart `pnpm dev` after changing it.
- **Automation → When a good match is found** (per user):
  - **Ask me first:** approving a match fills the form and stops at **Ready to submit**, with a screenshot and every answer listed. **Submit application** replays exactly those reviewed answers, with no new AI call. If the employer changed the form in the meantime, nothing is submitted and the application goes to Needs attention.
  - **Apply automatically:** matches at or above the minimum score go into a ranked **queue**. When a search's scoring finishes, and every 15 minutes, the dispatcher gives today's free slots ("Max applications per day", counted from local midnight) to the **highest scores first**. Every automatic attempt counts, whatever its outcome. Leftovers compete with future matches and expire after 7 days. Approving a queued match by hand skips the queue.

**Captchas.** AutoApply never tries to solve or bypass captchas. When a site shows one, the application goes to **Needs a quick captcha** (and macOS shows a notification). **Finish in browser** opens a tab in the AutoApply browser window on the worker's machine with the form filled from the reviewed answers and submit already clicked. You solve the captcha, and AutoApply detects the confirmation page and marks it Applied.

**Open prefilled form.** Any application AutoApply can fill (Greenhouse/Lever/Ashby) can be opened as a tab in the visible **AutoApply browser window** on the worker's machine (one shared window with its own persistent profile at `~/.autoapply/browser-profile`) with everything filled in: the reviewed answers if there are any, otherwise a fresh fill (one AI call). Fields still needing the user are outlined in yellow. If the user submits, the confirmation is detected and the application is marked Applied. If they close the window, their edits are saved to the application, and it moves to Ready to submit if nothing required is missing.

**Workday (phase 1).** With a Workday login saved under Profile → Job site accounts (password AES-256-GCM encrypted with `AUTOAPPLY_SECRET_KEY` from `.env`), "Open prefilled form (Workday)" opens the posting in the AutoApply browser window. It clicks Apply → Apply Manually, creates the company's Workday account (or signs in if AutoApply has used that site before, or if Workday says the account exists), fills the first application page from the profile without AI, and hands the tab to the user. It stops and hands over on captchas, email verification, rejected passwords or unfamiliar pages. Workday's hidden "beecatcher" honeypot field is never touched. Code: `apps/worker/src/workday.ts`.

**Apply from a link (Workday).** On the Applications tab, paste any Workday posting URL (`…myworkdayjobs.com/…/job/…` or `…myworkdaysite.com/recruiting/…/job/…`; `/apply` links work too) and press **Autofill application**. AutoApply adds it as an "Apply yourself" application (source: "link you pasted") and runs the same Workday flow as above. Title, company and description come from Workday's public job JSON when the tenant allows it, otherwise from the URL, and the real ones are read from the posting page when the browser opens it. Code: `addJobFromLink` in `apps/web/src/app/actions/applications.ts`, `fetchWorkdayPosting` in `packages/db/src/ats.ts`.

**Fewer AI calls.** Standard fields (name, email, phone, links, location, current company/title, EEO) are filled straight from the profile, and questions matching a saved answer reuse it (`apps/worker/src/prefill.ts`). Only the rest go to the AI, and if nothing is left, no AI call is made.

Debug the form filler against any URL (always dry-run):

```bash
HEADLESS=false pnpm --filter @autoapply/worker apply-once you@example.com "https://jobs.lever.co/<company>/<id>/apply"
```

### Environment variables

| Var | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | – | Postgres connection string |
| `LLM_PROVIDER` | `api` (`.env.example` sets `claude-code`) | `claude-code` = local Claude Code login, `api` = API key |
| `ANTHROPIC_API_KEY` | – | Claude API key (only for `LLM_PROVIDER=api`) |
| `CLAUDE_CODE_CONCURRENCY` | `2` | Max simultaneous `claude` processes in claude-code mode |
| `SUBMIT_APPLICATIONS` | `false` | Actually submit applications |
| `HEADLESS` | `true` | Show the browser while filling forms |
| `CLAUDE_SCORING_MODEL` | `claude-opus-5-5` | Model for job scoring. `claude-sonnet-5-5` / `claude-haiku-5-5` are much cheaper at scale |
| `CLAUDE_FORM_MODEL` | `claude-opus-5-5` | Model for filling forms |
| `COMMUNITY_FEED_URL` | SimplifyJobs Summer 2027 list | Community internship list used for discovery |
| `COMMUNITY_MAX_AGE_DAYS` | `120` | Ignore community listings older than this |
| `APPLY_CONCURRENCY` | `1` | Parallel browser sessions |

Model variables accept full model IDs or Claude Code aliases (`opus`, `sonnet`, `haiku`). In API mode, Claude calls use structured outputs (zod schemas), prompt caching of the candidate profile across a user's scoring calls, and server-side refusal fallback (`fallbacks: "default"`).

## Where jobs come from

Each search combines:
1. **The user's own target companies** (Job Preferences tab).
2. **The board directory** (`board_directory` table, ~400 Greenhouse/Lever/Ashby boards). It's rebuilt daily from the curated preset (`packages/db/src/presets.ts`) plus every board referenced in the community internship list ([SimplifyJobs/Summer2027-Internships](https://github.com/SimplifyJobs/Summer2027-Internships)). Postings are read from each company's official job-board API and can be auto-applied to. Boards that return "not found" 3 times in a row are skipped.
3. **External listings** from the community list on systems AutoApply can't fill (Workday, iCIMS, Oracle…). They are scored and, when they match, land in **Apply yourself** with a direct link.

Then: free pre-filter (titles, seniority detected from the title, excludes, location) → de-dupe per company+title → round-robin across companies → AI scores up to "postings per search" (Automation tab).

**Licensing note:** the community list repo has no open-source license. Using it for your own job search is fine; get Simplify's permission before building a public product on it (switch both toggles off, or remove `sources/community.ts`).

## Deploying

- **Web:** Vercel, Railway, Render, Fly. Set `DATABASE_URL`, `SUBMIT_APPLICATIONS`.
- **Worker:** must be a long-running process with Chromium. Use Railway, Fly.io, Render background worker or a small VM, not serverless. The `mcr.microsoft.com/playwright` Docker image has the browser dependencies.
- **Postgres:** Neon, Supabase, RDS, Railway. Switch from `db:push` to generated migrations (`pnpm db:generate` + `pnpm db:migrate`) before launch.

## Known limitations / roadmap

- **Supported:** Greenhouse, Lever and Ashby (no login needed). Workday, iCIMS, LinkedIn and Indeed need logins and are not supported yet. The "Job board accounts" card on the Profile tab is a placeholder. If you add it, encrypt credentials (AES-256-GCM with a KMS-held key) and review each site's terms of service first: LinkedIn and Indeed prohibit automation.
- **Discovery** only covers companies the user lists. A next step is a shared company directory so users can browse and pick, or aggregator APIs (Adzuna, etc.).
- **Form filling** handles standard inputs, selects, radios, checkboxes, file uploads and React-select dropdowns. Unusual widgets, location autocompletes and captchas end up in **Needs attention** with an explanation and a screenshot.
- **Resumes** are stored in Postgres (`bytea`). Move them to S3/R2 before you have many users.
- **Before opening to the public:** email verification, password reset, rate limiting on login/signup, account deletion and data export (GDPR/CCPA), terms of service and a privacy policy, per-user billing or usage limits on Claude spend, and error monitoring (Sentry).
