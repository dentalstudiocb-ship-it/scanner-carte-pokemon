"""Photos of 30th anniversary cards (EN 30th / 30th-c, JA M6a / MF) -> tests/photos-30th"""
import json, os, sys, urllib.request, tempfile, random, io
import numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import make_test_photos as M
out = os.path.join(M.ROOT, "tests", "photos-30th"); os.makedirs(out, exist_ok=True)
cache = os.path.join(tempfile.gettempdir(), "pkm_hicache")
get = lambda u: urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "t"}), timeout=60).read()
random.seed(30)
ids_en = set(json.load(open(os.path.join(M.ROOT, "data", "ids-en.json"))))
ex_en = {r["id"]: r for r in json.load(open(os.path.join(M.ROOT, "data", "extra-en.json"), encoding="utf-8"))}
ids_ja = set(json.load(open(os.path.join(M.ROOT, "data", "ids-ja.json"))))
ex_ja = {r["id"]: r for r in json.load(open(os.path.join(M.ROOT, "data", "extra-ja.json"), encoding="utf-8"))}
cases = []
for lang, sid, n in (("en", "30th", 8), ("en", "30th-c", 5), ("ja", "M6a", 8), ("ja", "MF", 4)):
    st = json.loads(get(f"https://api.tcgdex.net/v2/{lang}/sets/{sid}"))
    cards = [c for c in st["cards"] if c["localId"].isdigit()]
    for c in random.sample(cards, min(n, len(cards))):
        ex = (ex_en if lang == "en" else ex_ja).get(c["id"])
        url = c["image"] + "/high.png" if c.get("image") else (ex and ex["image"].replace("/medium", "/large"))
        if url: cases.append((lang, c["id"], url))
print(len(cases), "cards"); rng = np.random.default_rng(30); man = []
for lang, cid, url in cases:
    fn = os.path.join(cache, f"{lang}_{cid}.png")
    try:
        if not os.path.exists(fn): open(fn, "wb").write(get(url))
        for k in range(2):
            img, P, d = M.make_photo(fn, rng, (k + rng.random()) / 2)
            name = f"{lang}_{cid}_{k+1}.jpg"; img.save(os.path.join(out, name), "JPEG", quality=P["quality"])
            man.append({"file": name, "id": cid, "lang": lang, "difficulty": d})
    except Exception as e: print("skip", cid, e)
json.dump(man, open(os.path.join(out, "manifest.json"), "w"), indent=1); print(len(man))
