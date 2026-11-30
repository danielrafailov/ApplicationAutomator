/**
 * Summarizes a candidate's public GitHub repositories so the AI can draw on real
 * projects when answering application questions ("Describe a project you're proud
 * of", "What AI tools have you used?"). Uses the public, unauthenticated GitHub API.
 */
import { log } from "../log";

const CACHE_MS = 6 * 60 * 60_000;
const cache = new Map<string, { at: number; summary: string | null }>();

type Repo = {
  name: string;
  description: string | null;
  language: string | null;
  topics?: string[];
  stargazers_count: number;
  fork: boolean;
  archived: boolean;
  pushed_at: string;
  html_url: string;
};

function usernameFrom(url: string): string | null {
  const m = url.trim().match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9-]{1,39})\/?$/i);
  return m?.[1] ?? null;
}

export async function githubSummary(githubUrl: string): Promise<string | null> {
  const user = usernameFrom(githubUrl);
  if (!user) return null;
  const hit = cache.get(user);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.summary;

  let summary: string | null = null;
  try {
    const res = await fetch(`https://api.github.com/users/${user}/repos?per_page=100&sort=pushed`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "AutoApply" },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) {
      const repos = ((await res.json()) as Repo[]).filter((r) => !r.fork && !r.archived).slice(0, 40);
      summary = repos.length
        ? repos
            .map((r) =>
              [
                `- ${r.name}`,
                r.language ? `[${r.language}]` : "",
                r.description ? `: ${r.description}` : "",
                r.topics?.length ? ` (topics: ${r.topics.join(", ")})` : "",
                r.stargazers_count ? ` ★${r.stargazers_count}` : "",
                ` (last updated ${r.pushed_at.slice(0, 10)})`,
              ].join(""),
            )
            .join("\n")
        : null;
    } else if (res.status !== 404) {
      log.warn(`github ${user}: HTTP ${res.status}`);
      return hit?.summary ?? null; // keep stale data on rate limits
    }
  } catch (err) {
    log.warn(`github ${user}: ${String(err)}`);
    return hit?.summary ?? null;
  }
  cache.set(user, { at: Date.now(), summary });
  return summary;
}
