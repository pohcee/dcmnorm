#!/usr/bin/env python3
"""Fails if the plugin's text holds what the Claude plugin directory refuses.

    scripts/check-plugin-text.py [DIR]   check DIR (default: plugin/); exit 1 on any finding

The directory refuses a plugin version whose files hold install steps, download or shell commands,
package manager names, variables, names of agent or settings files, hook names, character codes or
web addresses (bare domains and email addresses included). Web addresses may stay only in a
manifest's link fields (homepage, repository, url, privacyPolicyUrl). Every file in plugin/ ships,
so every text file there is checked: the skill, the README and each manifest.
"""

import json
import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
LINK_FIELDS = {"homepage", "repository", "url", "privacyPolicyUrl"}
TEXT_SUFFIXES = {".md", ".json", ".txt", ".toml", ".yaml", ".yml"}

RULES = [
    ("web address", re.compile(r"https?://|www\.", re.I)),
    ("email address", re.compile(r"\b[\w.+-]+@[\w-]+\.[\w.-]+\b")),
    (
        "domain name",
        re.compile(r"\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|ai|app|google|gov|edu|co|me)\b", re.I),
    ),
    (
        "install or download command",
        re.compile(
            r"\b(?:pip3?|pipx|uv|npm|npx|pnpm|yarn|brew|apt|apt-get|winget|choco|cargo|gem|go)\s+(?:tool\s+)?"
            r"(?:install|add|i)\b|\b(?:curl|wget|sudo)\b|\bextensions?\s+install\b|\bplugin\s+(?:install|import)\b"
            r"|/plugin\s+(?:marketplace|install)\b",
            re.I,
        ),
    ),
    ("package index", re.compile(r"\bPyPI\b|\bnpmjs\b|crates\.io", re.I)),
    ("shell variable", re.compile(r"\$\{|\$[A-Za-z_(]")),
    ("pipe into a shell command", re.compile(r"\|\s*(?:grep|sh|bash|zsh|xargs|sed|awk|jq|tee)\b")),
    ("character code", re.compile(r"&#\d+;|&#x[0-9a-f]+;|&[a-z]+;|\\x[0-9a-f]{2}|\\u[0-9a-f]{4}", re.I)),
    ("hex colour code", re.compile(r"#[0-9a-f]{6}\b", re.I)),
    (
        "agent or settings file name",
        re.compile(r"\b(?:CLAUDE|AGENTS|GEMINI)\.md\b|\.mcp\.json\b|settings(?:\.local)?\.json\b"),
    ),
    (
        "hook name or agent option",
        re.compile(r"\b(?:SessionStart|SessionEnd|PreToolUse|PostToolUse|UserPromptSubmit)\b|--allowedTools\b"),
    ),
    ("address-like code", re.compile(r"\bwindow\.(?:top|location|parent)\b")),
]


def json_strings(value, key=None):
    """(key, string) for every string in a JSON document, link fields and $schema included."""
    if isinstance(value, dict):
        for k, v in value.items():
            yield from json_strings(v, k)
    elif isinstance(value, list):
        for v in value:
            yield from json_strings(v, key)
    elif isinstance(value, str):
        yield key, value


def findings(root: Path):
    for path in sorted(p for p in root.rglob("*") if p.is_file()):
        rel = path.relative_to(root)
        if path.suffix not in TEXT_SUFFIXES:
            yield rel, 0, "a file that isn't text (the directory takes text only)"
            continue
        text = path.read_text(encoding="utf-8")
        if path.suffix == ".json":
            document = json.loads(text)
            if isinstance(document, dict) and "$schema" in document:
                yield rel, 0, "a $schema field (a web address outside a link field)"
            lines = [(key, s) for key, s in json_strings(document) if key not in LINK_FIELDS and key != "$schema"]
        else:
            lines = [(n, line) for n, line in enumerate(text.splitlines(), 1)]
        for where, line in lines:
            for name, pattern in RULES:
                match = pattern.search(line)
                if match:
                    yield rel, where, f"{name}: {match.group(0)!r}"


def main() -> int:
    root = Path(sys.argv[1]) if len(sys.argv) > 1 else REPO_ROOT / "plugin"
    problems = [f"{root.name}/{rel}:{where}: {what}" for rel, where, what in findings(root)]
    for problem in problems:
        print(problem, file=sys.stderr)
    if problems:
        print(f"{len(problems)} finding(s): the plugin directory would refuse this version", file=sys.stderr)
        return 1
    print(f"plugin text ok ({root.name}/)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
