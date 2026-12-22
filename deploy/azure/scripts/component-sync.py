"""Reconcile verified component heads into one reviewable backend lock PR."""
from __future__ import annotations

import argparse
import base64
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from dataclasses import dataclass
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen

OWNER = "ALSM-Project"
BACKEND = f"{OWNER}/ALSM_WEB_BE"
BRANCH = "develop"  # backend (ALSM_WEB_BE) integration branch: the lock PR base and the trusted workflow ref
# Verified source branch of every component. The repositories do not share one branch:
# the two tool repositories integrate on main, the backend and frontends on develop.
SOURCE_BRANCHES = {
    "ALSM_WEB_BE": "develop",
    "ALSM_TOOL_BE": "main",
    "ALSM_TOOL": "main",
    "ALSM_WEB_FE_1": "develop",
    "ALSM_WEB_FE_2": "develop",
    "ALSM_WEB_FE_3": "develop",
}
BOT_BRANCH = "chore/component-lock-sync"
LOCK_PATH = "deploy/azure/components.lock"
CI_PATH = ".github/workflows/ci.yml"
COMMIT_MESSAGE = "chore(ci): synchronize verified components"
COMPONENT_STEPS = {
    "ALSM_TOOL_BE": ("Compile, lint and test the production engine",),
    "ALSM_TOOL": ("Lint converter", "Compile converter", "Run BMS and DSPF unit tests"),
    "ALSM_WEB_FE_1": ("Code Linting", "Run Automated Tests", "Build Frontend"),
    "ALSM_WEB_FE_2": ("Code Linting", "Run Automated Tests", "Build Frontend Application"),
    "ALSM_WEB_FE_3": ("Code Linting", "Run Automated Tests", "Build Frontend Application"),
}
# These two tool commits are already deployed but predate develop CI. They may remain
# unchanged during migration; every new pin (including a rollback) requires CI proof.
LEGACY_PINS = {
    "ALSM_TOOL_BE": "422a43c9c61721012172833f17911dd3f7339dae",
    "ALSM_TOOL": "bbafb3ad86665d40dddcec36687c42d6fa103e40",
}
SHA = re.compile(r"[0-9a-f]{40}")


def source_branch(name: str) -> str:
    """Branch whose heads and push CI runs may be pinned for a component (or the backend)."""
    try:
        return SOURCE_BRANCHES[name.split("/")[-1]]
    except KeyError:
        raise SyncError(f"{name}: no configured source branch") from None


class SyncError(RuntimeError):
    pass


class NotFound(SyncError):
    pass


@dataclass(frozen=True)
class Proof:
    sha: str
    run_id: int
    attempt: int

    def line(self, name: str) -> str:
        return f"# ci-proof {name} {self.sha} {self.run_id} {self.attempt}"


@dataclass
class Lock:
    text: str
    pins: dict[str, str]
    proofs: dict[str, Proof]

    @classmethod
    def parse(cls, text: str, require_proof: bool = True) -> Lock:
        pins: dict[str, str] = {}
        proofs: dict[str, Proof] = {}
        for raw in text.splitlines():
            line = raw.strip()
            if line.startswith("# ci-proof"):
                parts = line.split()
                if len(parts) != 6:
                    raise SyncError("Malformed CI proof")
                _, _, name, sha, run, attempt = parts
                if (name not in COMPONENT_STEPS or name in proofs or not SHA.fullmatch(sha)
                        or not run.isdecimal() or not attempt.isdecimal()
                        or int(run) < 1 or int(attempt) < 1):
                    raise SyncError("Invalid or duplicate CI proof")
                proofs[name] = Proof(sha, int(run), int(attempt))
            elif line and not line.startswith("#"):
                parts = line.split()
                if len(parts) != 3:
                    raise SyncError("Malformed component row")
                name, repo, sha = parts
                if (name not in COMPONENT_STEPS or name in pins
                        or repo != f"{OWNER}/{name}" or not SHA.fullmatch(sha)):
                    raise SyncError("Invalid or duplicate component row")
                pins[name] = sha
        if pins.keys() != COMPONENT_STEPS.keys():
            raise SyncError("The lock must contain exactly the five ALSM components")
        for name, proof in proofs.items():
            if proof.sha != pins[name]:
                raise SyncError(f"{name}: CI proof does not match locked SHA")
        if require_proof:
            for name, sha in pins.items():
                if name not in proofs and LEGACY_PINS.get(name) != sha:
                    raise SyncError(f"{name}: missing CI proof for {sha}")
        return cls(text, pins, proofs)

    def updated(self, updates: dict[str, Proof]) -> Lock:
        proofs = self.proofs | updates
        lines = []
        for line in self.text.splitlines():
            if line.strip().startswith("# ci-proof"):
                continue
            parts = line.split()
            if parts and parts[0] in updates:
                line = line.replace(self.pins[parts[0]], updates[parts[0]].sha, 1)
            lines.append(line)
        lines.extend(proofs[name].line(name) for name in COMPONENT_STEPS if name in proofs)
        return Lock.parse("\n".join(lines) + "\n")


class GitHub:
    def __init__(self, token: str = ""):
        self.token = token

    def request(self, method: str, path: str, payload: dict | None = None):
        headers = {
            "Accept": "application/vnd.github+json",
            "User-Agent": "ALSM-component-sync",
            "X-GitHub-Api-Version": "2022-11-28",
        }
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        data = None
        if payload is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(payload).encode()
        for attempt in range(3 if method == "GET" else 1):
            try:
                req = Request(f"https://api.github.com/{path}", data, headers, method=method)
                with urlopen(req, timeout=30) as reply:
                    return json.load(reply)
            except HTTPError as exc:
                if exc.code == 404:
                    raise NotFound(f"GitHub {method} {path}: HTTP 404") from None
                if method != "GET" or exc.code not in (429, 500, 502, 503, 504) or attempt == 2:
                    raise SyncError(f"GitHub {method} {path}: HTTP {exc.code}") from None
            except (URLError, TimeoutError):
                if method != "GET" or attempt == 2:
                    raise SyncError(f"GitHub {method} {path}: connection failed") from None
            time.sleep(2 ** attempt)

    def get(self, path: str):
        return self.request("GET", path)

    def head(self, repository: str) -> str:
        sha = self.get(f"repos/{repository}/branches/{source_branch(repository)}")["commit"]["sha"]
        if not SHA.fullmatch(sha):
            raise SyncError(f"{repository}: invalid branch SHA")
        return sha

    def comparison(self, name: str, previous: str, candidate: str) -> str:
        return self.get(f"repos/{OWNER}/{name}/compare/{previous}...{candidate}?per_page=1")["status"]

    def on_source_branch(self, name: str, sha: str) -> bool:
        """True when the commit is reachable from the current head of the component's source branch."""
        head = self.head(f"{OWNER}/{name}")
        return head == sha or self.comparison(name, sha, head) == "ahead"

    def verified(self, name: str, sha: str) -> Proof | None:
        repository = f"{OWNER}/{name}"
        branch = source_branch(name)
        query = urlencode({"branch": branch, "event": "push", "head_sha": sha, "per_page": 10})
        path = f"repos/{repository}/actions/workflows/ci.yml/runs?{query}"
        try:
            runs = self.get(path)["workflow_runs"]
        except NotFound:
            # In migration a component may not yet have the CI workflow on its source branch.
            return None
        # A new run or re-run of the same SHA supersedes prior results.
        if not runs:
            return None
        run = max(runs, key=lambda item: (item["run_number"], item["run_attempt"]))
        if (run["head_sha"] != sha or run["head_branch"] != branch or run["event"] != "push"
                or run["path"] != CI_PATH
                or run.get("head_repository", {}).get("full_name", "").lower() != repository.lower()
                or run["status"] != "completed" or run["conclusion"] != "success"):
            return None
        run_id, attempt = run["id"], run["run_attempt"]
        jobs = self.get(f"repos/{repository}/actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100")["jobs"]
        matches = [job for job in jobs if job["name"] == "Build & Validate"]
        if len(matches) != 1 or matches[0]["status"] != "completed" or matches[0]["conclusion"] != "success":
            return None
        succeeded = {step["name"] for step in matches[0]["steps"] if step["conclusion"] == "success"}
        if not set(COMPONENT_STEPS[name]) <= succeeded:
            return None
        return Proof(sha, run_id, attempt)


def plan(lock: Lock, reader: GitHub, *, log: bool = True) -> dict[str, Proof]:
    updates = {}
    for name, previous in lock.pins.items():
        head = reader.head(f"{OWNER}/{name}")
        if head == previous:
            if name not in lock.proofs:
                proof = reader.verified(name, head)
                if proof:
                    updates[name] = proof
            continue
        proof = reader.verified(name, head)
        if proof is None:
            if log:
                print(f"{name}: current {source_branch(name)} has no successful required CI; keeping {previous}")
            continue
        if reader.comparison(name, previous, head) != "ahead":
            if log:
                print(f"{name}: refusing non-fast-forward component change; keeping {previous}")
            continue
        updates[name] = proof
        if log:
            print(f"{name}: {previous} -> {head} (CI run {proof.run_id}, attempt {proof.attempt})")
    return updates


def verify_changes(base: Lock, candidate: Lock, reader: GitHub, current_only: bool = False) -> None:
    for name, sha in candidate.pins.items():
        previous = base.pins[name]
        proof = candidate.proofs.get(name)
        if sha == previous and proof == base.proofs.get(name):
            continue
        if proof is None or reader.verified(name, sha) != proof:
            raise SyncError(f"{name}: changed lock must cite the successful CI run for {sha}")
        if sha != previous and not reader.on_source_branch(name, sha):
            raise SyncError(f"{name}: {sha} is not on the {source_branch(name)} branch")
        if current_only:
            if reader.head(f"{OWNER}/{name}") != sha:
                raise SyncError(f"{name}: CI proof is superseded by a newer {source_branch(name)} head")
            if sha != previous and reader.comparison(name, previous, sha) != "ahead":
                raise SyncError(f"{name}: automation cannot roll back or change component ancestry")
        print(f"{name}: verified CI run {proof.run_id}, attempt {proof.attempt}")


def git(*args: str, env: dict | None = None) -> str:
    result = subprocess.run(["git", *args], env=env, text=True, capture_output=True)
    if result.returncode:
        # Do not print HTTP configuration or credentials on a failed push.
        raise SyncError(f"git {args[0]} failed (exit {result.returncode})")
    return result.stdout.rstrip("\n")


def open_pr(writer: GitHub, bot: str) -> dict | None:
    query = urlencode({"state": "open", "head": f"{OWNER}:{BOT_BRANCH}", "base": BRANCH})
    prs = writer.get(f"repos/{BACKEND}/pulls?{query}")
    if len(prs) > 1:
        raise SyncError("Multiple open PRs on the reserved automation branch")
    if prs and (prs[0]["user"]["login"].lower() != bot.lower()
                or prs[0]["head"]["repo"]["full_name"].lower() != BACKEND.lower()):
        raise SyncError("The reserved branch already has a non-automation PR")
    return prs[0] if prs else None


def pr_body(lock: Lock, updates: dict[str, Proof]) -> str:
    lines = ["Verified component commits from each repository's source branch (tool repositories: main; others: develop). Review and merge through the normal required CI checks.",
             "", "| Component | Previous SHA | Verified SHA | CI run |", "|---|---|---|---|"]
    for name, proof in updates.items():
        link = f"https://github.com/{OWNER}/{name}/actions/runs/{proof.run_id}/attempts/{proof.attempt}"
        lines.append(f"| {name} | `{lock.pins[name][:12]}` | `{proof.sha}` | [CI #{proof.run_id}]({link}) |")
    lines.extend(["", "Azure release is triggered only by successful backend develop CI after merge; "
                  "the azure-production environment still requires approval."])
    return "\n".join(lines)


def branch_tip() -> str:
    output = git("ls-remote", "--heads", "origin", f"refs/heads/{BOT_BRANCH}")
    return output.split()[0] if output else ""


def reconcile(lock: Lock, reader: GitHub, writer: GitHub | None, base_sha: str, bot: str = "") -> None:
    updates = plan(lock, reader)
    target = lock.updated(updates) if updates else lock
    if writer is None:
        print(f"DRY RUN: {len(updates)} component update(s); no GitHub writes")
        return
    if writer.head(BACKEND) != base_sha:
        raise SyncError("Backend develop advanced; retry from the new head")
    pr = open_pr(writer, bot)
    # Re-read all five heads and CI results before changing the shared automation branch.
    if plan(lock, reader, log=False) != updates:
        raise SyncError("A component changed during reconciliation; retry")
    if writer.head(BACKEND) != base_sha:
        raise SyncError("Backend develop advanced during planning; retry")
    if not updates:
        if pr:
            writer.request("PATCH", f"repos/{BACKEND}/pulls/{pr['number']}", {"state": "closed"})
            print(f"Closed superseded component PR #{pr['number']}")
        else:
            print("No verified updates")
        return

    # GitHub App identity is used for both the commit author and authenticated push.
    bot_id = writer.get(f"users/{quote(bot, safe='')}")["id"]
    email = f"{bot_id}+{bot}@users.noreply.github.com"
    tip = branch_tip()
    if tip:
        git("fetch", "--no-tags", "origin", f"refs/heads/{BOT_BRANCH}")
        if git("show", "-s", "--format=%ae", tip) != email:
            raise SyncError("Reserved branch contains a commit from another author")
    same_snapshot = (
        bool(tip) and git("show", "-s", "--format=%P", tip) == base_sha
        and git("diff", "--name-only", base_sha, tip) == LOCK_PATH
        and git("show", f"{tip}:{LOCK_PATH}") + "\n" == target.text
    )
    if not same_snapshot:
        if git("status", "--porcelain"):
            raise SyncError("Synchronization requires a clean checkout")
        Path(LOCK_PATH).write_text(target.text, encoding="utf-8", newline="\n")
        git("add", "--", LOCK_PATH)
        git("-c", f"user.name={bot}", "-c", f"user.email={email}", "commit", "-m", COMMIT_MESSAGE)
        new_tip = git("rev-parse", "HEAD")
        # The lease fails if another writer or a merge moved/deleted our observed branch.
        push_env = os.environ | {
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": "http.https://github.com/.extraheader",
            "GIT_CONFIG_VALUE_0": "AUTHORIZATION: basic " + base64.b64encode(
                f"x-access-token:{writer.token}".encode()).decode(),
            "GIT_TERMINAL_PROMPT": "0",
        }
        git("push", f"--force-with-lease=refs/heads/{BOT_BRANCH}:{tip}", "origin",
            f"HEAD:refs/heads/{BOT_BRANCH}", env=push_env)
    else:
        new_tip = tip
        print("Reusing existing verified automation snapshot")
    if writer.head(BACKEND) != base_sha or branch_tip() != new_tip:
        raise SyncError("Backend or automation branch advanced while publishing; retry")
    pr = open_pr(writer, bot)
    body = pr_body(lock, updates)
    if pr:
        if pr["head"]["sha"] != new_tip:
            raise SyncError("PR branch moved while publishing; retry")
        if pr["body"] != body:
            writer.request("PATCH", f"repos/{BACKEND}/pulls/{pr['number']}", {"body": body})
        print(f"Updated component PR {pr['html_url']}")
    else:
        pr = writer.request("POST", f"repos/{BACKEND}/pulls", {
            "title": "chore(ci): synchronize verified component commits",
            "head": BOT_BRANCH, "base": BRANCH, "body": body,
        })
        print(f"Created component PR {pr['html_url']}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    check = sub.add_parser("check", help="Check lock structure and SHA/proof consistency")
    check.add_argument("--require-all-verified", action="store_true")
    verify = sub.add_parser("verify", help="Verify new pins against public source CI")
    verify.add_argument("--base", required=True)
    verify.add_argument("--current-only", action="store_true")
    sync = sub.add_parser("sync", help="Reconcile the current backend develop checkout")
    sync.add_argument("--apply", action="store_true", help="Publish the GitHub App PR")
    args = parser.parse_args()
    lock = Lock.parse(Path(LOCK_PATH).read_text(encoding="utf-8"))
    if args.command == "check":
        missing = sorted(lock.pins.keys() - lock.proofs.keys())
        if args.require_all_verified and missing:
            print(f"Release deferred: awaiting source-branch CI proof for {', '.join(missing)}")
            sys.exit(2)
        print("Component lock structure and evidence: PASS")
    elif args.command == "verify":
        base = Lock.parse(git("show", f"{args.base}:{LOCK_PATH}") + "\n", require_proof=False)
        verify_changes(base, lock, GitHub(), args.current_only)
    else:
        reader = GitHub(os.environ.get("COMPONENT_READ_TOKEN", ""))
        writer = None
        bot = ""
        if args.apply:
            if (os.environ.get("GITHUB_ACTIONS") != "true"
                    or os.environ.get("GITHUB_REPOSITORY") != BACKEND
                    or os.environ.get("GITHUB_REF") != f"refs/heads/{BRANCH}"):
                raise SyncError("Writes are permitted only in the trusted backend develop workflow")
            write_token = os.environ.get("COMPONENT_WRITE_TOKEN", "")
            slug = os.environ.get("COMPONENT_APP_SLUG", "")
            if not reader.token or not write_token or not slug:
                raise SyncError("Scoped GitHub App tokens and app slug are required")
            writer, bot = GitHub(write_token), f"{slug}[bot]"
        reconcile(lock, reader, writer, git("rev-parse", "HEAD"), bot)


if __name__ == "__main__":
    try:
        main()
    except (SyncError, KeyError, ValueError) as error:
        print(f"Component synchronization refused: {error}", file=sys.stderr)
        sys.exit(1)
