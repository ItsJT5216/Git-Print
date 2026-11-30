/**
 * pr-renderer.ts
 *
 * Portable TypeScript module that fetches all data for a GitHub Pull Request
 * and writes two plain-text files:
 *   1. PR-{n}-review.txt  — full conversation/UI mirror
 *   2. PR-{n}-report.txt  — CI/commits/files technical report
 *
 * All shared API data is fetched once via fetchAllPRData() and passed to both renderers.
 */
import { writeFile, unlink } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join, basename, extname } from "node:path";
import { HTML_NAMED_ENTITIES } from "./html-entities.js";
// ─── API helpers ─────────────────────────────────────────────────────────────
const API_BASE = "https://api.github.com";
function createRateLimitState() {
    return { remaining: 5000, resetAt: 0 };
}
function updateRateLimit(headers, rl) {
    const rem = headers.get("x-ratelimit-remaining");
    const reset = headers.get("x-ratelimit-reset");
    if (rem !== null)
        rl.remaining = parseInt(rem, 10);
    if (reset !== null)
        rl.resetAt = parseInt(reset, 10);
}
async function waitForRateLimit(rl) {
    if (rl.remaining < 10) {
        const now = Math.floor(Date.now() / 1000);
        const waitSec = Math.max(0, rl.resetAt - now) + 1;
        console.warn(`Rate limit low (${rl.remaining} remaining). Waiting ${waitSec}s...`);
        await sleep(waitSec * 1000);
    }
}
function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}
export async function apiFetch(path, token, rl = createRateLimitState(), accept = "application/vnd.github+json") {
    await waitForRateLimit(rl);
    const url = path.startsWith("http") ? path : `${API_BASE}${path}`;
    const headers = {
        Accept: accept,
        "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token)
        headers.Authorization = `Bearer ${token}`;
    const res = await fetch(url, { headers });
    updateRateLimit(res.headers, rl);
    if (!res.ok) {
        throw new Error(`GitHub API ${res.status} ${res.statusText}: ${url}`);
    }
    return res.json();
}
export async function fetchAllPages(path, token, rl = createRateLimitState(), accept = "application/vnd.github+json") {
    const items = [];
    let url = path.startsWith("http") ? path : `${API_BASE}${path}`;
    const separator = url.includes("?") ? "&" : "?";
    if (!url.includes("per_page"))
        url += `${separator}per_page=100`;
    const pageHeaders = {
        Accept: accept,
        "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token)
        pageHeaders.Authorization = `Bearer ${token}`;
    while (url) {
        await waitForRateLimit(rl);
        const res = await fetch(url, { headers: pageHeaders });
        updateRateLimit(res.headers, rl);
        if (!res.ok) {
            throw new Error(`GitHub API ${res.status}: ${url}`);
        }
        const data = await res.json();
        if (Array.isArray(data)) {
            items.push(...data);
        }
        else if (data && typeof data === "object") {
            // GitHub wraps some list endpoints in an object
            if (Array.isArray(data.check_runs)) {
                items.push(...data.check_runs);
            }
            else if (Array.isArray(data.statuses)) {
                items.push(...data.statuses);
            }
            else {
                const keys = Object.keys(data).join(", ");
                console.warn(`Warning: fetchAllPages got unexpected response shape from ${url}. Top-level keys: [${keys}]. Expected array or {check_runs|statuses: [...]}. Page skipped.`);
            }
        }
        else {
            console.warn(`Warning: fetchAllPages got non-object response from ${url}: ${typeof data}. Page skipped.`);
        }
        const link = res.headers.get("link");
        url = null;
        if (link) {
            const match = link.match(/<([^>]+)>;\s*rel="next"/);
            if (match)
                url = match[1];
        }
    }
    return items;
}
async function graphqlFetch(query, variables, token, rl = createRateLimitState()) {
    await waitForRateLimit(rl);
    const res = await fetch("https://api.github.com/graphql", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ query, variables }),
    });
    updateRateLimit(res.headers, rl);
    if (!res.ok) {
        throw new Error(`GraphQL ${res.status}: ${res.statusText}`);
    }
    return res.json();
}
// ─── Shared data fetcher ─────────────────────────────────────────────────────
async function fetchPRWithMergeable(owner, repo, pr, token, rl, accept = "application/vnd.github+json") {
    const path = `/repos/${owner}/${repo}/pulls/${pr}`;
    let data = await apiFetch(path, token, rl, accept);
    let attempts = 0;
    while (data.mergeable === null && attempts < 10) {
        await sleep(2000);
        data = await apiFetch(path, token, rl, accept);
        attempts++;
    }
    return data;
}
/**
 * Lightweight fetch — just the PR metadata (single API call + mergeable polling).
 * Use this when you only need branch names and merge status (e.g. resolve mode).
 */
export async function fetchPRMetadata(owner, repo, pullNumber, token) {
    const rl = createRateLimitState();
    console.error(`Fetching PR #${pullNumber} metadata from ${owner}/${repo}...`);
    return fetchPRWithMergeable(owner, repo, pullNumber, token, rl);
}
async function fetchResolvedThreads(owner, repo, pr, token, rl) {
    const map = {};
    const query = `
    query($owner: String!, $repo: String!, $pr: Int!, $cursor: String) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $pr) {
          reviewThreads(first: 100, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              isResolved
              comments(first: 1) {
                nodes { id databaseId }
              }
            }
          }
        }
      }
    }
  `;
    let cursor = null;
    let hasNext = true;
    while (hasNext) {
        const result = await graphqlFetch(query, { owner, repo, pr, cursor }, token, rl);
        const threads = result.data?.repository?.pullRequest?.reviewThreads;
        if (!threads)
            break;
        for (const thread of threads.nodes) {
            const firstComment = thread.comments?.nodes?.[0];
            if (firstComment) {
                map[firstComment.databaseId] = thread.isResolved;
            }
        }
        hasNext = threads.pageInfo.hasNextPage;
        cursor = threads.pageInfo.endCursor;
    }
    return map;
}
function mergeChecksAndStatuses(checkRuns, statuses) {
    const byName = new Map();
    for (const cr of checkRuns) {
        byName.set(cr.name, {
            name: cr.name,
            status: cr.status,
            conclusion: cr.conclusion,
            startedAt: cr.started_at,
            completedAt: cr.completed_at,
            detailsUrl: cr.details_url || cr.html_url,
            description: cr.output?.summary || cr.output?.title || null,
            checkRunId: cr.id,
            source: "check_run",
        });
    }
    // Deduplicate statuses by context, keep latest
    const latestStatuses = new Map();
    for (const st of statuses) {
        const ctx = st.context || st.description || "Unknown";
        const existing = latestStatuses.get(ctx);
        if (!existing || new Date(st.updated_at).getTime() > new Date(existing.updated_at).getTime()) {
            latestStatuses.set(ctx, st);
        }
    }
    for (const [ctx, st] of latestStatuses) {
        if (!byName.has(ctx)) {
            byName.set(ctx, {
                name: ctx,
                status: st.state === "pending" ? "in_progress" : "completed",
                conclusion: st.state === "pending" ? null : st.state,
                startedAt: st.created_at,
                completedAt: st.updated_at,
                detailsUrl: st.target_url,
                description: st.description,
                checkRunId: null,
                source: "status",
            });
        }
    }
    return Array.from(byName.values());
}
/**
 * Fetch all shared PR data in one shot. Called once per run.
 * Both renderPR() and renderReport() consume this without making their own API calls
 * (except renderReport's deferred annotation/file-content fetches for failed checks).
 */
export async function fetchAllPRData(owner, repo, pullNumber, token, graphqlToken) {
    const rl = createRateLimitState();
    const base = `/repos/${owner}/${repo}`;
    const prPath = `${base}/pulls/${pullNumber}`;
    console.error(`Fetching PR #${pullNumber} from ${owner}/${repo}...`);
    // Phase 1: parallel fetch everything except checks (need headSha)
    const [pr, commits, reviews, reviewComments, issueComments, files] = await Promise.all([
        fetchPRWithMergeable(owner, repo, pullNumber, token, rl, "application/vnd.github.full+json"),
        fetchAllPages(`${prPath}/commits`, token, rl),
        fetchAllPages(`${prPath}/reviews`, token, rl, "application/vnd.github.full+json"),
        fetchAllPages(`${prPath}/comments`, token, rl, "application/vnd.github.full+json"),
        fetchAllPages(`${base}/issues/${pullNumber}/comments`, token, rl, "application/vnd.github.full+json"),
        fetchAllPages(`${prPath}/files`, token, rl),
    ]);
    const headSha = pr.head.sha;
    // Phase 2: checks + statuses (need headSha) + GraphQL resolved threads
    const fetchPromises = [
        fetchAllPages(`${base}/commits/${headSha}/check-runs`, token, rl),
        fetchAllPages(`${base}/commits/${headSha}/statuses`, token, rl),
    ];
    let resolvedThreadMap = null;
    if (graphqlToken) {
        fetchPromises.push(fetchResolvedThreads(owner, repo, pullNumber, graphqlToken, rl).catch((e) => {
            console.warn(`Warning: Could not fetch resolved threads via GraphQL: ${e.message}`);
            return null;
        }));
    }
    const phase2 = await Promise.all(fetchPromises);
    const checkRuns = phase2[0];
    const statuses = phase2[1];
    if (graphqlToken) {
        resolvedThreadMap = phase2[2];
    }
    const unifiedChecks = mergeChecksAndStatuses(checkRuns, statuses);
    console.error(`Fetched: ${commits.length} commits, ${reviews.length} reviews, ${reviewComments.length} review comments, ${issueComments.length} issue comments, ${files.length} files, ${unifiedChecks.length} checks`);
    // Recover Copilot/bot "suggested change" changesets the REST/GraphQL API never
    // carries (github/github-mcp-server#2235) from the PR web page + its deferred
    // resolved/outdated thread fragments. Best-effort: a failure here must never
    // break the normal render, and it degrades silently to today's behaviour.
    try {
        const pageUrl = pr.html_url || `https://github.com/${owner}/${repo}/pull/${pullNumber}`;
        await attachAutomatedSuggestions(pageUrl, reviewComments);
    }
    catch { /* never break the render over suggestion recovery */ }
    return {
        pr,
        commits,
        files,
        checkRuns,
        statuses,
        reviews,
        reviewComments,
        issueComments,
        resolvedThreadMap,
        unifiedChecks,
        rateLimitState: rl,
    };
}
// ─── Formatting helpers ──────────────────────────────────────────────────────
function formatDate(iso) {
    const d = new Date(iso);
    return d.toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
}
function formatAssociation(assoc, user) {
    if (user?.type === "Bot")
        return "Bot";
    switch (assoc) {
        case "OWNER": return "Owner";
        case "MEMBER": return "Member";
        case "CONTRIBUTOR": return "Contributor";
        case "COLLABORATOR": return "Collaborator";
        case "NONE": return "";
        default: return "";
    }
}
function labelAssociation(assoc, user) {
    const a = formatAssociation(assoc, user);
    return a ? ` · ${a}` : "";
}
function formatDuration(startedAt, completedAt) {
    if (!startedAt || !completedAt)
        return "";
    const start = new Date(startedAt).getTime();
    const end = new Date(completedAt).getTime();
    const diffMs = end - start;
    if (diffMs < 1000)
        return `${diffMs}ms`;
    const sec = Math.round(diffMs / 1000);
    if (sec < 60)
        return `${sec}s`;
    const min = Math.floor(sec / 60);
    const remSec = sec % 60;
    return remSec > 0 ? `${min}m ${remSec}s` : `${min}m`;
}
const LINE_DOUBLE = "════════════════════════════════════════════════════════════════";
const LINE_SINGLE = "────────────────────────────────────────────────────────────────";
// ─── Suggestion parsing ──────────────────────────────────────────────────────
/**
 * Walk the diff hunk and return the lines whose right-side (new-file) line
 * numbers fall in [startLine, endLine]. Returns null if the hunk header is
 * unparseable or the range falls outside the hunk.
 */
function extractRangeFromHunk(diffHunk, startLine, endLine) {
    const lines = diffHunk.split("\n");
    let headerIdx = -1;
    let newStart = null;
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        if (m) {
            headerIdx = i;
            newStart = parseInt(m[1], 10);
            break;
        }
    }
    if (headerIdx < 0 || newStart === null)
        return null;
    let newLineNum = newStart;
    const collected = [];
    let sawAny = false;
    for (let i = headerIdx + 1; i < lines.length; i++) {
        const l = lines[i];
        // Removed lines exist only in the OLD file and don't advance the new line
        // counter; they also aren't part of what a suggestion replaces.
        if (l.startsWith("-"))
            continue;
        if (newLineNum >= startLine && newLineNum <= endLine) {
            sawAny = true;
            // Strip the leading "+" or " " prefix; if neither (e.g. "\ No newline"),
            // keep the line as-is.
            collected.push(l.startsWith("+") || l.startsWith(" ") ? l.slice(1) : l);
        }
        newLineNum++;
    }
    return sawAny ? collected : null;
}
function stripSuggestionBlocks(body) {
    return body.replace(/```suggestion\s*\n[\s\S]*?```/g, "").trimEnd();
}
function parseSuggestions(body, diffHunk, startLine, endLine) {
    const suggestions = [];
    const regex = /```suggestion\s*\n([\s\S]*?)```/g;
    let match;
    while ((match = regex.exec(body)) !== null) {
        const replacement = match[1].replace(/\n$/, "").split("\n");
        // Anchor the original text using the comment's startLine/endLine mapped
        // through the diff hunk header — taking the tail of the hunk only works
        // when the suggestion lives at the end of its hunk, which isn't always
        // the case.
        let original = null;
        const anchorStart = startLine ?? endLine;
        const anchorEnd = endLine ?? startLine;
        if (anchorStart && anchorEnd) {
            original = extractRangeFromHunk(diffHunk, anchorStart, anchorEnd);
        }
        if (original === null) {
            // Fallback: last `rangeSize` non-removed lines of the hunk (the legacy
            // behavior, used only when we can't parse the hunk header).
            const rangeSize = startLine && endLine ? endLine - startLine + 1 : 1;
            const hunkLines = diffHunk.split("\n");
            const contextLines = [];
            for (const hl of hunkLines) {
                if (hl.startsWith("@@"))
                    continue;
                if (hl.startsWith("-"))
                    continue;
                contextLines.push(hl.startsWith("+") ? hl.slice(1) : hl.startsWith(" ") ? hl.slice(1) : hl);
            }
            original = contextLines.slice(-rangeSize);
        }
        suggestions.push({ original, replacement });
    }
    return suggestions;
}
/** Parse the first @@ hunk header in a diff_hunk. */
function parseHunkHeader(diffHunk) {
    const lines = diffHunk.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
        if (m) {
            return {
                headerIdx: i,
                oldStart: parseInt(m[1], 10),
                newStart: parseInt(m[2], 10),
                heading: m[3].replace(/^\s+/, ""),
                body: lines.slice(i + 1),
            };
        }
    }
    return null;
}
/**
 * Walk a parsed hunk and emit one NumberedRow per body line, tracking both the
 * old- and new-file line counters. Removed lines carry only an old number,
 * added lines only a new number, and context lines carry both — exactly how
 * GitHub anchors inline comments and suggestions.
 */
function numberHunkRows(hunk) {
    const rows = [];
    let oldNum = hunk.oldStart;
    let newNum = hunk.newStart;
    for (const l of hunk.body) {
        if (l.startsWith("@@"))
            break; // a second hunk header — stop here
        if (l.startsWith("-")) {
            rows.push({ oldNum, newNum: null, marker: "-", content: l.slice(1) });
            oldNum++;
        }
        else if (l.startsWith("+")) {
            rows.push({ oldNum: null, newNum, marker: "+", content: l.slice(1) });
            newNum++;
        }
        else {
            const content = l.startsWith(" ") ? l.slice(1) : l;
            rows.push({ oldNum, newNum, marker: " ", content });
            oldNum++;
            newNum++;
        }
    }
    return rows;
}
/** Minimal line-level diff between two blocks of lines (LCS-based). */
function diffLines(a, b) {
    const n = a.length, m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            dp[i][j] = a[i] === b[j]
                ? dp[i + 1][j + 1] + 1
                : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    const out = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) {
            out.push({ type: "context", text: a[i] });
            i++;
            j++;
        }
        else if (dp[i + 1][j] >= dp[i][j + 1]) {
            out.push({ type: "del", text: a[i] });
            i++;
        }
        else {
            out.push({ type: "add", text: b[j] });
            j++;
        }
    }
    while (i < n) {
        out.push({ type: "del", text: a[i] });
        i++;
    }
    while (j < m) {
        out.push({ type: "add", text: b[j] });
        j++;
    }
    return out;
}
// (The former formatCodeContext / buildSuggestionChangeset helpers were unused
// duplicates of codeContextDiffLines / suggestionDiffBlocks; their line-number
// and @@-header rendering now lives in those live functions.)
/**
 * Render NumberedRow[] into ```diff-fence lines, each carrying its line-number
 * gutter exactly as the PR page shows it — `155 + content` (new-file number for
 * added/context rows, old-file number for removed rows). Numbers are
 * right-aligned across the block. Shared by codeContextDiffLines (the anchored
 * hunk) and suggestionDiffBlocks (the suggested changeset) so BOTH diff blocks
 * in a comment render in one identical, numbered style.
 */
function renderNumberedRows(rows) {
    const width = Math.max(...rows.map((r) => {
        const num = r.marker === "-" ? r.oldNum : r.newNum;
        return num != null ? String(num).length : 0;
    }), 1);
    return rows.map((r) => {
        const num = r.marker === "-" ? r.oldNum : r.newNum;
        const gutter = (num != null ? String(num) : "").padStart(width);
        return `${gutter} ${r.marker} ${r.content}`.trimEnd();
    });
}
// ─── Automated (Copilot/bot) suggestion recovery ─────────────────────────────
/** Unescape the HTML entities GitHub uses inside a react-partial embeddedData
 *  <script> payload so the JSON parses. Covers both decimal (`&#39;`, zero-padded
 *  `&#039;`) and hex (`&#x27;`) apostrophes plus `&apos;`; `&amp;` is decoded LAST
 *  so a double-escaped entity like `&amp;quot;` restores to `&quot;`, not `"`. */
function htmlUnescape(s) {
    return s
        .replace(/&quot;/g, '"')
        .replace(/&#x27;/gi, "'")
        .replace(/&#0*39;/g, "'")
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&");
}
/** Recursively walk a parsed embeddedData payload for every object that carries
 *  an `automatedComment`, reading `automatedComment.suggestion.diffEntries` and
 *  keying it by the comment's `databaseId` (== the REST comment.id). Searching
 *  recursively — rather than assuming a fixed `props.comment.…` path — keeps the
 *  recovery robust to the page's nesting changing. First writer wins so the
 *  page's copy isn't clobbered by a later duplicate. */
function collectAutomatedSuggestions(node, into) {
    if (!node || typeof node !== "object")
        return;
    if (Array.isArray(node)) {
        for (const item of node)
            collectAutomatedSuggestions(item, into);
        return;
    }
    if (node.automatedComment && typeof node.automatedComment === "object") {
        const id = node.databaseId;
        const entries = node.automatedComment?.suggestion?.diffEntries;
        if (typeof id === "number" && Array.isArray(entries) && entries.length > 0 && !into.has(id)) {
            into.set(id, entries);
        }
    }
    for (const key of Object.keys(node))
        collectAutomatedSuggestions(node[key], into);
}
/** Find every `react-partial.embeddedData` <script> in a page/fragment, JSON.parse
 *  each (falling back to an html-unescape only if the raw parse fails, so an
 *  already-plain payload is never corrupted), and collect its automated suggestion
 *  changesets. A single unparseable payload is skipped, never fatal. */
function scanEmbeddedData(html, into) {
    const re = /<script[^>]*data-target="react-partial\.embeddedData"[^>]*>([\s\S]*?)<\/script>/g;
    let m;
    while ((m = re.exec(html)) !== null) {
        let parsed;
        try {
            parsed = JSON.parse(m[1]);
        }
        catch {
            try {
                parsed = JSON.parse(htmlUnescape(m[1]));
            }
            catch {
                continue; // one bad payload doesn't sink the rest
            }
        }
        collectAutomatedSuggestions(parsed, into);
    }
}
/** Plain GET of a github.com HTML page/fragment. NO Authorization header is ever
 *  sent — a PAT does not authenticate github.com HTML and must never leak there.
 *  Returns the body text, or null on any network/non-OK failure. */
async function fetchGithubHtml(url) {
    try {
        const res = await fetch(url, { headers: { "User-Agent": "git-print", Accept: "text/html" } });
        if (!res.ok)
            return null;
        return await res.text();
    }
    catch {
        return null;
    }
}
/**
 * Copilot / bot code-review "suggested change" changesets are not carried by any
 * REST or GraphQL field (github/github-mcp-server#2235): git-print's API-only
 * fetch silently drops every one. The PR *web page* inlines each changeset as
 * JSON inside a `react-partial.embeddedData` <script>, at
 * `props.comment.automatedComment.suggestion.diffEntries`. Resolved / outdated
 * (collapsed) threads are NOT server-rendered into the page — their changesets
 * live behind `data-deferred-content-url="/…/threads/{id}"` fragments that must
 * be fetched separately.
 *
 * This recovers BOTH: fetch the page, recursively collect every
 * `automatedComment.suggestion.diffEntries` keyed by the comment's `databaseId`,
 * then fetch each deferred `/threads/…` fragment and repeat. Each recovered
 * changeset is attached to the matching review comment (`comment.id` ===
 * page `databaseId`) as `automated_suggestions`, so writeThreadMd can render it
 * exactly like a body-borne ```suggestion changeset — resolved ones landing in
 * the existing "## Resolved" section since those threads already route there.
 *
 * Best-effort by design: NO Authorization header is sent to github.com, and any
 * fetch/parse failure attaches nothing and leaves today's render untouched.
 */
export async function attachAutomatedSuggestions(prHtmlUrl, reviewComments) {
    if (!prHtmlUrl || reviewComments.length === 0)
        return;
    const page = await fetchGithubHtml(prHtmlUrl);
    if (page === null)
        return;
    const recovered = new Map();
    scanEmbeddedData(page, recovered);
    // Deferred/resolved threads: their changesets aren't in the page — fetch each
    // /threads/{id} fragment (in parallel) and scan it the same way. This is what
    // recovers the resolved/outdated Copilot suggestions the page-scan alone misses.
    const deferred = new Set();
    for (const dm of page.matchAll(/data-deferred-content-url="([^"]*)"/g)) {
        const raw = htmlUnescape(dm[1]);
        if (raw.includes("/threads/")) {
            deferred.add(raw.startsWith("http") ? raw : `https://github.com${raw}`);
        }
    }
    const fragments = await Promise.all([...deferred].map((url) => fetchGithubHtml(url)));
    for (const frag of fragments) {
        if (frag !== null)
            scanEmbeddedData(frag, recovered);
    }
    if (recovered.size === 0)
        return;
    const byId = new Map(reviewComments.map((c) => [c.id, c]));
    let attached = 0;
    for (const [id, entries] of recovered) {
        const target = byId.get(id);
        if (target) {
            target.automated_suggestions = entries;
            attached++;
        }
    }
    if (attached > 0) {
        console.error(`Fetched: ${attached} automated suggested changeset(s) from the PR page`);
    }
}
/**
 * Render the changesets recovered by attachAutomatedSuggestions through the SAME
 * numbered gutter as body-borne ```suggestion blocks (renderNumberedRows). Each
 * diffEntries[] row already carries its old/new line numbers (`left`/`right`);
 * HUNK header rows are dropped and CONTEXT/DELETION/ADDITION map to ` `/`-`/`+`
 * — the "Suggested changeset N" caption labels the block. Returns one
 * {path, lines} per changeset, ready to drop inside a ```diff fence.
 */
function automatedSuggestionDiffBlocks(comment) {
    const out = [];
    const entries = comment?.automated_suggestions;
    if (!Array.isArray(entries))
        return out;
    for (const entry of entries) {
        const rows = [];
        for (const l of entry?.diffLines || []) {
            if (l?.type === "HUNK")
                continue;
            const marker = l?.type === "DELETION" ? "-" : l?.type === "ADDITION" ? "+" : " ";
            rows.push({
                oldNum: typeof l?.left === "number" ? l.left : null,
                newNum: typeof l?.right === "number" ? l.right : null,
                marker,
                content: l?.text ?? "",
            });
        }
        if (rows.length > 0)
            out.push({ path: entry?.path ?? null, lines: renderNumberedRows(rows) });
    }
    return out;
}
/**
 * Lines ready to drop inside a ```diff fence: the hunk rows GitHub anchors the
 * comment to, numbered via renderNumberedRows (the shared gutter contract).
 */
function codeContextDiffLines(diffHunk, rangeSize) {
    const hunk = parseHunkHeader(diffHunk);
    if (!hunk) {
        return (diffHunk || "").split("\n").filter((l) => l && !l.startsWith("@@"));
    }
    const shown = numberHunkRows(hunk).slice(-Math.max(4, rangeSize));
    return renderNumberedRows(shown);
}
/**
 * For each ```suggestion fence in a comment body, produce the suggested
 * changeset GitHub shows when previewing the change, ready to drop inside a
 * ```diff fence: a few leading context lines from the hunk, then a minimal
 * -/+ diff between the anchored original lines and the suggested replacement.
 * Numbered with the SAME gutter as codeContextDiffLines (via renderNumberedRows)
 * — no raw @@ header; the "Suggested changeset N" caption labels the block.
 */
function suggestionDiffBlocks(body, diffHunk, startLine, endLine) {
    const suggestions = parseSuggestions(body || "", diffHunk || "", startLine, endLine);
    if (suggestions.length === 0)
        return [];
    const hunk = parseHunkHeader(diffHunk || "");
    const anchorStart = startLine ?? endLine;
    const CONTEXT = 3;
    const blocks = [];
    for (const { original, replacement } of suggestions) {
        let before = [];
        if (hunk && anchorStart != null) {
            before = numberHunkRows(hunk)
                .filter((r) => r.newNum != null && r.newNum < anchorStart)
                .map((r) => r.content)
                .slice(-CONTEXT);
        }
        const displayStart = anchorStart != null
            ? Math.max(1, anchorStart - before.length)
            : (hunk ? hunk.newStart : 1);
        // Leading context numbers from displayStart (== the first before-row's real
        // new-file line); the -/+ diff then starts at anchorStart on both counters.
        const rows = [];
        let oldNum = displayStart;
        let newNum = displayStart;
        for (const c of before) {
            rows.push({ oldNum, newNum, marker: " ", content: c });
            oldNum++;
            newNum++;
        }
        for (const d of diffLines(original, replacement)) {
            if (d.type === "del") {
                rows.push({ oldNum, newNum: null, marker: "-", content: d.text });
                oldNum++;
            }
            else if (d.type === "add") {
                rows.push({ oldNum: null, newNum, marker: "+", content: d.text });
                newNum++;
            }
            else {
                rows.push({ oldNum, newNum, marker: " ", content: d.text });
                oldNum++;
                newNum++;
            }
        }
        blocks.push(renderNumberedRows(rows));
    }
    return blocks;
}
/**
 * Best-effort severity extraction from a review comment body (Copilot /
 * CodeRabbit emit it inline). Returns a capitalized level or null.
 */
function extractSeverity(body) {
    if (!body)
        return null;
    const m = body.match(/severity[:\s*]*\**\s*(low|medium|high|critical|info|minor|major)\b/i);
    return m ? m[1][0].toUpperCase() + m[1].slice(1).toLowerCase() : null;
}
/** GitHub labels AI reviewers (Copilot) as "[AI]" and other bots as "[Bot]". */
function actorSuffix(user) {
    if (!user)
        return "";
    if (/copilot/i.test(user.login || ""))
        return " [AI]";
    if (user.type === "Bot" || /\[bot\]$/i.test(user.login || ""))
        return " [Bot]";
    return "";
}
/** Display name as the PR page shows it: the literal "[bot]" suffix in a bot
 *  login (e.g. "gemini-code-assist[bot]") is dropped — the badge comes from
 *  actorSuffix instead, so we never print "name[bot] [Bot]". */
function displayActor(user) {
    const login = String(user?.login || "").replace(/\[bot\]$/i, "");
    return `${login}${actorSuffix(user)}`;
}
/** A single actor glyph for comment headers, mirroring actorSuffix's split:
 *  🦾 AI reviewer (Copilot), 🤖 other bots, 🧑 humans. Lets a reader scan
 *  who-said-what at a glance without re-reading the [AI]/[Bot] badge. */
function actorEmoji(user) {
    if (!user)
        return "🧑";
    if (/copilot/i.test(user.login || ""))
        return "🦾";
    if (user.type === "Bot" || /\[bot\]$/i.test(user.login || ""))
        return "🤖";
    return "🧑";
}
// ─── Timeline construction ───────────────────────────────────────────────────
function buildCards(issueComments, reviews, reviewComments, resolvedMap, includeResolved) {
    const cards = [];
    // Issue (conversation) comments.
    for (const c of issueComments) {
        cards.push({ kind: "issue_comment", timestamp: c.created_at, data: c });
    }
    // Inline review threads — group each root comment with its replies.
    const threadRoots = new Map();
    const threadReplies = new Map();
    for (const rc of reviewComments) {
        if (rc.in_reply_to_id == null) {
            threadRoots.set(rc.id, rc);
            if (!threadReplies.has(rc.id))
                threadReplies.set(rc.id, []);
        }
        else {
            const rootId = rc.in_reply_to_id;
            if (!threadReplies.has(rootId))
                threadReplies.set(rootId, []);
            threadReplies.get(rootId).push(rc);
        }
    }
    // On the PR page, a review = ONE timeline card: the summary body (if any)
    // followed by every inline comment submitted with it. The API links them
    // via comment.pull_request_review_id — group threads under their review so
    // the render never splits one review into multiple "comments" (or orphans
    // the summary from its inline comment).
    const reviewIds = new Set(reviews.map((r) => r.id));
    const threadsByReview = new Map();
    const orphanThreads = [];
    for (const [rootId, root] of threadRoots) {
        const replies = (threadReplies.get(rootId) || [])
            .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
        const isOutdated = root.line == null && root.original_line != null;
        let isResolved = null;
        if (resolvedMap !== null)
            isResolved = resolvedMap[root.id] ?? null;
        if (!includeResolved && isResolved === true)
            continue;
        const group = { rootComment: root, replies, isOutdated, isResolved };
        const reviewId = root.pull_request_review_id;
        if (typeof reviewId === "number" && reviewIds.has(reviewId)) {
            if (!threadsByReview.has(reviewId))
                threadsByReview.set(reviewId, []);
            threadsByReview.get(reviewId).push(group);
        }
        else {
            orphanThreads.push(group);
        }
    }
    // Review cards — emitted when the review carries a body, a verdict, or any
    // inline threads (an empty COMMENTED review with no threads contributes
    // nothing and gets no card).
    for (const r of reviews) {
        const state = String(r.state || "").toUpperCase();
        const hasVerdict = state === "CHANGES_REQUESTED" || state === "APPROVED" || state === "DISMISSED";
        const threads = threadsByReview.get(r.id) || [];
        if ((r.body && r.body.trim()) || hasVerdict || threads.length > 0) {
            cards.push({ kind: "review_event", timestamp: r.submitted_at || r.created_at, data: r, threads });
        }
    }
    // Threads whose parent review isn't in the reviews list (defensive) still
    // render as standalone cards rather than being dropped.
    for (const group of orphanThreads) {
        cards.push({
            kind: "inline_thread",
            timestamp: group.rootComment.created_at,
            thread: group,
        });
    }
    // Scroll order is chronological. On ties, a review event sorts before any
    // standalone thread that shares its timestamp.
    const rank = (c) => (c.kind === "review_event" ? 0 : 1);
    cards.sort((a, b) => {
        const ta = new Date(a.timestamp).getTime();
        const tb = new Date(b.timestamp).getTime();
        if (ta !== tb)
            return ta - tb;
        return rank(a) - rank(b);
    });
    return cards;
}
// ─── CI categorization (shared) ──────────────────────────────────────────────
function categorizeChecks(checks) {
    const inProgress = checks.filter(c => c.status !== "completed" || c.conclusion === null);
    const passed = checks.filter(c => c.status === "completed" && (c.conclusion === "success" || c.conclusion === "neutral" || c.conclusion === "skipped"));
    const failed = checks.filter(c => c.status === "completed" &&
        (c.conclusion === "failure" || c.conclusion === "cancelled" ||
            c.conclusion === "timed_out" || c.conclusion === "action_required" || c.conclusion === "stale"));
    return { inProgress, passed, failed };
}
/** Replace complete, single-line code spans of any delimiter width. */
function tokenizeInlineCodeSpans(prose, nonce, spans) {
    let out = "";
    for (let i = 0; i < prose.length;) {
        if (prose[i] === "<") {
            const tag = findHtmlTagToken(prose, i);
            if (tag && tag.end >= 0) {
                out += prose.slice(i, tag.next);
                i = tag.next;
                continue;
            }
        }
        if (prose[i] !== "`") {
            out += prose[i++];
            continue;
        }
        const start = i;
        while (prose[i] === "`")
            i++;
        let slashes = 0;
        for (let j = start - 1; j >= 0 && prose[j] === "\\"; j--)
            slashes++;
        let opener = start;
        if (slashes % 2) {
            out += prose[start];
            opener++;
        }
        const width = i - opener;
        if (width === 0)
            continue;
        let close = -1;
        for (let j = i; j < prose.length && prose[j] !== "\n";) {
            const next = prose.indexOf("`", j);
            const lineEnd = prose.indexOf("\n", j);
            if (next < 0 || (lineEnd >= 0 && lineEnd < next))
                break;
            let end = next;
            while (prose[end] === "`")
                end++;
            if (end - next === width) {
                close = next;
                break;
            }
            j = end;
        }
        if (close < 0) {
            out += prose.slice(opener, i);
            continue;
        }
        const token = `${nonce}:${spans.length}:`;
        spans.push(prose.slice(opener, close + width));
        out += token;
        i = close + width;
    }
    return out;
}
/** Protect HTML-looking tokens inside complete multiline backtick spans. */
function shieldMultilineCodeTags(prose, nonce, spans) {
    const parts = [];
    let copied = 0;
    for (let i = 0; i < prose.length;) {
        if (prose[i] !== "`") {
            i++;
            continue;
        }
        const start = i;
        while (prose[i] === "`")
            i++;
        let slashes = 0;
        for (let j = start - 1; j >= 0 && prose[j] === "\\"; j--)
            slashes++;
        if (slashes % 2)
            continue;
        const width = i - start;
        let close = -1;
        for (let j = i; j < prose.length;) {
            const next = prose.indexOf("`", j);
            const blankLine = prose.indexOf("\n\n", j);
            if (next < 0 || (blankLine >= 0 && blankLine < next))
                break;
            let end = next;
            while (prose[end] === "`")
                end++;
            if (end - next === width) {
                close = next;
                break;
            }
            j = end;
        }
        if (close < 0)
            continue;
        const content = prose.slice(i, close);
        if (!content.includes("\n") || content.includes("\n\n")) {
            i = close + width;
            continue;
        }
        const protectedContent = replaceHtmlTagTokens(content, (tag) => {
            const token = `${nonce}:${spans.length}:`;
            spans.push(tag);
            return token;
        });
        if (protectedContent !== content) {
            const end = close + width;
            parts.push(prose.slice(copied, start), prose.slice(start, i), protectedContent, prose.slice(close, end));
            copied = end;
        }
        i = close + width;
    }
    if (copied === 0)
        return prose;
    parts.push(prose.slice(copied));
    return parts.join("");
}
/**
 * Run `transform` on prose while preserving fences and complete inline code
 * spans byte-for-byte. A nonce token keeps surrounding prose contiguous so
 * cleanup patterns can still match across a code span without editing it.
 * An unclosed fence leaves its tail on the prose path.
 */
function transformProse(s, transform, shieldUnverifiedMultilineTags = true, protectQuotedTagGreaterThan = true) {
    const nonce = randomBytes(6).toString("hex");
    return mapOutsideFencedCodeBlocks(s, (part) => {
        const spans = [];
        // Bare alphanumeric tokens, no delimiter characters: cleanup patterns
        // consume adjacent whitespace and punctuation, and a delimiter that got
        // consumed would break restoration — deleting the code span and leaking
        // token text. Plain hex with colons survives every pass untouched.
        let tokenized = tokenizeInlineCodeSpans(part, nonce, spans);
        tokenized = shieldEscapedHtmlTags(tokenized, nonce, spans);
        // Multiline spans without rendered HTML are on the legacy prose path.
        // Shield their literal tags so HTML cleanup cannot delete code text.
        if (shieldUnverifiedMultilineTags) {
            tokenized = shieldMultilineCodeTags(tokenized, nonce, spans);
        }
        let out = transform(protectQuotedTagGreaterThan
            ? escapeQuotedTagGreaterThan(tokenized) : tokenized);
        // Restore outer tokens first because their content may contain inner tokens.
        for (let j = spans.length - 1; j >= 0; j--) {
            out = out.split(`${nonce}:${j}:`).join(spans[j]);
        }
        return out;
    });
}
/**
 * Run `transform` over `s` with fenced blocks AND inline code spans replaced
 * by inert nonce tokens (then restored). Unlike `transformProse`, the masked
 * string stays CONTIGUOUS — so multi-line constructs that legitimately span
 * fences (a bot `<details>` footer wrapping a ```log fence, a multi-line
 * HTML comment) still match and are removed as one unit, fences included.
 * A fence or code span that merely SHOWS such syntax is masked and therefore
 * invisible to the transform — protected.
 *
 * Tokens whose construct was removed by the transform restore nothing: the
 * fence belonged to the removed boilerplate and goes with it.
 */
function maskedTransform(s, transform) {
    const nonce = randomBytes(6).toString("hex");
    const fenceStash = [];
    const maskedFences = maskFencedCodeBlocks(s, nonce, fenceStash);
    const inlineStash = [];
    const masked = maskedFences.replace(/`[^`\n]*`/g, (match) => {
        const token = nonce + ":" + inlineStash.length + ":";
        inlineStash.push(match);
        return token;
    });
    let out = transform(masked);
    for (let j = inlineStash.length - 1; j >= 0; j--) {
        out = out.split(`${nonce}:${j}:`).join(inlineStash[j]);
    }
    for (let j = fenceStash.length - 1; j >= 0; j--) {
        out = out.split(`${nonce}:fence:${j}:`).join(fenceStash[j]);
    }
    return out;
}
/** Decode the text of an inline <code> element in GitHub's rendered body. */
function decodeRenderedCodeText(s) {
    const withoutTags = stripRenderedHtmlTags(s);
    const decoded = decodeHtmlEntities(withoutTags);
    return codeTextMatchKey(decoded);
}
/** Decode HTML5 named references and numeric references in rendered HTML text. */
function decodeHtmlEntities(s) {
    return s.replace(/&(#(?:[xX][0-9a-fA-F]+|\d+)|[A-Za-z][A-Za-z0-9]*);/g, (entity, value) => {
        if (value[0] === "#") {
            const codePoint = value[1].toLowerCase() === "x"
                ? parseInt(value.slice(2), 16) : parseInt(value.slice(1), 10);
            if (codePoint === 0 || codePoint > 0x10ffff ||
                (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
                (codePoint >= 0x80 && codePoint <= 0x9f)) {
                return "\ufffd";
            }
            return String.fromCodePoint(codePoint);
        }
        return Object.hasOwn(HTML_NAMED_ENTITIES, value)
            ? HTML_NAMED_ENTITIES[value] : entity;
    });
}
function stripInlineMarkdownEmphasis(source) {
    const removed = new Uint8Array(source.length);
    const openers = new Map();
    const isWhitespace = (char) => !!char && /\s/u.test(char);
    const isPunctuation = (char) => !!char && /[\p{P}\p{S}]/u.test(char);
    for (let i = 0; i < source.length;) {
        const marker = source[i];
        if (marker !== "*" && marker !== "_" && marker !== "~") {
            i++;
            continue;
        }
        const start = i;
        while (source[i] === marker)
            i++;
        const end = i;
        const runWidth = end - start;
        if (marker === "~" && runWidth < 2)
            continue;
        const before = source[start - 1] ?? "";
        const after = source[end] ?? "";
        const beforeWhitespace = isWhitespace(before);
        const afterWhitespace = isWhitespace(after);
        const beforePunctuation = isPunctuation(before);
        const afterPunctuation = isPunctuation(after);
        const leftFlanking = !afterWhitespace &&
            (!afterPunctuation || beforeWhitespace || beforePunctuation);
        const rightFlanking = !beforeWhitespace &&
            (!beforePunctuation || afterWhitespace || afterPunctuation);
        const canOpen = marker === "_"
            ? leftFlanking && (!rightFlanking || beforePunctuation)
            : leftFlanking;
        const canClose = marker === "_"
            ? rightFlanking && (!leftFlanking || afterPunctuation)
            : rightFlanking;
        const units = [];
        let cursor = start;
        let remaining = runWidth;
        if (marker === "~") {
            while (remaining >= 2) {
                units.push({ start: cursor, end: cursor + 2, marker, width: 2 });
                cursor += 2;
                remaining -= 2;
            }
        }
        else {
            while (remaining > 0) {
                const width = remaining >= 3 ? 3 : remaining >= 2 ? 2 : 1;
                units.push({ start: cursor, end: cursor + width, marker, width });
                cursor += width;
                remaining -= width;
            }
        }
        const unpaired = [];
        for (let unitIndex = units.length - 1; unitIndex >= 0; unitIndex--) {
            const unit = units[unitIndex];
            const key = marker + ":" + unit.width;
            const stack = openers.get(key);
            if (canClose && stack && stack.length > 0) {
                const opener = stack.pop();
                removed.fill(1, opener.start, opener.end);
                removed.fill(1, unit.start, unit.end);
            }
            else {
                unpaired.push(unit);
            }
        }
        if (canOpen) {
            for (let unitIndex = unpaired.length - 1; unitIndex >= 0; unitIndex--) {
                const unit = unpaired[unitIndex];
                const key = marker + ":" + unit.width;
                const stack = openers.get(key) ?? [];
                stack.push(unit);
                openers.set(key, stack);
            }
        }
    }
    let out = "";
    for (let i = 0; i < source.length; i++) {
        if (!removed[i])
            out += source[i];
    }
    return out;
}
const CODE_LT = "\uE000";
const CODE_GT = "\uE001";
/** Angle-bracket keying keeps extracted code text out of an HTML context. */
function codeTextMatchKey(text) {
    return text.replace(/[<>\uE000\uE001]/g, (char) => {
        if (char === "<")
            return CODE_LT;
        if (char === ">")
            return CODE_GT;
        return char + char;
    });
}
function scanHtmlTagEnd(source, start) {
    let quote = "";
    let expectValue = false;
    for (let i = start; i < source.length; i++) {
        const char = source[i];
        if (quote) {
            if (char === quote)
                quote = "";
            continue;
        }
        if (expectValue && (char === "\"" || char === "'")) {
            quote = char;
            expectValue = false;
            continue;
        }
        if (char === "=") {
            expectValue = true;
            continue;
        }
        if (expectValue && /[ \t\n\f\r]/.test(char))
            continue;
        expectValue = false;
        if (char === ">")
            return { end: i, next: i + 1 };
        if (char === "<")
            return { end: -1, next: i };
    }
    return { end: -1, next: source.length };
}
function findHtmlTagToken(source, start) {
    if (source[start] !== "<")
        return null;
    let name = start + 1;
    if (source[name] === "/")
        name++;
    if (!/[A-Za-z]/.test(source[name] ?? ""))
        return null;
    name++;
    while (/[A-Za-z0-9-]/.test(source[name] ?? ""))
        name++;
    if (source[name] !== ">" && source[name] !== "/" && !/[ \t\n\f\r]/.test(source[name] ?? "")) {
        return null;
    }
    return scanHtmlTagEnd(source, name);
}
function findExactClosingHtmlTag(source, start, expectedName) {
    const token = findHtmlTagToken(source, start);
    if (!token || token.end < 0 || source[start + 1] !== "/")
        return null;
    let nameEnd = start + 2;
    while (/[A-Za-z0-9-]/.test(source[nameEnd] ?? ""))
        nameEnd++;
    if (source.slice(start + 2, nameEnd).toLowerCase() !== expectedName.toLowerCase() ||
        source.slice(nameEnd, token.end).trim())
        return null;
    return token;
}
function findNextExactClosingHtmlTag(source, start, expectedName) {
    let candidate = source.indexOf("</", start);
    while (candidate >= 0) {
        const token = findExactClosingHtmlTag(source, candidate, expectedName);
        if (token)
            return { start: candidate, ...token };
        candidate = source.indexOf("</", candidate + 2);
    }
    return null;
}
function escapeQuotedTagGreaterThan(source) {
    return replaceHtmlTagTokens(source, (tag) => {
        let quote = "";
        let escaped = "";
        for (const char of tag) {
            if (quote && char === ">")
                escaped += "\uE002";
            else
                escaped += char;
            if (quote) {
                if (char === quote)
                    quote = "";
            }
            else if (char === "\"" || char === "'") {
                quote = char;
            }
        }
        return escaped;
    });
}
function replaceRawCodeElements(source, markdownCodeSpans, replace) {
    const pieces = [];
    let copied = 0;
    let open = null;
    for (let i = 0; i < source.length;) {
        const start = source.indexOf("<", i);
        if (start < 0)
            break;
        const token = findHtmlTagToken(source, start);
        if (!token || token.end < 0) {
            i = start + 1;
            continue;
        }
        const tag = source.slice(start, token.next);
        if (/^<\/code\s*>$/i.test(tag) && !isEscapedByBackslash(source, start) &&
            !insideMarkdownCodeSpan(markdownCodeSpans, start)) {
            if (open) {
                pieces.push(source.slice(copied, open.start), replace(source.slice(open.start, token.next), source.slice(open.contentStart, start), open.start));
                copied = token.next;
                open = null;
            }
        }
        else if (/^<code(?=[\s/>])/i.test(tag) && !/\/\s*>$/.test(tag) &&
            !isEscapedByBackslash(source, start) &&
            !open && !insideMarkdownCodeSpan(markdownCodeSpans, start)) {
            open = { start, contentStart: token.next };
        }
        i = token.next;
    }
    pieces.push(source.slice(copied));
    return pieces.join("");
}
function escapeCodeHtmlText(text) {
    let escaped = "";
    for (const char of text) {
        if (char === "&")
            escaped += "&amp;";
        else if (char === "<")
            escaped += "&lt;";
        else if (char === ">")
            escaped += "&gt;";
        else if (isMarkdownEscapablePunctuation(char)) {
            escaped += `&#${char.charCodeAt(0)};`;
        }
        else
            escaped += char;
    }
    return escaped;
}
function quotePrefixLength(line, maxDepth) {
    let cursor = 0;
    let depth = 0;
    while (cursor < line.length && depth < maxDepth) {
        let marker = cursor;
        let spaces = 0;
        while (line[marker] === " " && spaces < 3) {
            marker++;
            spaces++;
        }
        if (line[marker] !== ">")
            break;
        depth++;
        cursor = marker + 1;
        if (line[cursor] === " " || line[cursor] === "\t")
            cursor++;
    }
    return cursor;
}
function escapeRawHtmlText(text, enclosingQuoteDepth) {
    return text.split("\n").map((line) => {
        const prefixLength = quotePrefixLength(line, enclosingQuoteDepth);
        return line.slice(0, prefixLength) + escapeCodeHtmlText(line.slice(prefixLength));
    }).join("\n");
}
function escapeNestedDangerousHtml(source, quoteDepth) {
    const pieces = [];
    let copied = 0;
    let changed = false;
    for (let i = 0; i < source.length;) {
        if (source[i] !== "<") {
            i++;
            continue;
        }
        const token = findHtmlTagToken(source, i);
        if (!token || token.end < 0) {
            i++;
            continue;
        }
        const opening = source.slice(i, token.next).match(/^<(script|style|textarea)(?=[\s>])/i);
        if (!opening || /\/\s*>$/.test(source.slice(i, token.next))) {
            i = token.next;
            continue;
        }
        const closing = findNextExactClosingHtmlTag(source, token.next, opening[1]);
        const end = closing?.next ?? source.length;
        pieces.push(source.slice(copied, i), escapeRawHtmlText(source.slice(i, end), quoteDepth));
        copied = end;
        i = end;
        changed = true;
    }
    if (!changed)
        return { text: source, changed: false };
    pieces.push(source.slice(copied));
    return { text: pieces.join(""), changed: true };
}
/** Strip complete HTML tag tokens in one pass; malformed '<' text is retained. */
function stripRenderedHtmlTags(source) {
    const pieces = [];
    let copied = 0;
    for (let i = 0; i < source.length;) {
        if (source[i] !== "<") {
            i++;
            continue;
        }
        const token = findHtmlTagToken(source, i);
        if (!token) {
            i++;
            continue;
        }
        if (token.end >= 0) {
            pieces.push(source.slice(copied, i));
            copied = token.next;
            i = token.next;
        }
        else if (token.next > i) {
            i = token.next;
        }
        else {
            i++;
        }
    }
    pieces.push(source.slice(copied));
    return pieces.join("");
}
function normalizeVisibilityContext(text) {
    return decodeHtmlEntities(text
        .replace(/\b[0-9a-f]{12}:(?:html:)?\d+:/gi, " ")
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, " ")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/\\([\\`*_{}\[\]()#+.!>~|])/g, "$1"))
        .replace(/[`*_~#>]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}
function stripHtmlComments(source) {
    const pieces = [];
    let copied = 0;
    while (copied < source.length) {
        const start = source.indexOf("<!--", copied);
        if (start < 0)
            break;
        const close = source.indexOf("-->", start + 4);
        pieces.push(source.slice(copied, start));
        copied = close < 0 ? source.length : close + 3;
    }
    pieces.push(source.slice(copied));
    return pieces.join("");
}
/** Match source tags against all GitHub-visible text, including code spans. */
function renderedHtmlVisibleText(renderedHtml) {
    return decodeHtmlEntities(stripRenderedHtmlTags(renderedHtml));
}
function visibilityContextKey(text, start, end) {
    const leftStart = Math.max(0, start - 160);
    const rightEnd = Math.min(text.length, end + 160);
    const left = normalizeVisibilityContext(stripRenderedHtmlTags(text.slice(leftStart, start))).split(" ").slice(-4).join(" ");
    const right = normalizeVisibilityContext(stripRenderedHtmlTags(text.slice(end, rightEnd))).split(" ").slice(0, 4).join(" ");
    return left + "\u0000" + right;
}
function visibleTagContexts(text) {
    const contexts = new Map();
    for (let i = 0; i < text.length;) {
        if (text[i] !== "<") {
            i++;
            continue;
        }
        const token = findHtmlTagToken(text, i);
        if (!token || token.end < 0) {
            i++;
            continue;
        }
        const tag = text.slice(i, token.next);
        const found = contexts.get(tag) ?? new Set();
        found.add(visibilityContextKey(text, i, token.next));
        contexts.set(tag, found);
        i = token.next;
    }
    return contexts;
}
function shieldRenderedVisibleTags(source, tagContexts, extraExcluded = []) {
    const excluded = mergeSourceRanges([
        ...findFencedCodeRanges(source),
        ...findMarkdownCodeSpans(source),
        ...findHtmlBlockRanges(source),
        ...extraExcluded,
    ]);
    const nonce = randomBytes(6).toString("hex");
    const tags = [];
    const pieces = [];
    let copied = 0;
    let excludedIndex = 0;
    for (let i = 0; i < source.length;) {
        while (excludedIndex < excluded.length && excluded[excludedIndex].end <= i) {
            excludedIndex++;
        }
        if (excludedIndex < excluded.length && excluded[excludedIndex].start <= i) {
            i = excluded[excludedIndex].end;
            continue;
        }
        if (source[i] !== "<") {
            i++;
            continue;
        }
        const token = findHtmlTagToken(source, i);
        if (!token || token.end < 0) {
            i++;
            continue;
        }
        const tag = source.slice(i, token.next);
        const visibleTag = decodeHtmlEntities(tag);
        if (renderedHtmlHasVisibleTagAt(tagContexts, visibleTag, source, i, token.next - i)) {
            pieces.push(source.slice(copied, i));
            pieces.push(nonce + ":visible:" + tags.length + ":");
            tags.push(visibleTag
                .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));
            copied = token.next;
        }
        i = token.next;
    }
    if (tags.length === 0) {
        return { masked: source, restore: (text) => text };
    }
    pieces.push(source.slice(copied));
    return {
        masked: pieces.join(""),
        restore: (text) => {
            for (let i = 0; i < tags.length; i++) {
                text = text.split(nonce + ":visible:" + i + ":").join(tags[i]);
            }
            return text;
        },
    };
}
function renderedHtmlHasVisibleTagAt(tagContexts, tag, source, start, sourceTagLength) {
    return tagContexts.get(tag)?.has(visibilityContextKey(source, start, start + sourceTagLength)) ?? false;
}
/** Replace HTML tag tokens without regex backtracking on comment-controlled text. */
function replaceHtmlTagTokens(source, replace) {
    const pieces = [];
    let copied = 0;
    for (let i = 0; i < source.length;) {
        if (source[i] !== "<") {
            i++;
            continue;
        }
        const token = findHtmlTagToken(source, i);
        if (!token) {
            i++;
            continue;
        }
        if (token.end >= 0) {
            pieces.push(source.slice(copied, i), replace(source.slice(i, token.next), i));
            copied = token.next;
            i = token.next;
        }
        else if (token.next > i) {
            i = token.next;
        }
        else {
            i++;
        }
    }
    pieces.push(source.slice(copied));
    return pieces.join("");
}
function isEscapedByBackslash(source, start) {
    let slashes = 0;
    for (let i = start - 1; i >= 0 && source[i] === "\\"; i--)
        slashes++;
    return slashes % 2 === 1;
}
/** Protect backslash-escaped HTML tags that GitHub renders as literal text. */
function shieldEscapedHtmlTags(source, nonce, spans) {
    return replaceHtmlTagTokens(source, (tag, start) => {
        if (!isEscapedByBackslash(source, start))
            return tag;
        const token = nonce + ":" + spans.length + ":";
        spans.push(tag);
        return token;
    });
}
function findHtmlDetailsRanges(source) {
    const ignored = mergeSourceRanges([
        ...findFencedCodeRanges(source),
        ...findMarkdownCodeSpans(source),
    ]);
    const tags = findHtmlTagRanges(source, ignored);
    const open = [];
    const ranges = [];
    for (const range of tags) {
        if (source.startsWith("<!--", range.start))
            continue;
        const tag = source.slice(range.start, range.end);
        if (/^<details(?=[\s/>])/i.test(tag) && !/\/\s*>$/.test(tag)) {
            open.push(range.start);
        }
        else if (/^<\/details\s*>$/i.test(tag) && open.length > 0) {
            const start = open.pop();
            if (open.length === 0)
                ranges.push({ start, end: range.end });
        }
    }
    if (open.length > 0)
        ranges.push({ start: open[0], end: source.length });
    return mergeSourceRanges(ranges);
}
/** Preserve raw block text whose syntax would be reinterpreted after cleanup. */
function shieldRawHtmlBlocks(source) {
    const nonce = randomBytes(6).toString("hex");
    const blocks = [];
    const ranges = findHtmlBlockRanges(source);
    const detailsRanges = findHtmlDetailsRanges(source);
    const pieces = [];
    let copied = 0;
    for (const range of ranges) {
        let block = source.slice(range.start, range.end);
        const firstLine = block.split("\n", 1)[0];
        const quote = quotePrefix(firstLine);
        const content = quote.text;
        const blockContentStart = range.start + firstLine.length - quote.text.length;
        const insideDetails = insideRanges(detailsRanges, blockContentStart);
        const tagName = content.match(/^ {0,3}<([A-Za-z][A-Za-z0-9-]*)\b/i)?.[1]?.toLowerCase();
        block = stripHtmlComments(block);
        block = block.replace(/[ \t]*<picture\b[^>]*>[\s\S]*?<\/picture\s*>/gi, "");
        block = replaceHtmlTagTokens(block, (tag) => /^<img\b/i.test(tag) ? "" : tag);
        const dangerous = escapeNestedDangerousHtml(block, quote.depth);
        block = dangerous.text;
        if (insideDetails) {
            if (dangerous.changed) {
                pieces.push(source.slice(copied, range.start), block);
                copied = range.end;
            }
            continue;
        }
        const mustShield = dangerous.changed ||
            tagName === "script" || tagName === "style" || tagName === "textarea";
        if (!mustShield && (tagName === "details" || tagName === "pre"))
            continue;
        const visibleSource = stripRenderedHtmlTags(block);
        const backtickWidths = [...visibleSource.matchAll(/`+/g)].map((match) => match[0].length);
        const hasCodeSpanSyntax = backtickWidths.some((width, index) => backtickWidths.slice(index + 1).includes(width));
        const hasMarkdownSyntax = hasCodeSpanSyntax ||
            /\[[^\]\n]+\]\((?:[^()]|\([^()]*\))*\)/.test(visibleSource) ||
            /(?:^|\n)[ \t]{0,3}(?:#{1,6}[ \t]|>[ \t]?|[-+*][ \t])/.test(visibleSource) ||
            /\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*[^*\n]+\*|_[^_\n]+_/.test(visibleSource);
        if (!mustShield && !hasMarkdownSyntax)
            continue;
        pieces.push(source.slice(copied, range.start));
        pieces.push(nonce + ":block:" + blocks.length + ":");
        blocks.push(block);
        copied = range.end;
    }
    if (blocks.length === 0) {
        return { masked: source, restore: (text) => text };
    }
    pieces.push(source.slice(copied));
    return {
        masked: pieces.join(""),
        restore: (text) => {
            for (let i = 0; i < blocks.length; i++) {
                text = text.split(nonce + ":block:" + i + ":").join(blocks[i]);
            }
            return text;
        },
    };
}
function mergeSourceRanges(ranges) {
    const sorted = ranges.filter((range) => range.end > range.start)
        .sort((a, b) => a.start - b.start || a.end - b.end);
    const merged = [];
    for (const range of sorted) {
        const previous = merged[merged.length - 1];
        if (previous && range.start < previous.end) {
            previous.end = Math.max(previous.end, range.end);
        }
        else {
            merged.push({ ...range });
        }
    }
    return merged;
}
function insideRanges(ranges, position) {
    let lo = 0;
    let hi = ranges.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (ranges[mid].start <= position)
            lo = mid + 1;
        else
            hi = mid;
    }
    const range = ranges[lo - 1];
    return !!range && position < range.end;
}
function findFencedCodeRanges(source, ignoredRanges = []) {
    const lines = source.split("\n");
    const lineStarts = [0];
    for (let i = 0; i < source.length; i++) {
        if (source[i] === "\n")
            lineStarts.push(i + 1);
    }
    const lineEndWithNewline = (index) => lineStarts[index] + lines[index].length + (index < lines.length - 1 ? 1 : 0);
    const ranges = [];
    let fence = null;
    for (let i = 0; i < lines.length; i++) {
        if (!fence && insideRanges(ignoredRanges, lineStarts[i]))
            continue;
        const quote = quotePrefix(lines[i]);
        const content = quote.text;
        let indent = 0;
        while (content[indent] === " " && indent < 4)
            indent++;
        if (fence) {
            let markerEnd = indent;
            while (content[markerEnd] === fence.marker)
                markerEnd++;
            if (quote.depth === fence.quoteDepth && indent <= 3 &&
                markerEnd - indent >= fence.width && !content.slice(markerEnd).trim()) {
                ranges.push({ start: fence.start, end: lineEndWithNewline(i) });
                fence = null;
            }
            continue;
        }
        const marker = content[indent];
        if (indent > 3 || (marker !== "`" && marker !== "~"))
            continue;
        let markerEnd = indent;
        while (content[markerEnd] === marker)
            markerEnd++;
        const width = markerEnd - indent;
        if (width < 3 || (marker === "`" && content.slice(markerEnd).includes("`")))
            continue;
        fence = { marker, width, quoteDepth: quote.depth, start: lineStarts[i] };
    }
    if (fence)
        ranges.push({ start: fence.start, end: source.length });
    return ranges;
}
const GFM_HTML_BLOCK_TAG = /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[ \t/>]|$)/i;
const GFM_RAW_HTML_BLOCK_TAG = /^ {0,3}<(pre|script|style|textarea)(?=[ \t>]|$)/i;
const BACKTICK = String.fromCharCode(96);
function findHtmlBlockRanges(source) {
    const lines = source.split("\n");
    const lineStarts = [0];
    for (let i = 0; i < source.length; i++) {
        if (source[i] === "\n")
            lineStarts.push(i + 1);
    }
    const ranges = [];
    let fence = null;
    const lineEndWithNewline = (index) => lineStarts[index] + lines[index].length + (index < lines.length - 1 ? 1 : 0);
    const lineIndexAt = (position) => {
        let lo = 0, hi = lineStarts.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (lineStarts[mid] <= position)
                lo = mid + 1;
            else
                hi = mid;
        }
        return Math.max(0, lo - 1);
    };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const quote = quotePrefix(line);
        const content = quote.text;
        const contentStart = lineStarts[i] + line.length - content.length;
        if (fence) {
            let indent = 0;
            while (content[indent] === " " && indent < 4)
                indent++;
            let markerEnd = indent;
            while (content[markerEnd] === fence.marker)
                markerEnd++;
            const closing = quote.depth === fence.quoteDepth && indent <= 3 &&
                markerEnd - indent >= fence.width && !content.slice(markerEnd).trim();
            if (closing)
                fence = null;
            continue;
        }
        let indent = 0;
        while (content[indent] === " " && indent < 4)
            indent++;
        const fenceMarker = content[indent];
        if (indent <= 3 && (fenceMarker === BACKTICK || fenceMarker === "~")) {
            let markerEnd = indent;
            while (content[markerEnd] === fenceMarker)
                markerEnd++;
            if (markerEnd - indent >= 3) {
                fence = { marker: fenceMarker, width: markerEnd - indent, quoteDepth: quote.depth };
                continue;
            }
        }
        if (!content.trim())
            continue;
        let terminator = null;
        let terminatorStart = contentStart + indent;
        if (content.startsWith("<!--", indent))
            terminator = "-->";
        else if (content.startsWith("<?", indent))
            terminator = "?>";
        else if (content.startsWith("<![CDATA[", indent))
            terminator = "]]>";
        else if (/^ {0,3}<![A-Z]/.test(content)) {
            const scan = scanHtmlTagEnd(source, contentStart + indent + 2);
            const endLine = scan.end >= 0 ? lineIndexAt(scan.end + 1) : lines.length - 1;
            ranges.push({ start: lineStarts[i], end: lineEndWithNewline(endLine) });
            i = endLine;
            continue;
        }
        if (terminator) {
            const close = source.indexOf(terminator, terminatorStart + (terminator === "-->" ? 4 : 2));
            const endLine = close >= 0 ? lineIndexAt(close + terminator.length) : lines.length - 1;
            ranges.push({ start: lineStarts[i], end: lineEndWithNewline(endLine) });
            i = endLine;
            continue;
        }
        const rawTag = GFM_RAW_HTML_BLOCK_TAG.exec(content);
        if (rawTag) {
            let endLine = lines.length - 1;
            let candidateStart = source.indexOf("</", contentStart + rawTag[0].length);
            while (candidateStart >= 0) {
                const candidateLine = lineIndexAt(candidateStart);
                if (quotePrefix(lines[candidateLine]).depth < quote.depth) {
                    endLine = Math.max(i, candidateLine - 1);
                    break;
                }
                const candidate = findExactClosingHtmlTag(source, candidateStart, rawTag[1]);
                if (candidate) {
                    endLine = lineIndexAt(candidate.next);
                    break;
                }
                candidateStart = source.indexOf("</", candidateStart + 2);
            }
            ranges.push({ start: lineStarts[i], end: lineEndWithNewline(endLine) });
            i = endLine;
            continue;
        }
        if (GFM_HTML_BLOCK_TAG.test(content)) {
            let endLine = i;
            while (endLine + 1 < lines.length) {
                const next = quotePrefix(lines[endLine + 1]);
                if (next.depth < quote.depth || !next.text.trim())
                    break;
                endLine++;
            }
            ranges.push({ start: lineStarts[i], end: lineEndWithNewline(endLine) });
            i = endLine;
            continue;
        }
        const standalone = findHtmlTagToken(source, contentStart + indent);
        if (standalone && standalone.end >= 0 &&
            indent <= 3 &&
            !source.slice(standalone.next, lineStarts[i] + line.length).trim()) {
            const previous = i > 0 ? quotePrefix(lines[i - 1]) : null;
            const beginsBlock = !previous || !previous.text.trim() || previous.depth !== quote.depth ||
                GFM_BLOCK_INTERRUPT.test(previous.text);
            if (!beginsBlock || standalone.next > lineStarts[i] + line.length)
                continue;
            let endLine = i;
            while (endLine + 1 < lines.length) {
                const next = quotePrefix(lines[endLine + 1]);
                if (next.depth < quote.depth || !next.text.trim())
                    break;
                endLine++;
            }
            ranges.push({ start: lineStarts[i], end: lineEndWithNewline(endLine) });
            i = endLine;
        }
    }
    return mergeSourceRanges(ranges);
}
function mapOutsideFencedCodeBlocks(source, transform) {
    const ranges = findFencedCodeRanges(source);
    if (ranges.length === 0)
        return transform(source);
    const pieces = [];
    let copied = 0;
    for (const range of ranges) {
        const fenceEnd = source[range.end - 1] === "\n" ? range.end - 1 : range.end;
        pieces.push(transform(source.slice(copied, range.start)));
        pieces.push(source.slice(range.start, fenceEnd));
        copied = fenceEnd;
    }
    pieces.push(transform(source.slice(copied)));
    return pieces.join("");
}
function maskFencedCodeBlocks(source, nonce, stash) {
    const ranges = findFencedCodeRanges(source);
    if (ranges.length === 0)
        return source;
    const pieces = [];
    let copied = 0;
    for (const range of ranges) {
        const fenceEnd = source[range.end - 1] === "\n" ? range.end - 1 : range.end;
        pieces.push(source.slice(copied, range.start));
        pieces.push(nonce + ":fence:" + stash.length + ":");
        stash.push(source.slice(range.start, fenceEnd));
        copied = fenceEnd;
    }
    pieces.push(source.slice(copied));
    return pieces.join("");
}
function findHtmlTagRanges(source, ignoredRanges) {
    const ignored = mergeSourceRanges(ignoredRanges);
    const ranges = [];
    let ignoredIndex = 0;
    for (let i = 0; i < source.length;) {
        while (ignoredIndex < ignored.length && ignored[ignoredIndex].end <= i)
            ignoredIndex++;
        if (ignoredIndex < ignored.length && ignored[ignoredIndex].start <= i) {
            i = ignored[ignoredIndex].end;
            continue;
        }
        if (source[i] !== "<") {
            i++;
            continue;
        }
        if (source.startsWith("<!--", i)) {
            const close = source.indexOf("-->", i + 4);
            const end = close >= 0 ? close + 3 : source.length;
            ranges.push({ start: i, end });
            i = end;
            continue;
        }
        const token = findHtmlTagToken(source, i);
        if (token?.end != null && token.end >= 0) {
            ranges.push({ start: i, end: token.next });
            i = token.next;
        }
        else if (token && token.next > i) {
            i = token.next;
        }
        else {
            i++;
        }
    }
    return ranges;
}
const GFM_BLOCK_INTERRUPT = /^ {0,3}(?:<!--|<\?|<![A-Z]|<!\[CDATA\[|<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[ \t/>]|$)|<(?:pre|script|style|textarea)(?=[ \t>]|$)|`{3,}|~{3,}|#{1,6}(?=[ \t]|$)|>[ \t]?|(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})[ \t]*$|=+[ \t]*$|-[ \t]*$|[-+*](?=[ \t]|$)|1[.)](?=[ \t]|$))/i;
const QUOTE_MARKER = /^ {0,3}>[ \t]?/;
function quotePrefix(line) {
    let cursor = 0;
    let depth = 0;
    while (cursor < line.length) {
        let marker = cursor;
        let spaces = 0;
        while (line[marker] === " " && spaces < 3) {
            marker++;
            spaces++;
        }
        if (line[marker] !== ">")
            break;
        depth++;
        cursor = marker + 1;
        if (line[cursor] === " " || line[cursor] === "\t")
            cursor++;
    }
    return { depth, text: line.slice(cursor) };
}
/** Find complete Markdown code spans in one linear pass over paragraph lines. */
function findMarkdownCodeSpans(source) {
    const spans = [];
    const htmlBlocks = findHtmlBlockRanges(source);
    let htmlBlockIndex = 0;
    const active = new Map();
    let activeQuoteDepth = null;
    let fence = null;
    let lineStart = 0;
    let ignoredHtmlTagEnd = 0;
    while (lineStart <= source.length) {
        let lineEnd = source.indexOf("\n", lineStart);
        if (lineEnd < 0)
            lineEnd = source.length;
        const line = source.slice(lineStart, lineEnd);
        const quote = quotePrefix(line);
        while (htmlBlockIndex < htmlBlocks.length && htmlBlocks[htmlBlockIndex].end <= lineStart) {
            htmlBlockIndex++;
        }
        if (htmlBlockIndex < htmlBlocks.length && htmlBlocks[htmlBlockIndex].start <= lineStart) {
            active.clear();
            activeQuoteDepth = null;
            lineStart = htmlBlocks[htmlBlockIndex].end;
            if (lineStart >= source.length)
                break;
            continue;
        }
        if (fence) {
            let indent = 0;
            while (quote.text[indent] === " " && indent < 4)
                indent++;
            let markerEnd = indent;
            while (quote.text[markerEnd] === fence.marker)
                markerEnd++;
            const closing = quote.depth === fence.quoteDepth && indent <= 3 &&
                markerEnd - indent >= fence.width && !quote.text.slice(markerEnd).trim();
            if (closing)
                fence = null;
            lineStart = lineEnd + 1;
            if (lineEnd === source.length)
                break;
            continue;
        }
        if (active.size > 0) {
            if (!line.trim()) {
                active.clear();
                activeQuoteDepth = null;
            }
            else {
                const content = quote.depth >= (activeQuoteDepth ?? 0) ? quote.text : line;
                if (quote.depth > (activeQuoteDepth ?? 0) ||
                    (quote.depth >= (activeQuoteDepth ?? 0) && !quote.text.trim()) ||
                    GFM_BLOCK_INTERRUPT.test(content)) {
                    active.clear();
                    activeQuoteDepth = null;
                }
            }
        }
        const fenceStart = quote.text.match(/^ {0,3}(`{3,}|~{3,})/);
        if (active.size === 0 && fenceStart) {
            fence = {
                marker: fenceStart[1][0],
                width: fenceStart[1].length,
                quoteDepth: quote.depth,
            };
            lineStart = lineEnd + 1;
            if (lineEnd === source.length)
                break;
            continue;
        }
        for (let i = lineStart; i < lineEnd;) {
            if (active.size === 0 && i < ignoredHtmlTagEnd) {
                i = Math.min(ignoredHtmlTagEnd, lineEnd);
                continue;
            }
            if (active.size === 0 && source[i] === "<") {
                const tag = findHtmlTagToken(source, i);
                if (tag && tag.end >= 0) {
                    ignoredHtmlTagEnd = tag.next;
                    i = Math.min(tag.next, lineEnd);
                    continue;
                }
            }
            if (source[i] !== "`") {
                i++;
                continue;
            }
            const runStart = i;
            while (source[i] === "`")
                i++;
            const runEnd = i;
            const runWidth = runEnd - runStart;
            const matchingOpener = active.get(runWidth);
            if (matchingOpener) {
                spans.push({ start: matchingOpener.start, end: runEnd });
                active.delete(runWidth);
                for (const [width, opener] of active) {
                    if (opener.start > matchingOpener.start && opener.start < runStart) {
                        active.delete(width);
                    }
                }
                if (active.size === 0)
                    activeQuoteDepth = null;
                continue;
            }
            let slashes = 0;
            for (let j = runStart - 1; j >= lineStart && source[j] === "\\"; j--)
                slashes++;
            const opener = runStart + (slashes % 2 ? 1 : 0);
            const width = runEnd - opener;
            if (width === 0)
                continue;
            if (activeQuoteDepth === null)
                activeQuoteDepth = quote.depth;
            active.set(width, { start: opener });
        }
        lineStart = lineEnd + 1;
        if (lineEnd === source.length)
            break;
    }
    spans.sort((a, b) => a.start - b.start || a.end - b.end);
    const nonOverlapping = [];
    for (const span of spans) {
        if (nonOverlapping.length > 0 && span.start < nonOverlapping[nonOverlapping.length - 1].end)
            continue;
        nonOverlapping.push(span);
    }
    return nonOverlapping;
}
function insideMarkdownCodeSpan(spans, position) {
    let lo = 0;
    let hi = spans.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (spans[mid].start <= position)
            lo = mid + 1;
        else
            hi = mid;
    }
    const span = spans[lo - 1];
    return !!span && position < span.end;
}
/** True for ASCII punctuation that GitHub Markdown permits a backslash to escape. */
function isMarkdownEscapablePunctuation(char) {
    const code = char.charCodeAt(0);
    return (code >= 0x21 && code <= 0x2f) ||
        (code >= 0x3a && code <= 0x40) ||
        (code >= 0x5b && code <= 0x60) ||
        (code >= 0x7b && code <= 0x7e);
}
/** Flatten an authored raw <code> element to the text GitHub visibly renders. */
function rawCodeElementText(source) {
    const nonce = randomBytes(6).toString("hex");
    const preserved = [];
    let protectedSource = "";
    const preserve = (text) => {
        const token = nonce + ":" + preserved.length + ":";
        preserved.push(text);
        return token;
    };
    for (let i = 0; i < source.length;) {
        if (source[i] === "\\") {
            const start = i;
            while (source[i] === "\\")
                i++;
            const slashes = i - start;
            protectedSource += "\\".repeat(Math.floor(slashes / 2));
            if (source[i] === "`") {
                if (slashes % 2) {
                    protectedSource += preserve("`");
                    i++;
                }
                // Remaining ticks, or the entire run after an even slash count, are
                // scanned as ordinary Markdown delimiters on the next iteration.
                continue;
            }
            if (i === source.length) {
                if (slashes % 2)
                    protectedSource += "\\";
                continue;
            }
            if (slashes % 2 && isMarkdownEscapablePunctuation(source[i])) {
                protectedSource += preserve(source[i++]);
            }
            else if (slashes % 2) {
                // A backslash before a non-punctuation character is visible text.
                protectedSource += "\\";
            }
            continue;
        }
        if (source[i] === "<") {
            const tag = findHtmlTagToken(source, i);
            if (tag && tag.end >= 0) {
                protectedSource += source.slice(i, tag.next);
                i = tag.next;
                continue;
            }
        }
        if (source[i] !== "`") {
            protectedSource += source[i++];
            continue;
        }
        const start = i;
        while (source[i] === "`")
            i++;
        const width = i - start;
        let close = -1;
        const blankLine = /\n[ \t]*\n/g;
        for (let j = i; j < source.length;) {
            const next = source.indexOf("`", j);
            if (next < 0)
                break;
            blankLine.lastIndex = j;
            const paragraphBreak = blankLine.exec(source);
            if (paragraphBreak && paragraphBreak.index < next)
                break;
            let end = next;
            while (source[end] === "`")
                end++;
            // Backslashes are literal inside an open code span, including before
            // the closing delimiter.
            if (end - next === width) {
                close = next;
                break;
            }
            j = end;
        }
        if (close < 0) {
            protectedSource += "`".repeat(width);
            continue;
        }
        let inner = source.slice(i, close).replace(/\r\n?/g, "\n").replace(/\n/g, " ");
        if (inner.startsWith(" ") && inner.endsWith(" ") && inner.trim()) {
            inner = inner.slice(1, -1);
        }
        protectedSource += preserve(inner);
        i = close + width;
    }
    // GitHub renders source newlines and <br> tags as visible breaks. Preserve
    // them as tokens so tag stripping and prose cleanup cannot merge the lines.
    protectedSource = replaceHtmlTagTokens(protectedSource, (tag) => {
        const next = tag[3];
        return tag.slice(0, 3).toLowerCase() === "<br" &&
            (next === ">" || next === "/" || /[\t\n\f\r ]/.test(next ?? ""))
            ? preserve("\n") : tag;
    });
    protectedSource = protectedSource.replace(/\r\n?|\n/g, () => preserve("\n"));
    let visible = stripRenderedHtmlTags(protectedSource)
        .replace(/\[((?:[^\[\]]|\[[^\]]*\])*)\]\((?:[^()]|\([^()]*\))*\)/g, "$1");
    visible = stripInlineMarkdownEmphasis(visible);
    visible = decodeHtmlEntities(visible);
    for (let i = 0; i < preserved.length; i++) {
        visible = visible.split(nonce + ":" + i + ":").join(preserved[i]);
    }
    return visible;
}
function inlineCodeDelimiterContext(source, start, end) {
    const lineStarts = [0];
    for (let i = 0; i < source.length; i++) {
        if (source[i] === "\n")
            lineStarts.push(i + 1);
    }
    const lineIndexAt = (position) => {
        let lo = 0, hi = lineStarts.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (lineStarts[mid] <= position)
                lo = mid + 1;
            else
                hi = mid;
        }
        return Math.max(0, lo - 1);
    };
    const previousParagraphBreak = source.lastIndexOf("\n\n", Math.max(0, start - 1));
    let paragraphStart = previousParagraphBreak < 0 ? 0 : previousParagraphBreak + 2;
    let line = lineIndexAt(paragraphStart);
    const startLine = lineIndexAt(start);
    for (; line < startLine; line++) {
        const lineStart = lineStarts[line];
        const lineEnd = source.indexOf("\n", lineStart);
        const text = source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd);
        if (GFM_BLOCK_INTERRUPT.test(text)) {
            paragraphStart = lineEnd < 0 ? source.length : lineEnd + 1;
        }
    }
    let paragraphEnd = source.indexOf("\n\n", end);
    if (paragraphEnd < 0)
        paragraphEnd = source.length;
    line = lineIndexAt(end);
    while (line + 1 < lineStarts.length && lineStarts[line + 1] < paragraphEnd) {
        const lineStart = lineStarts[line + 1];
        const lineEnd = source.indexOf("\n", lineStart);
        const text = source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd);
        if (GFM_BLOCK_INTERRUPT.test(text)) {
            paragraphEnd = lineStart;
            break;
        }
        line++;
    }
    return source.slice(paragraphStart, start) + source.slice(end, paragraphEnd);
}
/** Choose a code-span delimiter absent from both its text and paragraph. */
function asMarkdownCodeSpan(text, surrounding = "") {
    const usedWidths = new Set();
    for (const source of [text, surrounding]) {
        for (const match of source.matchAll(/`+/g))
            usedWidths.add(match[0].length);
    }
    let width = 1;
    while (usedWidths.has(width))
        width++;
    const delimiter = "`".repeat(width);
    const pad = text.startsWith("`") || text.endsWith("`") || text.startsWith(" ") || text.endsWith(" ");
    return `${delimiter}${pad ? " " : ""}${text}${pad ? " " : ""}${delimiter}`;
}
/**
 * Protect multiline backtick spans whose text matches an inline <code> in
 * GitHub's rendered body. Backticks inside Qodo's raw <pre> blocks, HTML
 * attributes, and HTML blocks are not necessarily Markdown code spans. The
 * full REST media type already supplies body_html, so this adds no API call.
 * If rendered HTML is unavailable, leave the existing cleaner behavior alone.
 * A span's first content fragment is mid-line; only continuation lines can
 * start an interrupting block. Quote markers and indentation on those lines
 * are removed as GitHub does before matching the rendered code text.
 */
function protectRenderedMultilineCode(s, renderedHtml) {
    s = (s || "").replace(/\r\n/g, "\n");
    const unchanged = {
        masked: s, restore: (text) => text, protectedRanges: [],
    };
    if (!renderedHtml || !s.includes("\n") || !s.includes("`"))
        return unchanged;
    const inlineCode = new Map();
    for (const match of renderedHtml.matchAll(/<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>([\s\S]*?)<\/code>/gi)) {
        if (match[1] === undefined)
            continue; // fenced or raw <pre>, not inline code
        const value = decodeRenderedCodeText(match[1]);
        inlineCode.set(value, (inlineCode.get(value) ?? 0) + 1);
    }
    if (inlineCode.size === 0)
        return unchanged;
    const markdownCodeSpans = findMarkdownCodeSpans(s);
    const htmlBlocks = findHtmlBlockRanges(s);
    const preRanges = [...s.matchAll(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi)]
        .filter((match) => !insideMarkdownCodeSpan(markdownCodeSpans, match.index ?? 0))
        .map((match) => ({ start: match.index, end: match.index + match[0].length }));
    const excluded = mergeSourceRanges([
        ...preRanges,
        ...findFencedCodeRanges(s, htmlBlocks),
        ...htmlBlocks,
    ]);
    const insideExcluded = (pos) => insideRanges(excluded, pos);
    const htmlTagRanges = findHtmlTagRanges(s, [...markdownCodeSpans, ...excluded]);
    const insideHtmlTag = (pos) => insideRanges(htmlTagRanges, pos);
    // GFM block starts that can interrupt a paragraph. The HTML element list is
    // the GFM list (including <source>, excluding <output>); the other branches
    // cover headings, thematic breaks, lists, quotes, and fenced code.
    const interruptsParagraph = GFM_BLOCK_INTERRUPT;
    const lines = s.split("\n");
    const lineStarts = [0];
    for (let i = 0; i < s.length; i++)
        if (s[i] === "\n")
            lineStarts.push(i + 1);
    const quoteInfo = lines.map((line) => {
        const { depth: explicitDepth, text } = quotePrefix(line);
        return { line, text, explicitDepth, effectiveDepth: 0 };
    });
    let lazyQuoteDepth = 0;
    for (const info of quoteInfo) {
        if (info.explicitDepth > 0) {
            info.effectiveDepth = info.explicitDepth;
            lazyQuoteDepth = info.text.trim() && !interruptsParagraph.test(info.text) ? info.explicitDepth : 0;
        }
        else if (!info.line.trim()) {
            lazyQuoteDepth = 0;
        }
        else if (lazyQuoteDepth > 0 && !interruptsParagraph.test(info.line)) {
            info.effectiveDepth = lazyQuoteDepth;
        }
        else {
            lazyQuoteDepth = 0;
        }
    }
    const lineIndexAt = (pos) => {
        let lo = 0, hi = lineStarts.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (lineStarts[mid] <= pos)
                lo = mid + 1;
            else
                hi = mid;
        }
        return Math.max(0, lo - 1);
    };
    const stripQuoteDepth = (line, depth) => {
        let text = line;
        for (let q = 0; q < depth; q++) {
            const marker = QUOTE_MARKER.exec(text);
            if (!marker)
                break;
            text = text.slice(marker[0].length);
        }
        return text;
    };
    const nonce = randomBytes(6).toString("hex");
    const stash = [];
    const protectedRanges = [];
    const parts = [];
    let copied = 0;
    // Next paragraph break at or after the scan position. The scan only moves
    // forward, so one regex pass over the body serves every opener.
    const blank = /\n[ \t]*\n/g;
    let boundary = -1;
    for (let i = 0; i < s.length;) {
        if (s[i] !== "`") {
            i++;
            continue;
        }
        let start = i;
        while (s[i] === "`")
            i++;
        let slashes = 0;
        for (let j = start - 1; j >= 0 && s[j] === "\\"; j--)
            slashes++;
        if (slashes % 2)
            start++; // the escaped backtick is literal text
        const width = i - start;
        if (width === 0 || insideExcluded(start))
            continue;
        if (boundary < i) {
            blank.lastIndex = i;
            boundary = blank.exec(s)?.index ?? s.length;
        }
        let close = -1;
        for (let j = i; j < boundary;) {
            const next = s.indexOf("`", j);
            if (next < 0 || next >= boundary)
                break;
            let end = next;
            while (s[end] === "`")
                end++;
            if (end - next === width) {
                close = next;
                break;
            }
            j = end;
        }
        if (close < 0)
            continue;
        const content = s.slice(i, close);
        if (insideExcluded(close))
            continue;
        // Even an unprotected valid single-line span consumes its closer. If the
        // closer is scanned again as an opener it can steal another rendered code
        // occurrence and leave a later confirmed span exposed.
        if (!content.includes("\n")) {
            i = close + width;
            continue;
        }
        const openerLine = lineIndexAt(start);
        const depth = quoteInfo[openerLine]?.effectiveDepth ?? 0;
        const [first, ...rest] = content.split("\n");
        let quoteMismatch = false;
        const continuation = rest.map((line, offset) => {
            const info = quoteInfo[openerLine + offset + 1];
            if (!info)
                return line;
            if (depth > 0 && info.explicitDepth === 0 && info.effectiveDepth !== depth)
                quoteMismatch = true;
            return depth > 0 ? stripQuoteDepth(line, depth) : line;
        });
        if (quoteMismatch)
            continue;
        if (continuation.some((line) => interruptsParagraph.test(line)))
            continue;
        // GitHub removes continuation-line indentation when rendering an inline
        // code span, then turns each line break into one space.
        let visible = [first, ...continuation.map((line) => line.replace(/^[ \t]+/, ""))].join(" ");
        if (visible.startsWith(" ") && visible.endsWith(" ") && visible.trim()) {
            visible = visible.slice(1, -1);
        }
        if (insideHtmlTag(start)) {
            i = close + width;
            continue;
        }
        const visibleKey = codeTextMatchKey(visible);
        const remaining = inlineCode.get(visibleKey) ?? 0;
        if (remaining === 0) {
            i = close + width;
            continue;
        }
        inlineCode.set(visibleKey, remaining - 1);
        parts.push(s.slice(copied, start), `${nonce}:${stash.length}:`);
        stash.push(s.slice(start, close + width));
        protectedRanges.push({ start, end: close + width });
        copied = close + width;
        i = copied;
    }
    if (stash.length === 0)
        return unchanged;
    parts.push(s.slice(copied));
    return {
        masked: parts.join(""),
        protectedRanges,
        restore: (text) => text.replace(new RegExp(`${nonce}:(\\d+):`, "g"), (token, index) => stash[Number(index)] ?? token),
    };
}
/**
 * Line-level filter that only sees PROSE lines — every line inside a fenced
 * code block is kept unconditionally. A code/diff line that happens to look
 * like bot noise (a literal "[!NOTE]", a quoted "Thanks for using…" string)
 * must never be dropped from inside a fence.
 */
function filterProseLines(s, keep) {
    return mapOutsideFencedCodeBlocks(s, (part) => part.split("\n").filter(keep).join("\n"));
}
// <details> summaries that are bot process/promo furniture — the whole block
// is dropped. Everything NOT matched here is review substance (qodo findings
// with their diffs, CodeRabbit nitpicks / proposed fixes / committable
// suggestions) and is UNWRAPPED instead: collapsed-but-present on the PR page
// is still information, and dropping it loses real diffs (the #23 class).
// Matched against the summary text lowercased with leading emoji stripped.
const DETAILS_FURNITURE = [
    /^walkthrough$/, /^share$/, /^tips$/, /finishing touches/,
    /^generate unit tests/, /^generate docstrings/,
    /pre-merge checks/, /^passed checks/, /^action performed/, /^context used/,
    /prompt for all review comments/, /^prompt for ai agents/, /^autofix/,
    /^review info/, /^run configuration/, /^commits\b/,
    /^files selected for processing/, /^files skipped/, /^files not reviewed/,
    /^show a summary per file/, /^analysis chain/, /^tools$/,
    /^issues\b.*issues\s*$/, /^metrics\b.*(complexity|duplication)/,
    /about codex/, /reply\s+"?\s*fix it for me/,
];
/**
 * Selective <details> handling. The PR page renders every <details> block as a
 * collapsible the reader can open — its content IS shown in the UI. Bots hide
 * two very different things in them:
 *   furniture — walkthroughs, share links, run config, lint-tool dumps …
 *   substance — qodo findings (description/code/evidence/agent-prompt, each
 *               with real diffs), CodeRabbit nitpick findings, proposed fixes.
 * Furniture blocks are dropped whole. Substance blocks are unwrapped: the
 * summary becomes a bold caption and the inner content (fences intact) stays.
 *
 * Blockquote-prefixed structures (qodo nests `> <details open>` with `>`-
 * prefixed fences inside) are de-quoted first so their diffs unwrap as real
 * fences instead of quoted text.
 *
 * Runs under maskedTransform: a fence that merely SHOWS <details> syntax is
 * masked away and survives; kept fences travel through as inert tokens.
 */
function processDetailsBlocks(s, findingHeader) {
    // De-quote blockquoted <details> regions (line-wise, one `>` level).
    {
        const lines = s.split("\n");
        let depth = 0;
        for (let i = 0; i < lines.length; i++) {
            const un = lines[i].replace(/^[ \t]*>[ \t]?/, "");
            const opens = (un.match(/<details\b/gi) || []).length;
            const closes = (un.match(/<\/details>/gi) || []).length;
            const inBlock = depth > 0 || opens > 0;
            if (inBlock && /^[ \t]*>/.test(lines[i]))
                lines[i] = un;
            depth = Math.max(0, depth + opens - closes);
        }
        s = lines.join("\n");
    }
    return maskedTransform(s, (m) => {
        // Innermost-first so nested blocks (qodo findings) resolve outward. The
        // summary capture is tempered — it may not cross </summary> or a nested
        // <details — so backtracking can never merge an outer summary with an
        // inner one (which would mis-classify and swallow real content).
        const re = /<details\b[^>]*>\s*(?:<summary>((?:(?!<\/summary>|<details\b)[\s\S])*?)<\/summary>)?((?:(?!<details\b)[\s\S])*?)<\/details>/i;
        let guard = 0;
        while (guard++ < 400) {
            const match = re.exec(m);
            if (!match)
                break;
            const whole = match[0];
            const summaryHtml = match[1] || "";
            const content = match[2] || "";
            const summaryText = replaceHtmlTagTokens(summaryHtml, (tag) => /^<br\b/i.test(tag) ? " " : tag);
            const plain = stripRenderedHtmlTags(summaryText)
                .replace(/\\\./g, ".")
                .replace(/\s+/g, " ")
                .trim();
            // Classification key: lowercase, emoji/symbols removed — bots decorate
            // furniture summaries with icons (ℹ️, ⚙️, 🪄 …) that must not defeat
            // the pattern match. (ℹ is even \p{L}, so a leading-symbol strip fails.)
            const key = plain.toLowerCase().replace(/[^a-z0-9 ()\/"'.,:;!?\-]/g, "").replace(/\s+/g, " ").trim();
            const isFurniture = DETAILS_FURNITURE.some((p) => p.test(key));
            let caption = plain ? `**${plain.replace(/\*\*/g, "")}**` : "";
            // A numbered finding (qodo's "1. Verbose edit success messages …") is a
            // review comment in its own right — give it the same commenter header
            // every other comment gets, so findings read like the rest of the render
            // instead of an invented caption style.
            if (findingHeader && /^\d+\.\s/.test(key)) {
                caption = `${findingHeader}\n\n${caption}`;
            }
            const inner = content.trim();
            const replacement = isFurniture ? "" : `${caption}\n\n${inner}\n`;
            m = m.slice(0, match.index) + replacement + m.slice(match.index + whole.length);
        }
        return m;
    });
}
/** The text of `s` with fenced-block CONTENT removed — for scanning passes
 *  (e.g. severity extraction) that must not read code as prose. */
function proseOnly(s) {
    const ranges = findFencedCodeRanges(s);
    if (ranges.length === 0)
        return s;
    const pieces = [];
    let copied = 0;
    for (const range of ranges) {
        pieces.push(s.slice(copied, range.start), "\n");
        copied = range.end;
    }
    pieces.push(s.slice(copied));
    return pieces.join("");
}
/** Lazy, cached local-repo reader for numberAnnotatedDiffFences. */
function makeFenceNumberCtx(gitRoot, baseSha, headSha) {
    const headCache = new Map();
    const diffCache = new Map();
    return {
        headLines(path) {
            if (!headCache.has(path))
                headCache.set(path, readBlobLines(gitRoot, `${headSha}:${path}`));
            return headCache.get(path);
        },
        diffRows(path) {
            if (!diffCache.has(path)) {
                let rows;
                try {
                    const diffText = execFileSync("git", ["diff", baseSha, headSha, "--", path], { cwd: gitRoot, encoding: "utf-8", timeout: GIT_LOCAL_TIMEOUT,
                        stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).toString();
                    rows = [];
                    // Parse every hunk (parseHunkHeader stops at the first, so walk).
                    const lines = diffText.split("\n");
                    for (let i = 0; i < lines.length; i++) {
                        const h = lines[i].match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
                        if (!h)
                            continue;
                        let oldNum = parseInt(h[1], 10), newNum = parseInt(h[2], 10);
                        for (let j = i + 1; j < lines.length && !lines[j].startsWith("@@"); j++) {
                            const l = lines[j];
                            if (l.startsWith("-"))
                                rows.push({ oldNum: oldNum++, newNum: null, marker: "-", content: l.slice(1) });
                            else if (l.startsWith("+"))
                                rows.push({ oldNum: null, newNum: newNum++, marker: "+", content: l.slice(1) });
                            else if (l.startsWith(" "))
                                rows.push({ oldNum: oldNum++, newNum: newNum++, marker: " ", content: l.slice(1) });
                            else if (l.startsWith("\\"))
                                continue; // "\ No newline at end of file"
                            else
                                break; // next file header
                        }
                    }
                }
                catch {
                    rows = undefined;
                }
                diffCache.set(path, rows);
            }
            return diffCache.get(path);
        },
    };
}
function numberAnnotatedDiffFences(s, ctx, anchor) {
    const parts = s.split(/(```[\s\S]*?```)/g);
    for (let i = 1; i < parts.length; i += 2) {
        const fence = parts[i];
        const m = fence.match(/^```diff[ \t]*\n([\s\S]*?)\n?```$/);
        if (!m)
            continue;
        const bodyLines = m[1].split("\n");
        if (bodyLines.some((l) => /^\s*\d+ [+\- ]/.test(l)))
            continue; // already numbered
        // Location annotations, two bot dialects:
        //   qodo       — `path[R496-504]` directly in the preceding prose
        //   coderabbit — `139-143`: at the finding start, with the file named in
        //                a `**path/to/file.py (N)**` group header further up
        let path = null;
        let annStart = null;
        const qodoAnns = [...parts[i - 1].matchAll(/`([^`\n\[]+)\[R?(\d+)(?:-R?\d+)?\]`/g)];
        if (qodoAnns.length > 0) {
            path = qodoAnns[qodoAnns.length - 1][1].trim();
            annStart = parseInt(qodoAnns[qodoAnns.length - 1][2], 10);
        }
        else {
            const crAnns = [...parts[i - 1].matchAll(/`(\d+)(?:-\d+)?`\s*:/g)];
            if (crAnns.length > 0) {
                annStart = parseInt(crAnns[crAnns.length - 1][1], 10);
                // Nearest preceding **path (N)** header — search all prose before the
                // fence (group headers can sit several findings up).
                const before = parts.slice(0, i).join("");
                const heads = [...before.matchAll(/\*\*([^*\n]+?)\s*\(\d+\)\*\*/g)]
                    .map((h) => h[1].trim())
                    .filter((p) => /[\/.]/.test(p) && !/\s/.test(p));
                if (heads.length > 0)
                    path = heads[heads.length - 1];
            }
        }
        // Inline review comments carry their location as the thread anchor
        // (path + commented line) rather than in prose — use it as the fallback.
        if ((path == null || annStart == null) && anchor && anchor.line != null) {
            path = path ?? anchor.path;
            annStart = annStart ?? anchor.line;
        }
        if (path == null || annStart == null)
            continue;
        const rows = bodyLines.map((l) => {
            if (l.startsWith("-"))
                return { oldNum: null, newNum: null, marker: "-", content: l.slice(1) };
            if (l.startsWith("+"))
                return { oldNum: null, newNum: null, marker: "+", content: l.slice(1) };
            const content = l.startsWith(" ") ? l.slice(1) : l;
            return { oldNum: null, newNum: null, marker: " ", content };
        });
        // Two fence flavors, distinguished by which side exists in the HEAD blob:
        //   PR diff (qodo)            — context+additions are the head file
        //   suggestion (coderabbit)   — context+deletions are the head file
        // Align whichever side actually matches the blob; number that side from
        // the verified position and count the other side alongside.
        const rightContents = rows.filter((r) => r.marker !== "-").map((r) => r.content);
        const leftContents = rows.filter((r) => r.marker !== "+").map((r) => r.content);
        const hl = ctx?.headLines(path);
        const alignAt = (contents) => {
            if (!hl || contents.length === 0)
                return null;
            const matchesAt = (w) => {
                if (w < 1 || w - 1 + contents.length > hl.length)
                    return false;
                for (let k = 0; k < contents.length; k++) {
                    if (hl[w - 1 + k] !== contents[k])
                        return false;
                }
                return true;
            };
            for (let d = 0; d <= 300; d++) {
                for (const w of d === 0 ? [annStart] : [annStart - d, annStart + d]) {
                    if (matchesAt(w))
                        return w;
                }
            }
            return null;
        };
        const rightStart = alignAt(rightContents);
        const leftStart = rightStart == null ? alignAt(leftContents) : null;
        if (leftStart != null) {
            // Suggestion flavor: old side (context+deletions) is the head file.
            let oldNum = leftStart;
            let newNum = leftStart;
            for (const r of rows) {
                if (r.marker === "-") {
                    r.oldNum = oldNum++;
                }
                else if (r.marker === "+") {
                    r.newNum = newNum++;
                }
                else {
                    r.oldNum = oldNum++;
                    r.newNum = newNum;
                    newNum++;
                }
            }
        }
        else {
            // PR-diff flavor (or no local verification — trust the annotation).
            let newNum = rightStart ?? annStart;
            const drows = rows.some((r) => r.marker === "-") ? ctx?.diffRows(path) : undefined;
            for (const r of rows) {
                if (r.marker === "-") {
                    // Old-file number from the real diff: the matching deletion row
                    // nearest to where we are in new-file space. Blank when unresolvable.
                    if (drows) {
                        let best = null;
                        for (const d of drows) {
                            if (d.marker !== "-" || d.content !== r.content || d.oldNum == null)
                                continue;
                            if (best === null || Math.abs(d.oldNum - newNum) < Math.abs(best.oldNum - newNum))
                                best = d;
                        }
                        if (best)
                            r.oldNum = best.oldNum;
                    }
                }
                else {
                    r.newNum = newNum;
                    if (r.marker === " ")
                        r.oldNum = newNum;
                    newNum++;
                }
            }
        }
        parts[i] = "```diff\n" + renderNumberedRows(rows).join("\n") + "\n```";
    }
    return parts.join("");
}
/** A reference-definition line whose target is URL-shaped (`scheme://…`,
 *  `mailto:`/`tel:`, `<…>`, or starting with `/`, `./`, `#`). Footnotes
 *  (`[^1]: …`) excluded.
 *  Prose that merely looks reference-like (`[ERROR]: timeout`) does NOT match
 *  because `timeout` is not URL-shaped. */
/** Parse one URL-shaped reference definition without a backtracking regex. */
function parseLinkDefinitionLine(line) {
    let i = 0;
    while (line[i] === " " || line[i] === "\t")
        i++;
    if (line[i] !== "[")
        return null;
    const labelStart = ++i;
    if (line[i] === "^")
        return null;
    const labelEnd = line.indexOf("]", i);
    if (labelEnd < 0 || labelEnd === labelStart || line.slice(labelEnd, labelEnd + 2) !== "]:")
        return null;
    const label = line.slice(labelStart, labelEnd);
    i = labelEnd + 2;
    while (line[i] === " " || line[i] === "\t")
        i++;
    if (line[i] === "<") {
        const close = line.indexOf(">", i + 1);
        if (close < 0)
            return null;
        i = close + 1;
    }
    else {
        const targetStart = i;
        while (i < line.length && line[i] !== " " && line[i] !== "\t")
            i++;
        if (i === targetStart)
            return null;
        const target = line.slice(targetStart, i);
        const lower = target.toLowerCase();
        const schemeEnd = target.indexOf("://");
        const isScheme = schemeEnd > 0 && schemeEnd + 3 < target.length &&
            /^[a-z][a-z0-9+.-]*$/i.test(target.slice(0, schemeEnd));
        const isMailOrTel = (lower.startsWith("mailto:") && target.length > 7) ||
            (lower.startsWith("tel:") && target.length > 4);
        const isRelative = /^[./#]/.test(target);
        if (!isScheme && !isMailOrTel && !isRelative)
            return null;
    }
    while (line[i] === " " || line[i] === "\t")
        i++;
    if (i < line.length) {
        const quote = line[i];
        if (quote === "\"" || quote === "'") {
            const close = line.indexOf(quote, i + 1);
            if (close < 0)
                return null;
            i = close + 1;
        }
        else if (quote === "(") {
            const close = line.indexOf(")", i + 1);
            if (close < 0)
                return null;
            i = close + 1;
        }
        else
            return null;
        while (line[i] === " " || line[i] === "\t")
            i++;
    }
    return i === line.length ? label : null;
}
function forEachLinkDefinition(text, visit) {
    for (let start = 0; start < text.length;) {
        const newline = text.indexOf("\n", start);
        const end = newline < 0 ? text.length : newline;
        const label = parseLinkDefinitionLine(text.slice(start, end));
        if (label !== null)
            visit(label);
        start = newline < 0 ? text.length : newline + 1;
    }
}
function stripLinkDefinitionLines(text) {
    const pieces = [];
    let copied = 0;
    for (let start = 0; start < text.length;) {
        const newline = text.indexOf("\n", start);
        const lineEnd = newline < 0 ? text.length : newline;
        if (parseLinkDefinitionLine(text.slice(start, lineEnd)) !== null) {
            pieces.push(text.slice(copied, start));
            copied = newline < 0 ? text.length : newline + 1;
        }
        start = newline < 0 ? text.length : newline + 1;
    }
    pieces.push(text.slice(copied));
    return pieces.join("");
}
/**
 * Markdown link/image debris removal — the web→markdown translation artifacts
 * that carry no PR meaning. Fence and inline-code contents are protected
 * internally (via transformProse); call it on the whole body.
 *
 * What goes, and why:
 *   - Images (`![alt](url)`, defined `![alt][ref]`) — removed completely, alt
 *     text included. Badges, mascots, screenshots: none of it helps a reader
 *     address the PR.
 *   - Angle autolinks (`<https://…>`, `<mailto:…>`) — pure translation debris;
 *     the canonical "link populated by the webpage→markdown translation".
 *   - Empty links (`[](url)`) — nothing visible to keep.
 *   - Inline links (`[text](url)`) — unwrapped to `text`. The visible words
 *     are content; the target is web furniture.
 *   - Reference links (`[text][ref]`) — unwrapped to `text`, but ONLY when
 *     `[ref]: url` is defined in the body (GitHub's own rendering rule); their
 *     URL-shaped definition lines are removed.
 *
 * What stays, deliberately:
 *   - Bare URLs the author typed in prose (`see https://example.com`) — a URL
 *     standing as text is the content being discussed.
 *   - Footnotes (`[^1]`, `[^1]: …`) — prose, not link plumbing.
 *   - Bracket pairs without a matching definition (`arr[1][2]`, `[ERROR]: x`)
 *     — GitHub shows them literally, so we keep them literally.
 */
function stripInlineLinkTargets(source, depth = 0) {
    if (depth >= 64)
        return source;
    const escaped = new Uint8Array(source.length);
    for (let i = 0; i < source.length;) {
        if (source[i] !== "\\") {
            i++;
            continue;
        }
        const start = i;
        while (source[i] === "\\")
            i++;
        if ((i - start) % 2 === 1 && i < source.length)
            escaped[i] = 1;
    }
    const matchingBracket = new Int32Array(source.length);
    matchingBracket.fill(-1);
    const openBrackets = [];
    for (let i = 0; i < source.length; i++) {
        if (source[i] === "[" && !escaped[i])
            openBrackets.push(i);
        else if (source[i] === "]" && !escaped[i] && openBrackets.length > 0) {
            matchingBracket[openBrackets.pop()] = i;
        }
    }
    const matchingParen = new Int32Array(source.length);
    matchingParen.fill(-1);
    const openParens = [];
    for (let i = 0; i < source.length; i++) {
        if (source[i] === "(" && !escaped[i])
            openParens.push(i);
        else if (source[i] === ")" && !escaped[i] && openParens.length > 0) {
            matchingParen[openParens.pop()] = i;
        }
    }
    const pieces = [];
    let copied = 0;
    for (let i = 0; i < source.length;) {
        const image = source[i] === "!" && !escaped[i] &&
            source[i + 1] === "[" && !escaped[i + 1];
        const bracketStart = i + (image ? 1 : 0);
        if (source[bracketStart] !== "[" || escaped[bracketStart]) {
            i++;
            continue;
        }
        const labelStart = bracketStart + 1;
        const labelEnd = matchingBracket[bracketStart] ?? -1;
        if (labelEnd < labelStart || source[labelEnd + 1] !== "(" || escaped[labelEnd + 1]) {
            i++;
            continue;
        }
        const targetEnd = matchingParen[labelEnd + 1] ?? -1;
        if (targetEnd < 0) {
            i++;
            continue;
        }
        const label = stripInlineLinkTargets(source.slice(labelStart, labelEnd), depth + 1);
        let containsNestedLink = false;
        if (!image) {
            for (let nested = labelStart; nested < labelEnd; nested++) {
                if (source[nested] !== "[" || escaped[nested] || source[nested - 1] === "!")
                    continue;
                const nestedLabelEnd = matchingBracket[nested] ?? -1;
                if (nestedLabelEnd <= nested || nestedLabelEnd >= labelEnd ||
                    source[nestedLabelEnd + 1] !== "(")
                    continue;
                const nestedTargetEnd = matchingParen[nestedLabelEnd + 1] ?? -1;
                if (nestedTargetEnd >= 0 && nestedTargetEnd < labelEnd) {
                    containsNestedLink = true;
                    break;
                }
            }
        }
        if (containsNestedLink) {
            const outerTarget = source.slice(labelEnd + 2, targetEnd);
            pieces.push(source.slice(copied, i), `\\[${label}\\](${outerTarget})`);
        }
        else if (image || label.trim() === "") {
            let removalStart = i;
            while (removalStart > copied && /[ \t]/.test(source[removalStart - 1]))
                removalStart--;
            pieces.push(source.slice(copied, removalStart));
        }
        else {
            pieces.push(source.slice(copied, i), label);
        }
        copied = targetEnd + 1;
        i = copied;
    }
    pieces.push(source.slice(copied));
    return pieces.join("");
}
function stripLinkDebris(body, shieldUnverifiedMultilineTags = true) {
    // Pass 1 — collect defined reference labels (CommonMark matches labels
    // case-insensitively). Collected from prose only, so a definition-shaped
    // line inside a code example doesn't activate unwrapping.
    const defined = new Set();
    mapOutsideFencedCodeBlocks(body, (part) => {
        forEachLinkDefinition(part, (label) => defined.add(label.trim().toLowerCase()));
        return part;
    });
    // Pass 2 — transform prose segments.
    return transformProse(body, (seg) => {
        let s = seg;
        // Inline images and links use a forward scan with precomputed bracket and
        // parenthesis matches to keep comment-controlled input linear.
        s = stripInlineLinkTargets(s);
        // Reference-style images — removed only when their definition exists.
        s = s.replace(/[ \t]*!\[([^\]]*)\]\[([^\]]*)\]/g, (full, alt, ref) => {
            const label = (ref || alt).trim().toLowerCase();
            return defined.has(label) ? "" : full;
        });
        // Angle autolinks — `<https://…>` / `<http://…>` / `<mailto:…>`.
        s = s.replace(/[ \t]*<(?:https?|mailto):[^>\s]*>/gi, "");
        // Reference links — unwrap only when defined (`[text][ref]`, `[text][]`).
        s = s.replace(/\[([^\]]+)\]\[([^\]]*)\]/g, (full, text, ref) => {
            const label = (ref || text).trim().toLowerCase();
            return defined.has(label) ? text : full;
        });
        // Remove the URL-shaped definition lines themselves (+ their newline).
        s = stripLinkDefinitionLines(s);
        return s;
    }, shieldUnverifiedMultilineTags);
}
/**
 * Strip the promotional / UI cruft bots inject into comment bodies so the
 * printout reads like clean prose: HTML comments, badge/mascot images,
 * social-share link lists, and CodeRabbit's "Tips"/"Share" <details> footers.
 *
 * Content policy (the contract this function serves):
 *   KEEP  — every word a reader sees on the PR page: prose (byte-faithful,
 *           never escaped or reflowed), link TEXT, bare URLs the author typed,
 *           file paths, identifiers, fenced code and diff material (untouched).
 *   DROP  — web furniture only: link TARGETS, angle autolinks `<https://…>`
 *           produced by the page→markdown translation, images entirely,
 *           HTML comments, collapsed bot boilerplate, share/promo/status
 *           lines, and whole comments that are nothing but promotion.
 */
export function cleanCommentBody(raw, findingHeader, renderedText, renderedHtml) {
    let s = (raw || "").replace(/\r\n/g, "\n");
    const multilineCodeNonce = randomBytes(6).toString("hex");
    const multilineCodeHtml = [];
    const renderedVisibleText = renderedHtml == null
        ? "" : renderedHtmlVisibleText(renderedHtml);
    const renderedTagContexts = visibleTagContexts(renderedVisibleText);
    const codePreflight = protectRenderedMultilineCode(s, renderedHtml);
    const renderedVisibleTags = shieldRenderedVisibleTags(s, renderedTagContexts, codePreflight.protectedRanges);
    s = renderedVisibleTags.masked;
    const rawHtmlBlocks = shieldRawHtmlBlocks(s);
    s = rawHtmlBlocks.masked;
    const protectedCode = protectRenderedMultilineCode(s, renderedHtml);
    s = protectedCode.masked;
    // With GitHub HTML available, the outer mask already protects confirmed
    // inline code. Do not shield tags in backtick pairs GitHub rendered as HTML.
    const transformCommentProse = (value, fn, convertRawCodeElements = false, protectQuotedTagGreaterThan = true) => {
        let input;
        const rawCodeNonce = randomBytes(6).toString("hex");
        const rawCodeStash = [];
        if (convertRawCodeElements) {
            input = mapOutsideFencedCodeBlocks(value, (part) => {
                const markdownCodeSpans = findMarkdownCodeSpans(part);
                return replaceRawCodeElements(part, markdownCodeSpans, (_match, inner, start) => {
                    const visible = rawCodeElementText(inner);
                    if (!visible.trim())
                        return visible;
                    const leadingLength = visible.length - visible.trimStart().length;
                    const trailingLength = visible.length - visible.trimEnd().length;
                    const leading = visible.slice(0, leadingLength);
                    const trailing = visible.slice(visible.length - trailingLength);
                    const text = visible.slice(leadingLength, visible.length - trailingLength);
                    if (text.includes("\n")) {
                        const html = "<code>" + text.split("\n").map(escapeCodeHtmlText).join("<br>") + "</code>";
                        const token = multilineCodeNonce + ":html:" + multilineCodeHtml.length + ":";
                        multilineCodeHtml.push(html);
                        return leading + token + trailing;
                    }
                    const context = inlineCodeDelimiterContext(part, start, start + _match.length);
                    return leading + asMarkdownCodeSpan(text, context) + trailing;
                });
            });
        }
        else {
            // Prose-only cleanup must not edit raw HTML code content. That content is
            // flattened to visible text at the dedicated HTML-to-Markdown pass below.
            input = mapOutsideFencedCodeBlocks(value, (part) => {
                const markdownCodeSpans = findMarkdownCodeSpans(part);
                return replaceRawCodeElements(part, markdownCodeSpans, (match) => {
                    const token = rawCodeNonce + ":" + rawCodeStash.length + ":";
                    rawCodeStash.push(match);
                    return token;
                });
            });
        }
        let output = transformProse(input, fn, renderedHtml == null, protectQuotedTagGreaterThan);
        for (let i = 0; i < rawCodeStash.length; i++) {
            output = output.split(rawCodeNonce + ":" + i + ":").join(rawCodeStash[i]);
        }
        return output;
    };
    // HTML comments (bot metadata markers) — invisible on the rendered PR page.
    // Masked, not split: a multi-line comment may legitimately span a fence
    // (removed whole), while a code example SHOWING `<!-- … -->` is protected.
    s = maskedTransform(s, (m) => m.replace(/<!--[\s\S]*?-->/g, ""));
    // <details> blocks — selective. The PR page shows these as collapsibles and
    // MANY carry real review substance (qodo findings with their diffs,
    // CodeRabbit nitpick findings / committable suggestions / proposed fixes).
    // Deleting them all loses that data, so processDetailsBlocks keeps and
    // unwraps content-bearing blocks and drops only known bot furniture
    // (walkthroughs, share, run config, lint-tool dumps …). See its contract.
    s = processDetailsBlocks(s, findingHeader);
    // Some bots double-escape newlines (literal "\n") in prose. Turn them into
    // real line breaks — but never inside fenced code blocks or inline code
    // spans, where "\n" is literal code.
    s = transformCommentProse(s, (seg) => seg.replace(/\\n/g, "\n"));
    // Raw-HTML images — removed completely (badges, mascots, screenshots).
    // Fence-guarded: a code example SHOWING an <img> tag keeps it.
    s = transformCommentProse(s, (seg) => seg
        .replace(/[ \t]*<picture>[\s\S]*?<\/picture>/gi, "")
        .replace(/[ \t]*<img\b[^>]*>/gi, ""));
    // Qodo wraps finding prose in <pre> hard-wrapped at ~100 columns. The UI
    // shows it as one flowing block; in markdown those mid-sentence newlines
    // read as broken paragraphs. Reflow: single newlines inside <pre> become
    // spaces, blank-line paragraph breaks survive. (The <pre> tags themselves
    // are stripped later with the other stray tags.) Fence/inline-code content
    // is protected by transformProse.
    s = transformCommentProse(s, (seg) => seg.replace(/<pre>\s*([\s\S]*?)\s*<\/pre>/gi, (_m, inner) => "\n" + inner.replace(/([^\n])\n(?!\n)/g, "$1 ") + "\n"));
    // Light HTML → Markdown so bot summaries stay readable. The <a> unwrap
    // keeps the visible text and drops the target — link text is content,
    // the URL is web furniture. All fence-guarded.
    const emphasize = (marker) => (_match, _tag, inner) => {
        const core = inner.trim();
        if (!core)
            return inner;
        const lead = inner.slice(0, inner.length - inner.trimStart().length);
        const trail = inner.slice(inner.trimEnd().length);
        return `${lead}${marker}${core}${marker}${trail}`;
    };
    s = transformCommentProse(s, (seg) => seg
        .replace(/[ \t]*<a\b[^>]*>\s*<\/a>/gi, "")
        .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, "$1")
        .replace(/<(?:b|strong)\b[^>]*>\s*<(?:i|em)\b[^>]*>([\s\S]*?)<\/(?:i|em)>\s*<\/(?:b|strong)>/gi, (_m, x) => "`" + x.replace(/<[^>]+>/g, "").replace(/`/g, "").trim() + "`")
        .replace(/<(?:i|em)\b[^>]*>\s*<(?:b|strong)\b[^>]*>([\s\S]*?)<\/(?:b|strong)>\s*<\/(?:i|em)>/gi, (_m, x) => "`" + x.replace(/<[^>]+>/g, "").replace(/`/g, "").trim() + "`")
        .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, emphasize("**"))
        .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, emphasize("*"))
        .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_m, _level, x) => `\n**${x.trim()}**\n`)
        .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, x) => `- ${x.trim()}\n`)
        .replace(/<br\s*\/?>/gi, "\n"), true);
    // Strip any remaining stray tags but keep their inner text. Fence-guarded.
    // `pre` is included: Qodo wraps finding prose in <pre>…</pre>, which we want
    // as plain prose (its inner <b><i>identifiers</i></b> are already inline code
    // by this point), NOT a literal code block.
    s = transformCommentProse(s, (seg) => seg.replace(/<\/?(?:details|summary|div|span|sub|sup|p|pre|kbd|samp|blockquote|ul|ol|li|h[1-6]|code|strong|b|em|i|hr|abbr|small|table|thead|tbody|tr|td|th)\b[^>]*>/gi, ""));
    // Un-escape bot-escaped leading list markers ("1\." → "1.") so numbered
    // findings (Qodo) read as real markdown instead of backslash noise.
    // Line-anchored to the leading number, so mid-prose escaped periods are safe.
    s = transformCommentProse(s, (seg) => seg.replace(/^(\s*\d+)\\\.(\s)/gm, "$1.$2"));
    // Line-level removal of pure marketing / bot-status noise (ignoring any
    // leading blockquote `>` prefix).
    //
    // ORDERING CONTRACT: dropLine runs BEFORE stripLinkDebris. The share-spam
    // pattern below identifies its line BY the markdown link target — unwrapping
    // links first would blind it and leak "Share this:" prose into the output.
    const dropLine = (line) => {
        const t = line.replace(/^>+\s?/, "").trim();
        if (/\[[^\]]*\]\([^)]*(?:twitter\.com\/intent|x\.com\/intent|mastodon\.[^/]+\/share|reddit\.com\/submit|linkedin\.com\/sharing)/i.test(t))
            return true;
        if (/^\[!(?:note|tip|important|warning|caution)\]$/i.test(t))
            return true;
        if (/^copilot uses ai\.?\s*check for mistakes\.?$/i.test(t))
            return true;
        if (/^view reviewed changes\s*>?$/i.test(t))
            return true;
        if (/thanks for using \[?coderabbit/i.test(t))
            return true;
        if (/comment\s+`?@coderabbitai/i.test(t))
            return true;
        if (/more reviews will be available in/i.test(t))
            return true;
        if (/run out of usage credits/i.test(t))
            return true;
        if (/review limit reached/i.test(t))
            return true;
        if (/couldn'?t start this review/i.test(t))
            return true;
        if (/reached your pr review rate limit/i.test(t))
            return true;
        if (/space out your commits/i.test(t))
            return true;
        if (/it'?s free for oss/i.test(t))
            return true;
        if (/consumer version of .*gemini code assist/i.test(t))
            return true;
        if (/code review activity will officially cease/i.test(t))
            return true;
        if (/for more details on the timeline and next steps/i.test(t))
            return true;
        // ⓘ-prefixed bot annotations ("ⓘ Copy this prompt …", "ⓘ Recommendations
        // generated …") — process notes, not review content. Often <code>-wrapped,
        // so tolerate a leading backtick.
        if (/^`?\u24d8/u.test(t))
            return true;
        // Bare cross-PR reference lines qodo appends under "Relevance" ("PR-#32") —
        // link husks. Matched in both pre-unwrap ([PR-#32](url)) and bare form,
        // since dropLine runs before stripLinkDebris.
        if (/^(?:\[PR-#\d+\]\([^)]*\)|PR-#\d+)$/.test(t))
            return true;
        if (/customize macroscope'?s approvability policy/i.test(t))
            return true;
        // Qodo's card-top furniture: the "Code Review by Qodo" banner (the card
        // header above already names the commenter) and its badge-counter strip
        // (`🐞 Bugs (2)` `📘 Rule violations (2)` …) — a summary widget, not
        // review content.
        if (/^\**\s*code review by qodo\s*\**$/i.test(t))
            return true;
        if (/^(?:`[^`]*\(\d+\)`\s*){2,}$/.test(t))
            return true;
        return false;
    };
    s = filterProseLines(s, (line) => !dropLine(line));
    // Drop an orphaned "Share" heading. Fence-guarded.
    s = transformCommentProse(s, (seg) => seg.replace(/^#{1,6}\s*share\b.*$/gim, ""));
    // Markdown link/image debris — AFTER dropLine (which matches share-spam BY
    // its link target). Fence/inline-code protection is internal to the
    // function. See stripLinkDebris for the full keep/drop contract.
    s = stripLinkDebris(s, renderedHtml == null);
    // Backslash-escaped literal tags and tags inside code were shielded during
    // prose cleanup. GitHub's HTML text nodes identify the raw tags it rendered
    // as visible text; tags that only appear in code examples do not count.
    s = transformCommentProse(s, (seg) => replaceHtmlTagTokens(seg, (tag, start) => {
        const visibleTag = decodeHtmlEntities(tag.replace(/\uE002/g, ">"));
        return renderedHtml != null &&
            renderedHtmlHasVisibleTagAt(renderedTagContexts, visibleTag, seg, start, tag.length)
            ? visibleTag.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
            : "";
    }), false, false);
    // Tidy whitespace and any blockquote lines left empty — outside fences
    // only, so code/diff bytes (trailing spaces, blank runs) stay exact.
    s = transformCommentProse(s, (seg) => seg.replace(/^>\s*$/gm, "").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n")).trim();
    // Strip leading/trailing horizontal rules (e.g. coderabbit wraps its body in
    // "---"). A bare rule at the edges only collides with the section separators
    // renderPR emits, producing an ugly double "---".
    s = s.replace(/^(?:[-*_]{3,}\s*\n)+/g, "").replace(/(?:\n\s*[-*_]{3,})+\s*$/g, "").trim();
    // A per-finding header that ended up as the very FIRST line duplicates the
    // card header the renderer prints right above the body — collapse it.
    if (findingHeader && s.startsWith(findingHeader)) {
        s = s.slice(findingHeader.length).trim();
    }
    // If nothing but punctuation / rules / emoji remains, treat as empty so the
    // card is skipped rather than printed as a stray "---" or lone symbol.
    const hasCodeContent = findMarkdownCodeSpans(s).some((span) => span.end > span.start) ||
        findFencedCodeRanges(s).some((range) => s.slice(range.start, range.end).split("\n").slice(1, -1).some((line) => line.trim()));
    if (!/[\p{L}\p{N}]/u.test(s) && !hasCodeContent)
        return "";
    for (let i = 0; i < multilineCodeHtml.length; i++) {
        s = s.split(multilineCodeNonce + ":html:" + i + ":").join(multilineCodeHtml[i]);
    }
    return renderedVisibleTags.restore(protectedCode.restore(rawHtmlBlocks.restore(s)));
}
// ═══════════════════════════════════════════════════════════════════════════════
// renderPR — Conversation/UI mirror (from Prompt 1)
// ═══════════════════════════════════════════════════════════════════════════════
export async function renderPR(data, options) {
    const { pr, commits, reviews, issueComments, resolvedThreadMap, unifiedChecks } = data;
    const { outputPath, includeResolvedThreads = true } = options;
    const cards = buildCards(issueComments, reviews, data.reviewComments, resolvedThreadMap, includeResolvedThreads);
    // Local-repo context for numbering bot diff fences (qodo) against the real
    // blobs. Only active when a local clone is available.
    const fenceCtx = options.gitRoot
        ? makeFenceNumberCtx(options.gitRoot, pr.base.sha, pr.head.sha)
        : undefined;
    const out = [];
    // Writes go to a switchable target so the Comments flow can be buffered and
    // its heading emitted only when at least one card actually rendered.
    let target = out;
    const w = (line = "") => target.push(line);
    const blank = () => target.push("");
    const state = pr.merged ? "Merged" : pr.state === "open" ? "Open" : "Closed";
    const action = pr.merged ? "merged" : pr.state === "open" ? "wants to merge" : "closed";
    // Reviewers (sidebar) — Copilot shown plain, other bots flagged "[Bot]".
    const submittedReviewers = [...new Set(reviews.map((r) => r.user.login))];
    const requestedNames = (pr.requested_reviewers || []).map((r) => r.login);
    const allReviewerNames = [...new Set([...requestedNames, ...submittedReviewers])];
    const reviewers = allReviewerNames.length > 0
        ? allReviewerNames.map((name) => {
            const reviewer = [...(pr.requested_reviewers || []), ...reviews.map((r) => r.user)]
                .find((u) => u.login === name);
            if (/copilot/i.test(name))
                return name;
            const isBot = reviewer?.type === "Bot" || /\[bot\]$/i.test(name);
            const display = name.replace(/\[bot\]$/i, "");
            return isBot ? `${display} [Bot]` : display;
        })
        : ["None"];
    const assignees = pr.assignees?.length > 0 ? pr.assignees.map((a) => a.login) : ["No one"];
    const labels = pr.labels?.length > 0 ? pr.labels.map((l) => l.name) : ["None"];
    const milestone = pr.milestone ? pr.milestone.title : "None";
    const lineAnchor = (root) => {
        const line = root.line ?? root.original_line;
        const startLine = root.start_line ?? root.original_start_line;
        if (startLine && line && startLine !== line)
            return `lines +${startLine} to +${line}`;
        if (line)
            return `line +${line}`;
        return "line (position unknown)";
    };
    const conclusionLabel = (c) => {
        switch (c) {
            case "success": return "Successful";
            case "neutral": return "Neutral";
            case "skipped": return "Skipped";
            default: return c ? c[0].toUpperCase() + c.slice(1) : "Successful";
        }
    };
    // GitHub phrases review verdicts as verbs ("requested changes").
    const reviewVerb = (rawState) => {
        switch (String(rawState || "").toUpperCase()) {
            case "CHANGES_REQUESTED": return "requested changes";
            case "APPROVED": return "approved these changes";
            case "DISMISSED": return "dismissed a review";
            case "COMMENTED": return "reviewed";
            default: return String(rawState || "reviewed").toLowerCase().replace(/_/g, " ");
        }
    };
    // A standalone "Severity: Medium" line in a bot comment body — surfaced in
    // the thread header instead, so the duplicate body line is dropped. Only a
    // LINE that is nothing but the severity tag matches; prose that mentions
    // severity mid-sentence is untouched.
    const stripSeverityLine = (body) => filterProseLines(body, (line) => !/^\s*\**\s*severity\s*:?\s*\**\s*(?:low|medium|high|critical|info|minor|major)\s*\**\s*$/i.test(line));
    // Inline code must be hidden before severity extraction and line filtering,
    // which otherwise see a literal "Severity: High" line inside GitHub-rendered
    // code as review metadata and delete it from the comment.
    const prepareThreadComment = (comment) => {
        const normalizedBody = (comment.body || "").replace(/\r\n/g, "\n");
        const protectedCode = protectRenderedMultilineCode(normalizedBody, comment.body_html);
        const severity = extractSeverity(proseOnly(protectedCode.masked));
        const stripped = protectedCode.restore(stripSeverityLine(stripSuggestionBlocks(protectedCode.masked)));
        return {
            severity,
            body: cleanCommentBody(stripped, undefined, comment.body_text, comment.body_html),
        };
    };
    // Render one inline review thread as clean Markdown: reviewer (+ severity),
    // file + anchor, a line-numbered ```diff code-context block, the comment
    // prose, then any suggested change as its own numbered ```diff changeset,
    // followed by real replies (no UI reply boxes or action buttons).
    const writeThreadMd = (thread, resolved, insideReview = false) => {
        const root = thread.rootComment;
        const filePath = root.path;
        const sl = root.start_line ?? root.original_start_line ?? null;
        const el = root.line ?? root.original_line ?? null;
        const rangeSize = sl && el ? el - sl + 1 : 1;
        const outdatedTag = thread.isOutdated && !resolved ? " _(outdated)_" : "";
        const rootComment = prepareThreadComment(root);
        const severity = rootComment.severity;
        const severityTag = severity ? ` · Severity: ${severity}` : "";
        // A standalone thread card leads with its author — it IS the comment.
        // Inside a review card the UI shows a file/diff box with the commenter's
        // note BELOW the diff, so the author line renders there instead (the
        // review header above already names who reviewed).
        const authorLine = insideReview
            ? `${actorEmoji(root.user)} **${displayActor(root.user)}** · ${formatDate(root.created_at)}${severityTag}`
            : `${actorEmoji(root.user)} **${displayActor(root.user)}** reviewed · ${formatDate(root.created_at)}${severityTag}`;
        if (!insideReview) {
            w(authorLine);
            blank();
        }
        w(`\`${filePath}\` — ${lineAnchor(root)}${outdatedTag}`);
        blank();
        const ctx = codeContextDiffLines(root.diff_hunk || "", rangeSize);
        if (ctx.length > 0) {
            w("```diff");
            for (const l of ctx)
                w(l);
            w("```");
            blank();
        }
        if (insideReview) {
            w(authorLine);
            blank();
        }
        const body = numberAnnotatedDiffFences(rootComment.body, fenceCtx, { path: filePath, line: sl ?? el });
        if (body) {
            w(body);
            blank();
        }
        let changesetNum = 1;
        const rootBlocks = suggestionDiffBlocks(root.body || "", root.diff_hunk || "", sl, el);
        for (const block of rootBlocks) {
            w(`**Suggested changeset ${changesetNum++}:** \`${filePath}\``);
            w("```diff");
            for (const l of block)
                w(l);
            w("```");
            blank();
        }
        // Copilot/bot changesets recovered from the PR page (their prose-only bodies
        // carry no ```suggestion fence). Skipped when a body suggestion already
        // rendered, so one comment never shows the same changeset twice.
        if (rootBlocks.length === 0) {
            for (const { path, lines } of automatedSuggestionDiffBlocks(root)) {
                w(`**Suggested changeset ${changesetNum++}:** \`${path ?? filePath}\``);
                w("```diff");
                for (const l of lines)
                    w(l);
                w("```");
                blank();
            }
        }
        for (const reply of thread.replies) {
            const replyComment = prepareThreadComment(reply);
            const rSeverity = replyComment.severity;
            const rSeverityTag = rSeverity ? ` · Severity: ${rSeverity}` : "";
            w(`${actorEmoji(reply.user)} **${displayActor(reply.user)}** replied · ${formatDate(reply.created_at)}${rSeverityTag}`);
            blank();
            const rbody = numberAnnotatedDiffFences(replyComment.body, fenceCtx, { path: reply.path || filePath, line: (reply.start_line ?? reply.original_start_line ?? sl) ?? (reply.line ?? reply.original_line ?? el) });
            if (rbody) {
                w(rbody);
                blank();
            }
            const rsl = reply.start_line ?? reply.original_start_line ?? sl;
            const rel = reply.line ?? reply.original_line ?? el;
            let rChangesetNum = 1;
            const replyBlocks = suggestionDiffBlocks(reply.body || "", reply.diff_hunk || root.diff_hunk || "", rsl, rel);
            for (const block of replyBlocks) {
                w(`**Suggested changeset ${rChangesetNum++}:** \`${reply.path || filePath}\``);
                w("```diff");
                for (const l of block)
                    w(l);
                w("```");
                blank();
            }
            if (replyBlocks.length === 0) {
                for (const { path, lines } of automatedSuggestionDiffBlocks(reply)) {
                    w(`**Suggested changeset ${rChangesetNum++}:** \`${path ?? reply.path ?? filePath}\``);
                    w("```diff");
                    for (const l of lines)
                        w(l);
                    w("```");
                    blank();
                }
            }
        }
    };
    // ── Title + status ───────────────────────────────────────────────────────────
    w(`# PR #${pr.number} — ${pr.title}`);
    blank();
    w(`**${state}** · ${pr.user.login} ${action} ${commits.length} commit${commits.length !== 1 ? "s" : ""} into \`${pr.base.ref}\` from \`${pr.head.ref}\``);
    blank();
    const conversationCount = issueComments.length +
        data.reviewComments.length +
        reviews.filter((r) => r.body && r.body.trim()).length;
    w(`Conversation ${conversationCount} · Commits ${commits.length} · Checks ${unifiedChecks.length} · Files changed ${pr.changed_files} · \`+${pr.additions}\` \`−${pr.deletions}\``);
    // ── PR description (directly under the title, not labeled as a comment) ───────
    blank();
    const descClean = pr.body && pr.body.trim() ? cleanCommentBody(pr.body, undefined, pr.body_text, pr.body_html) : "";
    w(descClean || "_No description provided._");
    // ── PR information ───────────────────────────────────────────────────────────
    blank();
    w("---");
    blank();
    w(`- **Reviewers:** ${reviewers.join(", ")}`);
    w(`- **Assignees:** ${assignees.join(", ")}`);
    w(`- **Labels:** ${labels.join(", ")}`);
    w("- **Projects:** None");
    w(`- **Milestone:** ${milestone}`);
    w("- **Development:** No linked issues");
    // ── Comments (scroll order; resolved threads deferred to their own section) ───
    // Buffered: the `---` divider prints only when a card survives cleaning — a
    // PR whose every comment is promo-only (or purely resolved) gets no empty
    // divider stub.
    const commentBuf = [];
    const resolvedThreads = [];
    let n = 1;
    target = commentBuf;
    for (const card of cards) {
        if (card.kind === "inline_thread" && card.thread && card.thread.isResolved === true) {
            resolvedThreads.push(card.thread);
            continue;
        }
        // Threads submitted with a review render INSIDE its card (one card per
        // review, like the PR page). Resolved ones still route to "## Resolved".
        let reviewThreads = [];
        if (card.kind === "review_event") {
            for (const t of card.threads || []) {
                if (t.isResolved === true)
                    resolvedThreads.push(t);
                else
                    reviewThreads.push(t);
            }
        }
        // Build the card content first so cards that are pure bot boilerplate
        // (empty after cleaning, with no review verdict) can be skipped without
        // consuming a Comment number.
        let header = "";
        let body = "";
        if (card.kind === "issue_comment") {
            const c = card.data;
            header = `${actorEmoji(c.user)} **${displayActor(c.user)}** commented · ${formatDate(c.created_at)}`;
            // The commenter line doubles as the per-finding header for bots (qodo)
            // that pack several numbered findings into one body — each finding gets
            // re-captioned exactly like a comment, so the render stays one visual
            // language.
            body = numberAnnotatedDiffFences(cleanCommentBody(c.body || "", `${actorEmoji(c.user)} **${displayActor(c.user)}** · ${formatDate(c.created_at)}`, c.body_text, c.body_html), fenceCtx);
            if (!body)
                continue;
        }
        else if (card.kind === "review_event") {
            const r = card.data;
            header = `${actorEmoji(r.user)} **${displayActor(r.user)}** ${reviewVerb(r.state)} · ${formatDate(r.submitted_at || r.created_at)}`;
            body = numberAnnotatedDiffFences(cleanCommentBody(r.body || "", `${actorEmoji(r.user)} **${displayActor(r.user)}** · ${formatDate(r.submitted_at || r.created_at)}`, r.body_text, r.body_html), fenceCtx);
            const verdict = String(r.state || "").toUpperCase();
            const hasVerdict = verdict === "CHANGES_REQUESTED" || verdict === "APPROVED" || verdict === "DISMISSED";
            if (!body && !hasVerdict && reviewThreads.length === 0)
                continue;
        }
        blank();
        w(`### Comment #${n++}`);
        blank();
        if (card.kind === "inline_thread" && card.thread) {
            writeThreadMd(card.thread, false);
        }
        else {
            w(header);
            if (body) {
                blank();
                w(body);
            }
            for (const t of reviewThreads) {
                blank();
                writeThreadMd(t, false, true);
            }
        }
    }
    target = out;
    if (commentBuf.length > 0) {
        blank();
        w("---");
        out.push(...commentBuf);
    }
    // ── Resolved threads (own section; omitted entirely when there are none) ──────
    if (resolvedThreads.length > 0) {
        blank();
        w("---");
        blank();
        w("## Resolved");
        let rn = 1;
        for (const thread of resolvedThreads) {
            blank();
            w(`### Resolved Comment #${rn++}`);
            blank();
            writeThreadMd(thread, true);
        }
    }
    // ── Checks (compact: one line per check, no links or marketing blurbs) ────────
    const { inProgress, passed, failed } = categorizeChecks(unifiedChecks);
    blank();
    w("---");
    blank();
    w("## Checks");
    blank();
    w(`${passed.length} successful · ${inProgress.length} in progress · ${failed.length} failed`);
    if (failed.length + inProgress.length + passed.length > 0)
        blank();
    for (const c of failed) {
        const d = formatDuration(c.startedAt, c.completedAt);
        w(`- ✗ ${c.name} — Failed${d ? ` in ${d}` : ""}`);
    }
    for (const c of inProgress) {
        w(`- ◷ ${c.name} — In progress`);
    }
    for (const c of passed) {
        const d = formatDuration(c.startedAt, c.completedAt);
        w(`- ✓ ${c.name} — ${conclusionLabel(c.conclusion)}${d ? ` in ${d}` : ""}`);
    }
    // ── Merge status (one line; no merge button) ─────────────────────────────────
    const changesRequested = reviews.filter((r) => r.state === "CHANGES_REQUESTED");
    const pendingReviews = reviews.filter((r) => r.state === "PENDING");
    blank();
    w("---");
    blank();
    if (pr.merged) {
        w(`**Merged** by ${pr.merged_by?.login || pr.user.login} on ${formatDate(pr.merged_at || pr.updated_at)}.`);
    }
    else if (pr.mergeable === true && pr.mergeable_state === "clean") {
        w("**This branch has no conflicts and can be merged.**");
    }
    else {
        const reasons = [];
        if (pr.mergeable_state === "dirty")
            reasons.push("merge conflicts");
        if (changesRequested.length > 0)
            reasons.push(`${changesRequested.length} change${changesRequested.length !== 1 ? "s" : ""} requested`);
        if (pendingReviews.length > 0)
            reasons.push(`${pendingReviews.length} pending review${pendingReviews.length !== 1 ? "s" : ""}`);
        if (inProgress.length > 0)
            reasons.push(`${inProgress.length} check${inProgress.length !== 1 ? "s" : ""} in progress`);
        if (failed.length > 0)
            reasons.push(`${failed.length} check${failed.length !== 1 ? "s" : ""} failed`);
        w(reasons.length > 0 ? `**Merging is blocked** — ${reasons.join(", ")}.` : "**Merging is blocked.**");
    }
    const joined = out.join("\n");
    const collapsed = mapOutsideFencedCodeBlocks(joined, (part) => part.replace(/\n{3,}/g, "\n\n"));
    const output = collapsed.replace(/\s+$/, "") + "\n";
    await writeFile(outputPath, output, "utf-8");
    console.error(`Written review to ${outputPath} (${output.length} bytes)`);
}
// ═══════════════════════════════════════════════════════════════════════════════
// renderReport — CI/Commits/Files technical report (Prompt 2)
// ═══════════════════════════════════════════════════════════════════════════════
/** Extract relevant failure lines from a log blob */
function extractFailureLines(text, maxLines = 20) {
    const lines = text.split("\n");
    const FAIL_KEYWORDS = /\b(FAIL|Error|error:|fatal:|assert|Expected|Received)\b|[✕✗]/i;
    const matchIndices = [];
    for (let i = 0; i < lines.length; i++) {
        if (FAIL_KEYWORDS.test(lines[i])) {
            matchIndices.push(i);
        }
    }
    if (matchIndices.length === 0)
        return [];
    // Collect matched lines + 3 lines of context each
    const included = new Set();
    for (const idx of matchIndices.slice(0, maxLines)) {
        for (let i = Math.max(0, idx - 3); i <= Math.min(lines.length - 1, idx + 3); i++) {
            included.add(i);
        }
    }
    const sorted = Array.from(included).sort((a, b) => a - b);
    const result = [];
    let prevIdx = -2;
    for (const idx of sorted) {
        if (idx > prevIdx + 1 && result.length > 0) {
            result.push("  ...");
        }
        result.push(lines[idx]);
        prevIdx = idx;
    }
    return result.slice(0, maxLines * 3); // cap total output
}
/**
 * Fetch the raw plain-text logs for a single GitHub Actions job.
 *
 * The `/actions/jobs/{id}/logs` endpoint returns a 302 redirect to a short-lived
 * signed storage URL (Azure blob). We follow it manually and DROP the
 * Authorization header on the redirect hop — the signed URL carries its own SAS
 * token and rejects requests that also send `Authorization: Bearer`.
 *
 * Returns the log text, or null on any failure (missing perms, 404, network).
 * Never throws — log retrieval is best-effort enrichment.
 */
async function fetchJobLog(owner, repo, jobId, token, rl = createRateLimitState()) {
    try {
        await waitForRateLimit(rl);
        const url = `${API_BASE}/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`;
        const headers = {
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        };
        if (token)
            headers.Authorization = `Bearer ${token}`;
        const res = await fetch(url, { headers, redirect: "manual" });
        updateRateLimit(res.headers, rl);
        if (res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308) {
            const loc = res.headers.get("location");
            if (!loc)
                return null;
            const dl = await fetch(loc); // no auth header — signed URL
            if (!dl.ok)
                return null;
            return await dl.text();
        }
        // Some runtimes auto-follow despite redirect:"manual"; accept a 200 body too.
        if (res.ok)
            return await res.text();
        return null;
    }
    catch {
        return null;
    }
}
/**
 * Normalize a raw GitHub Actions job log for display: strip per-line ISO
 * timestamps and ANSI color codes, drop ##[group]/##[endgroup] fold markers and
 * common runner noise (cache download progress, which otherwise trips the
 * "Received" assertion keyword), and turn ##[error]/##[warning] workflow-command
 * markers into readable prefixes.
 */
function cleanActionsLog(text) {
    // Runner spam that adds no debugging value and can false-match failure keywords.
    const NOISE = [
        /^Received \d[\d,]* of \d/, // cache download progress (matches "Received")
        /\b\d+(?:\.\d+)? MBs?\/sec\b/, // throughput readouts
        /^Cache (?:hit|Size|restored|saved|not found)/i,
        /^(?:Restoring|Requesting|Saving) cache/i,
    ];
    return text
        .replace(/\r/g, "") // drop carriage returns
        .replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z /gm, "") // strip ISO timestamps
        // eslint-disable-next-line no-control-regex
        .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "") // strip ANSI escape codes
        .replace(/^##\[(?:group|endgroup)\].*$/gm, "") // drop fold markers
        .replace(/^##\[error\]/gm, "ERROR: ")
        .replace(/^##\[warning\]/gm, "WARNING: ")
        .split("\n")
        .filter((l) => !NOISE.some((re) => re.test(l)))
        .join("\n");
}
export async function renderReport(data, options) {
    const { pr, commits, files, unifiedChecks, rateLimitState: rl } = data;
    const { owner, repo, token, outputPath } = options;
    const base = `/repos/${owner}/${repo}`;
    const headSha = pr.head.sha;
    const out = [];
    const w = (line = "") => out.push(line);
    // Emit lines inside a fenced code block, picking a fence long enough that
    // backticks in the content can't break out of it (CommonMark rule). Keeps
    // code/log excerpts as real Markdown code — flush-left and monospace — instead
    // of space-indented text that Markdown renderers mistake for a code block.
    const wFence = (lines, lang = "") => {
        let ticks = 3;
        for (const ln of lines) {
            for (const run of ln.match(/`+/g) ?? [])
                ticks = Math.max(ticks, run.length + 1);
        }
        const fence = "`".repeat(ticks);
        w(fence + lang);
        for (const ln of lines)
            w(ln);
        w(fence);
    };
    // ─── 1. CI Status ──────────────────────────────────────────────────────
    w(`# CI STATUS — PR #${pr.number}`);
    w();
    const { inProgress, passed, failed } = categorizeChecks(unifiedChecks);
    // Failed checks with detailed failure info
    if (failed.length > 0) {
        w(`## ✗ Failed (${failed.length})`);
        w();
        for (const fc of failed) {
            w(`### ✗ ${fc.name}`);
            w();
            let hasDetails = false;
            let genericAnns = [];
            // Priority 1: Annotations
            if (fc.checkRunId) {
                try {
                    const allAnns = await fetchAllPages(`${base}/check-runs/${fc.checkRunId}/annotations`, token, rl);
                    // Keep only real failures — drop advisory warning/notice annotations
                    // (e.g. the "Node.js 20 actions are deprecated" runner spam) that bury
                    // the actual failure lines.
                    const failureAnns = allAnns.filter((a) => (a.annotation_level || "failure").toLowerCase() === "failure");
                    // GitHub auto-emits a useless "Process completed with exit code N"
                    // annotation that points at the workflow YAML (.github/...). Set those
                    // aside so they don't mask the real failure — fall through to the job
                    // log instead, and only surface them as a last resort.
                    const isGenericStepFailure = (a) => {
                        const msg = a.message || a.title || "";
                        const p = a.path || "";
                        return /process completed with exit code/i.test(msg) ||
                            p === ".github" || p.startsWith(".github/");
                    };
                    genericAnns = failureAnns.filter(isGenericStepFailure);
                    const anns = failureAnns.filter((a) => !isGenericStepFailure(a));
                    if (anns.length > 0) {
                        hasDetails = true;
                        for (const ann of anns) {
                            const loc = ann.path && ann.start_line
                                ? `${ann.path}:${ann.start_line}${ann.end_line && ann.end_line !== ann.start_line ? `-${ann.end_line}` : ""}`
                                : null;
                            if (loc) {
                                w(`**\`${loc}\`**`);
                                w();
                                w(ann.message || ann.title || "(no message)");
                                w();
                                // Try to fetch file content around the annotation
                                if (ann.path && ann.start_line) {
                                    try {
                                        const fileData = await apiFetch(`${base}/contents/${ann.path}?ref=${headSha}`, token, rl);
                                        if (fileData.content && fileData.encoding === "base64") {
                                            const content = Buffer.from(fileData.content, "base64").toString("utf-8");
                                            const fileLines = content.split("\n");
                                            const start = Math.max(0, ann.start_line - 11);
                                            const end = Math.min(fileLines.length, (ann.end_line || ann.start_line) + 10);
                                            const snippet = [];
                                            for (let i = start; i < end; i++) {
                                                const lineNum = String(i + 1).padStart(4);
                                                const marker = (i + 1 >= ann.start_line && i + 1 <= (ann.end_line || ann.start_line))
                                                    ? "»" : " ";
                                                snippet.push(`${marker} ${lineNum} │ ${fileLines[i]}`);
                                            }
                                            wFence(snippet);
                                        }
                                    }
                                    catch {
                                        // File content fetch failed — not critical
                                    }
                                }
                            }
                            else {
                                w(ann.message || ann.title || "(no message)");
                            }
                            w();
                        }
                    }
                }
                catch (e) {
                    console.error(`Warning: Could not fetch annotations for ${fc.name}: ${e.message}`);
                }
            }
            // Priority 2: output.text / output.summary from the check run details
            if (!hasDetails && fc.checkRunId) {
                try {
                    const checkDetail = await apiFetch(`${base}/check-runs/${fc.checkRunId}`, token, rl);
                    const outputText = checkDetail.output?.text || "";
                    const outputSummary = checkDetail.output?.summary || "";
                    const blob = outputText || outputSummary;
                    if (blob) {
                        const extracted = extractFailureLines(blob);
                        if (extracted.length > 0) {
                            hasDetails = true;
                            wFence(extracted);
                        }
                    }
                }
                catch (e) {
                    console.error(`Warning: Could not fetch check run detail for ${fc.name}: ${e.message}`);
                }
            }
            // Priority 3: raw GitHub Actions job logs. Covers the common case of a
            // plain test runner (pytest/jest/go test) that exits non-zero but emits
            // neither annotations nor output.text. details_url for an Actions check is
            // .../actions/runs/<run_id>/job/<job_id> — we parse the job id from it.
            if (!hasDetails && fc.detailsUrl) {
                const jobIdMatch = fc.detailsUrl.match(/\/job\/(\d+)/);
                if (jobIdMatch) {
                    try {
                        const logText = await fetchJobLog(owner, repo, jobIdMatch[1], token, rl);
                        if (logText) {
                            // Failures + summaries live near the end; cap input to avoid
                            // pathological memory on multi-MB logs.
                            const MAX = 1_000_000;
                            const sliced = logText.length > MAX ? logText.slice(-MAX) : logText;
                            const extracted = extractFailureLines(cleanActionsLog(sliced));
                            if (extracted.length > 0) {
                                hasDetails = true;
                                w(`_from job log:_`);
                                w();
                                wFence(extracted);
                                w();
                            }
                        }
                    }
                    catch (e) {
                        console.error(`Warning: Could not fetch job log for ${fc.name}: ${e.message}`);
                    }
                }
            }
            if (!hasDetails) {
                if (genericAnns.length > 0) {
                    // Last resort: the only machine-readable signal is the generic
                    // exit-code annotation. Better than nothing.
                    for (const ann of genericAnns) {
                        const loc = ann.path && ann.start_line ? `${ann.path}:${ann.start_line}` : null;
                        if (loc) {
                            w(`**\`${loc}\`**`);
                            w();
                        }
                        w(ann.message || ann.title || "(no message)");
                        w();
                    }
                }
                else if (fc.description) {
                    w(fc.description);
                    w();
                }
                else {
                    w(`_No failure details available from the API. Check the Actions tab directly._`);
                    w();
                }
            }
            w();
        }
    }
    // Passed checks
    if (passed.length > 0) {
        w(`## ✓ Passed (${passed.length})`);
        w();
        for (const c of passed) {
            w(`- ✓ ${c.name}`);
        }
        w();
    }
    // In-progress checks
    if (inProgress.length > 0) {
        w(`## ~ In Progress (${inProgress.length})`);
        w();
        for (const c of inProgress) {
            const desc = c.description ? ` — ${c.description}` : "";
            w(`- ~ ${c.name}${desc}`);
        }
        w();
    }
    if (unifiedChecks.length === 0) {
        w("No checks configured for this PR.");
        w();
    }
    // ─── 2. Changed Files ─────────────────────────────────────────────────
    w(`## Changed Files (${files.length}) — +${pr.additions} / -${pr.deletions}`);
    w();
    // Group by change type so the status word isn't repeated on every row, then
    // list each file path-first (names scan straight down the left edge). Stats
    // trail as a light annotation, and a zero side is dropped (an added file has
    // no deletions; a deleted file, no additions).
    const fileGroups = [
        ["modified", "Modified"], ["added", "Added"], ["removed", "Deleted"],
        ["renamed", "Renamed"], ["copied", "Copied"],
    ];
    const fmtStat = (adds, dels) => {
        const parts = [];
        if (adds)
            parts.push(`+${adds}`);
        if (dels)
            parts.push(`-${dels}`);
        return parts.length ? ` [${parts.join(" | ")}]` : "";
    };
    const knownStatuses = new Set(fileGroups.map(([s]) => s));
    const emitFile = (f) => {
        const stat = fmtStat(f.additions ?? 0, f.deletions ?? 0);
        if ((f.status === "renamed" || f.status === "copied") && f.previous_filename) {
            w(`- \`${f.previous_filename}\` → \`${f.filename}\`${stat}`);
        }
        else {
            w(`- \`${f.filename}\`${stat}`);
        }
    };
    for (const [status, label] of fileGroups) {
        const group = files.filter((f) => f.status === status);
        if (group.length === 0)
            continue;
        w(`**${label}**`);
        for (const f of group)
            emitFile(f);
        w();
    }
    const otherFiles = files.filter((f) => !knownStatuses.has(f.status));
    if (otherFiles.length > 0) {
        w(`**Other**`);
        for (const f of otherFiles) {
            w(`- \`${f.filename}\` (${f.status})${fmtStat(f.additions ?? 0, f.deletions ?? 0)}`);
        }
        w();
    }
    w();
    // ─── 3. Commit History ────────────────────────────────────────────────
    w(`## Commits (${commits.length})`);
    w();
    // Chronological order (oldest first) — GitHub API returns oldest first for PR commits
    for (let i = 0; i < commits.length; i++) {
        const c = commits[i];
        const sha = c.sha.slice(0, 7);
        // Prefer the GitHub handle (consistent with the rest of the report, which
        // uses logins everywhere); fall back to the git author name only for
        // commits not linked to a GitHub account.
        const authorName = c.author?.login || c.commit?.author?.name || "Unknown";
        const timestamp = formatDate(c.commit?.author?.date || c.commit?.committer?.date || "");
        const firstLine = (c.commit?.message || "").split("\n")[0];
        w(`${i + 1}. \`${sha}\` — ${firstLine}`);
        w(`   _${authorName} · ${timestamp}_`);
        w();
    }
    const output = out.join("\n");
    await writeFile(outputPath, output, "utf-8");
    console.error(`Written report to ${outputPath} (${output.length} bytes)`);
}
// ═══════════════════════════════════════════════════════════════════════════════
// Conflict detection, reporting, and resolution (Prompt 3)
// ═══════════════════════════════════════════════════════════════════════════════
// ─── Language detection ──────────────────────────────────────────────────────
const EXT_TO_LANG = {
    ".ts": "typescript", ".tsx": "tsx", ".js": "javascript", ".jsx": "jsx",
    ".py": "python", ".go": "go", ".rs": "rust", ".java": "java",
    ".rb": "ruby", ".c": "c", ".cpp": "cpp", ".h": "c", ".hpp": "cpp",
    ".cs": "csharp", ".php": "php", ".swift": "swift", ".kt": "kotlin",
    ".sh": "bash", ".yml": "yaml", ".yaml": "yaml", ".json": "json",
    ".md": "markdown", ".sql": "sql", ".css": "css", ".html": "html",
    ".xml": "xml", ".toml": "toml", ".lock": "", ".txt": "",
};
function langForFile(filePath) {
    return EXT_TO_LANG[extname(filePath)] ?? "";
}
/**
 * Classify what kind of change a conflict region represents.
 * With diff3 ancestor info, we can tell which side(s) modified the region.
 * Without it, we fall back to comparing base vs incoming emptiness.
 */
function classifyConflict(region) {
    const baseEmpty = region.baseContent.trim() === "";
    const incomingEmpty = region.incomingContent.trim() === "";
    if (region.ancestorContent !== undefined) {
        const ancestorEmpty = region.ancestorContent.trim() === "";
        const baseChanged = region.baseContent !== region.ancestorContent;
        const incomingChanged = region.incomingContent !== region.ancestorContent;
        if (baseChanged && incomingChanged) {
            if (ancestorEmpty)
                return "Both sides added content to this region";
            if (baseEmpty)
                return "Baseline deleted this region; incoming modified it";
            if (incomingEmpty)
                return "Incoming deleted this region; baseline modified it";
            return "Both sides modified this region";
        }
        if (baseChanged)
            return "Only baseline modified this region (incoming matches ancestor)";
        if (incomingChanged)
            return "Only incoming modified this region (baseline matches ancestor)";
        return "Neither side modified this region (possible whitespace or merge artifact)";
    }
    // No ancestor — best-effort classification
    if (baseEmpty && !incomingEmpty)
        return "Baseline has no content; incoming added lines";
    if (!baseEmpty && incomingEmpty)
        return "Incoming has no content; baseline added lines";
    if (baseEmpty && incomingEmpty)
        return "Both sides are empty (possible deletion conflict)";
    return "Both sides modified this region";
}
// ─── Conflict marker parsing ─────────────────────────────────────────────────
function parseConflictMarkers(content) {
    const lines = content.split("\n");
    const raw = [];
    let i = 0;
    while (i < lines.length) {
        if (!lines[i].startsWith("<<<<<<<")) {
            i++;
            continue;
        }
        const startLine = i + 1; // 1-based
        const baseLines = [];
        const incomingLines = [];
        const ancestorLines = [];
        let hasAncestor = false;
        i++; // skip <<<<<<< line
        // Collect base content (ours)
        while (i < lines.length && !lines[i].startsWith("=======") && !lines[i].startsWith("|||||||")) {
            baseLines.push(lines[i]);
            i++;
        }
        // Check for diff3 ancestor section
        if (i < lines.length && lines[i].startsWith("|||||||")) {
            hasAncestor = true;
            i++; // skip ||||||| line
            while (i < lines.length && !lines[i].startsWith("=======")) {
                ancestorLines.push(lines[i]);
                i++;
            }
        }
        if (i < lines.length && lines[i].startsWith("=======")) {
            i++; // skip ======= line
        }
        // Collect incoming content (theirs)
        while (i < lines.length && !lines[i].startsWith(">>>>>>>")) {
            incomingLines.push(lines[i]);
            i++;
        }
        const endLine = i + 1; // 1-based, inclusive of >>>>>>> line
        if (i < lines.length)
            i++; // skip >>>>>>> line
        raw.push({
            startLine,
            endLine,
            baseContent: baseLines.join("\n"),
            incomingContent: incomingLines.join("\n"),
            ancestorContent: hasAncestor ? ancestorLines.join("\n") : undefined,
        });
    }
    // Pass 2: add context from the actual conflicted file.
    // Each region gets up to 10 clean lines above and below. When nearby regions
    // are closer than that, trim only the overlapping clean-context lines so the
    // report stays true to the file without printing the same line twice.
    const CONTEXT_LINES = 10;
    const regions = [];
    let lastContextAfterEnd = 0; // 0-based exclusive end of the previous region's after-context
    for (let r = 0; r < raw.length; r++) {
        const region = raw[r];
        const beforeEnd = region.startLine - 1; // 0-based index of <<<<<<< marker
        const desiredBeforeStart = Math.max(0, beforeEnd - CONTEXT_LINES);
        const ctxBeforeStart = Math.max(desiredBeforeStart, lastContextAfterEnd);
        const contextBefore = lines.slice(ctxBeforeStart, beforeEnd);
        const afterStart = region.endLine; // 0-based index just after >>>>>>> marker
        const nextStart = r < raw.length - 1 ? raw[r + 1].startLine - 1 : lines.length;
        const ctxAfterEnd = Math.min(lines.length, afterStart + CONTEXT_LINES, nextStart);
        const contextAfter = lines.slice(afterStart, ctxAfterEnd);
        lastContextAfterEnd = ctxAfterEnd;
        regions.push({
            ...region,
            contextBefore,
            contextAfter,
        });
    }
    return regions;
}
// ─── Git worktree helpers ────────────────────────────────────────────────────
/** Timeout for network git operations (fetch). */
const GIT_FETCH_TIMEOUT = 60_000;
/** Timeout for local git operations (merge, checkout, add, commit, etc.). */
const GIT_LOCAL_TIMEOUT = 30_000;
function gitExec(args, cwd, timeout = GIT_LOCAL_TIMEOUT) {
    try {
        return execFileSync("git", args, {
            cwd, encoding: "utf-8", timeout,
            stdio: ["pipe", "pipe", "pipe"],
        }).trim();
    }
    catch (e) {
        if (e.killed || e.signal === "SIGTERM") {
            const secs = Math.round(timeout / 1000);
            throw new Error(`git ${args[0]} timed out after ${secs}s`);
        }
        throw e;
    }
}
function gitExecSafe(args, cwd, timeout = GIT_LOCAL_TIMEOUT) {
    try {
        const output = execFileSync("git", args, {
            cwd, timeout,
            stdio: ["pipe", "pipe", "pipe"],
        });
        const stdout = output.toString("utf-8");
        if (args.includes("-z") && !Buffer.from(stdout, "utf-8").equals(output)) {
            return { ok: false, stdout: "", stderr: "Git returned a non-UTF-8 path; refusing lossy filename decoding" };
        }
        return { ok: true, stdout: args.includes("-z") ? stdout : stdout.trim(), stderr: "" };
    }
    catch (e) {
        // Distinguish timeout from other failures
        if (e.killed || e.signal === "SIGTERM") {
            const secs = Math.round(timeout / 1000);
            return { ok: false, stdout: "", stderr: `git ${args[0]} timed out after ${secs}s` };
        }
        return { ok: false, stdout: e.stdout?.toString().trim() ?? "", stderr: e.stderr?.toString().trim() ?? "" };
    }
}
function cleanupWorktree(gitRoot, worktreeDir) {
    try {
        execFileSync("git", ["worktree", "remove", "--force", worktreeDir], {
            cwd: gitRoot, timeout: GIT_LOCAL_TIMEOUT,
            stdio: ["pipe", "pipe", "pipe"],
        });
    }
    catch { /* didn't exist or already removed */ }
}
// ─── Git path discovery (worktree-safe) ──────────────────────────────────────
/**
 * Resolve the common Git directory for the repository containing `gitRoot`.
 * Crucially this returns the SHARED admin dir even when `gitRoot` is a linked
 * worktree where `<root>/.git` is a file (a gitfile pointer), not a directory.
 *
 * Use this anywhere code might write under the admin store (reports, scratch
 * worktrees, etc.) — never assume `<root>/.git` is a usable directory.
 */
export function gitCommonDir(gitRoot) {
    return execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: gitRoot, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}
/**
 * Fetch the PR's base and head into a private ref namespace so we never have
 * to trust `origin/<branch>` — which for fork PRs may not exist at all, and
 * for same-named branches across repos can validate the wrong commit.
 *
 * Strategy:
 *  - Base: always from `refs/heads/<baseBranch>` on origin (the base repo).
 *  - Head: prefer `refs/pull/<n>/head` (GitHub exposes this for every PR,
 *    including forks). Fall back to fetching the branch directly when that
 *    ref doesn't exist (e.g. local test repos that aren't actual PRs).
 *
 * The fetch is a force-fetch, so the private refs always reflect the CURRENT
 * state of origin — our single source of truth. We deliberately do NOT reconcile
 * against the PR's base.sha/head.sha metadata: GitHub already owns mergeability,
 * and re-checking it here only yields false failures when that metadata is
 * momentarily stale. Resolve-path safety comes from the dry-run in
 * validateInWorktree and the branch-at-head check, not from second-guessing
 * GitHub.
 */
function fetchPrRefs(gitRoot, base, head, spec) {
    const baseRef = `refs/pr-print/${spec.pullNumber}/base`;
    const headRef = `refs/pr-print/${spec.pullNumber}/head`;
    // Base — from the base repository's branch.
    const baseFetch = gitExecSafe(["fetch", "--no-tags", "--force", "origin",
        `+refs/heads/${base}:${baseRef}`], gitRoot, GIT_FETCH_TIMEOUT);
    if (!baseFetch.ok) {
        throw new Error(`Failed to fetch base ref refs/heads/${base} from origin: ${baseFetch.stderr}`);
    }
    // Head — try the PR ref first (works for forks); fall back to the branch.
    let headFetch = gitExecSafe(["fetch", "--no-tags", "--force", "origin",
        `+refs/pull/${spec.pullNumber}/head:${headRef}`], gitRoot, GIT_FETCH_TIMEOUT);
    if (!headFetch.ok) {
        headFetch = gitExecSafe(["fetch", "--no-tags", "--force", "origin",
            `+refs/heads/${head}:${headRef}`], gitRoot, GIT_FETCH_TIMEOUT);
    }
    if (!headFetch.ok) {
        throw new Error(`Failed to fetch PR head — tried refs/pull/${spec.pullNumber}/head and ` +
            `refs/heads/${head} from origin: ${headFetch.stderr}`);
    }
    const baseResolved = gitExec(["rev-parse", baseRef], gitRoot);
    const headResolved = gitExec(["rev-parse", headRef], gitRoot);
    return { baseRef, headRef, baseSha: baseResolved, headSha: headResolved };
}
/**
 * Allocate a unique scratch worktree directory under the common Git dir.
 * Worktree paths must be unique per process to avoid collisions when multiple
 * runs (or stale dirs from killed processes) coexist.
 */
function allocWorktreeDir(gitRoot, label) {
    const common = gitCommonDir(gitRoot);
    const unique = `${Date.now()}-${randomBytes(4).toString("hex")}`;
    return join(common, "pr-reviews", `.${label}-${unique}`);
}
/** Read the unmerged stages for a path. Empty array = no conflict on that path. */
function getUnmergedStages(workTree, path) {
    const r = gitExecSafe(["--literal-pathspecs", "ls-files", "-u", "-z", "--", path], workTree);
    if (!r.ok)
        throw new Error(`Cannot read unmerged stages for ${path}: ${r.stderr}`);
    // Format: "<mode> <oid> <stage>\t<path>\0"
    const entries = [];
    for (const line of r.stdout.split("\0").filter(Boolean)) {
        const m = line.match(/^(\d+)\s+([0-9a-f]+)\s+(\d+)\t/);
        if (m) {
            entries.push({ mode: m[1], oid: m[2], stage: parseInt(m[3], 10) });
        }
    }
    return entries;
}
/** Read the stage-0 (resolved) entry for a path, if any. */
function getStagedFingerprint(workTree, path) {
    const r = gitExecSafe(["--literal-pathspecs", "ls-files", "--stage", "-z", "--", path], workTree);
    if (!r.ok)
        throw new Error(`Cannot read staged entry for ${path}: ${r.stderr}`);
    if (!r.stdout)
        return { kind: "deleted" };
    // Stage-0 entries are unique; filenames may contain newlines and tabs.
    const m = r.stdout.split("\0")[0].match(/^(\d+)\s+([0-9a-f]+)\s+0\t/);
    if (!m)
        throw new Error(`No resolved stage-0 entry for ${path}`);
    return { kind: "blob", mode: m[1], oid: m[2] };
}
/** Read exact unmerged paths; a failed lookup is not an empty conflict set. */
function getUnmergedPaths(workTree) {
    const r = gitExecSafe(["diff", "--name-only", "--diff-filter=U", "-z"], workTree);
    if (!r.ok)
        throw new Error(`Cannot read conflicting paths: ${r.stderr}`);
    return r.stdout.split("\0").filter(Boolean);
}
// ─── extractConflicts — trial merge in temp worktree ─────────────────────────
// Context lines requested when synthesizing the combined diff for the per-side
// line map. Must comfortably exceed the renderer's CONFLICT_CONTEXT (3) so
// every displayed context line is covered by a hunk and gets a real number.
const SIDEMAP_CONTEXT = 8;
/**
 * Parse a git *combined* diff (the `@@@ -ours -theirs +result @@@` form git
 * emits for a conflicted / merge file) into a per-result-line side-number map:
 * `resultLine → { ours, theirs }`. A line present in a side carries that side's
 * real file line number; lines absent from a side (conflict markers, the zdiff3
 * BASE block, the OTHER side's content) carry `null` there. This is the local,
 * git-computed source of per-side conflict line numbers — no GitHub API.
 *
 * Two-parent combined diff only (ours = parent1 / column 1, theirs = parent2 /
 * column 2) — exactly what a 2-way merge (base↔head) produces. Octopus merges
 * (≥3 parents) don't match the header and yield an empty map (→ caller falls
 * back to merged-file numbers).
 */
export function parseCombinedDiffSideMap(diffText) {
    const map = new Map();
    let oursNum = 0, theirsNum = 0, resultNum = 0, inHunk = false;
    for (const line of diffText.split("\n")) {
        const h = line.match(/^@@@ -(\d+)(?:,\d+)? -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@@/);
        if (h) {
            oursNum = parseInt(h[1], 10);
            theirsNum = parseInt(h[2], 10);
            resultNum = parseInt(h[3], 10);
            inHunk = true;
            continue;
        }
        if (!inHunk)
            continue;
        if (line.startsWith("\\"))
            continue; // "\ No newline at end of file"
        if (line.length < 2) {
            inHunk = false;
            continue;
        } // end of hunk body
        const c1 = line[0], c2 = line[1];
        if ("+- ".indexOf(c1) === -1 || "+- ".indexOf(c2) === -1) {
            inHunk = false;
            continue;
        }
        const inResult = c1 !== "-" && c2 !== "-"; // present in the merged result
        // "Present in side i?" differs by line kind: on a RESULT line a space means
        // "unchanged from parent i" (present); a '+' means added (absent). On a
        // REMOVED line (some column is '-') only the '-' column is actually present
        // in that parent — the other column is alignment padding, NOT presence.
        const inOurs = inResult ? c1 === " " : c1 === "-";
        const inTheirs = inResult ? c2 === " " : c2 === "-";
        if (inResult) {
            map.set(resultNum, { ours: inOurs ? oursNum : null, theirs: inTheirs ? theirsNum : null });
            resultNum++;
        }
        if (inOurs)
            oursNum++;
        if (inTheirs)
            theirsNum++;
    }
    return map;
}
// ─── Structural per-side line numbers (content-located in clean blobs) ────────
/** Split a git blob/file into lines WITHOUT a phantom trailing element, so line
 *  counts match git's own (a terminal "\n" does not add a line). */
export function splitGitLines(text) {
    const lines = text.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "")
        lines.pop();
    return lines;
}
/** Read a git object (`<rev>:<path>`, `:N:<path>` stage blob, …) as lines.
 *  No trimming — exact line counts matter. undefined when the object is absent
 *  (e.g. a missing stage in an add/add, rename, or delete/modify conflict). */
export function readBlobLines(cwd, spec) {
    try {
        const out = execFileSync("git", ["show", spec], {
            cwd, encoding: "utf-8", timeout: GIT_LOCAL_TIMEOUT,
            stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
        }).toString();
        return splitGitLines(out);
    }
    catch {
        return undefined;
    }
}
/** Scan conflict-marker quartets from merged-file lines (0-based indices). */
function scanConflictMarkerLines(lines) {
    const out = [];
    let i = 0;
    while (i < lines.length) {
        if (!lines[i].startsWith("<<<<<<<")) {
            i++;
            continue;
        }
        const start = i;
        let ancStart = -1, sep = -1, end = -1, j = i + 1;
        while (j < lines.length) {
            const l = lines[j];
            if (l.startsWith("|||||||") && ancStart === -1 && sep === -1)
                ancStart = j;
            else if (l.startsWith("=======") && sep === -1)
                sep = j;
            else if (l.startsWith(">>>>>>>")) {
                end = j;
                break;
            }
            j++;
        }
        if (sep === -1 || end === -1) {
            i = start + 1;
            continue;
        }
        out.push({ start, ancStart, sep, end });
        i = end + 1;
    }
    return out;
}
/**
 * Locate a conflict block (a contiguous run of lines extracted verbatim by git
 * from one side's clean blob) inside that blob, returning its 0-based start
 * index — or null when it can't be pinned down unambiguously.
 *
 * A conflict block IS, by construction, an exact contiguous slice of its side's
 * clean blob, so we match it literally. Duplicates are disambiguated by (1) a
 * monotonic lower bound from earlier blocks of the same side and (2) how much
 * of the surrounding shared context lines up on either side. If two candidates
 * remain tied we return null (blank gutter) — a blank is always better than a
 * wrong line number.
 */
function locateBlock(blob, block, ctxBefore, ctxAfter, minStart) {
    if (!blob || block.length === 0)
        return null;
    const matches = [];
    for (let i = 0; i + block.length <= blob.length; i++) {
        let ok = true;
        for (let j = 0; j < block.length; j++) {
            if (blob[i + j] !== block[j]) {
                ok = false;
                break;
            }
        }
        if (ok)
            matches.push(i);
    }
    if (matches.length === 0)
        return null;
    let pool = matches.filter(m => m >= minStart);
    if (pool.length === 0)
        pool = matches;
    if (pool.length === 1)
        return pool[0];
    // Disambiguate by how many adjacent shared-context lines line up.
    const score = (m) => {
        let s = 0;
        for (let k = 1; k <= ctxBefore.length; k++) {
            const bi = m - k, ci = ctxBefore.length - k;
            if (bi >= 0 && blob[bi] === ctxBefore[ci])
                s++;
            else
                break;
        }
        for (let k = 0; k < ctxAfter.length; k++) {
            const bi = m + block.length + k;
            if (bi < blob.length && blob[bi] === ctxAfter[k])
                s++;
            else
                break;
        }
        return s;
    };
    let best = pool[0], bestScore = score(pool[0]), tie = false;
    for (let x = 1; x < pool.length; x++) {
        const sc = score(pool[x]);
        if (sc > bestScore) {
            best = pool[x];
            bestScore = sc;
            tie = false;
        }
        else if (sc === bestScore)
            tie = true;
    }
    return tie ? null : best;
}
/**
 * Build the unified per-result-line side map for one conflicted file.
 *
 * Context lines (outside the markers) take their ours/theirs numbers from git's
 * combined diff — reliable there, and the cheapest source. Conflict-block lines
 * are numbered STRUCTURALLY: each ours/theirs/base block is content-located in
 * its own clean blob and counted sequentially from the located start. Because
 * the three sides are located in three separate blobs, shared lines can never
 * cross-tangle (the combined-diff failure mode), and BASE — which has no column
 * in a combined diff at all — is numbered like any other side.
 */
export function buildSideLineMap(mergedContent, combined, blobs) {
    const CTX = 3; // shared-context window used only for disambiguation
    const lines = mergedContent.split("\n");
    const regions = scanConflictMarkerLines(lines);
    const map = new Map();
    // Seed context lines from the combined diff (block interiors are overwritten
    // below, so any tangled combined-diff values inside blocks are discarded).
    if (combined) {
        for (const [ln, v] of combined)
            map.set(ln, { ours: v.ours, theirs: v.theirs, base: null });
    }
    const minStart = { ours: 0, base: 0, theirs: 0 };
    for (let r = 0; r < regions.length; r++) {
        const rg = regions[r];
        const oursBoundary = rg.ancStart >= 0 ? rg.ancStart : rg.sep;
        const oursBlock = lines.slice(rg.start + 1, oursBoundary);
        const baseBlock = rg.ancStart >= 0 ? lines.slice(rg.ancStart + 1, rg.sep) : [];
        const theirsBlock = lines.slice(rg.sep + 1, rg.end);
        const prevEnd = r > 0 ? regions[r - 1].end : -1;
        const nextStart = r < regions.length - 1 ? regions[r + 1].start : lines.length;
        const ctxBefore = lines.slice(Math.max(0, rg.start - CTX, prevEnd + 1), rg.start);
        const ctxAfter = lines.slice(rg.end + 1, Math.min(lines.length, rg.end + 1 + CTX, nextStart));
        // OURS block: 1-based result lines begin at (rg.start + 2).
        {
            const s = locateBlock(blobs.ours, oursBlock, ctxBefore, ctxAfter, minStart.ours);
            if (s != null)
                minStart.ours = s + oursBlock.length;
            for (let i = 0; i < oursBlock.length; i++) {
                map.set(rg.start + 2 + i, { ours: s != null ? s + 1 + i : null, theirs: null, base: null });
            }
        }
        // BASE block: 1-based result lines begin at (rg.ancStart + 2).
        if (rg.ancStart >= 0) {
            const s = locateBlock(blobs.base, baseBlock, ctxBefore, ctxAfter, minStart.base);
            if (s != null)
                minStart.base = s + baseBlock.length;
            for (let i = 0; i < baseBlock.length; i++) {
                map.set(rg.ancStart + 2 + i, { ours: null, theirs: null, base: s != null ? s + 1 + i : null });
            }
        }
        // THEIRS block: 1-based result lines begin at (rg.sep + 2).
        {
            const s = locateBlock(blobs.theirs, theirsBlock, ctxBefore, ctxAfter, minStart.theirs);
            if (s != null)
                minStart.theirs = s + theirsBlock.length;
            for (let i = 0; i < theirsBlock.length; i++) {
                map.set(rg.sep + 2 + i, { ours: null, theirs: s != null ? s + 1 + i : null, base: null });
            }
        }
    }
    return map;
}
/**
 * Build the per-side line map for one path on the TRIAL-merge path. We have no
 * working tree, so we synthesize git's combined diff from the merged tree: wrap
 * it in a throwaway merge commit (two parents = ours, theirs) and ask
 * `git diff-tree --cc` for the combined diff, then parse it. All local, all in
 * the object DB. Returns undefined on any failure (→ fallback numbering).
 */
function trialMergeSideMap(gitRoot, trialCommit, filePath) {
    try {
        const cc = execFileSync("git", ["diff-tree", "--cc", "-r", `-U${SIDEMAP_CONTEXT}`, trialCommit, "--", filePath], { cwd: gitRoot, encoding: "utf-8", timeout: GIT_LOCAL_TIMEOUT,
            stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).toString();
        const m = parseCombinedDiffSideMap(cc);
        return m.size > 0 ? m : undefined;
    }
    catch {
        return undefined;
    }
}
/**
 * Detect conflict regions for the PR via an in-memory trial merge.
 *
 * Uses `git merge-tree --write-tree` (git ≥2.38): a real merge performed
 * entirely in the object database — no worktree, no checkout, nothing written
 * to the working tree, nothing to clean up. The merge is run base-first
 * (`merge-tree base head`) so the resulting markers read ours = base,
 * theirs = head — the natural direction for review reporting. The merged
 * blobs (read back with `git show <tree>:<path>`) carry the conflict markers,
 * honoring the user's merge.conflictStyle (incl. zdiff3), and feed the same
 * parseConflictMarkers() used everywhere else.
 *
 * Note: this differs from the RESOLUTION path, which must use a real worktree
 * because it writes commits onto the PR's head branch.
 */
export function extractConflicts(gitRoot, base, head, prSpec = { pullNumber: 0 }) {
    const refs = fetchPrRefs(gitRoot, base, head, prSpec);
    // In-memory trial merge. exit 0 = clean, 1 = conflicts, >1 = merge error.
    let status, output, stderr;
    try {
        output = execFileSync("git", ["merge-tree", "--write-tree", "--name-only", "-z", refs.baseRef, refs.headRef], {
            cwd: gitRoot, timeout: GIT_LOCAL_TIMEOUT,
            stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
        });
        status = 0;
        stderr = "";
    }
    catch (e) {
        status = typeof e.status === "number" ? e.status : -1;
        output = e.stdout ?? Buffer.alloc(0);
        stderr = e.stderr?.toString() ?? "";
    }
    const stdout = output.toString("utf-8");
    if (!Buffer.from(stdout, "utf-8").equals(output)) {
        throw new Error("git merge-tree returned a non-UTF-8 path; refusing lossy filename decoding");
    }
    if (status === 0)
        return []; // clean merge
    if (status !== 1) { // genuine merge-tree failure
        throw new Error(`git merge-tree failed (exit ${status}): ${stderr || stdout.slice(0, 200)}`);
    }
    // With -z, the tree OID and exact paths are NUL-delimited, followed by
    // an empty record before informational messages.
    const lines = stdout.split("\0");
    const tree = lines[0] ?? "";
    if (!/^[0-9a-f]{7,64}$/.test(tree)) {
        throw new Error(`git merge-tree produced no tree OID: ${stderr || stdout.slice(0, 200)}`);
    }
    let blankIdx = lines.indexOf("", 1);
    if (blankIdx === -1)
        blankIdx = lines.length;
    const conflictPaths = lines.slice(1, blankIdx);
    // Wrap the merged tree in a throwaway 2-parent merge commit so we can ask git
    // for a real combined diff (ours = parent1, theirs = parent2) and read the
    // per-side line numbers straight out of it. Best-effort: if this fails the
    // renderer simply falls back to merged-file numbering.
    let trialCommit = null;
    try {
        trialCommit = execFileSync("git", ["commit-tree", tree, "-p", refs.baseRef, "-p", refs.headRef, "-m", "git-print trial merge"], { cwd: gitRoot, encoding: "utf-8", timeout: GIT_LOCAL_TIMEOUT,
            stdio: ["pipe", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 }).toString().trim();
        if (!/^[0-9a-f]{7,64}$/.test(trialCommit))
            trialCommit = null;
    }
    catch {
        trialCommit = null;
    }
    const results = [];
    // Merge-base for BASE numbering (single best-effort base; multi/virtual bases
    // simply yield no content match below → BASE left blank, never wrong).
    const mbRes = gitExecSafe(["merge-base", refs.baseRef, refs.headRef], gitRoot);
    const mergeBase = mbRes.ok && /^[0-9a-f]{7,64}$/.test(mbRes.stdout) ? mbRes.stdout : null;
    for (const filePath of conflictPaths) {
        // Size gate straight from the object DB — no disk read.
        const sz = gitExecSafe(["cat-file", "-s", `${tree}:${filePath}`], gitRoot);
        if (!sz.ok) {
            // Path isn't a blob in the merged tree — binary / modify-delete / rename.
            results.push({ path: filePath, regions: [], oversized: false });
            continue;
        }
        if (Number(sz.stdout) > 512_000) {
            results.push({ path: filePath, regions: [], oversized: true });
            continue;
        }
        // Read the merged blob WITHOUT trimming so conflict line numbers stay exact.
        let content;
        try {
            content = execFileSync("git", ["show", `${tree}:${filePath}`], {
                cwd: gitRoot, encoding: "utf-8", timeout: GIT_LOCAL_TIMEOUT,
                stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
            }).toString();
        }
        catch {
            results.push({ path: filePath, regions: [], oversized: false });
            continue;
        }
        if (content.includes("\u0000")) { // binary blob
            results.push({ path: filePath, regions: [], oversized: false });
            continue;
        }
        const regions = parseConflictMarkers(content);
        // Context ours/theirs from the combined diff; conflict-block + BASE numbers
        // located structurally in the clean ref blobs (ours = base side of the
        // markers, theirs = head side, base = merge-base). All local object reads.
        const combined = trialCommit ? trialMergeSideMap(gitRoot, trialCommit, filePath) : undefined;
        const blobs = {
            ours: readBlobLines(gitRoot, `${refs.baseRef}:${filePath}`),
            theirs: readBlobLines(gitRoot, `${refs.headRef}:${filePath}`),
            base: mergeBase ? readBlobLines(gitRoot, `${mergeBase}:${filePath}`) : undefined,
        };
        const sideMap = buildSideLineMap(content, combined, blobs);
        results.push({ path: filePath, regions, oversized: false, sideMap });
    }
    return results;
}
// ─── renderConflicts — markdown conflict report ──────────────────────────────
export async function renderConflicts(data, options) {
    const { pr } = data;
    const { gitRoot, outputPath, pullNumber } = options;
    // Check if PR has merge conflicts
    if (!(pr.mergeable === false && pr.mergeable_state === "dirty")) {
        // No conflicts — clean up stale conflict file if it exists
        try {
            await unlink(outputPath);
        }
        catch { /* didn't exist */ }
        return null;
    }
    const baseBranch = pr.base.ref;
    const headBranch = pr.head.ref;
    console.error(`Merge conflicts detected — running trial merge...`);
    let conflicts;
    try {
        conflicts = extractConflicts(gitRoot, baseBranch, headBranch, { pullNumber });
    }
    catch (e) {
        console.error(`Warning: Could not perform trial merge: ${e.message}`);
        // Write a minimal conflict report
        const minimal = `# ⚠ Merge Conflicts — PR #${pullNumber}\n\n\`${headBranch}\` cannot merge cleanly into \`${baseBranch}\`\n\nCould not perform local trial merge to extract conflict details.\nError: ${e.message}\n`;
        await writeFile(outputPath, minimal, "utf-8");
        return outputPath;
    }
    if (conflicts.length === 0) {
        console.error(`Trial merge found no conflicts (API may be stale).`);
        try {
            await unlink(outputPath);
        }
        catch { /* fine */ }
        return null;
    }
    const totalRegions = conflicts.reduce((s, f) => s + f.regions.length, 0);
    const out = [];
    const w = (line = "") => out.push(line);
    w(`# ⚠ Merge Conflicts — PR #${pullNumber}`);
    w();
    w(`\`${headBranch}\` cannot merge cleanly into \`${baseBranch}\``);
    w();
    w(`${conflicts.length} conflicting file${conflicts.length !== 1 ? "s" : ""} · ${totalRegions} conflict region${totalRegions !== 1 ? "s" : ""}`);
    w();
    w("---");
    for (const file of conflicts) {
        w();
        const regionCount = file.oversized ? "⚠ oversized" : `${file.regions.length} conflict${file.regions.length !== 1 ? "s" : ""}`;
        w(`## 📁 ${file.path}  ·  ${regionCount}`);
        w();
        if (file.oversized) {
            w(`> File exceeds 500KB — content not shown.`);
            w();
            continue;
        }
        if (file.regions.length === 0) {
            w(`> Binary or deleted-vs-modified conflict — no inline markers.`);
            w();
            continue;
        }
        const lang = langForFile(file.path);
        for (let r = 0; r < file.regions.length; r++) {
            const region = file.regions[r];
            w(`### Conflict ${r + 1} of ${file.regions.length} — Lines ${region.startLine}–${region.endLine}`);
            w();
            w(`> ${classifyConflict(region)}`);
            w();
            if (region.contextBefore.length > 0) {
                w("Context:");
                w("```");
                for (const cl of region.contextBefore)
                    w(cl);
                w("```");
                w();
            }
            w(`**⬅ BASELINE** (\`${baseBranch}\`):`);
            w("```" + lang);
            w(region.baseContent);
            w("```");
            w();
            if (region.ancestorContent !== undefined) {
                w(`**ANCESTOR** (common):`);
                w("```" + lang);
                w(region.ancestorContent);
                w("```");
                w();
            }
            w(`**➡ NEW** (\`${headBranch}\`):`);
            w("```" + lang);
            w(region.incomingContent);
            w("```");
            if (region.contextAfter.length > 0) {
                w();
                w("```");
                for (const cl of region.contextAfter)
                    w(cl);
                w("```");
            }
            w();
        }
        w("---");
    }
    // Summary table
    w();
    w("## Summary");
    w();
    w("| File | Conflicts | Regions |");
    w("|------|-----------|---------|");
    for (const file of conflicts) {
        if (file.oversized) {
            w(`| \`${file.path}\` | ⚠ oversized | — |`);
        }
        else if (file.regions.length === 0) {
            w(`| \`${file.path}\` | binary/delete | — |`);
        }
        else {
            const regionStrs = file.regions.map(r => `L${r.startLine}–${r.endLine}`).join(", ");
            w(`| \`${file.path}\` | ${file.regions.length} | ${regionStrs} |`);
        }
    }
    w();
    w(`**Total**: ${conflicts.length} file${conflicts.length !== 1 ? "s" : ""} · ${totalRegions} conflict region${totalRegions !== 1 ? "s" : ""}`);
    // Quick resolve section
    w();
    w("### Quick Resolve");
    w();
    w("To resolve all conflicts, specify a side per file:");
    w();
    const fileArgs = conflicts
        .filter(f => !f.oversized)
        .map(f => `--use-incoming ${f.path}`)
        .join(" ");
    w("```bash");
    w(`git-print ${pullNumber} ${fileArgs}`);
    w("```");
    w();
    const output = out.join("\n");
    await writeFile(outputPath, output, "utf-8");
    console.error(`Written conflict report to ${outputPath} (${output.length} bytes)`);
    return outputPath;
}
// ─── Levenshtein distance ────────────────────────────────────────────────────
function levenshtein(a, b) {
    const m = a.length, n = b.length;
    if (m === 0)
        return n;
    if (n === 0)
        return m;
    const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++)
        dp[i][0] = i;
    for (let j = 0; j <= n; j++)
        dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
        }
    }
    return dp[m][n];
}
function findClosestMatch(input, candidates) {
    // 1. Exact basename match
    const bn = basename(input);
    const basenameMatch = candidates.find(c => basename(c) === bn);
    if (basenameMatch)
        return basenameMatch;
    // 2. Levenshtein distance <= 3 on full path
    let best = null;
    let bestDist = Infinity;
    for (const c of candidates) {
        const d = levenshtein(input, c);
        if (d < bestDist && d <= 3) {
            bestDist = d;
            best = c;
        }
    }
    return best;
}
// ─── Commit message builder ──────────────────────────────────────────────────
function buildCommitMessage(prNumber, resolved) {
    const maxFileLen = Math.max(...resolved.map(r => r.file.length));
    const lines = resolved.map(r => `  ${r.file.padEnd(maxFileLen)}  → used ${r.side}`);
    return `Resolve merge conflicts — PR #${prNumber}\n\n${lines.join("\n")}`;
}
// ─── Conflict resolution: two-phase flow ─────────────────────────────────────
//
// Phase 1 (`validateInWorktree`): sandboxed merge in a tmp worktree. Builds
// the resolution plan with index-state fingerprints.
//
// Phase 2 (`applyResolutions`): replays the plan in the user's working tree.
//
// Direction (both phases): worktree starts on PR HEAD, BASE is merged in.
//   ours / stage 2 = PR head = "incoming"
//   theirs / stage 3 = base   = "baseline"
//
// `incoming` → stage 2, `baseline` → stage 3. When the chosen side has no
// stage (modify/delete), we stage a `git rm`. Resolution is verified by the
// unmerged index (`git ls-files -u`), not by byte-scanning for marker text.
/**
 * Apply each resolution to whichever working tree we're given (sandbox in
 * Phase 1, user's tree in Phase 2). Returns null on success, an error string
 * on failure. Mutates `plan` to fill in the index-state fingerprint per file.
 */
function applyPlanInWorkTree(workTree, plan, skipped) {
    for (const entry of plan) {
        const wantedStage = entry.side === "incoming" ? 2 : 3;
        const stages = getUnmergedStages(workTree, entry.path);
        if (stages.length === 0)
            return `No unmerged stages for ${entry.path}; refusing to delete a non-conflicting path`;
        const hasWanted = stages.some(s => s.stage === wantedStage);
        if (!hasWanted) {
            // Selected side deleted the file (modify/delete conflict).
            const rm = gitExecSafe(["--literal-pathspecs", "rm", "-f", "--", entry.path], workTree);
            if (!rm.ok) {
                return `git rm failed for ${entry.path} (selected side deleted the file): ${rm.stderr}`;
            }
            entry.fingerprint = { kind: "deleted" };
            continue;
        }
        // checkout-index works straight off the index entries — handles symlinks,
        // executable modes, binaries, and submodules, which `git checkout --ours`
        // does not.
        const co = gitExecSafe(["--literal-pathspecs", "checkout-index", "-f", `--stage=${wantedStage}`, "--", entry.path], workTree);
        if (!co.ok) {
            return `git checkout-index --stage=${wantedStage} failed for ${entry.path}: ${co.stderr}`;
        }
        const add = gitExecSafe(["--literal-pathspecs", "add", "--", entry.path], workTree);
        if (!add.ok) {
            return `git add failed for ${entry.path}: ${add.stderr}`;
        }
        entry.fingerprint = getStagedFingerprint(workTree, entry.path);
    }
    // Verify by reading the unmerged index — files may legitimately contain
    // `<<<<<<<` literally (this codebase, for one), so byte-scanning is wrong.
    const remaining = getUnmergedPaths(workTree);
    const expectedSkipped = new Set(skipped);
    if (remaining.length !== expectedSkipped.size || remaining.some(path => !expectedSkipped.has(path))) {
        return "Remaining unmerged paths differ from the expected skipped files";
    }
    return null;
}
// ─── Phase 1: validate in tmp worktree ───────────────────────────────────────
export function validateInWorktree(gitRoot, base, head, resolutions, prSpec = { pullNumber: 0 }) {
    // Prune stale worktree state from previous runs (killed processes etc.).
    gitExecSafe(["worktree", "prune"], gitRoot);
    const worktreeDir = allocWorktreeDir(gitRoot, "resolve");
    try {
        const refs = fetchPrRefs(gitRoot, base, head, { pullNumber: prSpec.pullNumber });
        // Worktree at PR HEAD; merge BASE into it (the correct direction for a
        // commit that lives on the PR head branch).
        gitExec(["worktree", "add", "--detach", worktreeDir, refs.headSha], gitRoot);
        const mergeResult = gitExecSafe(["merge", "--no-commit", "--no-ff", refs.baseSha], worktreeDir);
        if (mergeResult.ok) {
            return {
                status: "validated", conflictFiles: [], resolutionPlan: [],
                skipped: [], warnings: ["No conflicts found — PR merges cleanly."],
            };
        }
        const conflictFiles = getUnmergedPaths(worktreeDir);
        if (conflictFiles.length === 0) {
            return {
                status: "failed", conflictFiles: [], resolutionPlan: [],
                skipped: [], warnings: [],
                error: `Merge failed for non-conflict reasons: ${mergeResult.stderr}`,
            };
        }
        const conflictSet = new Set(conflictFiles);
        const resolutionPlan = [];
        const warnings = [];
        for (const [file, side] of resolutions) {
            if (!conflictSet.has(file)) {
                const closest = findClosestMatch(file, conflictFiles);
                warnings.push(closest
                    ? `⚠ ${file} has no conflicts. Did you mean \`${closest}\`?`
                    : `⚠ ${file} has no conflicts, flag ignored`);
                continue;
            }
            resolutionPlan.push({
                path: file, side, fingerprint: { kind: "deleted" },
            });
        }
        if (resolutionPlan.length === 0 && resolutions.size > 0) {
            return {
                status: "failed", conflictFiles, resolutionPlan: [],
                skipped: conflictFiles, warnings,
                error: "No valid resolution flags — all specified files either have no conflicts or were not found.",
            };
        }
        const resolvedPaths = new Set(resolutionPlan.map(r => r.path));
        const skipped = conflictFiles.filter(f => !resolvedPaths.has(f));
        const applyErr = applyPlanInWorkTree(worktreeDir, resolutionPlan, skipped);
        if (applyErr) {
            return {
                status: "failed", conflictFiles, resolutionPlan, skipped: [],
                warnings, error: applyErr,
            };
        }
        return { status: "validated", conflictFiles, resolutionPlan, skipped, warnings };
    }
    catch (err) {
        return {
            status: "failed", conflictFiles: [], resolutionPlan: [],
            skipped: [], warnings: [], error: err.message || String(err),
        };
    }
    finally {
        cleanupWorktree(gitRoot, worktreeDir);
    }
}
// ─── Phase 2: apply in the user's working tree ───────────────────────────────
export function applyResolutions(opts, validation) {
    const { gitRoot, base, head, pullNumber } = opts;
    // Pre-flight: detached HEAD → no branch to commit on.
    const headRef = gitExecSafe(["symbolic-ref", "HEAD"], gitRoot);
    if (!headRef.ok) {
        return {
            status: "aborted",
            error: "✗ HEAD is detached. Check out the PR's head branch before resolving conflicts.",
        };
    }
    // Pre-flight: bare repo has no working tree.
    const isBare = gitExecSafe(["rev-parse", "--is-bare-repository"], gitRoot);
    if (isBare.stdout === "true") {
        return {
            status: "aborted",
            error: "✗ This is a bare repository. Conflict resolution requires a working tree.",
        };
    }
    // Pre-flight: clean working tree. (Pre-existing unfinished merge state is
    // checked below; this catches uncommitted edits in tracked files.)
    const status = gitExecSafe(["status", "--porcelain"], gitRoot);
    if (status.stdout.length > 0 && !mergeAlreadyInProgress(gitRoot)) {
        return {
            status: "aborted",
            error: "✗ Working tree has uncommitted changes. Commit or stash them first.",
        };
    }
    // Re-fetch and verify refs into the private namespace before committing.
    // Even though Phase 1 already fetched, we re-verify to surface ref movement
    // between phases as a hard error rather than silently committing the wrong
    // merge.
    let refs;
    try {
        refs = fetchPrRefs(gitRoot, base, head, { pullNumber });
    }
    catch (e) {
        return { status: "aborted", error: `✗ ${e.message}` };
    }
    // Verify the user's current branch is on the PR head — i.e. committing on
    // it actually updates the PR. This is the fix for the prior bug where a
    // merge from `base` produced a commit on `base`.
    const userHeadSha = gitExec(["rev-parse", "HEAD"], gitRoot);
    if (userHeadSha !== refs.headSha) {
        const branchName = headRef.stdout.replace(/^refs\/heads\//, "");
        return {
            status: "aborted",
            error: `✗ Current branch (${branchName} at ${userHeadSha.slice(0, 12)}) is not at the PR head ` +
                `(${refs.headSha.slice(0, 12)}). Check out the PR head branch and ensure it's up to date:\n` +
                `    git fetch origin\n` +
                `    git checkout ${head} && git reset --hard ${refs.headSha}\n` +
                `  (or use \`gh pr checkout ${pullNumber}\`)`,
        };
    }
    // Start (or resume) the merge in the user's working tree.
    const mergeWasInProgress = mergeAlreadyInProgress(gitRoot);
    if (!mergeWasInProgress) {
        const mergeResult = gitExecSafe(["merge", "--no-commit", "--no-ff", refs.baseSha], gitRoot);
        if (mergeResult.ok) {
            // No conflicts after all — abort the clean merge to leave the tree as
            // we found it.
            gitExecSafe(["merge", "--abort"], gitRoot);
            return { status: "no_conflicts" };
        }
    }
    // Check the complete conflict set before changing an existing merge.
    let initialStateError = null;
    try {
        const remaining = getUnmergedPaths(gitRoot);
        const expected = new Set(validation.conflictFiles);
        if (remaining.length !== expected.size || remaining.some(path => !expected.has(path))) {
            initialStateError = "Unmerged paths differ from the validated resolution plan";
        }
    }
    catch (err) {
        initialStateError = err.message || String(err);
    }
    if (initialStateError) {
        if (!mergeWasInProgress)
            gitExecSafe(["merge", "--abort"], gitRoot);
        return {
            status: "aborted",
            error: `✗ ${initialStateError}. ` + (mergeWasInProgress
                ? "Existing merge was left unchanged."
                : "Merge aborted — working tree restored."),
        };
    }
    // Replay each validated resolution in the user's working tree.
    const replayPlan = validation.resolutionPlan.map(r => ({
        path: r.path, side: r.side, fingerprint: { kind: "deleted" },
    }));
    let applyErr;
    try {
        applyErr = applyPlanInWorkTree(gitRoot, replayPlan, validation.skipped);
    }
    catch (err) {
        applyErr = err.message || String(err);
    }
    if (applyErr) {
        gitExecSafe(["merge", "--abort"], gitRoot);
        return {
            status: "aborted",
            error: `✗ ${applyErr}. Merge aborted — working tree restored.`,
        };
    }
    // Verify the user-tree fingerprints match the sandbox plan — if they don't,
    // the branches moved between phases and we should not commit.
    for (let i = 0; i < replayPlan.length; i++) {
        const expected = validation.resolutionPlan[i].fingerprint;
        const actual = replayPlan[i].fingerprint;
        if (expected.kind !== actual.kind ||
            expected.oid !== actual.oid ||
            expected.mode !== actual.mode) {
            gitExecSafe(["merge", "--abort"], gitRoot);
            return {
                status: "aborted",
                error: `✗ Resolution fingerprint mismatch for ${replayPlan[i].path}. ` +
                    `Sandbox produced ${JSON.stringify(expected)}, ` +
                    `working tree produced ${JSON.stringify(actual)}. ` +
                    `The branches likely moved between validation and apply — merge aborted, working tree restored.`,
            };
        }
    }
    // Re-verify SHAs one last time before committing.
    const baseStill = gitExec(["rev-parse", refs.baseRef], gitRoot);
    const headStill = gitExec(["rev-parse", refs.headRef], gitRoot);
    if (baseStill !== refs.baseSha || headStill !== refs.headSha) {
        gitExecSafe(["merge", "--abort"], gitRoot);
        return {
            status: "aborted",
            error: "✗ Refs moved between fetch and commit. Merge aborted — re-run to retry.",
        };
    }
    const resolved = replayPlan.map(r => ({ file: r.path, side: r.side }));
    // If the user only specified some of the conflicting files, leave the
    // merge in progress so they can resolve the rest by hand.
    if (validation.skipped.length > 0) {
        return {
            status: "partial",
            resolved,
            skipped: validation.skipped,
            warnings: validation.warnings,
        };
    }
    const commitMsg = buildCommitMessage(pullNumber, resolved);
    gitExec(["commit", "--no-edit", "-m", commitMsg], gitRoot);
    const newCommit = gitExec(["rev-parse", "HEAD"], gitRoot);
    return {
        status: "committed",
        resolved,
        warnings: validation.warnings,
        commitMessage: commitMsg,
        commitSha: newCommit,
        pushHint: { branch: head },
    };
}
function mergeAlreadyInProgress(workTree) {
    // Worktree-safe: don't peek at <root>/.git/MERGE_HEAD as a file path, since
    // `<root>/.git` is a gitfile in linked worktrees.
    const r = gitExecSafe(["rev-parse", "-q", "--verify", "MERGE_HEAD"], workTree);
    return r.ok && r.stdout.length > 0;
}
// ─── resolveConflicts — orchestration ────────────────────────────────────────
export function resolveConflicts(opts) {
    // Single command — internally: validate in a tmp worktree, then apply to
    // the user's working tree. There is no separate "dry-run" mode.
    process.stderr.write(`Validating resolutions in sandbox worktree...\n`);
    const validation = validateInWorktree(opts.gitRoot, opts.base, opts.head, opts.resolutions, { pullNumber: opts.pullNumber });
    for (const w of validation.warnings) {
        process.stderr.write(`${w}\n`);
    }
    if (validation.status === "failed") {
        process.stderr.write(`\n✗ ${validation.error}\n`);
        process.stderr.write(`  Your working tree was NOT modified.\n`);
        return { status: "aborted", error: validation.error };
    }
    if (validation.resolutionPlan.length === 0) {
        process.stderr.write(`No conflicts to resolve.\n`);
        return { status: "no_conflicts" };
    }
    process.stderr.write(`\n✓ Validation passed:\n`);
    for (const r of validation.resolutionPlan) {
        process.stderr.write(`  ${r.path}  → will use ${r.side}\n`);
    }
    if (validation.skipped.length > 0) {
        process.stderr.write(`  (${validation.skipped.length} file${validation.skipped.length !== 1 ? "s" : ""} skipped — no flag specified)\n`);
    }
    process.stderr.write(`\nApplying to your working tree...\n`);
    const result = applyResolutions(opts, validation);
    if (result.status === "committed") {
        process.stderr.write(`\n✓ Resolved ${result.resolved.length} conflict${result.resolved.length !== 1 ? "s" : ""}:\n`);
        for (const r of result.resolved) {
            process.stderr.write(`  ${r.file}  → used ${r.side}\n`);
        }
        process.stderr.write(`\n✓ Committed ${result.commitSha?.slice(0, 12)} on ${opts.head}\n`);
        process.stderr.write(`→ Run: git push origin ${opts.head} when ready\n`);
    }
    else if (result.status === "partial") {
        process.stderr.write(`\n✓ Resolved ${result.resolved.length} of ${result.resolved.length + result.skipped.length} conflicts:\n`);
        for (const r of result.resolved) {
            process.stderr.write(`  ${r.file}  → used ${r.side}\n`);
        }
        process.stderr.write(`\n⚠ Skipped — no resolution specified (merge is left in progress):\n`);
        for (const s of result.skipped) {
            process.stderr.write(`  ${s}\n`);
        }
        process.stderr.write(`\n→ Resolve remaining conflicts, then run:\n`);
        process.stderr.write(`  git add ${result.skipped.join(" ")} && git merge --continue\n`);
    }
    else if (result.status === "aborted") {
        process.stderr.write(`\n✗ ${result.error}\n`);
    }
    return result;
}
