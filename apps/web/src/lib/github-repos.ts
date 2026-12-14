import 'server-only';

import { createPrivateKey, createSign } from 'node:crypto';
import { detectFrameworks } from './frameworks';
// Reads repositories from GitHub for the import flow. With the read-only
// GitHub App (GITHUB_READ_APP_ID and GITHUB_READ_APP_PRIVATE_KEY, Contents and
// Metadata read, installed on the organisation) private repositories are listed
// and read too; that key can read code and nothing else, which is why the web
// container may hold it (the app that writes secrets and statuses stays on the
// worker). Without it only public repositories work: without a token GitHub
// allows 60 requests an hour, so answers are cached and revalidated with ETags
// (a 304 does not count) and public files come from raw.githubusercontent.com.
import { allowedOwners, hasPullRequestTrigger, ownerAllowed, readDockerfile, usesGustAction } from './github-repo-logic';

const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com';

export class GithubError extends Error {
  constructor(
    message: string,
    readonly status = 502,
  ) {
    super(message);
  }
}

type Cached = { at: number; etag: string | null; body: unknown };
const g = globalThis as unknown as { gustGithubCache?: Map<string, Cached> };
if (!g.gustGithubCache) g.gustGithubCache = new Map();
const cache = g.gustGithubCache;

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

function readAppConfigured() {
  return Boolean(process.env.GITHUB_READ_APP_ID && process.env.GITHUB_READ_APP_PRIVATE_KEY);
}

function appJwt(): string {
  const pem = (process.env.GITHUB_READ_APP_PRIVATE_KEY ?? '').replace(/\\n/g, '\n');
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iss: String(process.env.GITHUB_READ_APP_ID), iat: now - 60, exp: now + 9 * 60 }));
  const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(createPrivateKey(pem));
  return `${head}.${body}.${b64url(sig)}`;
}

const tokens = new Map<string, { token: string; expires: number }>();

/** An installation token of the read-only app for one organisation (Contents and Metadata read), cached until shortly before it expires. Null without the app. */
async function appToken(owner: string): Promise<string | null> {
  if (!readAppConfigured()) return null;
  const hit = tokens.get(owner);
  if (hit && hit.expires > Date.now() + 60_000) return hit.token;
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'gust' };
  try {
    const jwt = `Bearer ${appJwt()}`;
    const inst = await fetch(`${API}/orgs/${encodeURIComponent(owner)}/installation`, {
      headers: { ...headers, authorization: jwt },
      signal: AbortSignal.timeout(10_000),
      cache: 'no-store',
    });
    if (!inst.ok) return null;
    const { id } = (await inst.json()) as { id: number };
    const created = await fetch(`${API}/app/installations/${id}/access_tokens`, {
      method: 'POST',
      headers: { ...headers, authorization: jwt, 'content-type': 'application/json' },
      body: JSON.stringify({ permissions: { contents: 'read', metadata: 'read' } }),
      signal: AbortSignal.timeout(10_000),
      cache: 'no-store',
    });
    if (!created.ok) return null;
    const body = (await created.json()) as { token: string; expires_at: string };
    tokens.set(owner, { token: body.token, expires: Date.parse(body.expires_at) });
    return body.token;
  } catch {
    return null;
  }
}

const ownerOf = (path: string) => /^\/(?:orgs|repos)\/([^/]+)/.exec(path)?.[1] ?? null;

async function api<T>(path: string, maxAgeMs: number, fresh = false, owner: string | null = ownerOf(path)): Promise<T> {
  const key = `${owner ?? ''}${path}`;
  const hit = cache.get(key);
  if (hit && !fresh && Date.now() - hit.at < maxAgeMs) return hit.body as T;
  const token = (owner && (await appToken(owner))) || process.env.GITHUB_TOKEN?.trim();
  const res = await fetch(`${API}${path}`, {
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'gust',
      ...(hit?.etag && { 'if-none-match': hit.etag }),
      ...(token && { authorization: `Bearer ${token}` }),
    },
    signal: AbortSignal.timeout(10_000),
    cache: 'no-store',
  }).catch(() => null);
  if (!res) throw new GithubError('GitHub did not answer. Try again in a moment.');
  if (res.status === 304 && hit) {
    cache.set(key, { ...hit, at: Date.now() });
    return hit.body as T;
  }
  if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
    const mins = reset ? Math.max(1, Math.ceil((reset - Date.now()) / 60_000)) : 60;
    throw new GithubError(`GitHub's hourly limit for Gust is used up. It resets in about ${mins} min.`, 503);
  }
  if (res.status === 404)
    throw new GithubError('Not found on GitHub, or the repository is private and the read-only GitHub App cannot see it.', 404);
  if (!res.ok) throw new GithubError(`GitHub answered ${res.status}.`);
  const body = (await res.json()) as T;
  cache.set(key, { at: Date.now(), etag: res.headers.get('etag'), body });
  return body;
}

async function raw(repo: string, ref: string, path: string): Promise<string | null> {
  const token = await appToken(repo.split('/')[0] as string);
  if (token) {
    // Private repositories have no raw.githubusercontent.com address without a token; the contents API serves the file for both kinds.
    const res = await fetch(`${API}/repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`, {
      headers: {
        accept: 'application/vnd.github.raw+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'gust',
        authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(10_000),
      cache: 'no-store',
    }).catch(() => null);
    return res?.ok ? res.text() : null;
  }
  const res = await fetch(`${RAW}/${repo}/${encodeURIComponent(ref)}/${path}`, {
    signal: AbortSignal.timeout(10_000),
    cache: 'no-store',
  }).catch(() => null);
  return res?.ok ? res.text() : null;
}

type GhRepo = {
  full_name: string;
  name: string;
  description: string | null;
  default_branch: string;
  pushed_at: string | null;
  language: string | null;
  archived: boolean;
  private: boolean;
  html_url: string;
};

export type RepoSummary = {
  fullName: string;
  name: string;
  description: string | null;
  defaultBranch: string;
  pushedAt: string | null;
  language: string | null;
  url: string;
  /** Frameworks named in the default branch's package.json. Empty when there is none or it cannot be read. */
  frameworks: string[];
};

const summary = (r: GhRepo): RepoSummary => ({
  fullName: r.full_name,
  name: r.name,
  description: r.description,
  defaultBranch: r.default_branch,
  pushedAt: r.pushed_at,
  language: r.language,
  url: r.html_url,
  frameworks: [],
});

// package.json comes from raw.githubusercontent.com, so it costs no API quota; cached so a list view does not refetch it.
const FRAMEWORK_TTL_MS = 60 * 60_000;
const frameworkCache = new Map<string, { at: number; value: string[] }>();

async function frameworksOf(fullName: string, ref: string, fresh: boolean): Promise<string[]> {
  const key = `${fullName}@${ref}`;
  const hit = frameworkCache.get(key);
  if (hit && !fresh && Date.now() - hit.at < FRAMEWORK_TTL_MS) return hit.value;
  const text = await raw(fullName, ref, 'package.json');
  const value = text ? detectFrameworks(text) : [];
  frameworkCache.set(key, { at: Date.now(), value });
  return value;
}

/** Not archived repositories of the allowed owners, most recently pushed first: those the read-only app is installed on (private ones too), else the public ones. */
export async function listRepos(fresh = false): Promise<RepoSummary[]> {
  const lists = await Promise.all(
    allowedOwners().map(async (owner) => {
      if (await appToken(owner)) {
        const pages: GhRepo[] = [];
        for (let page = 1; page <= 5; page++) {
          const body = await api<{ repositories: GhRepo[] }>(
            `/installation/repositories?per_page=100&page=${page}`,
            5 * 60_000,
            fresh,
            owner,
          );
          pages.push(...body.repositories.filter((r) => r.full_name.split('/')[0]?.toLowerCase() === owner.toLowerCase()));
          if (body.repositories.length < 100) break;
        }
        return pages;
      }
      return api<GhRepo[]>(`/orgs/${encodeURIComponent(owner)}/repos?type=public&sort=pushed&per_page=100`, 5 * 60_000, fresh);
    }),
  );
  const repos = lists
    .flat()
    .filter((r) => !r.archived)
    .sort((a, b) => (b.pushed_at ?? '').localeCompare(a.pushed_at ?? ''));
  return Promise.all(repos.map(async (r) => ({ ...summary(r), frameworks: await frameworksOf(r.full_name, r.default_branch, fresh) })));
}

export type RepoDetail = RepoSummary & {
  branches: string[];
  dockerfile: { found: boolean; port: number | null; healthPath: string | null };
  /** Path of a workflow that already uses the Gust deploy action, or null. */
  workflow: string | null;
  /** Whether that workflow also runs on pull_request, so pull requests get a preview. */
  pullRequestTrigger: boolean;
};

/** One repository with what the import needs: branches, Dockerfile hints and an existing Gust workflow. */
export async function repoDetail(fullName: string, fresh = false): Promise<RepoDetail> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName) || !ownerAllowed(fullName))
    throw new GithubError('Gust only deploys repositories of its own organisation.', 403);
  const repo = await api<GhRepo>(`/repos/${fullName}`, 60_000, fresh);
  const ref = repo.default_branch;
  const [branches, dockerText, workflows] = await Promise.all([
    api<{ name: string }[]>(`/repos/${fullName}/branches?per_page=100`, 60_000, fresh),
    raw(fullName, ref, 'Dockerfile'),
    api<{ name: string; path: string; type: string }[]>(
      `/repos/${fullName}/contents/.github/workflows?ref=${encodeURIComponent(ref)}`,
      60_000,
      fresh,
    ).catch((e) => (e instanceof GithubError && e.status === 404 ? [] : Promise.reject(e))),
  ]);

  let workflow: string | null = null;
  let pullRequestTrigger = false;
  for (const f of workflows.filter((w) => w.type === 'file' && /\.ya?ml$/.test(w.name))) {
    const text = await raw(fullName, ref, f.path);
    if (text && usesGustAction(text)) {
      workflow = f.path;
      pullRequestTrigger = hasPullRequestTrigger(text);
      break;
    }
  }

  const names = branches.map((b) => b.name);
  return {
    ...summary(repo),
    frameworks: await frameworksOf(fullName, ref, fresh),
    // The default branch first, the rest by name.
    branches: [ref, ...names.filter((n) => n !== ref).sort()],
    dockerfile: dockerText === null ? { found: false, port: null, healthPath: null } : { found: true, ...readDockerfile(dockerText) },
    workflow,
    pullRequestTrigger,
  };
}
