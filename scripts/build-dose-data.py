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

# The adult: FGR 13 tabulates intake at 20 years, except for the alkaline
# earths and the actinides, whose skeleton is taken as mature at 25 - they are
# bone seekers and the adult bone model is the one that applies to them.
ADULT = (7300, 9125)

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

# How fast the lung lets an element go, ICRP 66's three types. FGR 13 tabulates
# all three for every nuclide and the right one is the chemical form's, which an
# accident does not settle: the same element arrives as metal, oxide, hydroxide
# and halide in one release. F is right for the alkali metals and the halogens,
# which dissolve whatever they arrive as. For the rest this takes ICRP's own
# advice for an unspecified compound - type M - and that is a real
# simplification: the oxides of ruthenium, cerium and plutonium are type S,
# whose committed lung dose is several times higher, while soluble strontium
# and barium salts are type F, whose lung dose is lower and whose bone dose is
# higher. The elements that matter most to dose are the ones this gets right.
SOLUBLE = ("I", "Cs", "Rb")
absorption = lambda name: "F" if name.split("-")[0] in SOLUBLE else "M"

def inhalation():
    """Committed to age 70, adult, 1 um particles, at the absorption type
    above."""
    lines = (pak / "FGR13INH.HDB").read_text(errors="replace").splitlines()
    # Fixed width, ten characters a column from 34: the high-LET line of an
    # alpha emitter leaves some of them blank, and splitting it on whitespace
    # silently shifts every organ along.
    bar = lambda l: l.rstrip().removesuffix("|")       # every line ends in one
    names = [n for i in range(-(-(len(bar(lines[1])) - 34) // 10))
             if (n := bar(lines[1])[34 + 10 * i:44 + 10 * i].strip())]
    value = lambda l: [float(x) if (x := bar(l)[34 + 10 * i:44 + 10 * i].strip()) else 0.0
                       for i in range(len(names))]
    key = dict(marrow="R_Marrow", bone="Bone_Sur", breast="Breasts", lung="Lung_66", thyroid="Thyroid", liver="Liver",
               ULI="ULI_Wall", LLI="LLI_Wall", stomach="St_Wall", pancreas="Pancreas")
    out, pending = {}, None
    def take(l):
        row = dict(zip(names, value(l)))
        organ = {o: row[key[o]] for o in ORGANS if o != "colon"}
        organ["colon"] = 0.57 * row[key["ULI"]] + 0.43 * row[key["LLI"]]
        return [row["e_50"]] + [organ[o] for o in ORGANS]
    for l in lines[2:]:
        p = l.split()
        if len(p) < 8: continue
        # An alpha emitter is tabulated as a pair of lines, low-LET then
        # high-LET; the second carries no nuclide name, only an H in the column
        # the L sits in. ICRP's radiation weight for alpha turns the absorbed
        # dose into the committed equivalent dose the rest of this file is in.
        if l[:33].strip() == "H":
            if pending: out[pending] = [a + 20 * b for a, b in zip(out[pending], take(l))]
            continue
        pending = None
        if p[0] not in nuclides or int(p[1]) not in ADULT or p[3] != absorption(p[0]): continue
        pending = p[0]
        out[pending] = take(l)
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
            if name not in nuclides or age not in ADULT or typ != absorption(name): continue
            # Only what the plant releases.
            if nuclides[name]["group"] not in groups: continue
            tail = line[27:].split()
            n, lets = int(tail[0]), int(tail[1])
            rows = [f.readline() for _ in range(n * lets)]
            # `n` counts TIMES, and with two LET blocks the file interleaves
            # them: every time appears twice, low-LET first.
            t = [float(r[:9]) for r in rows[::lets]]
            col = lambda r: [float(r[9 + 10 * i:19 + 10 * i]) for i in range(29)]
            d = [col(r) for r in rows[::lets]]
            if lets == 2:
                # An alpha emitter: the file splits the dose into low- and
                # high-LET blocks so the reader can weight them. These are the
                # doses early harm is read off, and the weight for that is an
                # RBE, not ICRP's w_R - but the marrow check below is against a
                # committed dose that has w_R = 20 in it, so 20 is what keeps
                # the two consistent. It overstates the early harm an alpha
                # does; for the actinides, which this model releases at 4e-8 of
                # the caesium rate, there is nothing in it either way.
                hi = [col(r) for r in rows[1::2]]
                d = [[a + 20 * b for a, b in zip(lo, up)] for lo, up in zip(d, hi)]
            elif lets != 1:
                raise SystemExit(f"{name}: {lets} LET blocks, which this does not read")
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
            # The committed dose runs 50 years from the intake, not forever:
            # with an actinide ingrowing (Np-239 to Pu-239) the tail past that
            # is a third as much again.
            whole, given = total(c("R_Marrow"), 50 * 365.25), committed[name][1 + ORGANS.index("marrow")]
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

def risk_per_bq():
    """FGR 13's OWN answer, by its own route: the lifetime risk of a fatal
    cancer per becquerel inhaled, summed over its fourteen cancer sites and
    averaged over who breathes the plume - age by age, weighted by how much air
    a person of that age breathes (USAGE.DAT) and how many of them there are
    (the survival function), the two sexes combined at the 1.05 ratio at birth
    the report uses. It is a whole model away from dose-times-risk-per-sievert,
    which is what the consequence model does and what MACCS does: it has age at
    intake, competing causes of death and the latency of each cancer inside the
    integral. We do not use it to compute anything - it is kept so a test can
    hold the chain we do use against it (scripts/test-consequences.ts).
    """
    root = next(fgr.rglob("R_f(age)")).parent
    usage, surv = {}, {}
    for l in (root / "usage/USAGE.DAT").read_text(errors="replace").splitlines()[4:]:
        p = l.split()
        if len(p) >= 3: usage[int(float(p[0]))] = (float(p[1]), float(p[2]))
    for l in (root / "survival/surv90e.dat").read_text(errors="replace").splitlines()[3:]:
        p = l.split()
        if len(p) < 4: continue
        try: surv[int(float(p[0]))] = (float(p[2]), float(p[3]))
        except ValueError: continue
    if not usage or not surv: raise SystemExit("FGR 13's usage or survival file is not where it was")

    # {nuclide: {age: (male, female)}}, the sites summed as they are read
    by_age: dict[str, dict[int, list[float]]] = {}
    want = None
    for raw in (root / "R_f(age)/fgr13inh.rsk").read_text(errors="replace").splitlines():
        head = re.match(r"^(\S+)\s+[\d.]+\s+([FMSV])\s", raw)
        if head:
            name = head.group(1)
            want = name if name in nuclides and head.group(2) == absorption(name) else None
            # The same nuclide and type appears once per chemical form; the
            # first is the one whose dose coefficients we took.
            if want and want in by_age: want = None
            if want: by_age[want] = {}
            continue
        if want and raw[:4].strip().isdigit():
            p = raw.split()
            age = int(p[0])
            a = by_age[want].setdefault(age, [0.0, 0.0])
            a[0] += float(p[1]); a[1] += float(p[2])
    out = {}
    for name, ages in by_age.items():
        num = den = 0.0
        for age, (male, female) in ages.items():
            if age not in usage or age not in surv: continue
            wm, wf = usage[age][0] * surv[age][0], usage[age][1] * surv[age][1]
            num += 1.05 * wm * male + wf * female
            den += 1.05 * wm + wf
        if den > 0: out[name] = num / den
    return out

# Daughters too short-lived for FGR 13 to tabulate an intake of: barium-137m
# out of caesium-137 and rhodium-106 out of ruthenium-106, both of which reach
# equilibrium in minutes, so what they do inside the body is already in the
# parent's coefficient. They still need cloud and ground coefficients of their
# own, because they are what actually emits the gamma.
EQUILIBRIUM = ("Ba-137m", "Rh-106")

# Every class the fuel lets go of (fission-products.ts), which is every group
# on the nuclide list.
groups = ("noble", "iodine", "cesium", "tellurium", "strontium", "barium",
          "ruthenium", "cerium", "lanthanum", "silver")
air, ground, inh, core = external("F12TIII1.EXT"), external("F12TIII3.EXT"), inhalation(), inventory()
quick = acute(inh)
fatal = risk_per_bq()
r = lambda x: float(f"{x:.4g}")
dose = {}
for n, d in nuclides.items():
    if d["group"] not in groups and n not in EQUILIBRIUM: continue
    if n not in air or n not in ground: raise SystemExit(f"FGR 12 has no {n}")
    dose[n] = {"cloud": [r(x) for x in air[n]], "ground": [r(x) for x in ground[n]]}
    if n in inh:
        dose[n]["inhaled"] = [r(x) for x in inh[n]]
        dose[n]["acute"] = {k: r(v) for k, v in quick[n].items()}
        if n in fatal: dose[n]["fatalPerBq"] = r(fatal[n])
    elif d["group"] != "noble" and n not in EQUILIBRIUM:
        raise SystemExit(f"FGR 13 has no {n} breathed in")

def rows(d): return "{\n" + ",\n".join(f"    {json.dumps(k)}: {json.dumps(v)}" for k, v in d.items()) + "\n  }"
(here / "dose-data.json").write_text(
    '{\n  "columns": ' + json.dumps(["effective"] + ORGANS) + f',\n  "acuteDays": {ACUTE_DAYS}'
    + ',\n  "dose": ' + rows(dose) + ',\n  "corePerWatt": ' + rows({k: r(v) for k, v in core.items()}) + "\n}\n", newline="\n")
print(f"{len(dose)} nuclides with doses, {len(core)} in the core")
