import json
import sys
from ddgs import DDGS


def main() -> None:
    raw = sys.stdin.read()
    payload = json.loads(raw) if raw.strip() else {}
    query = str(payload.get("query", "")).strip()
    max_results = int(payload.get("max_results", 10))
    if not query:
        print("[]")
        return

    raw_results = DDGS().text(query, max_results=max_results) or []
    out = []
    seen = set()
    for r in raw_results:
        url = str(r.get("href") or r.get("url") or "").strip()
        if not url or url in seen:
            continue
        seen.add(url)
        out.append(
            {
                "title": str(r.get("title") or url).strip(),
                "url": url,
                "snippet": str(r.get("body") or r.get("snippet") or "").strip(),
            }
        )

    sys.stdout.write(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()
