"""
Dose coefficients and core inventory for the consequence model, written to
src/consequences/dose-data.json. Every number is read from a federal file; none
is typed in.

DOSE COEFFICIENTS: EPA's Federal Guidance Report 13 CD (v2, April 2002), whose
external coefficients are Federal Guidance Report 12's:
  https://www.epa.gov/system/files/other-files/2024-08/fgr_13_v2-apr-2002-1.zip
Unzip it, and dose/inhale.zip inside it, and pass both folders.

CORE INVENTORY: the MACCS sample 3412 MWt PWR, Ci per MWt at shutdown, as printed
in NUREG/CR-6604 (RADTRAD), Table 1.4.3.2.2:
  https://www.nrc.gov/docs/ML1509/ML15092A284.pdf
through `pdftotext -layout`. The report is a scan, so letters stand in for some
digits; the half-lives printed beside each entry are checked against ICRP-107 to
catch a misread name, and I-131 and Cs-137 against the generic 3412 MWt inventory
in the Millstone licence renewal report (3.21E18 and 2.42E17 Bq).

    python scripts/build-dose-data.py <FGR 13 folder> <inhale folder> <cr6604.txt>
"""
import json, math, re, sys
from pathlib import Path

fgr, inhale, radtrad = (Path(p) for p in sys.argv[1:4])
here = Path(__file__).resolve().parent.parent / "src/consequences"
nuclides = json.loads((here / "nuclide-data.json").read_text())
pak = next(fgr.rglob("fgr13pak"))

ORGANS = ["marrow", "bone", "breast", "lung", "thyroid", "liver", "colon", "stomach", "pancreas"]
# ICRP 60 weights (what SOARCA's effective dose uses). Muscle stands for the
# remainder, which is a mass average it dominates. The colon is 57% upper and
# 43% lower large intestine by mass (ICRP 60).
def combine(get):
    colon = lambda: 0.57 * get("ULI") + 0.43 * get("LLI")
    organ = {"marrow": get("marrow"), "bone": get("bone"), "breast": get("breast"), "lung": get("lung"),
             "thyroid": get("thyroid"), "liver": get("liver"), "colon": colon(), "stomach": get("stomach"),
             "pancreas": get("pancreas")}
    effective = (0.20 * max(get("testes"), get("ovaries")) + 0.12 * (organ["marrow"] + organ["colon"] + organ["lung"] + organ["stomach"])
                 + 0.05 * (get("bladder") + organ["breast"] + organ["liver"] + get("esophagus") + organ["thyroid"])
                 + 0.01 * (get("skin") + organ["bone"]) + 0.05 * get("muscle"))
    return organ, effective

EXT = dict(marrow="R_Marrow", bone="Bone_Sur", breast="Breasts", lung="Lng_Tiss", thyroid="Thyroid", liver="Liver",
           ULI="ULI_Wall", LLI="LLI_Wall", stomach="St_Wall", pancreas="Pancreas", testes="Testes", ovaries="Ovaries",
           bladder="UB_Wall", esophagus="Esophagu", skin="Skin", muscle="Muscle")

def external(file):
    lines = (pak / file).read_text(errors="replace").splitlines()
    names = [lines[2][7 + 9 * i:16 + 9 * i].strip() for i in range(27)]
    out = {}
    for l in lines[3:]:
        name = l[:7].strip()
        if name in nuclides:
            row = dict(zip(names, (float(l[7 + 9 * i:16 + 9 * i]) for i in range(27))))
            organ, eff = combine(lambda k: row[EXT[k]])
            out[name] = [eff] + [organ[o] for o in ORGANS]
    return out

def inhalation():
    """Committed to age 70, adult, 1 um, absorption type F: what FGR 13 gives
    iodine, cesium and rubidium in particles."""
    lines = (pak / "FGR13INH.HDB").read_text(errors="replace").splitlines()
    head = lines[1][:-1].split()
    names = head[4:]                                # after Nuclide Age AMAD Class/f1
    key = dict(marrow="R_Marrow", bone="Bone_Sur", breast="Breasts", lung="Lung_66", thyroid="Thyroid", liver="Liver",
               ULI="ULI_Wall", LLI="LLI_Wall", stomach="St_Wall", pancreas="Pancreas")
    out = {}
    for l in lines[2:]:
        p = l.split()
        if len(p) < 8 or p[0] not in nuclides or p[1] != "7300" or p[3] != "F": continue
        row = dict(zip(names, map(float, p[-len(names):])))
        organ = {o: row[key[o]] for o in ORGANS if o != "colon"}
        organ["colon"] = 0.57 * row[key["ULI"]] + 0.43 * row[key["LLI"]]
        out[p[0]] = [row["e_50"]] + [organ[o] for o in ORGANS]
    return out

ACUTE_DAYS = 7
def acute(committed):
    """What an adult's marrow, lungs and stomach wall take in the first week
    after breathing it in: the committed dose arrives over years, and only what
    comes fast does early harm. Low-LET, so Gy and Sv agree."""
    want, out = {"marrow": "R_Marrow", "stomach": "St_Wall"}, {}
    # The lung is ICRP 66's thirds: bronchi, bronchioles and alveoli
    with open(next(inhale.rglob("FGR13INH.DRT")), errors="replace") as f:
        f.readline()
        names = f.readline()[11:].split()
        while line := f.readline():
            if not line[0].isalpha(): continue      # the rows of a block not wanted
            name, age, typ = line[:7].strip(), int(line[7:12]), line[18]
            if name not in nuclides or age != 7300 or typ != "F": continue
            # Only what the plant releases. (The marrow check below fails for
            # Nd-147, by a factor of 4: settle that before adding its group.)
            if nuclides[name]["group"] not in groups: continue
            tail = line[27:].split()
            n, lets = int(tail[0]), int(tail[1])
            rows = [f.readline() for _ in range(n)]
            if lets != 1: raise SystemExit(f"{name}: alpha emitter, needs the high-LET column too")
            t = [float(r[:9]) for r in rows]
            d = [[float(r[9 + 10 * i:19 + 10 * i]) for i in range(29)] for r in rows]
            def total(col, until=ACUTE_DAYS):
                # One row at time zero: gone too fast to follow, all of it at once
                if n == 1: return d[0][col]
                s = 0.0
                for (a, b, x, y) in zip(t, t[1:], [r[col] for r in d], [r[col] for r in d][1:]):
                    if a >= until: break
                    if b > until: y = x + (y - x) * (until - a) / (b - a); b = until
                    s += (x + y) / 2 * (b - a)
                return s
            c = names.index
            bb = (total(c("BBi-bas")) + total(c("BBi-sec"))) / 2
            lung = (bb + total(c("bbe-sec")) + total(c("AI"))) / 3
            whole, given = total(c("R_Marrow"), math.inf), committed[name][1 + ORGANS.index("marrow")]
            if abs(whole / given - 1) > 0.05: raise SystemExit(f"{name}: marrow dose adds up to {whole:.3g}, FGR 13 says {given:.3g}")
            out[name] = {"marrow": total(c(want["marrow"])), "lung": lung, "stomach": total(c(want["stomach"]))}
    return out

def inventory():
    text = radtrad.read_text(errors="replace")
    text = text[text.index("Normalized MACCS Sample 3412 MWth PWR Core Inventory"):]
    text = text[:text.index("PWR_DEF.NIF")]
    num = lambda s: float(re.sub("[Oo]", "0", re.sub(r"\s", "", s)).replace("I", "1").replace("!", "1"))
    lines, out = text.splitlines(), {}
    for k, l in enumerate(lines):
        if not re.match(r"\s*Nuclide\s+\w+:", l): continue
        rows = [x.strip() for x in lines[k + 1:k + 20]]
        rows = [re.sub(r"\s+[a-z]$", "", x) for x in rows if x and "NUREG" not in x and not re.fullmatch(r"\d+", x)]
        name = re.sub("^1-", "I-", rows[0])
        if name not in nuclides: raise SystemExit(f"{name} is not on the nuclide list")
        if abs(num(rows[1]) / nuclides[name]["halfLife"] - 1) > 0.25:
            print(f"  {name}: printed half-life {num(rows[1]):.4g} s, ICRP-107 {nuclides[name]['halfLife']:.4g} s")
        out[name] = num(rows[3]) * 3.7e10 / 1e6     # Ci/MWt -> Bq/W
    if len(out) != 60: raise SystemExit(f"read {len(out)} of 60 nuclides")
    for name, want in (("I-131", 3.21e18), ("Cs-137", 2.42e17)):
        if abs(out[name] * 3412e6 / want - 1) > 0.02: raise SystemExit(f"{name}: {out[name] * 3412e6:.3g} Bq, expected {want:.3g}")
    return out

groups = ("noble", "iodine", "cesium")
air, ground, inh, core = external("F12TIII1.EXT"), external("F12TIII3.EXT"), inhalation(), inventory()
quick = acute(inh)
r = lambda x: float(f"{x:.4g}")
dose = {}
for n, d in nuclides.items():
    if d["group"] not in groups and n != "Ba-137m": continue
    if n not in air or n not in ground: raise SystemExit(f"FGR 12 has no {n}")
    dose[n] = {"cloud": [r(x) for x in air[n]], "ground": [r(x) for x in ground[n]]}
    if n in inh:
        dose[n]["inhaled"] = [r(x) for x in inh[n]]
        dose[n]["acute"] = {k: r(v) for k, v in quick[n].items()}
    elif d["group"] != "noble" and n != "Ba-137m": raise SystemExit(f"FGR 13 has no {n} breathed in")

def rows(d): return "{\n" + ",\n".join(f"    {json.dumps(k)}: {json.dumps(v)}" for k, v in d.items()) + "\n  }"
(here / "dose-data.json").write_text(
    '{\n  "columns": ' + json.dumps(["effective"] + ORGANS) + f',\n  "acuteDays": {ACUTE_DAYS}'
    + ',\n  "dose": ' + rows(dose) + ',\n  "corePerWatt": ' + rows({k: r(v) for k, v in core.items()}) + "\n}\n", newline="\n")
print(f"{len(dose)} nuclides with doses, {len(core)} in the core")
