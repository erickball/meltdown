"""
The 51-group neutron cross sections behind the lattice model,
written to src/simulation/neutron-data.json.

Source: ENDF/B-VIII.0 (National Nuclear Data Center, Brookhaven), its "neutrons"
and "thermal_scatt" sublibraries unpacked side by side in one directory.
Processed with NJOY2016 (Los Alamos): RECONR, BROADR, PURR,
THERMR, GROUPR. (PURR, not UNRESR, for the unresolved resonances: at a background of
1 barn UNRESR gives nonsense for Nb-93.)
Natural elements are mixed here with the abundances OpenMC carries (IUPAC).
Nothing is typed in by hand but the group bounds, the list of nuclides and the
temperatures and backgrounds they are tabulated at.

    conda create -n nd -c conda-forge python numpy scipy njoy2016 openmc
    python scripts/build-neutron-data.py <endf dir> <njoy> <work dir> [nuclide ...]

NJOY's output is kept in the work directory, one folder per isotope, and is
reused while its input is unchanged, so a run can be stopped and taken up
again. With nuclides named only those are run, but the file always gets every
nuclide whose NJOY output is ready.

What the numbers are (barns; energies in eV; groups from the top down):
  - Weight: Maxwellian (0.035 eV), 1/E from 0.15 eV, fission spectrum above
    0.82 MeV, times the Bondarenko factor sigma0/(sigma0 + total). For the
    heavy isotopes the flux below 380 eV is instead solved for in a homogeneous
    mixture with hydrogen-like scattering of sigma0 barns (GROUPR's flux
    calculator), since U-238's low resonances are too wide for the factor.
    For the moderators (the names with a molecule or crystal after them) the
    Maxwellian is at their own temperature, and meets 1/E at 5 kT.
  - Below 4 eV scattering is off free gas at the nuclide's temperature, or by
    S(alpha,beta) for the names with a molecule or crystal after them. H_H2O
    and D_D2O are per H and per D; their oxygen is the free-gas O16.
  - A natural element at background sigma0 (per atom of the element) is its
    isotopes, each seeing the others' total as part of its own background.
  - "chi" is the spectrum from thermal fission, for isotopes that only fission
    with fast neutrons from fast fission; "chiFast" is from fast fission for
    all. Both include the delayed neutrons.
  - "lambda" is the decay constant that gives the six precursor groups' mean
    life (sum beta / sum beta_i/lambda_i).

Between the tabulated points use a monotone cubic in log sigma0 (1/sigma0 above
the highest finite one; see at_background) and a straight line in sqrt(T).
"clearing" is the share of its collisions by which a nucleus of each mass takes a
neutron out of a resonance as well as hydrogen would: see clearing().
"scatter" is for infinite dilution: with shielding, take the change in "elastic"
out of the scattering that stays in the group.
"""
import json, re, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import numpy as np
from scipy.interpolate import PchipInterpolator
from openmc.data import NATURAL_ABUNDANCE

BOUNDS = [float(x) for x in """
2.0e7 6.0655e6 4.724e6 3.679e6 2.865e6 2.231e6 1.738e6 1.353e6 1.054e6 8.21e5 5.0e5 3.025e5 1.83e5 1.11e5 6.734e4
4.085e4 2.478e4 1.503e4 9.118e3 5.530e3 3.5191e3 2.23945e3 1.4251e3 9.06898e2
3.67262e2 1.48728e2 7.55014e1 4.8052e1 2.77e1 1.5968e1 9.877 4.0 2.6 1.5 1.123
0.972 0.85 0.72 0.625 0.5 0.4 0.35 0.28 0.22 0.18 0.14 0.1 0.067 0.042 0.025 0.015 1.0e-5""".split()]
G = len(BOUNDS) - 1
FLUX_SOLVED = 380.         # below this GROUPR solves for the flux around heavy isotopes, just over a group bound
THERMAL_TOP = 4.0          # a group bound: thermal scattering below, free atoms at rest above
COLD = BOUNDS.index(THERMAL_TOP)

INF = 1e10
FUEL_T = [300, 600, 900, 1200, 1800, 2500]
FERTILE = [INF, 3e4, 6e3, 1500, 400, 150, 70, 35, 12, 3]
FISSILE = [INF, 1e4, 3e3, 1e3, 300, 100, 30, 10, 2]
PEAKED = [INF, 1e5, 1e4, 1e3, 300, 100, 30, 5]
METAL = [INF, 1e3, 100, 20, 5, 1]
ABSORBER = [INF, 1e4, 1e3, 100, 10, 1]
MID_T = [300, 600, 1000]

# name: (temperatures, backgrounds). An element's symbol alone means natural.
LIST = {
    "U235": (FUEL_T, FISSILE), "U238": (FUEL_T, FERTILE),
    "H_H2O": ([293.6, 373.6, 450, 523.6, 573.6, 623.6, 800], [INF]),
    "D_D2O": ([293.6, 373.6, 450, 523.6, 573.6, 623.6], [INF]),
    "C_graphite": ([296, 400, 500, 600, 800, 1000, 1200, 1600, 2000], [INF]),
    "O16": ([300, 600, 1000, 1800], [INF]),
    "Zr": (MID_T, METAL), "He4": ([300, 600, 1000, 1600], [INF]),
    "Fe": (MID_T, METAL), "Na23": (MID_T, METAL), "Pu239": (FUEL_T, FISSILE),
    "U233": (FUEL_T, FISSILE), "Th232": (FUEL_T, FERTILE),
    "Pu240": (FUEL_T, PEAKED), "Pu241": (FUEL_T, FISSILE), "Pu242": (FUEL_T, PEAKED),
    "Be_metal": ([296, 400, 600, 800, 1000, 1200], [INF]),
    "H1": ([300, 600, 1000, 2000], [INF]), "D2": ([300, 600, 1000, 2000], [INF]),
    "Cr": (MID_T, METAL), "Ni": (MID_T, METAL), "Mn55": (MID_T, METAL),
    "Li6": (MID_T, [INF]), "Li7": (MID_T, [INF]), "Be9": (MID_T, [INF]),
    "B10": (MID_T, [INF]), "B11": (MID_T, [INF]), "C12": ([300, 600, 1000, 2000], [INF]),
    "N14": (MID_T, [INF]), "F19": (MID_T, [INF]), "Mg": (MID_T, [INF]),
    "Al27": (MID_T, [INF]), "Si": (MID_T, [INF]), "Cl35": (MID_T, [INF]),
    "Cl37": (MID_T, [INF]), "K": (MID_T, [INF]), "Nb93": (MID_T, METAL), "Mo": (MID_T, METAL),
    "Xe135": ([300, 600, 1000, 1800], [INF]), "Sm149": ([300, 600, 1000, 1800], [INF]),
    "Gd": ([300, 600, 1000, 1800], ABSORBER), "Cd": ([300, 600], ABSORBER),
    "Hf": (MID_T, ABSORBER), "W": ([300, 1000, 2000], ABSORBER),
    "Pb": (MID_T, [INF]), "Bi209": (MID_T, [INF]),
    "Ag": ([300, 600, 1000], ABSORBER), "In": ([300, 600, 1000], ABSORBER),
    "Ag109": ([300, 600, 1000], ABSORBER), "In115": ([300, 600, 1000], ABSORBER),
}
# name: (isotope, thermal file, like atoms in the molecule, NJOY's number for the scattering, coherent elastic?)
BOUND = {
    "H_H2O": ("H1", "HinH2O", 2, 222, False), "D_D2O": ("H2", "DinD2O", 2, 228, False),
    "C_graphite": ("C12", "crystalline-graphite", 1, 229, True),
    "Be_metal": ("Be9", "Be-metal", 1, 231, True),
}
ALIAS = {"D2": "H2"}
FREE_GAS = 221
SPLIT_FISSION = (19, 20, 21, 38)
CAPTURES = [102, 103, 104, 105, 106, 107, 108, 109, 111, 112, 113, 114, 115, 116, 117]


# ---- ENDF records ----
def num(field):
    s = field.strip()
    if not s: return 0.0
    return float(re.sub(r"(?<=[\d.])([+-])\s*(\d+)$", r"e\1\2", s))

def record(line): return [num(line[i:i + 11]) for i in range(0, 66, 11)]

def sections(path):
    """{(MF, MT): lines} of a formatted one-material ENDF file"""
    out = {}
    for line in path.read_text().splitlines():
        mf, mt = line[70:72].strip(), line[72:75].strip()
        if mf and mt and mt != "0": out.setdefault((int(mf), int(mt)), []).append(line)
    return out

def isotopes(name):
    """[(isotope, atom fraction)]"""
    if name in BOUND: return [(BOUND[name][0], 1.0)]
    if name in ALIAS: return [(ALIAS[name], 1.0)]
    if re.search(r"\d", name): return [(name, 1.0)]
    return [(i, a) for i, a in NATURAL_ABUNDANCE.items() if re.fullmatch(name + r"\d+", i)]

def potential(source):
    """Potential scattering from the scattering radius in MF2, if it is given in the plain way"""
    res = [record(l) for l in source.get((2, 151), [])[2:4]]
    return 4 * np.pi * res[1][1] ** 2 if len(res) == 2 and not res[0][4] and res[0][3] != 7 else 0

def endf_file(endf, iso):
    sym, a = re.fullmatch(r"([A-Z][a-z]?)(\d+)", iso).groups()
    hits = list(endf.glob(f"*neutrons/n-*_{sym}_{int(a):03d}.endf"))
    if len(hits) != 1: raise SystemExit(f"no ENDF file for {iso}")
    return hits[0]


# ---- NJOY ----
def decks(name, mat, thermal_mat, fissile, scatters):
    """NJOY input in two steps: pointwise cross sections (slow), then the groups"""
    temps, sig = LIST[name]
    heavy = mat > 9000
    bound = BOUND.get(name)
    mt = bound[3] if bound else FREE_GAS
    T, S = " ".join(f"{t:g}" for t in temps), " ".join(f"{s:g}" for s in sig)
    nT, nS = len(temps), len(sig)
    thermr = (f"{thermal_mat} {mat} 20 {nT} 2 {1 if bound[4] else 0} 0 {bound[2]} {mt} 0/" if bound
              else f"0 {mat} 20 {nT} 1 0 0 1 {mt} 0/")
    bounds = "\n".join(" ".join(f"{b:g}" if b != 1e-5 else "1e-5" for b in BOUNDS[::-1][i:i + 9]) for i in range(0, len(BOUNDS), 9))
    weight = "0.15 0.035 8.208e5 1.4e6/"

    def groupr_each(out, work):      # a moderator, in a thermal spectrum of its own temperature up to 5 kT
        return "".join(f"groupr\n-21 -26 0 {out + i}/\n{mat} 1 0 4 1 1 1 1/\n'{name}'/\n{t:g}/\n1e10/\n{G}/\n{bounds}/\n"
                       f"{5 * 8.617333e-5 * t:.5g} {8.617333e-5 * t:.5g} 8.208e5 1.4e6/\n" + "".join(f"{w}/\n" for w in work(0)) + "0/\n0/\n" for i, t in enumerate(temps))

    def groupr(out, sigma, n, flux_calc, work):
        first = f"{FLUX_SOLVED} {scatters:.4g} 50000/\n" if flux_calc else ""
        return (f"groupr\n-21 -26 0 {out}/\n{mat} 1 0 {-4 if flux_calc else 4} 1 {nT} {n} 1/\n'{name}'/\n{T}/\n{sigma}/\n"
                f"{G}/\n{bounds}/\n{first}{weight}\n" + "".join("".join(f"{w}/\n" for w in work(i)) + "0/\n" for i in range(nT)) + "0/\n")

    elastic = ["6 2 'elastic'", f"6 {mt} 'thermal'"] + ([f"6 {mt + 1} 'bragg'"] if bound and bound[4] else [])
    def averages(i): return ["3", f"3 {mt} 'thermal'"] + ([f"3 {mt + 1} 'bragg'"] if bound and bound[4] else [])
    def matrices(i):        # only scattering off moving atoms changes with temperature
        if i: return elastic
        return ["3 452 'nu'", "3 455 'delayed nu'", "5 455 'delayed spectra'"][:3 if fissile else 0] + ["6"] + elastic[1:]
    points = (f"moder\n20 -21/\nreconr\n-21 -22/\n'{name}'/\n{mat} 0/\n.001/\n0/\n"
            f"broadr\n-21 -22 -23/\n{mat} {nT} 0 0 0./\n.001/\n{T}/\n0/\n"
            + (f"purr\n-21 -23 -24/\n{mat} {nT} {nS} 20 32 0 20/\n{T}/\n{S}/\n0/\n" if nS > 1 else "moder\n-23 -24/\n")
            + f"thermr\n{'30' if bound else '0'} -24 -26/\n{thermr}\n{T}/\n.002 {THERMAL_TOP}/\nstop\n")
    if bound: return points, "moder\n20 -21/\n" + groupr_each(51, averages) + groupr_each(71, matrices) + "stop\n"
    return points, ("moder\n20 -21/\n" + groupr(91, S, nS, heavy and nS > 1, averages) + groupr(92, "1e10", 1, False, matrices) + "stop\n")

def run(endf, njoy, work, name, iso):
    here = work / (name if name == iso or name in BOUND else f"{name}-{iso}")
    source = endf_file(endf, iso)
    head = source.read_text().splitlines()[:5]
    mat, fissile = int(head[1][66:70]), record(head[1])[3] == 1
    thermal = next(endf.glob(f"*thermal_scatt/tsl-{BOUND[name][1]}.endf")) if name in BOUND else None
    thermal_mat = int(thermal.open().read(400).splitlines()[1][66:70]) if thermal else 0
    pointwise, groups = decks(name, mat, thermal_mat, fissile, potential(sections(source)) or 10)
    here.mkdir(parents=True, exist_ok=True)
    def step(deck, label, makes):
        """Run a deck unless what it makes is there already, from the same deck"""
        kept, log = here / f"{label}.input", here / f"{label}.log"
        if kept.exists() and kept.read_text() == deck and all((here / m).exists() for m in makes): return True
        if run.dry: return False
        kept.unlink(missing_ok=True)
        for t in here.glob("tape*"):
            if t.name not in ("tape26",) or label == "pointwise": t.unlink()
        (here / "tape20").symlink_to(source)
        if thermal: (here / "tape30").symlink_to(thermal)
        with open(log, "w") as o:
            code = subprocess.run([njoy], input=deck.encode(), stdout=o, stderr=subprocess.STDOUT, cwd=here).returncode
        text = log.read_text()
        (here / "output").unlink(missing_ok=True)
        for t in here.glob("tape2[1-5]"): t.unlink()
        if code or "***error" in text or any("NaN" in (here / m).read_text() for m in makes if m != "tape26"):
            print(f"{here.name}: NJOY failed\n" + "\n".join(text.splitlines()[-12:]), flush=True)
            return False
        kept.write_text(deck)
        print(f"{here.name}: {label} done", flush=True)
        return True
    return here if step(pointwise, "pointwise", ["tape26"]) and step(groups, "groups", [f"tape{u + i}" for u in (51, 71) for i in range(len(LIST[name][0]))] if name in BOUND else ["tape91", "tape92"]) else None
run.dry = False


# ---- GENDF ----
def gendf(path):
    """{(T index, MF, MT): {group from the bottom, 1..G (0 = spectrum): (first secondary group, array[NL, NZ, NG2])}}"""
    out, temps = {}, []
    lines = path.read_text().splitlines()
    i = 1
    while i < len(lines):
        mf, mt = int(lines[i][70:72]), int(lines[i][72:75])
        if mf == 0 or mt == 0: i += 1; continue
        if mf == 1:
            t = record(lines[i + 1])[0]
            temps.append(t)
            while int(lines[i][72:75]): i += 1
            continue
        h = record(lines[i]); nl, nz = int(h[2]), int(h[3]); i += 1
        sec = out.setdefault((len(temps) - 1, mf, mt), {})
        while int(lines[i][72:75]):
            _, _, ng2, lo, nw, ig = (int(x) for x in record(lines[i])); i += 1
            data = []
            while len(data) < nw: data += record(lines[i]); i += 1
            sec[ig] = (lo, np.array(data[:nw]).reshape((ng2, nz, nl)).transpose(2, 1, 0))
    return out, temps

def average(sec, nS, column=1):
    """[s0][g from the top] of a GENDF cross section"""
    out = np.zeros((nS, G))
    for ig, (_, a) in (sec or {}).items(): out[:, G - ig] = a[0, :, column]
    return out

def matrix(sec, moment=0):
    """[g][g'] from the top"""
    out = np.zeros((G, G))
    for ig, (lo, a) in (sec or {}).items():
        if ig == 0 or moment >= a.shape[0]: continue
        for k in range(1, a.shape[2]): out[G - ig, G - (lo + k - 1)] += a[moment, 0, k]
    return out

def fission_spectra(sec, flux_top):
    """Spectra from thermal and from fast fission. Below some energy GROUPR gives one spectrum and the production."""
    common = np.zeros(G)
    if 0 in sec:
        lo, a = sec[0]
        for k in range(a.shape[2]): common[G - (lo + k)] = a[0, 0, k]
    source = np.zeros((G, G))
    for ig, (lo, a) in sec.items():
        if ig == 0: continue
        if lo == 0: source[G - ig] += a[0, 0, 1] * common
        else:
            for k in range(1, a.shape[2]): source[G - ig, G - (lo + k - 1)] += a[0, 0, k]
    fast = np.array([b >= 1e5 for b in BOUNDS[1:]]) * flux_top
    return source[-3], fast @ source, source.sum(axis=1)

def read(name, iso, here):
    """One isotope, as arrays. Shapes: averages [T][s0][g], matrices [T][g][g']"""
    temps, sig = LIST[name]
    nT, nS = len(temps), len(sig)
    if name in BOUND:
        avg, mat = ({(i, *key[1:]): v for i in range(nT) for key, v in gendf(here / f"tape{u + i}")[0].items()} for u in (51, 71))
    else: avg, mat = gendf(here / "tape91")[0], gendf(here / "tape92")[0]
    mt = BOUND[name][3] if name in BOUND else FREE_GAS
    thermals = [mt] + ([mt + 1] if name in BOUND and BOUND[name][4] else [])
    below = np.arange(G) >= COLD
    A = lambda i, r: average(avg.get((i, 3, r)), nS)
    D = {}
    D["total"] = np.array([A(i, 1) for i in range(nT)])
    D["elastic"] = np.array([A(i, 2) for i in range(nT)])
    D["capture"] = np.array([sum(A(i, r) for r in CAPTURES) for i in range(nT)])
    fissions = [r for r in (18,) if (0, 3, r) in avg] or [r for r in SPLIT_FISSION if (0, 3, r) in avg]
    if fissions: D["fission"] = np.array([sum(A(i, r) for r in fissions) for i in range(nT)])

    # Everything but elastic that sends a neutron back out: the same at every temperature
    others = [r for (i, mf, r) in mat if i == 0 and mf == 6 and r not in (2, 18, *SPLIT_FISSION) and r not in thermals]
    other0 = sum((matrix(mat[0, 6, r]) for r in others), np.zeros((G, G)))
    other1 = sum((matrix(mat[0, 6, r], 1) for r in others), np.zeros((G, G)))
    # GROUPR counts both (n,2n) neutrons in the matrix; what is over the cross section is the multiplication
    D["multiplied"] = np.zeros(G)
    for r in others:
        D["multiplied"] += matrix(mat[0, 6, r]).sum(axis=1) - A(0, r)[0] if r in (11, 16, 17, 24, 25, 30, 37, 41, 42, 5) else 0
    D["multiplied"] = np.where(D["multiplied"] > 1e-7, D["multiplied"], 0)

    p0, p1 = [], []
    for i in range(nT):
        e0, e1 = matrix(mat[i, 6, 2]), matrix(mat[i, 6, 2], 1)
        t0 = sum(matrix(mat.get((i, 6, r))) for r in thermals)
        t1 = sum(matrix(mat.get((i, 6, r)), 1) for r in thermals)
        if name in BOUND:       # the bound scattering is the cross section
            change = np.where(below, t0.sum(axis=1) - D["elastic"][i, 0], 0)
            D["elastic"][i] += change; D["total"][i] += change
            scale = np.ones(G)
        else: scale = np.where(below, D["elastic"][i, 0] / np.maximum(t0.sum(axis=1), 1e-30), 1)
        e0[below], e1[below] = (t0 * scale[:, None])[below], (t1 * scale[:, None])[below]
        p0.append(e0 + other0); p1.append((e1 + other1).sum(axis=1))
    D["scatter"], D["p1"] = np.array(p0), np.array(p1)

    source = sections(here / "tape20")
    D["awr"] = record(source[1, 451][0])[1]
    i0, i1 = BOUNDS.index(9.06898e2), BOUNDS.index(0.625)
    D["potential"] = potential(source) or float(np.median(D["elastic"][0, 0, i0:i1]))

    if "fission" in D:
        flux = average(avg[0, 3, 1], nS, 0)[0]
        parts = [r for r in (18,) if (0, 6, r) in mat] or [r for r in SPLIT_FISSION if (0, 6, r) in mat]
        cold, fast, made = (sum(x) for x in zip(*(fission_spectra(mat[0, 6, r], flux) for r in parts)))
        nu = average(mat[0, 3, 452], 1)[0]
        late = average(mat[0, 3, 455], 1)[0]
        for g in range(1, G):       # no fission, no nu: below its threshold keep the last one
            if not nu[g]: nu[g], late[g] = nu[g - 1], late[g - 1]
        delayed = np.zeros(G)
        for ig, (lo, a) in mat[0, 5, 455].items():
            # one "moment" per precursor group; where other records have the flux this has its decay constant
            for k in range(1, a.shape[2]): delayed[G - (lo + k - 1)] += a[:, 0, k].sum()
        D["_made"] = made
        D["nu"], D["beta"] = nu, late[-3] / nu[-3]
        D["betaFast"] = (late / nu)[BOUNDS.index(1.353e6) - 1]
        mix = lambda prompt, b: (1 - b) * prompt / prompt.sum() + b * delayed / delayed.sum()
        D["chiFast"] = mix(fast, D["betaFast"])
        D["chi"] = mix(cold, D["beta"]) if D["fission"][0, 0, -3] > 1 else D["chiFast"]
        # Precursors: decay constants in MF1, each group's share (at the lowest energy) in MF5
        lam = []
        lines = source[1, 455]
        n = int(record(lines[1])[4])
        for l in lines[2:]:
            lam += record(l)
            if len(lam) >= n: break
        lam, share, lines, k = lam[:n], [], source[5, 455], 1
        while k < len(lines) and len(share) < n:      # each group's block opens with its share as a two-point table
            r = record(lines[k])
            nr, np_ = int(r[4]), int(r[5])
            share.append(record(lines[k + 1 + (nr + 2) // 3])[1])
            k += 1 + (nr + 2) // 3 + (np_ + 2) // 3
            nr, ne = (int(x) for x in record(lines[k])[4:6]); k += 1 + (nr + 2) // 3
            for _ in range(ne):
                nr, np_ = (int(x) for x in record(lines[k])[4:6])
                k += 1 + (nr + 2) // 3 + (np_ + 2) // 3
        D["lambda"] = sum(share) / sum(s / l for s, l in zip(share, lam))
    return D


# ---- Elements ----
def at_background(grid, table, s0):
    """table [s0][g] at a background per group: monotone cubic in the log of sigma0, whose last step,
    from the highest finite one to infinity, is one unit long and runs as 1/sigma0"""
    x = np.array([-np.log(grid[1]) - 1 if s >= INF else -np.log(s) for s in grid])
    want = np.where(s0 >= grid[1], x[0] + np.minimum(1, grid[1] / s0), -np.log(np.maximum(s0, grid[-1])))
    return PchipInterpolator(x, table)(want)[np.arange(G), np.arange(G)]

def mix(name, parts):
    if len(parts) == 1: return parts[0][1]
    sig = LIST[name][1]
    total = sum(a for a, _ in parts)
    parts = [(a / total, D) for a, D in parts]
    out = {k: sum(a * D[k] for a, D in parts) for k in ("awr", "potential", "multiplied", "scatter", "p1")}
    keys = ("total", "elastic", "capture")
    for k in keys: out[k] = np.zeros_like(parts[0][1][k])
    for t in range(len(LIST[name][0])):
        for s, s0 in enumerate(sig):
            seen = [np.full(G, min(s0 / a, INF)) for a, _ in parts]
            if len(sig) > 1 and s0 < INF:
                for _ in range(30):
                    each = [a * at_background(sig, D["total"][t], b) for (a, D), b in zip(parts, seen)]
                    seen = [(s0 + sum(each) - e) / a for (a, _), e in zip(parts, each)]
            for k in keys:
                out[k][t, s] = sum(a * (at_background(sig, D[k][t], b) if len(sig) > 1 else D[k][t, 0]) for (a, D), b in zip(parts, seen))
    return out


# ---- Getting clear of a resonance ----
CLEAR_MASSES = [1, 12, 16, 23, 55, 91, 207, 236]
CLEAR_T = 900
CLEAR_MIXTURES = [(30, 8), (12, 8)]     # barns per U-238 of hydrogen, and of the nucleus in question

def pointwise(path, mt, t):
    """(energies, barns) of a reaction at the t-th temperature of a file of pointwise cross sections"""
    key, lines, seen, inside = f"{3:2d}{mt:3d}", [], -1, False
    with path.open() as f:
        for line in f:
            here = line[70:75] == key
            if here and not inside: seen += 1
            inside = here
            if here and seen == t: lines.append(line)
            elif seen == t: break
    nr, n = (int(x) for x in record(lines[1])[4:6])
    data = [x for l in lines[2 + (nr + 2) // 3:] for x in record(l)][:2 * n]
    return np.array(data[::2]), np.array(data[1::2])

def clearing(work, njoy):
    """
    [mass][g]: how much of a nucleus's scattering counts as background. Hydrogen knocks a neutron
    clear of a resonance at one blow; a heavy nucleus takes so little that off a wide one the
    neutron is often still inside. Found by following neutrons slowing down through U-238 with
    hydrogen and the nucleus, and asking how much hydrogen alone gives the same capture. Only from
    1.4 keV, where shading begins to matter, to 4 eV, and in groups with a resonance; 1 elsewhere.
    """
    here = work / "U238"
    subprocess.run([njoy], input=b"moder\n-26 27/\nstop\n", cwd=here, check=True, stdout=subprocess.DEVNULL)
    hot = LIST["U238"][0].index(CLEAR_T)
    el, cap = pointwise(here / "tape27", 2, hot), pointwise(here / "tape27", 102, hot)
    (here / "tape27").unlink(); (here / "output").unlink(missing_ok=True)
    g0, g1 = BOUNDS.index(1.4251e3), BOUNDS.index(THERMAL_TOP)
    step = 5e-5
    u = np.arange(0, np.log(6000 / 3.5), step); e = 6000 * np.exp(-u)
    elastic, capture = np.interp(e, *el), np.interp(e, *cap)
    alone = [12, 20, 30, 40, 55, 75]
    mixtures = [(h, 1, 0) for h in alone] + [(h, a, b) for a in CLEAR_MASSES[1:] for h, b in CLEAR_MIXTURES]
    # [mixture][scatterer]: U-238, hydrogen, the nucleus
    mass = np.array([[236.006, 1, a] for _, a, _ in mixtures], float)
    plain = np.array([[0, h, b] for h, _, b in mixtures], float)
    alpha = ((mass - 1) / (mass + 1)) ** 2
    reach = np.where(alpha > 0, np.round(-np.log(np.maximum(alpha, 1e-99)) / step), len(u) + 1).astype(int)
    reach = np.minimum(reach, len(u) + 1)
    lost = np.where(reach <= len(u), np.exp(-reach * step), 0)
    top = plain + np.array([elastic[0], 0, 0])
    past, source = np.broadcast_to(top, (len(u) + 1, *top.shape)).copy(), top * (1 - lost)     # 1/E above the start
    flux, rows, columns = np.empty((len(u), len(mixtures))), *np.indices(mass.shape)
    for i in range(len(u)):
        now = plain + np.array([elastic[i], 0, 0])
        flux[i] = (source / (1 - alpha)).sum(axis=1) / (capture[i] + now.sum(axis=1))
        scattered = now * flux[i][:, None]
        left = np.where((reach <= i)[..., None], past[np.maximum(i - reach, 0) + 1, rows, columns][..., None], top[..., None])[..., 0]
        past[i + 1] = scattered
        source = source * np.exp(-step) + (scattered - left * lost) * step
    out = np.ones((len(CLEAR_MASSES), G))
    for g in range(g0, g1):
        inside = (e < BOUNDS[g]) & (e >= BOUNDS[g + 1])
        if (capture < elastic)[inside].all(): continue      # no resonance in this group to get clear of
        seen = (capture[inside, None] * flux[inside]).sum(axis=0) / flux[inside].sum(axis=0)
        like = np.exp(np.interp(seen[len(alone):], seen[:len(alone)], np.log(alone)))
        share = (like - [h for h, _, _ in mixtures[len(alone):]]) / [b for _, _, b in mixtures[len(alone):]]
        out[1:, g] = share.reshape(len(CLEAR_MASSES) - 1, -1).mean(axis=1)
    return {"awr": CLEAR_MASSES, "share": out}


# ---- JSON ----
def short(x):
    if x == 0 or abs(x) < 1e-9: return "0"
    s = f"{x:.4g}"
    if "e" in s:
        m, e = s.split("e"); s = f"{m}e{int(e)}"
    elif abs(x) < 1:
        s = s.replace("0.", ".", 1)
        lead = re.match(r"(-?)\.(0{2,})(\d+)$", s)
        if lead:
            z, d = len(lead[2]), lead[3]
            s = f"{lead[1]}{d[0]}{'.' + d[1:] if len(d) > 1 else ''}e-{z + 1}"
        else: s = s.replace(".", "0.", 1)
    elif re.fullmatch(r"-?\d+000+", s): s = s.rstrip("0") + "e" + str(len(s) - len(s.rstrip("0")))
    return s

def dump(x):
    if isinstance(x, dict): return "{" + ",".join(f'"{k}":{dump(v)}' for k, v in x.items()) + "}"
    if isinstance(x, (list, tuple, np.ndarray)): return "[" + ",".join(dump(v) for v in x) + "]"
    if isinstance(x, str): return json.dumps(x)
    if isinstance(x, (int, np.integer)): return str(x)
    return short(float(x))

def row(v):
    """[first group reached, values...]; ends below 1e-5 of the row are added to their neighbour"""
    v = v.copy()
    hits = np.nonzero(v > 1e-5 * v.sum())[0]
    if not len(hits): return [0, 0]
    lo, hi = hits[0], hits[-1]
    v[lo] += v[:lo].sum(); v[hi] += v[hi + 1:].sum()
    return [int(lo), *v[lo:hi + 1]]

def entry(name, D):
    temps, sig = LIST[name]
    out = {"awr": D["awr"], "potential": D["potential"], "temps": temps, "sigma0": sig, "capture": D["capture"]}
    if "fission" in D: out["fission"] = D["fission"]
    out |= {"total": D["total"], "elastic": D["elastic"]}
    for k in ("nu", "chi", "chiFast", "beta", "betaFast", "lambda"):
        if k in D: out[k] = D[k]
    return out | {"scatter": [[row(r) for r in m] for m in D["scatter"]], "multiplied": D["multiplied"], "p1": D["p1"]}


def main():
    if len(sys.argv) < 4: raise SystemExit(__doc__)
    endf, njoy, work = Path(sys.argv[1]).resolve(), sys.argv[2], Path(sys.argv[3]).resolve()
    wanted = sys.argv[4:] or list(LIST)
    with ThreadPoolExecutor(2) as pool:
        list(pool.map(lambda job: run(endf, njoy, work, *job), [(n, i) for n in wanted for i, _ in isotopes(n)]))

    run.dry = True
    out, worst = {}, []
    for name in LIST:
        parts = []
        for iso, a in isotopes(name):
            here = run(endf, njoy, work, name, iso)
            if not here: break
            parts.append((a, read(name, iso, here)))
        else:
            D = mix(name, parts)
            parted = D["capture"][:, 0] + D["scatter"].sum(axis=2) - D["multiplied"] + (D["fission"][:, 0] if "fission" in D else 0)
            off = np.abs(parted / D["total"][:, 0] - 1)
            t, g = np.unravel_index(off.argmax(), off.shape)
            note = f"{name:11s} worst balance {off.max():.2%} at {LIST[name][0][t]:g} K below {BOUNDS[g]:g} eV"
            if "_made" in D:
                m = np.abs(D["_made"] / (D["nu"] * (1 - D["beta"])) / np.maximum(D["fission"][0, 0], 1e-30) - 1)
                slow = max(D[k][BOUNDS.index(9.06898e2) - 1:].sum() for k in ("chi", "chiFast"))
                if slow > 1e-4: raise SystemExit(f"{name}: {slow:.2e} of the fission neutrons are born below 1.4 keV")
                note += f"; fission source against nu sigma_f, worst {m[D['fission'][0, 0] > 1e-3].max():.2%}"
            print(note)
            out[name] = entry(name, D)
    path = Path(__file__).resolve().parent.parent / "src/simulation/neutron-data.json"
    body = ",\n".join(f'"{n}":{dump(d)}' for n, d in out.items())
    text = ('{"source":"ENDF/B-VIII.0 through NJOY2016; scripts/build-neutron-data.py",\n"groups":'
            + json.dumps(BOUNDS) + ',\n"clearing":' + dump(clearing(work, njoy)) + ',\n"nuclides":{\n' + body + "\n}}\n")
    json.loads(text)
    path.write_text(text, newline="\n")
    print(f"{len(out)} nuclides, {len(text) / 1e6:.2f} MB -> {path}")

if __name__ == "__main__": main()
