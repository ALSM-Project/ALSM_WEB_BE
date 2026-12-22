"""Regression tests for lock reconciliation using synthetic CI and a local Git remote."""
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "component-sync.py"
spec = importlib.util.spec_from_file_location("component_sync", SCRIPT)
sync = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = sync
spec.loader.exec_module(sync)


def fixture():
    rows = []
    proofs = []
    for index, name in enumerate(sync.COMPONENT_STEPS, 1):
        sha = sync.LEGACY_PINS.get(name, f"{index:040x}")
        rows.append(f"{name}    {sync.OWNER}/{name}    {sha}")
        if name not in sync.LEGACY_PINS:
            proofs.append(sync.Proof(sha, index, 1).line(name))
    return sync.Lock.parse("\n".join(rows + proofs) + "\n")


class Reader:
    def __init__(self, lock):
        self.heads = lock.pins.copy()
        self.evidence = {}
        self.relationship = "ahead"
        self.on_branch = True

    def head(self, repository):
        return self.heads[repository.split("/")[-1]]

    def verified(self, name, sha):
        return self.evidence.get((name, sha))

    def comparison(self, name, previous, candidate):
        return self.relationship

    def on_source_branch(self, name, sha):
        return self.on_branch

    def advance(self, name, index=100):
        proof = sync.Proof(f"{index:040x}", index, 1)
        self.heads[name] = proof.sha
        self.evidence[name, proof.sha] = proof
        return proof


class PlanningTests(unittest.TestCase):
    def setUp(self):
        self.lock = fixture()
        self.reader = Reader(self.lock)

    def test_each_repository_independently(self):
        for index, name in enumerate(sync.COMPONENT_STEPS, 100):
            with self.subTest(name=name):
                reader = Reader(self.lock)
                proof = reader.advance(name, index)
                updates = sync.plan(self.lock, reader, log=False)
                self.assertEqual(updates, {name: proof})
                candidate = self.lock.updated(updates)
                self.assertEqual(candidate.pins, self.lock.pins | {name: proof.sha})
                sync.verify_changes(self.lock, candidate, reader, current_only=True)

    def test_all_five_concurrent_updates_combined(self):
        expected = {name: self.reader.advance(name, index) for index, name in enumerate(sync.COMPONENT_STEPS, 100)}
        plan = sync.plan(self.lock, self.reader, log=False)
        self.assertEqual(plan, expected)
        self.assertEqual(self.lock.updated(plan).pins, {name: proof.sha for name, proof in expected.items()})

    def test_pending_failure_and_other_verified_component(self):
        self.reader.heads["ALSM_TOOL"] = "f" * 40  # missing, failed or pending CI
        proof = self.reader.advance("ALSM_WEB_FE_1")
        self.assertEqual(sync.plan(self.lock, self.reader, log=False), {"ALSM_WEB_FE_1": proof})

    def test_superseded_success_is_not_selected(self):
        self.reader.advance("ALSM_WEB_FE_2")
        self.reader.heads["ALSM_WEB_FE_2"] = "e" * 40
        self.assertEqual(sync.plan(self.lock, self.reader, log=False), {})

    def test_non_fast_forward_is_refused(self):
        self.reader.advance("ALSM_TOOL_BE")
        self.reader.relationship = "diverged"
        self.assertFalse(sync.plan(self.lock, self.reader, log=False))
        self.reader.relationship = "behind"
        self.assertFalse(sync.plan(self.lock, self.reader, log=False))

    def test_legacy_pin_may_gain_evidence_without_changing_sha(self):
        name = "ALSM_TOOL_BE"
        sha = self.lock.pins[name]
        proof = sync.Proof(sha, 100, 1)
        self.reader.evidence[name, sha] = proof
        self.assertEqual(sync.plan(self.lock, self.reader, log=False), {name: proof})

    def test_invalid_or_forged_proof_fails(self):
        name = "ALSM_WEB_FE_1"
        proof = self.reader.advance(name)
        candidate = self.lock.updated({name: sync.Proof(proof.sha, 999, 1)})
        with self.assertRaises(sync.SyncError):
            sync.verify_changes(self.lock, candidate, self.reader)
        with self.assertRaises(sync.SyncError):
            sync.Lock.parse(candidate.text.replace(candidate.proofs[name].line(name), ""))
        with self.assertRaises(sync.SyncError):
            sync.Lock.parse(candidate.text + candidate.proofs[name].line(name) + "\n")

    def test_automatic_stale_candidate_and_manual_verified_rollback(self):
        name = "ALSM_WEB_FE_1"
        initial = self.lock.proofs[name]
        self.reader.evidence[name, initial.sha] = initial
        newer = self.reader.advance(name)
        newer_lock = self.lock.updated({name: newer})
        sync.verify_changes(newer_lock, self.lock, self.reader)  # reviewed intentional rollback
        with self.assertRaises(sync.SyncError):
            sync.verify_changes(newer_lock, self.lock, self.reader, current_only=True)

    def test_pin_outside_source_branch_is_rejected(self):
        name = "ALSM_TOOL"
        proof = self.reader.advance(name)
        candidate = self.lock.updated({name: proof})
        self.reader.on_branch = False
        with self.assertRaises(sync.SyncError):
            sync.verify_changes(self.lock, candidate, self.reader)

    def test_unchanged_proofs_need_no_network(self):
        sync.verify_changes(self.lock, self.lock, self.reader)


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        self.name = "ALSM_WEB_FE_1"
        self.sha = "a" * 40
        self.run = {
            "id": 100, "run_number": 1, "run_attempt": 2, "head_sha": self.sha,
            "head_branch": "develop", "event": "push", "path": sync.CI_PATH,
            "head_repository": {"full_name": f"{sync.OWNER}/{self.name}"},
            "status": "completed", "conclusion": "success",
        }
        self.job = {"name": "Build & Validate", "status": "completed", "conclusion": "success",
                    "steps": [{"name": step, "conclusion": "success"} for step in sync.COMPONENT_STEPS[self.name]]}
        self.api = sync.GitHub()

    def result(self, runs, jobs):
        with patch.object(self.api, "get", side_effect=[{"workflow_runs": runs}, {"jobs": jobs}]) as get:
            result = self.api.verified(self.name, self.sha)
            if result:
                self.assertIn("/runs/100/attempts/2/jobs", get.call_args_list[1].args[0])
            return result

    def test_exact_successful_ci_and_required_steps(self):
        self.assertEqual(self.result([self.run], [self.job]), sync.Proof(self.sha, 100, 2))

    def test_missing_source_workflow_is_treated_as_unverified(self):
        with patch.object(self.api, "get", side_effect=sync.NotFound("fixture")):
            self.assertIsNone(self.api.verified(self.name, self.sha))

    def test_latest_failure_overrides_earlier_success(self):
        failed = self.run | {"id": 101, "run_number": 2, "conclusion": "failure"}
        self.assertIsNone(self.result([self.run, failed], []))

    def test_wrong_ref_workflow_event_or_repository_is_rejected(self):
        for field, value in [("head_branch", "main"), ("event", "pull_request"), ("path", ".github/workflows/other.yml"),
                             ("head_sha", "b" * 40), ("head_repository", {"full_name": "another/repo"}),
                             ("status", "in_progress")]:
            with self.subTest(field=field):
                self.assertIsNone(self.result([self.run | {field: value}], [self.job]))

    def test_skipped_or_missing_validation_steps_rejected(self):
        self.assertIsNone(self.result([self.run], []))
        self.assertIsNone(self.result([self.run], [self.job | {"steps": self.job["steps"][1:]}]))
        self.assertIsNone(self.result([self.run], [self.job | {"conclusion": "failure"}]))


class SourceBranchTests(unittest.TestCase):
    """Each repository integrates on its own branch; they are not interchangeable."""

    def test_configured_source_branches(self):
        self.assertEqual(sync.SOURCE_BRANCHES, {
            "ALSM_WEB_BE": "develop", "ALSM_TOOL_BE": "main", "ALSM_TOOL": "main",
            "ALSM_WEB_FE_1": "develop", "ALSM_WEB_FE_2": "develop", "ALSM_WEB_FE_3": "develop"})
        self.assertEqual(set(sync.SOURCE_BRANCHES), set(sync.COMPONENT_STEPS) | {"ALSM_WEB_BE"})
        self.assertEqual(sync.BRANCH, sync.SOURCE_BRANCHES["ALSM_WEB_BE"])

    def test_unknown_repository_is_refused(self):
        with self.assertRaises(sync.SyncError):
            sync.source_branch("ALSM-Project/UNKNOWN")

    def test_head_is_read_from_each_components_branch(self):
        api = sync.GitHub()
        for name, branch in sync.SOURCE_BRANCHES.items():
            with self.subTest(name=name), patch.object(api, "get", return_value={"commit": {"sha": "a" * 40}}) as get:
                api.head(f"{sync.OWNER}/{name}")
                self.assertEqual(get.call_args.args[0], f"repos/{sync.OWNER}/{name}/branches/{branch}")

    def test_ci_run_must_come_from_the_components_branch(self):
        api = sync.GitHub()
        sha = "a" * 40
        for name in sync.COMPONENT_STEPS:
            source = sync.SOURCE_BRANCHES[name]
            other = "main" if source == "develop" else "develop"
            run = {"id": 7, "run_number": 1, "run_attempt": 1, "head_sha": sha, "head_branch": source,
                   "event": "push", "path": sync.CI_PATH, "status": "completed", "conclusion": "success",
                   "head_repository": {"full_name": f"{sync.OWNER}/{name}"}}
            job = {"name": "Build & Validate", "status": "completed", "conclusion": "success",
                   "steps": [{"name": step, "conclusion": "success"} for step in sync.COMPONENT_STEPS[name]]}
            with self.subTest(name=name, branch=source):
                with patch.object(api, "get", side_effect=[{"workflow_runs": [run]}, {"jobs": [job]}]) as get:
                    self.assertEqual(api.verified(name, sha), sync.Proof(sha, 7, 1))
                    self.assertIn(f"branch={source}", get.call_args_list[0].args[0])
            with self.subTest(name=name, wrong_branch=other):
                with patch.object(api, "get", side_effect=[{"workflow_runs": [run | {"head_branch": other}]}, {"jobs": [job]}]):
                    self.assertIsNone(api.verified(name, sha))


class Writer:
    token = "synthetic-fixture-token"
    bot = "alsm-test[bot]"

    def __init__(self, base):
        self.base = base
        self.pr = None
        self.created = 0
        self.closed = 0
        self.fail_create = False

    def head(self, repo):
        return self.base

    def get(self, path):
        if path.startswith("users/"):
            return {"id": 1234}
        if self.pr:
            self.pr["head"]["sha"] = sync.branch_tip()
        return [self.pr] if self.pr else []

    def request(self, method, path, payload):
        if method == "POST":
            if self.fail_create:
                self.fail_create = False
                raise sync.SyncError("simulated lost PR API response")
            self.created += 1
            self.pr = {"number": 1, "body": payload["body"], "html_url": "https://example.invalid/pr/1",
                       "user": {"login": self.bot}, "head": {"sha": sync.branch_tip(),
                       "repo": {"full_name": sync.BACKEND}}}
            return self.pr
        if payload.get("state") == "closed":
            self.closed += 1
            self.pr = None
        else:
            self.pr["body"] = payload["body"]
        return self.pr


class PublishingTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.old_cwd = Path.cwd()
        self.addCleanup(os.chdir, self.old_cwd)
        self.remote = self.root / "remote.git"
        subprocess.run(["git", "init", "--bare", str(self.remote)], check=True, capture_output=True)
        repo = self.root / "repo"
        repo.mkdir()
        os.chdir(repo)
        sync.git("init", "-b", "develop")
        sync.git("config", "user.name", "Fixture")
        sync.git("config", "user.email", "fixture@example.invalid")
        self.lock = fixture()
        path = Path(sync.LOCK_PATH)
        path.parent.mkdir(parents=True)
        path.write_text(self.lock.text, encoding="utf-8", newline="\n")
        sync.git("add", ".")
        sync.git("commit", "-m", "fixture base")
        sync.git("remote", "add", "origin", str(self.remote))
        sync.git("push", "origin", "develop")
        self.base = sync.git("rev-parse", "HEAD")
        self.reader = Reader(self.lock)
        self.writer = Writer(self.base)

    def reset(self):
        sync.git("checkout", "--detach", self.base)

    def publish(self):
        sync.reconcile(self.lock, self.reader, self.writer, self.base, Writer.bot)

    def assert_snapshot(self, expected):
        tip = sync.branch_tip()
        self.assertEqual(sync.git("show", "-s", "--format=%P", tip), self.base)
        self.assertEqual(sync.git("diff", "--name-only", self.base, tip), sync.LOCK_PATH)
        value = sync.Lock.parse(sync.git("show", f"{tip}:{sync.LOCK_PATH}") + "\n")
        self.assertEqual(value.pins, self.lock.pins | expected)

    def test_dry_run_never_changes_local_or_remote_state(self):
        self.reader.advance("ALSM_TOOL")
        sync.reconcile(self.lock, self.reader, None, self.base)
        self.assertEqual(sync.git("status", "--porcelain"), "")
        self.assertEqual(sync.branch_tip(), "")
        self.assertEqual(self.writer.created, 0)

    def test_retry_and_two_simultaneous_updates_share_one_pr(self):
        first = self.reader.advance("ALSM_WEB_FE_1")
        self.publish()
        old_tip = sync.branch_tip()
        self.reset()
        self.publish()
        self.assertEqual(sync.branch_tip(), old_tip)
        self.assertEqual(self.writer.created, 1)
        second = self.reader.advance("ALSM_TOOL_BE", 101)
        self.reset()
        self.publish()
        self.assertEqual(self.writer.created, 1)
        self.assert_snapshot({"ALSM_WEB_FE_1": first.sha, "ALSM_TOOL_BE": second.sha})

    def test_failed_pr_creation_recovers_existing_branch(self):
        proof = self.reader.advance("ALSM_TOOL")
        self.writer.fail_create = True
        with self.assertRaises(sync.SyncError):
            self.publish()
        tip = sync.branch_tip()
        self.reset()
        self.publish()
        self.assertEqual(sync.branch_tip(), tip)
        self.assertEqual(self.writer.created, 1)
        self.assert_snapshot({"ALSM_TOOL": proof.sha})

    def test_stale_open_pr_closed_if_latest_ci_fails(self):
        self.reader.advance("ALSM_WEB_FE_3")
        self.publish()
        self.reset()
        self.reader.heads["ALSM_WEB_FE_3"] = "d" * 40
        self.publish()
        self.assertEqual(self.writer.closed, 1)
        self.assertIsNone(self.writer.pr)

    def test_concurrent_branch_write_rejected_by_lease(self):
        self.reader.advance("ALSM_WEB_FE_2")
        self.publish()
        self.reset()
        self.reader.advance("ALSM_WEB_FE_2", 101)
        real_git = sync.git

        def racing_git(*args, **kwargs):
            if args[0] == "push":
                # A competing writer moves the remote ref after our observation.
                subprocess.run(["git", "--git-dir", str(self.remote), "update-ref",
                                f"refs/heads/{sync.BOT_BRANCH}", self.base], check=True, capture_output=True)
            return real_git(*args, **kwargs)

        with patch.object(sync, "git", side_effect=racing_git):
            with self.assertRaises(sync.SyncError):
                self.publish()
        self.assertEqual(sync.branch_tip(), self.base)
        self.assertEqual(self.writer.created, 1)

    def test_revalidation_blocks_component_head_change_before_push(self):
        proof = self.reader.advance("ALSM_WEB_FE_1")
        with patch.object(sync, "plan", side_effect=[{"ALSM_WEB_FE_1": proof}, {}]):
            with self.assertRaises(sync.SyncError):
                self.publish()
        self.assertEqual(sync.branch_tip(), "")

    def test_backend_base_moved_before_push_no_mutation(self):
        self.reader.advance("ALSM_TOOL")
        self.writer.base = "f" * 40
        with self.assertRaises(sync.SyncError):
            self.publish()
        self.assertEqual(sync.branch_tip(), "")


if __name__ == "__main__":
    unittest.main()
