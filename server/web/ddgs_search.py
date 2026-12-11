import json, sys
from ddgs import DDGS

def main() -> None:
    raw = sys.stdin.read()
    payload = json.loads(raw) if raw.strip() else {}
    query = str(payload.get("query", "")).strip()
    if not query:
        print("[]")
        return
    out, seen = [], set()
    for r in DDGS(timeout=int(payload.get("timeout", 10))).text(query, max_results=int(payload.get("max_results", 10))) or []:
        url = str(r.get("href") or r.get("url") or "").strip()
        if url and url not in seen:
            seen.add(url)
            out.append({"title": str(r.get("title") or url).strip(), "url": url, "snippet": str(r.get("body") or r.get("snippet") or "").strip()})
    sys.stdout.write(json.dumps(out, ensure_ascii=False))

if __name__ == "__main__":
    main()
