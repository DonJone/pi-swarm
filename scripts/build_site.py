#!/usr/bin/env python3
"""Build static site with injected latest version and vX.Y.Z Git tag changelog HTML."""

from __future__ import annotations

import argparse
import hashlib
import html
import pathlib
import re
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET

INITIAL_VISIBLE = 6
TAG_RE = re.compile(r"^v(\d+)\.(\d+)\.(\d+)$")
CI_TAG_RE = re.compile(r"(?:\s*\[(?:local-release|skip ci|ci skip)\])+\s*$", re.IGNORECASE)
META_LINE_RE = re.compile(r"^(?:Doc-Sync|Signed-off-by|Co-authored-by):", re.IGNORECASE)
SECTION_RE = re.compile(r"^(Why|What|Invariants|Verified|Notes|Breaking|Fixes|Changes):$", re.IGNORECASE)
CHANGELOG_SLOT_RE = re.compile(r"<!--\s*CHANGELOG:START\s*-->.*?<!--\s*CHANGELOG:END\s*-->", re.DOTALL)


def run_git(repo_root: pathlib.Path, args: list[str], check: bool = True) -> str:
    proc = subprocess.run(
        ["git", *args], cwd=str(repo_root), capture_output=True, text=True, check=check
    )
    return proc.stdout if proc.returncode == 0 else ""


def infer_repo_url(repo_root: pathlib.Path) -> str:
    remote = run_git(repo_root, ["remote", "get-url", "origin"], check=False).strip()
    if not remote:
        return ""
    if remote.startswith("git@github.com:"):
        remote = "https://github.com/" + remote[len("git@github.com:"):]
    if remote.endswith(".git"):
        remote = remote[:-4]
    return remote.rstrip("/")


def clean_body(raw: str) -> str:
    lines = raw.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    out: list[str] = []
    skip_cont = False
    for line in lines:
        s = line.strip()
        if META_LINE_RE.match(s):
            skip_cont = True
            continue
        if skip_cont:
            if s == "":
                skip_cont = False
            continue
        out.append(line.rstrip())
    return "\n".join(out).strip()


def collect_releases(repo_root: pathlib.Path, repo_url: str, limit: int) -> list[dict[str, str]]:
    tags: list[tuple[tuple[int, int, int], str]] = []
    for raw in run_git(repo_root, ["tag", "--list", "v*"], check=False).splitlines():
        m = TAG_RE.match(raw.strip())
        if m:
            tags.append(((int(m.group(1)), int(m.group(2)), int(m.group(3))), raw.strip()))
    tags.sort(key=lambda item: item[0], reverse=True)

    releases: list[dict[str, str]] = []
    for ver_tuple, tag in (tags[:limit] if limit > 0 else tags):
        raw = run_git(repo_root, ["log", "-1", "--format=%H%x1f%h%x1f%cs%x1f%s%x1f%b", f"{tag}^{{commit}}"])
        parts = raw.split("\x1f", 4)
        if len(parts) < 5:
            continue
        full_sha, short_sha, date, subject, body = parts
        releases.append({
            "version": ".".join(map(str, ver_tuple)),
            "tag": tag,
            "date": date.strip(),
            "sha": short_sha.strip(),
            "title": CI_TAG_RE.sub("", subject.strip()).strip() or tag,
            "body": clean_body(body),
            "url": f"{repo_url}/releases/tag/{tag}" if repo_url else "",
            "commit_url": f"{repo_url}/commit/{full_sha.strip()}" if repo_url else "",
        })
    return releases


def render_body_html(body: str, empty_copy: str) -> str:
    if not body:
        return f'<p class="changelog-paragraph">{html.escape(empty_copy)}</p>'

    blocks: list[str] = []
    para: list[str] = []
    bullets: list[str] = []

    def flush_para() -> None:
        if para:
            blocks.append(f'<p class="changelog-paragraph">{html.escape(" ".join(para))}</p>')
            para.clear()

    def flush_bullets() -> None:
        if bullets:
            items = "".join(f"<li>{html.escape(b)}</li>" for b in bullets)
            blocks.append(f'<ul class="changelog-bullets">{items}</ul>')
            bullets.clear()

    for raw_line in body.split("\n"):
        line = raw_line.strip()
        if not line:
            flush_para()
            flush_bullets()
            continue
        if SECTION_RE.match(line):
            flush_para()
            flush_bullets()
            blocks.append(f'<p class="changelog-section-label">{html.escape(line[:-1])}</p>')
        elif line.startswith(("- ", "* ")):
            flush_para()
            bullets.append(line[2:].strip())
        elif bullets:
            bullets[-1] = f"{bullets[-1]} {line}"
        else:
            para.append(line)

    flush_para()
    flush_bullets()
    return "\n".join(blocks)


def render_changelog_html(releases: list[dict[str, str]], is_zh: bool) -> str:
    empty_copy = "本次更新暂无更多说明。" if is_zh else "No additional notes for this release."
    items: list[str] = []
    for rel in releases:
        body_html = render_body_html(rel["body"], empty_copy)
        links = []
        if rel["url"]:
            links.append(f'<a class="link-on-dark" href="{html.escape(rel["url"], quote=True)}" rel="noopener">GitHub Release</a>')
        if rel["commit_url"] and rel["sha"]:
            links.append(f'<a class="link-on-dark" href="{html.escape(rel["commit_url"], quote=True)}" rel="noopener">Commit {html.escape(rel["sha"])}</a>')
        links_html = f'<div class="changelog-links">{"".join(links)}</div>' if links else ""
        items.append(
            f'<details class="acc-item changelog-item">'
            f"<summary>"
            f'<span class="changelog-meta">'
            f'<span class="changelog-tag">{html.escape(rel["tag"])}</span>'
            f'<span class="changelog-date">{html.escape(rel["date"])}</span>'
            f"</span>"
            f'<span class="changelog-title">{html.escape(rel["title"])}</span>'
            f'<span class="acc-toggle" aria-hidden="true"></span>'
            f"</summary>"
            f'<div class="changelog-body">{body_html}{links_html}</div>'
            f"</details>"
        )
    return "\n".join(items)


def inject_html(path: pathlib.Path, releases: list[dict[str, str]], is_zh: bool) -> None:
    if not path.is_file():
        return
    text = path.read_text(encoding="utf-8")
    latest = releases[0]
    ver = latest["version"]

    text = re.sub(r'("softwareVersion"\s*:\s*")[^"]*(")', rf"\g<1>{ver}\g<2>", text)

    def replace_ver(m: re.Match[str]) -> str:
        open_tag = m.group("open")
        pm = re.search(r'\bdata-version-prefix="([^"]*)"', open_tag)
        return f"{open_tag}{pm.group(1) if pm else ''}{ver}{m.group('close')}"

    text = re.sub(
        r'(?P<open><span\b[^>]*\bdata-latest-version\b[^>]*>)[^<]*(?P<close></span>)',
        replace_ver,
        text,
    )
    if latest["url"]:
        text = re.sub(
            r'(<a\b[^>]*\bdata-latest-release-link\b[^>]*\bhref=")[^"]*(")',
            rf"\g<1>{latest['url']}\g<2>",
            text,
        )
        text = re.sub(
            r'(<a\b[^>]*\bhref=")[^"]*("[^>]*\bdata-latest-release-link\b)',
            rf"\g<1>{latest['url']}\g<2>",
            text,
        )

    rendered = render_changelog_html(releases, is_zh)
    text, count = CHANGELOG_SLOT_RE.subn(
        lambda _: f"<!-- CHANGELOG:START -->\n{rendered}\n<!-- CHANGELOG:END -->", text, count=1
    )
    if count != 1:
        raise RuntimeError(f"{path}: missing CHANGELOG:START/END markers")

    remaining = max(0, len(releases) - INITIAL_VISIBLE)
    if remaining > 0:
        label = f"展开更多版本（剩余 {remaining} 个）" if is_zh else f"SHOW MORE RELEASES ({remaining} MORE)"
        text = re.sub(
            r'(<button\b[^>]*\bdata-changelog-more\b[^>]*?)\s+hidden([^>]*>)\s*<span>[^<]*</span>',
            rf"\g<1>\g<2><span>{html.escape(label)}</span>",
            text,
            count=1,
        )

    path.write_text(text, encoding="utf-8")


def sync_llms_txt(path: pathlib.Path, version: str) -> None:
    if not path.is_file():
        return
    text = path.read_text(encoding="utf-8")
    updated = re.sub(r"^(- Current Version:\s*)\d+\.\d+\.\d+", rf"\g<1>{version}", text, flags=re.MULTILINE)
    if updated != text:
        path.write_text(updated, encoding="utf-8")


def validate_svgs(assets_dir: pathlib.Path) -> None:
    """Raise if any *.svg under assets_dir is not well-formed XML."""
    if not assets_dir.is_dir():
        return
    for svg_path in sorted(assets_dir.glob("*.svg")):
        try:
            ET.parse(svg_path)
        except ET.ParseError as exc:
            raise RuntimeError(f"{svg_path}: not well-formed XML ({exc})") from exc


def file_hash8(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()[:8]


def apply_cache_busting(out_dir: pathlib.Path) -> None:
    """Append a content-hash ?v=<8-char-sha256> query to static CSS/JS/SVG refs."""
    hashes: dict[str, str] = {}
    for rel in ("styles.css", "site.js"):
        p = out_dir / rel
        if p.is_file():
            hashes[rel] = file_hash8(p)
    assets_dir = out_dir / "assets"
    if assets_dir.is_dir():
        for svg_path in sorted(assets_dir.glob("*.svg")):
            hashes[f"assets/{svg_path.name}"] = file_hash8(svg_path)

    if not hashes:
        return

    for html_path in (out_dir / "index.html", out_dir / "en" / "index.html"):
        if not html_path.is_file():
            continue
        text = html_path.read_text(encoding="utf-8")
        for rel, digest in hashes.items():
            pattern = re.compile(r'((?:\.\./)?' + re.escape(rel) + r')(\?v=[^"\']*)?(["\'])')
            text = pattern.sub(lambda m, d=digest: f"{m.group(1)}?v={d}{m.group(3)}", text)
        html_path.write_text(text, encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build static site with injected version and vX.Y.Z changelog.")
    parser.add_argument("--repo-root", type=pathlib.Path, default=pathlib.Path.cwd())
    parser.add_argument("--site-dir", type=pathlib.Path, default=None, help="Source site directory (default: <repo>/site).")
    parser.add_argument("--out-dir", type=pathlib.Path, default=None, help="Output directory (default: <repo>/_site).")
    parser.add_argument("--repo-url", type=str, default="", help="GitHub repo URL (auto-inferred from origin if omitted).")
    parser.add_argument("--limit", type=int, default=30)
    args = parser.parse_args(argv)

    repo_root = args.repo_root.resolve()
    src_dir = (args.site_dir or (repo_root / "site")).resolve()
    out_dir = (args.out_dir or (repo_root / "_site")).resolve()
    if out_dir == src_dir:
        print("error: --out-dir must not overwrite source site directory", file=sys.stderr)
        return 1
    if not src_dir.is_dir():
        print(f"error: source site directory not found: {src_dir}", file=sys.stderr)
        return 1
    if out_dir == repo_root:
        print("error: --out-dir must not be the repo root", file=sys.stderr)
        return 1

    try:
        validate_svgs(src_dir / "assets")
    except RuntimeError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    if out_dir.exists():
        shutil.rmtree(out_dir)
    shutil.copytree(
        src_dir,
        out_dir,
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".DS_Store", "Thumbs.db"),
    )
    apply_cache_busting(out_dir)

    repo_url = args.repo_url.rstrip("/") or infer_repo_url(repo_root)
    releases = collect_releases(repo_root, repo_url, args.limit)
    if not releases:
        print(f"built {out_dir} (no vX.Y.Z tags yet; kept fallback changelog slot)")
        return 0

    inject_html(out_dir / "index.html", releases, is_zh=True)
    inject_html(out_dir / "en" / "index.html", releases, is_zh=False)
    sync_llms_txt(out_dir / "llms.txt", releases[0]["version"])
    print(f"built {out_dir} ({len(releases)} releases, latest: {releases[0]['tag']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
