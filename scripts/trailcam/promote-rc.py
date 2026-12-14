"""Download the newest promotable RC; print its tag, or nothing if no RC matches."""

import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys


def gh_json(*args):
    return json.loads(subprocess.check_output(["gh", *args]))


def tag_commit(repo, tag):
    target = gh_json("api", f"repos/{repo}/git/ref/tags/{tag}")["object"]
    while target["type"] == "tag":
        target = gh_json("api", f"repos/{repo}/git/tags/{target['sha']}")["object"]
    return target["sha"] if target["type"] == "commit" else None


def verify_checksum(directory, asset):
    # Accept exactly the line we generate, for this tarball only. Do not read paths from the checksum file.
    with (directory / "SHA256SUMS").open("rb") as sums:
        line = sums.read(256)
    expected = re.fullmatch(rb"([0-9a-f]{64})  " + re.escape(asset.encode()) + rb"\n", line)
    if not expected:
        sys.exit(f"Invalid SHA256SUMS for {asset}")
    with (directory / asset).open("rb") as tarball:
        actual = hashlib.file_digest(tarball, "sha256").hexdigest().encode()
    if actual != expected[1]:
        sys.exit(f"SHA256 mismatch for {asset}")


def promote(repo, commit, version, directory):
    asset = f"trailcam-{version}.tgz"
    pattern = re.compile(rf"v{re.escape(version)}-rc\.(0|[1-9][0-9]*)")
    candidates = []
    pages = gh_json("api", "--paginate", "--slurp", f"repos/{repo}/releases?per_page=100")
    for page in pages:
        for release in page:
            tag = release["tag_name"]
            match = pattern.fullmatch(tag)
            if match and release["prerelease"] and not release["draft"]:
                if any(entry["name"] == asset for entry in release["assets"]):
                    candidates.append((int(match[1]), tag))
    for _, tag in sorted(candidates, reverse=True):
        if tag_commit(repo, tag) != commit:
            continue
        subprocess.run(
            ["gh", "release", "download", tag, "--repo", repo, "--dir", str(directory),
             "--pattern", asset, "--pattern", "SHA256SUMS"],
            check=True,
            stdout=sys.stderr,
        )
        verify_checksum(directory, asset)
        return tag
    return None


if __name__ == "__main__":
    repository, sha, release_version, destination = sys.argv[1:]
    match = promote(repository, sha, release_version, Path(destination))
    if match is not None:
        print(match)
