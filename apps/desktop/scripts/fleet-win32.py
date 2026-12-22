"""Assemble the x64 remote-only client with the pinned Voice renderer and no local server."""

import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[3]
DESKTOP = ROOT / "apps/desktop"
ASAR = ROOT / "node_modules/.pnpm/@electron+asar@4.3.0/node_modules/@electron/asar"
RUNTIME = "5099bdc11c6a78edff35851491c1f8228a1c2e844e1b376eee219402c42c6011"
RENDERER = "64d380b096876cc173369832ca9589ea0e0eb803bca74ecd2a84d96d5fea3cdc"
MODULES = {
    "@clerk/electron-passkeys": "0.0.3",
    "@clerk/electron-passkeys-win32-x64-msvc": "0.0.3",
    "@crowecawcaw/xa11y": "0.15.4",
    "@crowecawcaw/xa11y-win32-x64-msvc": "0.15.4",
    "@napi-rs/keyring": "1.3.0",
    "@napi-rs/keyring-win32-x64-msvc": "1.3.0",
    "@yuuang/ffi-rs-win32-x64-msvc": "1.3.2",
    "ffi-rs": "1.3.2",
    "playwright-core": "1.64.1",
    "electron-webauthn": "1.3.1",
    "@electron-webauthn/types": "1.3.1",
}


def check(value, why):
    if not value:
        raise RuntimeError(why)


def sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def dependency(name, version, directory, cache):
    lock = (ROOT / "pnpm-lock.yaml").read_text().rsplit("\nsnapshots:\n", 1)[0]
    entry = re.search(
        r"^  '?"
        + re.escape(name + "@" + version)
        + r"'?:\n    resolution: \{integrity: sha512-([a-zA-Z0-9+/=]+)\}",
        lock,
        re.M,
    )
    check(entry, "no lock entry for " + name)
    leaf = name.split("/")[-1] + "-" + version + ".tgz"
    item = cache / leaf
    if not item.exists():
        data = subprocess.check_output(
            [
                "curl",
                "--proto",
                "=https",
                "--max-time",
                "120",
                "-fsS",
                "https://registry.npmjs.org/" + name + "/-/" + leaf,
            ]
        )
        check(hashlib.sha512(data).digest() == base64.b64decode(entry[1]), "bad package")
        item.write_bytes(data)
    raw = item.read_bytes()
    check(hashlib.sha512(raw).digest() == base64.b64decode(entry[1]), "bad cached package")
    # No npm lifecycle scripts, external symlinks or compiled host-platform dependencies.
    dest = directory / "node_modules" / name
    with tarfile.open(fileobj=io.BytesIO(raw)) as t:
        for member in t:
            if member.isdir():
                continue
            check(member.isfile() and member.name.startswith("package/"), "bad tar member")
            relative = Path(member.name).relative_to("package")
            check(
                ".." not in relative.parts and "\\" not in member.name and ":" not in member.name,
                "bad path",
            )
            out = dest / relative
            out.parent.mkdir(parents=True, exist_ok=True)
            with out.open("xb") as f:
                shutil.copyfileobj(t.extractfile(member), f)
    meta = json.loads((dest / "package.json").read_bytes())
    check((meta["name"], meta["version"]) == (name, version), "module identity")
    check(set(meta.get("dependencies", {})) <= MODULES.keys(), "missing runtime dependency")


def main(base, renderer, out):
    runtime = base / "toolchain/electron-v44.10.1-win32-x64.zip"
    check(
        sha(runtime) == RUNTIME and sha(renderer) == RENDERER,
        "verify Electron and the accepted Linux Voice package first",
    )
    check(not out.exists(), "choose an empty destination")
    check(
        not any(
            (folder / f).exists()
            for folder in (ROOT, DESKTOP)
            for f in (".env", ".env.local", ".env.production", ".env.production.local")
        ),
        "unexpected build environment",
    )
    cache = base / "toolchain" / "voice-win32"
    cache.mkdir(exist_ok=True)
    env = {k: os.environ[k] for k in ("PATH", "TMPDIR", "HOME", "LANG") if k in os.environ}
    env.update(
        T3CODE_BUILD_FLEET_REMOTE_ONLY="1",
        CI="1",
        APP_VERSION="0.1.17-nightly.20261218.6399",
        GOMAXPROCS="3",
        RAYON_NUM_THREADS="3",
        NODE_OPTIONS="--max-old-space-size=4096",
    )
    built = subprocess.run(
        ["vp", "pack"], cwd=DESKTOP, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT
    )
    sys.stdout.buffer.write(built.stdout)
    built.check_returncode()
    for line in built.stdout.splitlines():
        if b"UNRESOLVED_IMPORT" in line or b"Could not resolve " in line:
            check(
                b"x11" in line and b"dbus-next/lib/address-x11.js" in line, "unresolved dependency"
            )
    assemble(out, runtime, renderer, cache)


def assemble(out, runtime, renderer, cache):
    check(
        sha(runtime) == RUNTIME and sha(renderer) == RENDERER and not out.exists(), "package inputs"
    )
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent, prefix=".fleet-win-") as work:
        app = Path(work) / "client"
        app.mkdir()
        staging = Path(work) / "program"
        with zipfile.ZipFile(runtime) as z:
            for info in z.infolist():
                check(not stat.S_ISLNK(info.external_attr >> 16), "unexpected symlink")
            z.extractall(staging)
        (staging / "electron.exe").rename(staging / "T3CodeFleet.exe")
        (staging / "resources/default_app.asar").unlink(missing_ok=True)
        for k, v in MODULES.items():
            dependency(k, v, app, cache)
        (app / "package.json").write_text(
            json.dumps(
                {
                    "name": "t3code-fleet",
                    "productName": "T3 Code Fleet",
                    "version": "0.1.17-nightly.20261218.6399",
                    "main": "apps/desktop/dist-electron/boot.cjs",
                    "dependencies": MODULES,
                    "private": True,
                },
                sort_keys=True,
            )
        )
        generated = DESKTOP / "dist-electron"
        for name, marker in (
            ("main.cjs", b"T3CodeFleet"),
            ("boot.cjs", b"com.t3tools.t3code.fleet"),
            ("preload.cjs", b"getLocalEnvironment"),
        ):
            check(marker in (generated / name).read_bytes(), "not a fleet build " + name)
        for script in generated.rglob("*.cjs"):
            dst = app / "apps/desktop/dist-electron" / script.relative_to(generated)
            dst.parent.mkdir(exist_ok=True, parents=True)
            shutil.copyfile(script, dst)
        subprocess.run(
            ["node", "--input-type=module", "-", str(renderer), str(app)],
            cwd=ROOT,
            input=b"""
import {listPackage,extractFile,statFile} from './node_modules/.pnpm/@electron+asar@4.3.0/node_modules/@electron/asar/lib/asar.js';
import fs from 'node:fs'; import path from 'node:path';
const [source, dest]=process.argv.slice(2);
for (const name of listPackage(source).map(s=>s.slice(1))) {
 if (!name.startsWith('apps/server/dist/client/') && name!=='apps/desktop/prod-resources/icon.png')continue;
 if (name.split('/').includes('..'))throw Error('invalid member');
 const target=path.join(dest,name);
 const record=statFile(source,name);
 if (record.files) continue;
 if (record.link||record.unpacked) throw Error('unexpected renderer input');
 const body=extractFile(source,name);
 fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,body,{flag:'wx'});
}
""",
            check=True,
        )
        check(
            (app / "apps/server/dist/client/index.html").is_file()
            and not (app / "apps/server/dist/bin.mjs").exists(),
            "renderer",
        )
        asar = staging / "resources/app.asar"
        subprocess.run(
            ["node", ASAR / "bin/asar.mjs", "pack", app, asar, "--unpack", "*.node"], check=True
        )
        modules = list((staging / "resources/app.asar.unpacked").rglob("*.node"))
        check(
            len(modules) >= 4 and all(p.read_bytes()[:2] == b"MZ" for p in modules),
            "Windows x64 modules",
        )
        check(not (staging / "resources/server.asar").exists(), "unexpected sidecar")
        (staging / "FLEET").write_text("T3 Code Voice 6183.10, Windows x64, remote only\n")
        print("Remote-only client", sha(asar), "native modules", len(modules))
        staging.rename(out)


if __name__ == "__main__":
    main(*(Path(x).absolute() for x in sys.argv[1:]))
