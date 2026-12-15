#!/usr/bin/env python3
"""Report review helper for youtube-ai-channel-list (runs in GitHub Actions).

  review.py check  <issue>   look at the reported video, post/refresh one summary comment, auto-approve clear cases
  review.py add    <issue>   add the issue's channel to list.txt and close it
  review.py reject <issue>   close the issue as rejected

Needs GH_TOKEN and GITHUB_REPOSITORY. AUTO_APPROVE=off turns automatic approval off.
"""
import json, os, re, subprocess, sys, urllib.request

REPO = os.environ["GITHUB_REPOSITORY"]
API = "https://api.github.com/repos/" + REPO
MARK = "<!-- review-bot -->"
ID_RE = re.compile(r"UC[A-Za-z0-9_-]{22}")
VID_RE = re.compile(r"(?:v=|youtu\.be/|shorts/)([A-Za-z0-9_-]{11})")
HANDLE_RE = re.compile(r"(?<![\w.])@([A-Za-z0-9._-]{3,})")
DESC_RE = re.compile(r"(\b(is|are|was|were|fully|entirely|completely|100%)\s+ai[\s\-]?generated\b|\b(generated|made|created|produced|animated|voiced|narrated|composed|edited|written)\s+(entirely\s+|fully\s+|completely\s+)?(by|with|using|via)\s+(an?\s+)?(ai|a\.i\.|artificial intelligence|sora|veo|midjourney|runway|kling|suno|udio|elevenlabs|hailuo|pika|luma|stable diffusion|dall[\s\-]?e)\b|#(aigenerated|aiart|aivideo|aimusic|aianimation|aishorts|aistory|aicover|aiartwork|soraai|veo3|klingai|sunoai|midjourney|aislop)\b|\b(ai|artificial intelligence)\s+(voice|narration|voiceover|voice-over|visuals|images|footage)\s+(used|by|from)\b|\bcontains\s+ai[\s\-]?generated\b)", re.I)
LISTS = {
    "AiSList (confirmed)": "https://raw.githubusercontent.com/Override92/AiSList/main/AiSList/aislist_blocklist.txt",
    "AiSList (probable)": "https://raw.githubusercontent.com/Override92/AiSList/main/AiSList/aislist_warnlist.txt",
    "DeSlop": "https://raw.githubusercontent.com/NikoboiNFTB/DeSlop/refs/heads/main/block/list.txt",
}


def http(url, data=None, method=None, token=True, headers=None):
    h = {"User-Agent": "list-review-bot"}
    if token:
        h.update({"Authorization": "Bearer " + os.environ["GH_TOKEN"], "Accept": "application/vnd.github+json"})
    h.update(headers or {})
    body = json.dumps(data).encode() if data is not None else None
    if body:
        h["Content-Type"] = "application/json"
    req = urllib.request.Request(url, body, h, method=method)
    with urllib.request.urlopen(req, timeout=30) as r:
        raw = r.read().decode("utf-8", "replace")
    return json.loads(raw) if token and raw else raw


def gh(path, data=None, method=None):
    return http(API + path, data, method)


def issue_info(num):
    issue = gh(f"/issues/{num}")
    comments = gh(f"/issues/{num}/comments?per_page=100")
    text = (issue["title"] or "") + "\n" + (issue["body"] or "")
    allt = text + "\n" + "\n".join(c["body"] or "" for c in comments if MARK not in (c["body"] or ""))
    cid = (ID_RE.findall(text) or [None])[0]
    handles = [h for h in HANDLE_RE.findall(text) if h.lower() not in ("users",)]
    name = (re.findall(r"^Channel name:\s*(.+)$", issue["body"] or "", re.M) or [""])[0].strip()
    videos = list(dict.fromkeys(VID_RE.findall(allt)))
    reports = 1 + sum(1 for c in comments if (c["body"] or "").startswith("Another report from the app"))
    return issue, comments, cid, (handles[0] if handles else None), name, videos, reports


def check_video(vid):
    """Returns (findings list, owner handle, owner id) for one video."""
    url = f"https://www.youtube.com/watch?v={vid}&hl=en&gl=US"
    page = http(url, token=False, headers={"Accept-Language": "en-US,en;q=0.9", "Cookie": "SOCS=CAI; CONSENT=YES+1",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"})
    found = []
    if "Altered or synthetic content" in page:
        found.append("yt")
    i = page.find("howThisWasMade")
    if i >= 0 and re.search(r"Made with AI|digitally generated|AI-generated|synthetic", page[i:i + 8000]):
        if "yt" not in found:
            found.append("yt")
    m = re.search(r'"shortDescription":"(.{0,5000}?)","', page)
    if m and DESC_RE.search(m.group(1).replace("\\n", " ")):
        found.append("desc")
    owner = re.search(r'videoOwnerRenderer.{0,6000}?"canonicalBaseUrl":"/@([^"]+)"', page)
    oid = re.search(r'"channelId":"(UC[A-Za-z0-9_-]{22})"', page)
    if "Sign in to confirm" in page and not oid:
        raise RuntimeError("YouTube asked for sign-in (bot check)")
    return found, (urllib.request.unquote(owner.group(1)) if owner else None), (oid.group(1) if oid else None)


def on_lists(cid, handle):
    hits = []
    for label, url in LISTS.items():
        try:
            body = http(url, token=False)
        except Exception:
            continue
        low = body.lower()
        if (cid and cid in body) or (handle and re.search(r"@" + re.escape(handle.lower()) + r"\b", low)):
            hits.append(label)
    return hits


def upsert_comment(num, comments, body):
    body = MARK + "\n" + body
    for c in comments:
        if MARK in (c["body"] or ""):
            gh(f"/issues/comments/{c['id']}", {"body": body}, "PATCH")
            return
    gh(f"/issues/{num}/comments", {"body": body}, "POST")


def add_labels(num, labels):
    gh(f"/issues/{num}/labels", {"labels": labels}, "POST")


def check(num):
    issue, comments, cid, handle, name, videos, reports = issue_info(num)
    if issue["state"] != "open" or "report" not in [l["name"] for l in issue.get("labels", [])]:
        return
    signals, notes, owner_ids = set(), [], set()
    for vid in videos[:3]:
        try:
            found, h, oid = check_video(vid)
            if oid:
                owner_ids.add(oid)
            if not handle and h and (not cid or oid == cid):
                handle = h
            tags = {"yt": "YouTube's own **AI / altered content label**", "desc": "the description **says it was made with AI**"}
            notes.append(f"- [`{vid}`](https://www.youtube.com/watch?v={vid}): " + (", ".join(tags[f] for f in found) if found else "no AI label or disclosure found"))
            signals.update(found)
        except Exception as e:
            notes.append(f"- `{vid}`: couldn't read the video page ({e})")
    cid = cid or (sorted(owner_ids)[0] if owner_ids else None)
    if cid and owner_ids and cid not in owner_ids:
        notes.append(f"- ⚠️ the video's channel ({', '.join(owner_ids)}) doesn't match the reported channel")
    lists = on_lists(cid, handle)
    strong = "yt" in signals or "AiSList (confirmed)" in lists
    lines = [f"**Automatic check** ({reports} report{'s' if reports != 1 else ''})", ""]
    lines.append(f"Channel: {name or '?'}" + (f" · [@{handle}](https://www.youtube.com/@{handle})" if handle else "") + (f" · `{cid}`" if cid else ""))
    lines += ["", *notes]
    lines.append("- Other AI lists: " + (", ".join(lists) if lists else "not on AiSList or DeSlop"))
    auto = os.environ.get("AUTO_APPROVE", "on").lower() != "off" and strong
    if auto:
        why = "YouTube itself labels it as AI" if "yt" in signals else "it's already confirmed on AiSList"
        lines += ["", f"✅ **Approved automatically** because {why}."]
    else:
        lines += ["", "Reply **/approve** to add it to the list or **/reject** to close it (works from the GitHub mobile app too)."]
    upsert_comment(num, comments, "\n".join(lines))
    labels = []
    if "yt" in signals: labels.append("youtube-ai-label")
    if "desc" in signals: labels.append("ai-in-description")
    if lists: labels.append("on-other-lists")
    if reports >= 3: labels.append("many-reports")
    labels.append("auto-approved" if auto else "needs-review")
    add_labels(num, labels)
    if auto:
        add(num, cid=cid, handle=handle)


def add(num, cid=None, handle=None):
    issue, comments, c2, h2, name, _, _ = issue_info(num)
    cid, handle = cid or c2, handle or h2
    if not cid and not handle:
        gh(f"/issues/{num}/comments", {"body": "Could not find a channel ID (UC…) or @handle in this issue. Add one, then reply /approve again."}, "POST")
        return
    key = cid or "@" + handle
    lst = open("list.txt", encoding="utf-8").read()
    if key.lower() not in lst.lower():
        line = " ".join(x for x in [cid, "@" + handle if handle else None] if x) + (f" # {name}" if name else "")
        with open("list.txt", "a", encoding="utf-8") as f:
            f.write(re.sub(r"[\r\n]", " ", line) + "\n")
        for cmd in (["git", "config", "user.name", "list-bot"], ["git", "config", "user.email", "list-bot@users.noreply.github.com"],
                    ["git", "commit", "-am", f"Add {key} (#{num})"], ["git", "pull", "--rebase", "-q"], ["git", "push", "-q"]):
            subprocess.run(cmd, check=True)
        msg = "Added to the list. RealTube users pick it up within 12 hours."
    else:
        msg = "Already on the list."
    done_label(num)
    gh(f"/issues/{num}/labels", {"labels": ["approved"]}, "POST")
    gh(f"/issues/{num}/comments", {"body": msg}, "POST")
    gh(f"/issues/{num}", {"state": "closed", "state_reason": "completed"}, "PATCH")


def done_label(num):
    try:
        gh(f"/issues/{num}/labels/needs-review", method="DELETE")
    except Exception:
        pass


def reject(num):
    done_label(num)
    gh(f"/issues/{num}/labels", {"labels": ["rejected"]}, "POST")
    gh(f"/issues/{num}", {"state": "closed", "state_reason": "not_planned"}, "PATCH")


if __name__ == "__main__":
    {"check": check, "add": add, "reject": reject}[sys.argv[1]](int(sys.argv[2]))
