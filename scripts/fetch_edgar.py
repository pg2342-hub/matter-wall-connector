"""Fetch real merger agreements (EX-2.1) and their press releases (EX-99.1) from SEC EDGAR.

Runs in GitHub Actions (needs SEC_USER_AGENT). Writes data/edgar/<deal>/{agreement,press}.txt and data/edgar/manifest.json.
The picks are deterministic: EDGAR full-text search for 8-K filings with an "Agreement and Plan of Merger" exhibit
in the window below, earliest first, one per filer, agreements between 120 KB and 900 KB of HTML.
"""
import html
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from html.parser import HTMLParser
from pathlib import Path

UA = os.environ.get("SEC_USER_AGENT") or sys.exit("set SEC_USER_AGENT")
OUT = Path("data/edgar")
WANT = int(os.environ.get("DEALS", "10"))
START, END = os.environ.get("START", "2026-05-01"), os.environ.get("END", "2026-10-31")


def get(url: str) -> bytes:
    for attempt in range(5):
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Encoding": "identity"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                time.sleep(0.15)  # stay well under EDGAR's 10 requests per second
                return r.read()
        except Exception as e:  # noqa: BLE001
            print(f"retry {attempt + 1} {url}: {e}", flush=True)
            time.sleep(2 * (attempt + 1))
    raise RuntimeError(url)


class Text(HTMLParser):
    BLOCK = {"p", "div", "br", "tr", "li", "h1", "h2", "h3", "h4", "table", "center"}

    def __init__(self) -> None:
        super().__init__()
        self.parts: list[str] = []
        self.skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"):
            self.skip += 1
        if tag in self.BLOCK:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in ("script", "style"):
            self.skip -= 1
        if tag in self.BLOCK:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self.skip:
            self.parts.append(data)


def to_text(raw: bytes) -> str:
    p = Text()
    p.feed(raw.decode("utf-8", errors="replace"))
    t = html.unescape("".join(p.parts)).replace("\xa0", " ")
    t = re.sub(r"[ \t]+", " ", t)
    t = re.sub(r"\n\s*\n+", "\n\n", t)
    return t.strip() + "\n"


def search(page_from: int) -> dict:
    q = urllib.parse.urlencode(
        {"q": '"Agreement and Plan of Merger" "Termination Fee" "Outside Date"', "forms": "8-K", "dateRange": "custom", "startdt": START, "enddt": END, "from": page_from}
    )
    return json.loads(get(f"https://efts.sec.gov/LATEST/search-index?{q}"))


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    hits = []
    for page in range(0, 600, 100):
        res = search(page)
        batch = res.get("hits", {}).get("hits", [])
        print("page", page, len(batch), res.get("hits", {}).get("total"), flush=True)
        hits += batch
        if len(batch) < 100:
            break
    hits = [h for h in hits if h["_source"].get("file_type", "").upper().startswith("EX-2")]
    hits.sort(key=lambda h: (h["_source"]["file_date"], h["_id"]))
    print(f"{len(hits)} EX-2 hits", flush=True)
    seen, deals = set(), []
    for h in hits:
        if len(deals) >= WANT:
            break
        s = h["_source"]
        cik = s["ciks"][0].lstrip("0")
        if cik in seen:
            continue
        adsh, fname = h["_id"].split(":", 1)
        base = f"https://www.sec.gov/Archives/edgar/data/{cik}/{adsh.replace('-', '')}"
        try:
            raw = get(f"{base}/{fname}")
        except RuntimeError:
            continue
        if not (90_000 <= len(raw) <= 2_500_000):
            print("skip size", len(raw), fname, flush=True)
            continue
        text = to_text(raw)
        if "plan of merger" not in text[:20000].lower():
            print("skip not a merger agreement", fname, flush=True)
            continue
        press = ""
        try:
            idx = json.loads(get(f"{base}/index.json"))
            for item in idx["directory"]["item"]:
                n = item["name"].lower()
                if re.search(r"(ex|exhibit)[-_]?99", n) and n.endswith((".htm", ".html")):
                    press = to_text(get(f"{base}/{item['name']}"))
                    press_url = f"{base}/{item['name']}"
                    break
        except Exception as e:  # noqa: BLE001
            print("no index", base, e)
        if not press:
            print("skip no press release", base, flush=True)
            continue
        seen.add(cik)
        slug = f"d{len(deals) + 1:02d}"
        d = OUT / slug
        d.mkdir(exist_ok=True)
        (d / "agreement.txt").write_text(text)
        (d / "press.txt").write_text(press)
        deals.append(
            {
                "deal": slug,
                "filer": s["display_names"][0],
                "cik": cik,
                "accession": adsh,
                "filed": s["file_date"],
                "agreement_url": f"{base}/{fname}",
                "press_url": press_url,
                "agreement_chars": len(text),
                "press_chars": len(press),
            }
        )
        print(slug, s["display_names"][0], s["file_date"], len(text), flush=True)
    (OUT / "manifest.json").write_text(json.dumps(deals, indent=2) + "\n")
    print(f"wrote {len(deals)} deals")


if __name__ == "__main__":
    main()
