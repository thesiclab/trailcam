#!/usr/bin/python3 -I
"""TEST VM ONLY: software keys for the native Item 17 approvals scenario (native-approvals.scenario).

A throwaway guest has no YubiKey and no phone. This helper stands in for both, so the scenario can exercise desk
touch and a signed Deny end to end. It is never installed by Trailcam or Item 17, and `enrol` refuses to run
without --i-know-this-is-a-test-vm: it writes key enrolment directly and replaces fido2-tools with software, which
removes the physical touch the approvals exist for.

  item17-soft-key.py enrol --i-know-this-is-a-test-vm   (root) enrol a software desk key and a software passkey,
                                                          make the desk co-sign pair, install the fido2-token and
                                                          fido2-assert stand-ins, copy this helper for other users
  item17-soft-key.py park ACTION HASH                    (a door user) park one call; prints the answer
  item17-soft-key.py status REQUEST                      (a door user) the door's view of a request
  item17-soft-key.py deny REQUEST LISTEN                 the page: begin, sign a Deny with the passkey, send it
  item17-soft-key.py page METHOD PATH LISTEN [JSON]      one page call with Host = rp_id; prints status and body
  fido2-token -L / fido2-assert -G -t up=true DEVICE     the stand-ins (argv[0]), presence only, like a YubiKey

It uses the installed framework (/usr/local/lib/trailcam-fw) for canonical JSON and the door client.
"""

import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import ssl
import sys
import time

FW = Path("/usr/local/lib/trailcam-fw")
KEYS = Path("/etc/item17-soft-key")
HELPER = Path("/usr/local/libexec/item17-soft-key.py")
ETC = Path("/etc/trailcam/approve")
DEVICE = "/dev/hidraw0"
TLS_CERT = ETC / "tls/cert.pem"

sys.path.insert(0, str(FW))


def b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def rp_id() -> str:
    import tomllib
    return tomllib.loads(Path("/etc/trailcam/site.toml").read_text())["approve"]["rp_id"]


def es256_key():
    from cryptography.hazmat.primitives.asymmetric import ec
    return ec.generate_private_key(ec.SECP256R1())


def pem(key, private: bool) -> bytes:
    from cryptography.hazmat.primitives import serialization as s
    if private:
        return key.private_bytes(s.Encoding.PEM, s.PrivateFormat.PKCS8, s.NoEncryption())
    return key.public_key().public_bytes(s.Encoding.PEM, s.PublicFormat.SubjectPublicKeyInfo)


def spki_der(key) -> bytes:
    from cryptography.hazmat.primitives import serialization as s
    return key.public_key().public_bytes(s.Encoding.DER, s.PublicFormat.SubjectPublicKeyInfo)


def sign(key_path: Path, data: bytes) -> bytes:
    """ES256 by the openssl binary, as the framework signs (the touch service's sandbox denies W+X memory)."""
    import subprocess
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        Path(d, "data").write_bytes(data)
        subprocess.run(["/usr/bin/openssl", "dgst", "-sha256", "-sign", str(key_path), "-out", f"{d}/sig",
                        f"{d}/data"], check=True, env={"PATH": "/usr/bin:/bin"})
        return Path(d, "sig").read_bytes()


def auth_data(rp: str, flags: int) -> bytes:
    # a counter that only grows, as a real key's does
    return hashlib.sha256(rp.encode()).digest() + bytes([flags]) + int(time.time()).to_bytes(4, "big")


def entry(key, cid: str, label: str, kind: str) -> dict:
    der = spki_der(key)
    return {"id": cid, "label": label, "kind": kind, "alg": -7, "spki_pem": pem(key, False).decode(),
            "spki_sha256": hashlib.sha256(der).hexdigest(), "aaguid": "00000000-0000-0000-0000-000000000000",
            "be": False, "bs_at_enroll": False, "enrolled": int(time.time()),
            "enrolled_by": "desk" if kind == "desk" else "page", "proven": "enroll-desk" if kind == "desk" else "page-add"}


def enrol(argv) -> int:
    from common import approve_canon as canon
    if argv != ["--i-know-this-is-a-test-vm"]:
        sys.exit("enrol replaces the physical touch with software: test VMs only (--i-know-this-is-a-test-vm)")
    if os.geteuid() != 0:
        sys.exit("enrol runs as root")
    for tool in ("fido2-token", "fido2-assert"):
        p = Path("/usr/bin") / tool
        if p.exists() and not (p.is_symlink() and os.readlink(p) == str(HELPER)):
            sys.exit(f"{p} exists: real fido2-tools are installed here, nothing changed")
    KEYS.mkdir(mode=0o755, exist_ok=True)
    desk, phone = es256_key(), es256_key()
    desk_id, phone_id = b64u(os.urandom(32)), b64u(os.urandom(32))
    # The touch service's own user runs the fido2-assert stand-in: its key is readable (a test VM only).
    (KEYS / "desk.pem").write_bytes(pem(desk, True))
    (KEYS / "desk.pem").chmod(0o644)
    (KEYS / "desk.id").write_text(desk_id + "\n")
    (KEYS / "phone.pem").write_bytes(pem(phone, True))
    (KEYS / "phone.pem").chmod(0o644)
    (KEYS / "phone.id").write_text(phone_id + "\n")
    approvers = {"v": 1, "rp_id": rp_id(), "credentials": [entry(desk, desk_id, "soft-desk", "desk"),
                                                           entry(phone, phone_id, "soft-phone", "platform")]}
    (ETC / "approvers.json").write_bytes(canon.canonical(approvers))
    (ETC / "approvers.json").chmod(0o644)
    # the touch service's co-sign pair (docs/approve.md, Desk touch)
    from cryptography.hazmat.primitives.asymmetric import ed25519
    cosign = ed25519.Ed25519PrivateKey.generate()
    (ETC / "desk").mkdir(mode=0o700, exist_ok=True)
    (ETC / "desk/key.pem").write_bytes(pem(cosign, True))
    (ETC / "desk/key.pem").chmod(0o600)
    (ETC / "desk.pub").write_bytes(pem(cosign, False))
    (ETC / "desk.pub").chmod(0o644)
    HELPER.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(__file__, HELPER)
    HELPER.chmod(0o755)
    for tool in ("fido2-token", "fido2-assert"):
        p = Path("/usr/bin") / tool
        if not p.is_symlink():
            p.symlink_to(HELPER)
    print(f"TEST VM: enrolled soft-desk {desk_id[:8]} and soft-phone {phone_id[:8]} for {approvers['rp_id']}")
    return 0


def fido2_token(argv) -> int:
    if argv != ["-L"]:
        return 1
    print(f"{DEVICE}: vendor=0x0000, product=0x0000 (TEST VM software key)")
    return 0


def fido2_assert(argv) -> int:
    if argv != ["-G", "-t", "up=true", DEVICE]:
        print("fido2-assert: input error", file=sys.stderr)
        return 1
    h, rp, cid = sys.stdin.buffer.read().decode().split("\n")[:3]
    if base64.b64decode(cid) != base64.urlsafe_b64decode((KEYS / "desk.id").read_text().strip() + "=="):
        print("fido2-assert: FIDO_ERR_NO_CREDENTIALS", file=sys.stderr)
        return 1
    ad = auth_data(rp, 0x01)
    sig = sign(KEYS / "desk.pem", ad + base64.b64decode(h))
    sys.stdout.write("\n".join((h, rp, base64.b64encode(b"\x58\x25" + ad).decode(),
                                base64.b64encode(sig).decode())) + "\n")
    return 0


def page(method: str, path: str, listen: str, body=None):
    rp = rp_id()
    ctx = ssl.create_default_context(cafile=os.environ.get("W0_CA", str(TLS_CERT)))
    data = json.dumps(body, separators=(",", ":")).encode() if body is not None else b""
    head = f"{method} {path} HTTP/1.1\r\nHost: {rp}\r\nConnection: close\r\nContent-Length: {len(data)}\r\n"
    if body is not None:
        head += f"Origin: https://{rp}\r\nContent-Type: application/json\r\n"
    with socket.create_connection((listen, 443), timeout=10) as raw, ctx.wrap_socket(raw, server_hostname=rp) as s:
        s.sendall(head.encode() + b"\r\n" + data)
        out = b""
        while chunk := s.recv(65536):
            out += chunk
    status = int(out.split(b" ", 2)[1])
    return status, out.split(b"\r\n\r\n", 1)[1]


def deny(rid: str, listen: str) -> int:
    rp = rp_id()
    status, raw = page("POST", "/api/begin", listen, {"request": rid})
    began = json.loads(raw)
    if status != 200 or not isinstance(began.get("record_b64u"), str):
        print(f"begin: {status} {raw.decode()}")
        return 1
    record = base64.urlsafe_b64decode(began["record_b64u"] + "==")
    challenge = hashlib.sha256(b"item17-deny/v1\n" + record).digest()
    cdj = json.dumps({"type": "webauthn.get", "challenge": b64u(challenge), "origin": f"https://{rp}",
                      "crossOrigin": False}, separators=(",", ":")).encode()
    ad = auth_data(rp, 0x01 | 0x04)          # a passkey: presence and user verification
    sig = sign(KEYS / "phone.pem", ad + hashlib.sha256(cdj).digest())
    assertion = {"credential_id": (KEYS / "phone.id").read_text().strip(), "authenticator_data": b64u(ad),
                 "client_data_json": b64u(cdj), "signature": b64u(sig), "user_handle": None}
    status, raw = page("POST", "/api/deny", listen, {"request": rid, "assertion": assertion})
    print(status, raw.decode())
    return 0 if status == 200 and json.loads(raw).get("state") == "refused" else 1


def main() -> int:
    name = Path(sys.argv[0]).name
    if name == "fido2-token":
        return fido2_token(sys.argv[1:])
    if name == "fido2-assert":
        return fido2_assert(sys.argv[1:])
    cmd, args = (sys.argv[1], sys.argv[2:]) if len(sys.argv) > 1 else ("", [])
    if cmd == "enrol":
        return enrol(args)
    if cmd in ("park", "status"):
        from common import door
        try:
            answer = door.park("github", [args[0]], args[1], ["W0 scenario call"]) if cmd == "park" \
                else door.status(args[0])
        except door.ParkUnavailable as e:
            answer = {"refused": type(e).__name__, "reason": str(e)}
        print(json.dumps(answer, sort_keys=True))
        return 0
    if cmd == "deny" and len(args) == 2:
        return deny(*args)
    if cmd == "page" and len(args) in (3, 4):
        status, raw = page(args[0], args[1], args[2], json.loads(args[3]) if len(args) == 4 else None)
        print(status, raw.decode())
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
