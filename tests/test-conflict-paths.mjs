import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyResolutions, extractConflicts, validateInWorktree } from "../dist/pr-renderer.js";

const unusual = ["line\nbreak.txt", "tab\tname.txt", "quote\"name.txt", "back\\slash.txt",
  " leading.txt", "trailing.txt ", "café.txt", ":(glob)*.txt", "ordinary.txt"];
const decoy = '"line\\nbreak.txt"';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "git-print-paths-"));
  const git = (...args) => execFileSync("git", args, {
    cwd: dir, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    for (const path of unusual) writeFileSync(join(dir, path), "original\n");
    writeFileSync(join(dir, decoy), "unrelated tracked file\n");
    git("add", "-A");
    git("commit", "-m", "initial");
    git("checkout", "-b", "base");
    for (const path of unusual) writeFileSync(join(dir, path), "base\n");
    git("commit", "-am", "base");
    git("checkout", "-b", "head", "main");
    for (const path of unusual) writeFileSync(join(dir, path), "head\n");
    git("commit", "-am", "head");
    git("remote", "add", "origin", dir);
    return {
      dir, git,
      opts: { gitRoot: dir, owner: "test", repo: "test", pullNumber: 0, token: "",
        base: "base", head: "head", resolutions: new Map() },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

test("discovery and partial/full resolution preserve exact filenames and the quoted-name decoy", () => {
  const { dir, git, opts } = fixture();
  try {
    assert.deepEqual(new Set(extractConflicts(dir, "base", "head").map(f => f.path)), new Set(unusual));
    const resolutions = new Map(unusual.slice(0, -1).map(path => [path, "incoming"]));
    const validation = validateInWorktree(dir, "base", "head", resolutions);
    assert.equal(validation.status, "validated", validation.error);
    assert.deepEqual(new Set(validation.conflictFiles), new Set(unusual));
    assert.deepEqual(validation.skipped, [unusual.at(-1)]);
    const partial = applyResolutions({ ...opts, resolutions }, validation);
    assert.equal(partial.status, "partial", partial.error);
    assert.equal(readFileSync(join(dir, decoy), "utf8"), "unrelated tracked file\n");
    for (const path of resolutions.keys()) assert.equal(readFileSync(join(dir, path), "utf8"), "head\n");
    assert.deepEqual(git("diff", "--name-only", "--diff-filter=U", "-z").split("\0").filter(Boolean),
      [unusual.at(-1)]);
    git("merge", "--abort");

    for (const path of unusual) resolutions.set(path, "baseline");
    const complete = validateInWorktree(dir, "base", "head", resolutions);
    assert.equal(complete.status, "validated", complete.error);
    const result = applyResolutions({ ...opts, resolutions }, complete);
    assert.equal(result.status, "committed", result.error);
    assert.equal(git("ls-files", "-u", "-z"), "");
    assert.equal(git("status", "--porcelain"), "");
    for (const path of unusual) assert.equal(readFileSync(join(dir, path), "utf8"), "base\n");
    assert.equal(readFileSync(join(dir, decoy), "utf8"), "unrelated tracked file\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a quoted display name cannot select the unrelated tracked file", () => {
  const { dir, git } = fixture();
  try {
    const validation = validateInWorktree(dir, "base", "head", new Map([[decoy, "incoming"]]));
    assert.equal(validation.status, "failed");
    assert.equal(validation.resolutionPlan.length, 0);
    assert.equal(readFileSync(join(dir, decoy), "utf8"), "unrelated tracked file\n");
    assert.equal(git("status", "--porcelain"), "");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("replay refuses a path without unmerged stages instead of deleting it", () => {
  const { dir, git, opts } = fixture();
  try {
    const validation = validateInWorktree(dir, "base", "head",
      new Map([[unusual.at(-1), "incoming"]]));
    assert.equal(validation.status, "validated", validation.error);
    // Simulate a stale or malformed plan referring to the quoted-name collision.
    validation.resolutionPlan[0] = { path: decoy, side: "incoming", fingerprint: { kind: "deleted" } };
    const head = git("rev-parse", "HEAD");
    const result = applyResolutions(opts, validation);
    assert.equal(result.status, "aborted", result.error);
    assert.equal(readFileSync(join(dir, decoy), "utf8"), "unrelated tracked file\n");
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(git("status", "--porcelain"), "");
    assert.ok(existsSync(join(dir, unusual[0])));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("replay rejects unexpected remaining conflicts before returning partial or committing", () => {
  const { dir, git, opts } = fixture();
  try {
    const validation = validateInWorktree(dir, "base", "head",
      new Map([[unusual.at(-1), "incoming"]]));
    assert.equal(validation.status, "validated", validation.error);
    validation.skipped = [];
    const head = git("rev-parse", "HEAD");
    const result = applyResolutions(opts, validation);
    assert.equal(result.status, "aborted", result.error);
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(readFileSync(join(dir, decoy), "utf8"), "unrelated tracked file\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("empty and failed Git index lookups never become deletion resolutions", () => {
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const originalPath = process.env.PATH;
  const originalRealGit = process.env.GIT_PRINT_TEST_REAL_GIT;
  for (const [flag, status] of [["-u", 0], ["-u", 71], ["--stage", 71]]) {
    const { dir, git, opts } = fixture();
    const bin = mkdtempSync(join(tmpdir(), "git-print-index-failure-"));
    try {
      const resolutions = new Map([[unusual.at(-1), "incoming"]]);
      const validation = validateInWorktree(dir, "base", "head", resolutions);
      assert.equal(validation.status, "validated", validation.error);
      const head = git("rev-parse", "HEAD");
      const wrapper = join(bin, "git");
      writeFileSync(wrapper, '#!/bin/sh\nif [ "$1" = "--literal-pathspecs" ]; then shift; fi\nif [ "$1" = "ls-files" ] && [ "$2" = "' + flag +
        '" ]; then\n  printf "injected index lookup failure\\n" >&2\n  exit ' + status +
        '\nfi\nexec "$GIT_PRINT_TEST_REAL_GIT" "$@"\n');
      chmodSync(wrapper, 0o755);
      process.env.GIT_PRINT_TEST_REAL_GIT = realGit;
      process.env.PATH = bin + ":" + originalPath;
      const sandbox = validateInWorktree(dir, "base", "head", resolutions);
      assert.equal(sandbox.status, "failed", "sandbox must reject " + flag + " exit " + status);
      const result = applyResolutions({ ...opts, resolutions }, validation);
      assert.equal(result.status, "aborted", result.error);
      assert.equal(git("rev-parse", "HEAD"), head);
      assert.equal(git("status", "--porcelain"), "");
      assert.equal(readFileSync(join(dir, decoy), "utf8"), "unrelated tracked file\n");
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalRealGit === undefined) delete process.env.GIT_PRINT_TEST_REAL_GIT;
      else process.env.GIT_PRINT_TEST_REAL_GIT = originalRealGit;
      rmSync(bin, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a changed conflict set leaves an existing merge untouched", () => {
  const { dir, git, opts } = fixture();
  try {
    const path = unusual.at(-1);
    const validation = validateInWorktree(dir, "base", "head", new Map([[path, "incoming"]]));
    assert.equal(validation.status, "validated", validation.error);
    assert.throws(() => git("merge", "--no-commit", "--no-ff", "base"));
    git("checkout-index", "-f", "--stage=2", "--", path);
    git("--literal-pathspecs", "add", "--", path);
    const index = git("ls-files", "--stage", "-z");
    const mergeHead = git("rev-parse", "MERGE_HEAD");
    const result = applyResolutions(opts, validation);
    assert.equal(result.status, "aborted", result.error);
    assert.equal(git("ls-files", "--stage", "-z"), index);
    assert.equal(git("rev-parse", "MERGE_HEAD"), mergeHead);
    assert.equal(readFileSync(join(dir, decoy), "utf8"), "unrelated tracked file\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("non-UTF-8 paths fail without aliasing a valid filename", () => {
  const { dir, git } = fixture();
  const invalid = Buffer.concat([Buffer.from(dir + "/"), Buffer.from([0xff]), Buffer.from(".txt")]);
  const replacement = "\ufffd.txt";
  try {
    git("checkout", "main");
    writeFileSync(invalid, "original\n");
    writeFileSync(join(dir, replacement), "unrelated UTF-8 filename\n");
    git("add", "-A");
    git("commit", "-m", "raw filename");
    git("branch", "-f", "base", "main");
    git("branch", "-f", "head", "main");
    git("checkout", "base");
    writeFileSync(invalid, "base\n");
    git("commit", "-am", "base raw filename");
    git("checkout", "head");
    writeFileSync(invalid, "head\n");
    git("commit", "-am", "head raw filename");
    assert.throws(() => extractConflicts(dir, "base", "head"), /non-UTF-8/);
    const validation = validateInWorktree(dir, "base", "head", new Map([[replacement, "incoming"]]));
    assert.equal(validation.status, "failed");
    assert.match(validation.error, /non-UTF-8/);
    assert.equal(readFileSync(join(dir, replacement), "utf8"), "unrelated UTF-8 filename\n");
    assert.equal(git("status", "--porcelain"), "");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
