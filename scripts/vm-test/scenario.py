#!/usr/bin/env python3
"""Read the VM test data, generate cloud-init input, and report the results."""

import csv
import json
import re
import shlex
import socket
import sys
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit


DEFAULTS = dict(tpm="no", shell="bash", umask="022", group="", preinstall="",
                ollama="none", upgrade_from="", packages="")
CHOICES = dict(tpm={"yes", "no"}, shell={"bash", "zsh"}, umask={"022", "002"},
               ollama={"none", "fake-local", "fake-remote"})
SLUG = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]*")
PACKAGE = re.compile(r"[a-z0-9][a-z0-9.+-]*")
VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.+-]+)?")
PREINSTALL = {"omp": "@oh-my-pi/pi-coding-agent", "claude-code": "@anthropic-ai/claude-code"}
COLUMNS = ("#", "step", "expect", "result", "screen")


@dataclass
class Step:
    name: str
    kind: str
    command: str
    expect_exit: int = 0
    expect_out: str = ""
    wait_for: str = ""
    timeout: int = 60

    @property
    def expectation(self):
        if self.kind == "run":
            return f"exit {self.expect_exit}" + (f"; output /{self.expect_out}/" if self.expect_out else "")
        if self.wait_for:
            return f"/{self.wait_for}/ within {self.timeout}s"
        return "keys sent; 2s settle" if self.kind == "keys" else "command sent"


def items(value):
    return [item.strip() for item in value.split(",")] if value else []


def parse_step(line):
    # A pipe followed by an expectation key is reserved after the command.
    match = re.fullmatch(r"step\s+(\S+)\s+\|\s+(\S+)\s+\|\s+(.+)", line)
    if not match:
        raise ValueError("expected 'step NAME | KIND | COMMAND [ | EXPECTATION]'")
    name, kind, command = match.groups()
    if not SLUG.fullmatch(name):
        raise ValueError(f"invalid step name: {name}")
    if kind not in {"run", "tmux", "keys"}:
        raise ValueError(f"unknown step kind: {kind}")
    step = Step(name, kind, command)
    fields = re.split(r"\s+\|\s+(?=(?:expect_exit|expect_out|wait_for|timeout)=)", command, maxsplit=1)
    step.command = fields[0].strip()
    if not step.command:
        raise ValueError("empty step command")
    if kind == "keys":
        if len(fields) != 1:
            raise ValueError("keys steps do not take expectations")
        shlex.split(step.command)  # Validate quoting before boot.
        return step
    if len(fields) == 1:
        return step
    expect = fields[1]
    if kind == "run":
        match = re.fullmatch(r"(?:expect_exit=(\d+)(?:\s+|$))?(?:expect_out=(.+))?", expect)
        if not match:
            raise ValueError("run expects expect_exit=N and/or expect_out=REGEX (in that order)")
        code, regex = match.groups()
        if code is not None:
            step.expect_exit = int(code)
            if step.expect_exit > 255:
                raise ValueError("expect_exit must be between 0 and 255")
        step.expect_out = regex or ""
    else:
        match = re.fullmatch(r"wait_for=(.+?)(?:\s+timeout=(\d+))?", expect)
        if not match:
            raise ValueError("tmux expects wait_for=REGEX [timeout=SECONDS]")
        step.wait_for, seconds = match.groups()
        if seconds is not None:
            step.timeout = int(seconds)
            if step.timeout < 1:
                raise ValueError("timeout must be positive")
    re.compile(step.wait_for or step.expect_out)
    return step


def parse_scenario(path):
    header, steps, names = {}, [], set()
    for number, raw in enumerate(Path(path).read_text().splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        try:
            if line.startswith("step ") or line.startswith("step\t"):
                step = parse_step(line)
                if step.name in names:
                    raise ValueError(f"duplicate step name: {step.name}")
                names.add(step.name)
                steps.append(step)
                continue
            key, sep, value = re.split(r"\s+#", line, maxsplit=1)[0].partition("=")
            key, value = key.strip(), value.strip()
            if steps or not sep:
                raise ValueError("expected a step or a key=value header before the steps")
            if key not in DEFAULTS and key not in {"name", "image"}:
                raise ValueError(f"unknown header key: {key}")
            if key in header:
                raise ValueError(f"duplicate header key: {key}")
            if key in CHOICES and value not in CHOICES[key]:
                raise ValueError(f"{key} must be one of {', '.join(sorted(CHOICES[key]))}")
            if key in {"name", "image"} and not SLUG.fullmatch(value):
                raise ValueError(f"invalid {key}: {value}")
            if key == "group" and value and not re.fullmatch(r"[a-z_][a-z0-9_-]*", value):
                raise ValueError(f"invalid group: {value}")
            if key == "packages" and any(not PACKAGE.fullmatch(item) for item in items(value)):
                raise ValueError(f"invalid package list: {value}")
            if key == "preinstall" and any(item not in PREINSTALL for item in items(value)):
                raise ValueError("preinstall only supports omp and claude-code")
            if key == "upgrade_from" and value and not VERSION.fullmatch(value):
                raise ValueError("upgrade_from must be an npm version")
            header[key] = value
        except (ValueError, re.error) as error:
            raise ValueError(f"{path}:{number}: {error}") from error
    for key in ("name", "image"):
        if key not in header:
            raise ValueError(f"{path}: missing {key} header")
    if not steps:
        raise ValueError(f"{path}: no steps")
    return DEFAULTS | header, steps


def load_image(path, name):
    for line in Path(path).read_text().splitlines():
        if line.strip() and not line.lstrip().startswith("#"):
            key, image, sums = line.split()
            if key == name:
                return image, sums, {"SHA256SUMS": "sha256", "SHA512SUMS": "sha512"}[sums.rsplit("/", 1)[1]]
    raise ValueError(f"unknown image: {name}")


def build_source(source):
    if source.startswith("npm:"):
        version = source[4:]
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.+-]*", version):
            raise ValueError(f"invalid npm version or tag: {version}")
        return "npm", f"@thesiclab/trailcam@{version}"
    url = urlsplit(source)
    if url.scheme in {"http", "https"} and url.hostname:
        return "url", source
    if url.scheme or not source.endswith(".tgz"):
        raise ValueError("--trailcam must be a .tgz path, an HTTP(S) URL, or npm:VERSION")
    return "file", str(Path(source).absolute())


def cloud_config(header, public_key):
    shell = header["shell"]
    packages = ["tmux", "curl", "ca-certificates", *items(header["packages"])]
    if shell == "zsh":
        packages.append("zsh")
    user = dict(name="tester", shell=f"/bin/{shell}", sudo="ALL=(ALL) NOPASSWD:ALL",
                ssh_authorized_keys=[public_key])
    if header["group"]:
        user["groups"] = [header["group"]]
    rc_setup = f"printf '\\numask {header['umask']}\\n' >> /home/tester/.{shell}rc"
    # JSON flow values are valid YAML, including the key and group strings.
    return ("#cloud-config\n"
            f"groups: {json.dumps(user.get('groups', []))}\n"
            f"users: {json.dumps([user])}\n"
            f"packages: {json.dumps(list(dict.fromkeys(packages)))}\n"
            "package_update: true\n"
            f"runcmd: {json.dumps([['runuser', '-u', 'tester', '--', 'sh', '-c', rc_setup]])}\n")


def matches(regex, text):
    # Captures are many lines, so ^ and $ anchor at every line, not only the start and end of the capture.
    return re.search(regex, text, re.MULTILINE) is not None


def render_table(rows):
    def cell(value):
        return str(value).replace("\\", "\\\\").replace("|", r"\|")

    def line(row):
        return "| " + " | ".join(map(cell, row)) + " |\n"

    return line(COLUMNS) + line(["---"] * len(COLUMNS)) + "".join(map(line, rows))


def write_results(out, rows):
    table = render_table(rows)
    (out / "results.md").write_text(table)
    with (out / "results.tsv").open("w", newline="") as file:
        writer = csv.writer(file, delimiter="\t", lineterminator="\n")
        writer.writerow(COLUMNS)
        writer.writerows(rows)
    return table


def dry_plan(header, steps, source, kind, value, cache, image_url, sums_url, algorithm, out, work):
    print(f"Scenario: {header['name']}\nImage: {header['image']} ({image_url})\n"
          f"Checksums: {sums_url} ({algorithm})\nCache: {cache}\n"
          f"Trailcam: {source} ({kind}: {value})\nOutput: {out}\nWork dir: {work} (temporary)", flush=True)
    print("Cloud-init plan (key generated per live run):\n" + cloud_config(header, "<generated SSH key>"), end="", flush=True)
    print("Prepare: " + ", ".join(f"{key}={header[key] or '(none)'}"
                                 for key in ("preinstall", "ollama", "upgrade_from")), flush=True)
    for number, step in enumerate(steps, 1):
        print(f"  {number:02d} {step.name} [{step.kind}]: {step.command}  ({step.expectation})", flush=True)


# The same fixture runs on loopback in the guest or on loopback behind QEMU's
# 10.0.2.2 host alias. The ready file is created only after bind succeeds.
FAKE_OLLAMA = '''import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

model = "trailcam-fixture:latest"
message = {"role": "assistant", "content": "Hello from fake Ollama."}

class Handler(BaseHTTPRequestHandler):
    def reply(self, data):
        if data is None:
            self.send_error(404)
            return
        body = json.dumps(data).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.reply({"/api/tags": {"models": [{"name": model, "model": model}]},
                    "/api/version": {"version": "0.12.0"},
                    "/v1/models": {"object": "list", "data": [{"id": model, "object": "model"}]}}.get(self.path))

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.reply({"/api/show": {"capabilities": ["completion", "tools"], "model_info": {"fixture.context_length": 32768}},
                    "/api/chat": {"model": model, "message": message, "done": True},
                    "/v1/chat/completions": {"id": "fixture", "object": "chat.completion", "model": model,
                                             "choices": [{"index": 0, "message": message, "finish_reason": "stop"}]}}.get(self.path))

with HTTPServer(("127.0.0.1", int(sys.argv[1])), Handler) as server:
    Path(sys.argv[2]).write_text(str(server.server_port))
    server.serve_forever()
'''


def emit(fields):
    sys.stdout.buffer.write(b"".join(str(field).encode() + b"\0" for field in fields))


def main():
    action, *args = sys.argv[1:]
    if action == "parse":
        path, images, source = args
        header, steps = parse_scenario(path)
        emit([header["name"], header["image"], header["tpm"], header["shell"], header["umask"],
              header["ollama"], header["upgrade_from"],
              shlex.join(PREINSTALL[item] for item in items(header["preinstall"])),
              *load_image(images, header["image"]), *build_source(source)])
        for step in steps:
            command = shlex.join(shlex.split(step.command)) if step.kind == "keys" else step.command
            emit([step.name, step.kind, command, step.expect_exit, step.expect_out,
                  step.wait_for, step.timeout, step.expectation])
    elif action in {"seed", "plan"}:
        path, *args = args
        header, steps = parse_scenario(path)
        if action == "seed":
            print(cloud_config(header, Path(args[0]).read_text().strip()), end="")
        else:
            dry_plan(header, steps, *args)
    elif action == "results":
        out, data = map(Path, args)
        fields = data.read_text().split("\0")[:-1]
        width = len(COLUMNS)
        print(write_results(out, [fields[i:i + width] for i in range(0, len(fields), width)]), end="")
    elif action == "port":
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            print(sock.getsockname()[1])
    elif action == "match":
        return 0 if matches(args[0], Path(args[1]).read_text(errors="replace")) else 1
    elif action == "fake-source":
        print(FAKE_OLLAMA, end="")
    else:
        raise ValueError(f"unknown action: {action}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError) as error:
        sys.exit(f"vm-test: {error}")
