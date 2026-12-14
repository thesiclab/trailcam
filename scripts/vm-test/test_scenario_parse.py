"""Offline tests for scenario data and the public dry-run/report surfaces."""

import csv
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from scenario import cloud_config, load_image, matches, parse_scenario, write_results


HERE = Path(__file__).resolve().parent
SHIPPED = HERE / "scenarios"
BASE = "name=example\nimage=debian-13\n"


class ScenarioTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.temp = Path(temp.name)

    def scenario(self, body):
        path = self.temp / "example.scenario"
        path.write_text(BASE + body)
        return path

    def plan(self, path, *args):
        env = dict(os.environ, XDG_CACHE_HOME=str(self.temp / "cache"))
        return subprocess.run(
            [HERE / "run.sh", "--scenario", path, "--out", self.temp / "out", "--dry-run", *args],
            cwd=self.temp, env=env, capture_output=True, text=True, check=True,
        ).stdout

    def test_both_shipped_scenarios_parse(self):
        fresh, fresh_steps = parse_scenario(SHIPPED / "fresh-ubuntu-first-run.scenario")
        self.assertEqual(fresh["image"], "ubuntu-24.04")
        self.assertEqual(fresh["ollama"], "fake-local")
        self.assertEqual([step.name for step in fresh_steps if step.kind == "tmux"], ["first-run", "setup"])
        uninstall, uninstall_steps = parse_scenario(SHIPPED / "install-uninstall.scenario")
        self.assertEqual(uninstall["ollama"], "none")
        self.assertIn("trailcam uninstall;", uninstall_steps[1].command)
        self.assertEqual(uninstall_steps[-1].command, "! command -v trailcam")

    def test_unknown_header_and_step_kind_report_the_line(self):
        for entry, error in (("mystery=no", "unknown header key: mystery"),
                             ("step do-it | launch | true", "unknown step kind: launch")):
            with self.subTest(entry=entry), self.assertRaisesRegex(ValueError, rf"example\.scenario:3: {error}"):
                parse_scenario(self.scenario(entry + "\n"))

    def test_command_pipe_and_regex_alternation_are_preserved(self):
        path = self.scenario('step status | run | printf "foo" | cat | expect_exit=4 expect_out=foo | bar\n'
                             'step welcome | tmux | trailcam | wait_for=(?i)hi|hello timeout=7\n'
                             'step choose | keys | -l "two words"\n')
        _, (run, tmux, keys) = parse_scenario(path)
        self.assertEqual(run.command, 'printf "foo" | cat')
        self.assertEqual((run.expect_exit, run.expect_out), (4, "foo | bar"))
        self.assertEqual((tmux.wait_for, tmux.timeout), ("(?i)hi|hello", 7))
        self.assertEqual(keys.command, '-l "two words"')

    def test_matrix_settings_apply_to_cloud_init(self):
        path = self.scenario("shell=zsh # a comment\numask=002\ngroup=shared\npackages=git\n"
                             "preinstall=omp, claude-code\nollama=fake-remote\nupgrade_from=1.2.3\n"
                             "step check | run | true\n")
        header, _ = parse_scenario(path)
        seed = dict(line.split(": ", 1) for line in cloud_config(header, "ssh-ed25519 fixture").splitlines()[1:])
        user = json.loads(seed["users"])[0]
        self.assertEqual(user["shell"], "/bin/zsh")
        self.assertEqual(user["groups"], ["shared"])
        self.assertEqual(json.loads(seed["groups"]), ["shared"])
        self.assertEqual(set(json.loads(seed["packages"])), {"tmux", "curl", "ca-certificates", "git", "zsh"})
        self.assertIn(r"umask 002\n' >> /home/tester/.zshrc", json.loads(seed["runcmd"])[0][-1])
        plan = self.plan(path, "--trailcam", "npm:2.0.0")
        self.assertIn("preinstall=omp, claude-code, ollama=fake-remote, upgrade_from=1.2.3", plan)
        self.assertIn("npm: @thesiclab/trailcam@2.0.0", plan)

    def test_dry_run_uses_selected_image_and_only_plans_tpm_when_enabled(self):
        output = self.plan(SHIPPED / "fresh-ubuntu-first-run.scenario", "--trailcam", "./build.tgz")
        self.assertIn("qemu-system-x86_64 -enable-kvm -cpu host -m 4096 -smp 2 -nographic", output)
        self.assertIn("hostfwd=tcp:127.0.0.1:<free-local-port>-:22", output)
        self.assertIn("qemu-img resize <workdir>/disk.qcow2 20G", output)
        self.assertIn(str(self.temp / "cache" / "trailcam-vm-test" / "ubuntu-24.04"), output)
        self.assertIn(f"file: {self.temp / 'build.tgz'}", output)
        self.assertIn("first-run [tmux]", output)
        self.assertNotIn("tpm-tis", output)
        self.assertNotIn("swtpm socket", output)
        debian = self.scenario("tpm=yes\nstep ping | run | true | expect_exit=0\n")
        output = self.plan(debian, "--trailcam", "https://example.invalid/build.tgz")
        self.assertIn("debian-13-genericcloud-amd64.qcow2", output)
        self.assertIn("SHA512SUMS (sha512)", output)
        self.assertIn("url: https://example.invalid/build.tgz", output)
        self.assertIn("swtpm socket --tpm2", output)
        self.assertIn("-device tpm-tis,tpmdev=tpm0", output)
        self.assertFalse((self.temp / "cache").exists())
        self.assertFalse((self.temp / "out").exists())

    def test_live_tpm_cell_fails_clearly_when_swtpm_is_missing(self):
        path = self.scenario("tpm=yes\nstep ping | run | true\n")
        bin_dir = self.temp / "bin"
        bin_dir.mkdir()
        for command in ("date", "dirname", "python3"):
            (bin_dir / command).symlink_to(shutil.which(command))
        proc = subprocess.run([shutil.which("bash"), HERE / "run.sh", "--scenario", path],
                              env=dict(os.environ, PATH=str(bin_dir)), cwd=self.temp,
                              capture_output=True, text=True)
        self.assertEqual(proc.returncode, 1)
        self.assertIn("swtpm is required", proc.stderr)
        self.assertFalse((self.temp / "vm-test-out").exists())

    def test_unknown_image_cannot_boot(self):
        with self.assertRaisesRegex(ValueError, "unknown image: missing"):
            load_image(HERE / "images.conf", "missing")

    def test_markdown_escapes_regex_pipe_and_tsv_preserves_it(self):
        rows = [(1, "start", "exit 0", "PASS", "01-start.ans (png skipped)"),
                (2, "menu", "/yes|no/", "FAIL", "02-menu.png (02-menu.ans)")]
        table = write_results(self.temp, rows)
        self.assertEqual(table, (self.temp / "results.md").read_text())
        self.assertIn("| 1 | start | exit 0 | PASS | 01-start.ans (png skipped) |", table)
        self.assertIn(r"| 2 | menu | /yes\|no/ | FAIL | 02-menu.png (02-menu.ans) |", table)
        with (self.temp / "results.tsv").open(newline="") as file:
            self.assertEqual(list(csv.reader(file, delimiter="\t")), [
                ["#", "step", "expect", "result", "screen"], *[list(map(str, row)) for row in rows],
            ])

    def test_anchored_expectation_matches_any_line_of_the_capture(self):
        output = "Fetching agentgateway v1.7.0\nok: agentgateway-linux-amd64 checksum matches\n"
        self.assertTrue(matches("^ok:", output))
        self.assertFalse(matches("^ok:", "Fetching agentgateway v1.7.0\nchecksum mismatch: not ok: x\n"))
