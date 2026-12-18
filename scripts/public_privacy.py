"""Offline privacy checks shared by public documents, media and manual captures."""

import getpass
from html import unescape
import re
import unicodedata
from urllib.parse import unquote


SENSITIVE = {
    "credential": r"(?:\b(?:sk|rk|pk)-(?:[a-z]+-)?[a-z0-9_-]{12,}|\b(?:gh[pousr]_|github_pat_|xox[baprs]-|AIza)[a-z0-9_-]{12,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bbearer\s+[a-z0-9._~+/-]{12,}|\b(?:api[_ -]?key|password|secret|token)\s*[:=]\s*[\w./+-]{12,}|\beyJ[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}\.)",
    "local or private proxy": r"(?:\b(?:localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})\b|\bsocks[45h]*://|\b(?:https?_proxy|all_proxy|proxy[_ -]?url)\s*[:=]\s*\S+)",
    "local path": r"(?:file://|/(?:home|Users|root|tmp|var|mnt|media|run/user|private|workspace|Volumes|opt|srv|etc|data)(?:/|\\)|\b[A-Z]:[\\/]|\\\\[\w-]+\\|~/)",
    "embedded login": r"(?:[a-z][a-z0-9+.-]*://[^/\s]+@|\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b)",
    "private field": r"""(?:\b(?:user[_ -]?name|login|api[_ -]?key|access[_ -]?token|password|secret|authorization|proxy[_ -]?url)\b|用户名)["']?\s*[:=]\s*["']?[^\s"'}\],]+""",
}

# The author workstation's login must be caught on CI too. Keep this case
# sensitive: Master is a mixer label, MASTER MUSIC is a printed footer.
LOGINS = {"master", getpass.getuser()}
LOGINS.difference_update({"runner", "root", "user", "admin"})
USERNAME = re.compile(r"(?<![A-Za-z0-9_])(?:" + "|".join(map(re.escape, LOGINS)) + r")(?![A-Za-z0-9_])")


def check_privacy(text, location):
    text = unicodedata.normalize("NFKC", unescape(unquote(text))).replace(r"\/", "/")
    for label, pattern in SENSITIVE.items():
        if re.search(pattern, text, re.I):
            raise ValueError(f"{location}: {label}")
    if USERNAME.search(text.replace("master-music", "product")):
        raise ValueError(f"{location}: local username")
