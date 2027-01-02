#!/usr/bin/env python3
"""Write cases.json: reactor unit cells that the lattice model is tested on.

    python make-cases.py            (no dependencies, writes next to itself)

run-openmc.py turns each case into a Monte Carlo model and writes references.json.

WHERE THE NUMBERS COME FROM. Every dimension, density and composition below is
FROM MEMORY of the usual published descriptions of each design, rounded, and not
checked against a drawing. That is fine for what they are for: the simple model and
Monte Carlo are given the SAME cell, so the comparison does not care whether a real
RBMK's tube is 88.0 or 88.1 mm. Do not quote a k from here as that plant's k.
The one exception is Godiva, whose densities are the ICSBEP (HEU-MET-FAST-001)
benchmark's, and whose measured k is 1.000 +/- 0.001.

CASE FORMAT (lengths cm, densities atoms/barn-cm, temperatures K)
  name, note
  materials: { <m>: { temperature, nuclides: { <library name>: N } } }
  then ONE of

  cell:   an infinite lattice, k-infinity
    shape  "square" | "hex" (reflective) | "sphere" (white boundary)
    pitch  lattice pitch; for hex the flat-to-flat distance; for sphere the outer RADIUS
    zones  [ { outer, material } ] from the centre out; outer null = to the cell edge
    pins   { layout: [ { n, r, phase } ], radii: [ { outer, material } ] }  stand in zone 0
           phase in radians, of the first pin of the ring; pins are then evenly spaced
    grains { count, radii }  coated particles dispersed at random, whole, in zone 0

  finite: a small bare or reflected homogeneous body, vacuum outside, k-effective
    shape     "sphere" | "cylinder"
    radius    of the core; height (cylinder only) is the core's full height
    material
    reflector { thickness, material }   optional; for a cylinder it covers the side
              and both ends, corners included

NAMES. H_H2O, D_D2O, C_graphite and Be_metal carry bound thermal scattering. All
carbon is C_graphite (also in SiC and CO2, where it is too little to matter), all
light hydrogen is H_H2O (also the trace in heavy water). Beryllium in FLiBe is free:
"Be9". Zr Fe Cr Ni Pb Mg Mo Si are natural elements.

SIMPLIFICATIONS, the same on both sides of the comparison
 - The pellet-clad gap is smeared into the pellet (fuel density lowered to match).
 - Zircaloy is pure Zr; the 1.5% tin is left out. Pressure tubes do have their 2.5% Nb.
 - Graphite is pure. Real reactor graphite has impurities worth about 0.5-1 mb/atom.
 - No wire wrap, spacer grids, assembly ducts or end effects, no fission products.
 - RBMK: the 15 mm support tube in the middle of the cluster is left out (water there).
 - "Void" is the coolant at a few % of its density, never a true vacuum.
"""
import json, math, os

AV = 0.602214076  # atoms/mol * 1e-24
MASS = {'H': 1.00783, 'D': 2.01410, 'He4': 4.0026, 'Li6': 6.01512, 'Li7': 7.01600, 'Be': 9.01218,
        'B10': 10.01294, 'B11': 11.00931, 'C': 12.011, 'O': 15.9949, 'F': 18.9984, 'Na': 22.98977,
        'Mg': 24.305, 'Al': 26.98154, 'Si': 28.0855, 'Cr': 51.9961, 'Fe': 55.845, 'Ni': 58.6934,
        'Zr': 91.224, 'Nb': 92.90637, 'Mo': 95.95, 'Pb': 207.2, 'Th232': 232.0381, 'U233': 233.0396,
        'U234': 234.0410, 'U235': 235.0439, 'U238': 238.0508, 'Pu239': 239.0522, 'Pu240': 240.0538,
        'Pu241': 241.0569, 'Pu242': 242.0587}

# ------------------------------------------------------------------ materials

def by_weight(rho, w, names={}):
    """rho g/cc and {element: weight fraction} -> number densities."""
    total = sum(w.values())
    return {names.get(e, e): rho * x / total * AV / MASS[e] for e, x in w.items()}

def heavy(**pct):
    """Heavy metal vector in weight percent; U238 makes up the rest."""
    v = {k: x / 100 for k, x in pct.items()}
    v.setdefault('U238', 1 - sum(v.values()))
    return {k: x for k, x in v.items() if x > 0}

def oxide(rho, hm):
    """(heavy metal)O2 at rho g/cc."""
    mol = 1 / sum(x / MASS[k] for k, x in hm.items())        # mean heavy atom mass
    n = rho * AV / (mol + 2 * MASS['O'])                      # molecules
    out = {k: n * mol * x / MASS[k] for k, x in hm.items()}
    out['O16'] = 2 * n
    return out

def light_water(rho, ppm_boron=0):
    n = rho * (1 - ppm_boron * 1e-6) * AV / (2 * MASS['H'] + MASS['O'])
    out = {'H_H2O': 2 * n, 'O16': n}
    if ppm_boron:
        nb = rho * ppm_boron * 1e-6 * AV / 10.811
        out.update(B10=0.199 * nb, B11=0.801 * nb)
    return out

def heavy_water(rho, purity):
    """purity: weight fraction D2O, the rest H2O."""
    d = rho * purity * AV / (2 * MASS['D'] + MASS['O'])
    h = rho * (1 - purity) * AV / (2 * MASS['H'] + MASS['O'])
    return {'D_D2O': 2 * d, 'H_H2O': 2 * h, 'O16': d + h}

def graphite(rho, b10=0):
    out = {'C_graphite': rho * AV / MASS['C']}
    if b10:
        out['B10'] = b10
    return out

def flibe(rho):
    """2 LiF - BeF2, lithium 99.995% Li-7 (by atoms)."""
    li6 = 5e-5
    n = rho * AV / (2 * (li6 * MASS['Li6'] + (1 - li6) * MASS['Li7']) + MASS['Be'] + 4 * MASS['F'])
    return {'Li6': 2 * n * li6, 'Li7': 2 * n * (1 - li6), 'Be9': n, 'F19': 4 * n}

def gas(pressure_bar, temperature, formula, names={}):
    n = pressure_bar * 1e5 / (1.380649e-23 * temperature) * 1e-30
    return {names.get(e, e): n * c for e, c in formula.items()}

helium = lambda bar, t: gas(bar, t, {'He4': 1})
co2 = lambda bar, t: gas(bar, t, {'C_graphite': 1, 'O16': 2})
sodium = lambda rho: {'Na23': rho * AV / MASS['Na']}
lead = lambda rho: {'Pb': rho * AV / MASS['Pb']}
zircaloy = lambda: by_weight(6.55, {'Zr': 1})
zr_nb = lambda pct: by_weight(6.55, {'Zr': 1 - pct / 100, 'Nb': pct / 100}, {'Nb': 'Nb93'})
ss316 = lambda: by_weight(7.8, {'Fe': .70, 'Cr': .17, 'Ni': .13})
ht9 = lambda: by_weight(7.6, {'Fe': .88, 'Cr': .12})
aluminium = lambda: by_weight(2.7, {'Al': 1}, {'Al': 'Al27'})

NATURAL = heavy(U235=0.711)
# Plutonium out of a power reactor, simplified to three isotopes (wt% of the Pu)
PU = {'Pu239': .72, 'Pu240': .24, 'Pu241': .04}

def mat(temperature, nuclides):
    return {'temperature': temperature, 'nuclides': {k: float('%.5g' % v) for k, v in nuclides.items() if v > 0}}

def zones(*pairs):
    return [{'outer': o, 'material': m} for o, m in pairs]

cases = []
def add(name, note, materials, cell=None, finite=None):
    case = {'name': name, 'note': note, 'materials': materials}
    if cell: case['cell'] = cell
    if finite: case['finite'] = finite
    cases.append(case)

# ------------------------------------------------------------------ 1. PWR pin
# Westinghouse 17x17: pellet 8.19 mm, clad 8.36/9.50 mm, pitch 12.6 mm.
PWR = {'pellet': .4096, 'clad_in': .418, 'clad_out': .475, 'pitch': 1.26, 'uo2': 10.4}
PWR_FUEL_DENSITY = PWR['uo2'] * (PWR['pellet'] / PWR['clad_in']) ** 2   # gap smeared in

def pwr_cell(pitch=PWR['pitch']):
    return {'shape': 'square', 'pitch': pitch,
            'zones': zones((PWR['clad_in'], 'fuel'), (PWR['clad_out'], 'clad'), (None, 'coolant'))}

def pwr(name, note, pct=5.0, tf=900, tw=580, rho=.70, ppm=0, pitch=PWR['pitch'], fuel=None, tc=620):
    add(name, note, {'fuel': mat(tf, fuel or oxide(PWR_FUEL_DENSITY, heavy(U235=pct))),
                     'clad': mat(tc, zircaloy()), 'coolant': mat(tw, light_water(rho, ppm))}, pwr_cell(pitch))

pwr('pwr/hot', '5% UO2, operating')
pwr('pwr/half-density', '5%, water at 0.35 g/cc', rho=.35)
pwr('pwr/void', '5%, water at 0.05 g/cc', rho=.05)
pwr('pwr/hot-fuel', '5%, fuel 1500 K', tf=1500)
pwr('pwr/cold', '5%, 300 K throughout, water 1.0 g/cc', tf=300, tw=300, tc=300, rho=1.0)
pwr('pwr/boron', '5%, 1000 ppm boron', ppm=1000)
pwr('pwr/natural', 'natural uranium in the PWR lattice', pct=.711)
pwr('pwr3/hot', '3% UO2, operating', pct=3)
pwr('pwr3/half-density', '3%, water at 0.35 g/cc', pct=3, rho=.35)
pwr('pwr3/void', '3%, water at 0.05 g/cc', pct=3, rho=.05)
pwr('pwr-wide/hot', '5% at 25 mm pitch: over-moderated', pitch=2.5)
pwr('pwr-wide/density-0.60', 'the same with water at 0.60 g/cc', pitch=2.5, rho=.60)

# ------------------------------------------------------------------ 2. CANDU 37-element
# Bundle: 37 elements of 13.08 mm, rings of 1/6/12/18; Zr-2.5Nb pressure tube 103.4/112.1 mm,
# CO2 gap, Zr calandria tube 129/131.8 mm, 28.575 cm square pitch.
CANDU = {'pitch': 28.575, 'fuel_r': .6122, 'pin_r': .654, 'pt': (5.169, 5.603), 'ct': (6.448, 6.587),
         'rings': ((1, 0, 0), (6, 1.4885, 0), (12, 2.8755, math.pi / 12), (18, 4.3305, 0)),
         'uo2': 10.45, 'coolant_purity': .990, 'moderator_purity': .9991, 'moderator_rho': 1.083}
MID_BURNUP = heavy(U235=.25, Pu239=.3)

def layout(rings):
    return [{'n': n, 'r': r, 'phase': round(p, 6)} for n, r, p in rings]

def candu(name, note, rho, hm=NATURAL, tf=900, light=False):
    c = CANDU
    coolant = light_water(rho) if light else heavy_water(rho, c['coolant_purity'])
    add(name, note, {
        'fuel': mat(tf, oxide(c['uo2'], hm)), 'clad': mat(600, zircaloy()), 'coolant': mat(563, coolant),
        'tube': mat(563, zr_nb(2.5)), 'gap': mat(450, co2(1, 450)), 'calandria': mat(343, zircaloy()),
        'moderator': mat(343, heavy_water(c['moderator_rho'], c['moderator_purity']))},
        {'shape': 'square', 'pitch': c['pitch'],
         'zones': zones((c['pt'][0], 'coolant'), (c['pt'][1], 'tube'), (c['ct'][0], 'gap'),
                        (c['ct'][1], 'calandria'), (None, 'moderator')),
         'pins': {'layout': layout(c['rings']), 'radii': zones((c['fuel_r'], 'fuel'), (c['pin_r'], 'clad'))}})

candu('candu/full', 'natural UO2, D2O coolant 0.81 g/cc', .81)
candu('candu/half-density', 'coolant at half density', .405)
candu('candu/void', 'coolant at 2% density', .0162)
candu('candu/hot-fuel', 'fuel 1500 K', .81, tf=1500)
candu('candu-mid/full', 'mid-burnup: 0.25% U235 + 0.3% Pu239 (no fission products)', .81, MID_BURNUP)
candu('candu-mid/void', 'mid-burnup, coolant at 2% density', .0162, MID_BURNUP)
candu('candu-mid/hot-fuel', 'mid-burnup, fuel 1500 K', .81, MID_BURNUP, tf=1500)
candu('candu-h2o/full', 'light water coolant at 0.75 g/cc', .75, light=True)
candu('candu-h2o/void', 'light water coolant at 2% density', .015, light=True)

# ------------------------------------------------------------------ 3. RBMK-1000
# 18 pins of 13.6 mm (wall 0.9 mm) on rings of 6 at 16 mm and 12 at 31 mm; pellet 11.5 mm;
# Zr-2.5Nb tube 80/88 mm; 25 cm graphite block. Graphite is taken solid out from the tube
# (really split graphite rings with small gas gaps).
RBMK = {'pitch': 25.0, 'fuel_r': .59, 'pin_r': .68, 'tube': (4.0, 4.4),
        'rings': ((6, 1.6, 0), (12, 3.1, math.pi / 12)),
        'uo2': 10.4 * (.575 / .59) ** 2, 'graphite': 1.65}
RBMK_B10 = 1.05e-7     # B10 in the graphite, atoms/barn-cm: takes about 5% of k
RBMK_BURNT = heavy(U235=.8, Pu239=.3, Pu240=.12)

def rbmk(name, note, rho, hm=heavy(U235=2.0), tf=900, tg=800, b10=0):
    r = RBMK
    add(name, note, {
        'fuel': mat(tf, oxide(r['uo2'], hm)), 'clad': mat(600, zr_nb(1)), 'coolant': mat(557, light_water(rho)),
        'tube': mat(570, zr_nb(2.5)), 'moderator': mat(tg, graphite(r['graphite'], b10))},
        {'shape': 'square', 'pitch': r['pitch'],
         'zones': zones((r['tube'][0], 'coolant'), (r['tube'][1], 'tube'), (None, 'moderator')),
         'pins': {'layout': layout(r['rings']), 'radii': zones((r['fuel_r'], 'fuel'), (r['pin_r'], 'clad'))}})

for rho in (.75, .5, .25, .04):
    rbmk('rbmk/water-%.2f' % rho, '2.0%% UO2, water at %.2f g/cc' % rho, rho)
rbmk('rbmk/hot-graphite', 'water 0.5, graphite 1100 K', .5, tg=1100)
rbmk('rbmk/hot-fuel', 'water 0.5, fuel 1500 K', .5, tf=1500)
rbmk('rbmk-burnt/water-0.50', '0.8% U235 + 0.3% Pu239 + 0.12% Pu240, no fission products', .5, RBMK_BURNT)
rbmk('rbmk-burnt/water-0.04', 'burnt, channels nearly dry', .04, RBMK_BURNT)
rbmk('rbmk-burnt/hot-graphite', 'burnt, water 0.5, graphite 1100 K', .5, RBMK_BURNT, tg=1100)
rbmk('rbmk-absorber/water-0.50', 'fresh, B10 spread through the graphite, about 5% of k', .5, b10=RBMK_B10)
rbmk('rbmk-absorber/water-0.04', 'the same, channels nearly dry', .04, b10=RBMK_B10)

# ------------------------------------------------------------------ 4. Magnox
# 28 mm natural uranium metal rod; magnesium alloy can, 2.5 mm with its fins melted in;
# 10 cm CO2 channel; 20 cm graphite pitch. CO2 at 10 bar, 600 K.
def magnox(name, note, tf):
    add(name, note, {'fuel': mat(tf, by_weight(18.9, NATURAL)),
                     'clad': mat(620, by_weight(1.74, {'Mg': .992, 'Al': .008}, {'Al': 'Al27'})),
                     'coolant': mat(600, co2(10, 600)), 'moderator': mat(600, graphite(1.70))},
        {'shape': 'square', 'pitch': 20.0,
         'zones': zones((1.4, 'fuel'), (1.65, 'clad'), (5.0, 'coolant'), (None, 'moderator'))})
magnox('magnox/rod-700', 'natural uranium metal rod at 700 K', 700)
magnox('magnox/rod-900', 'rod at 900 K', 900)

# ------------------------------------------------------------------ 5. Pebble bed
# 60 mm pebble, fuelled to 50 mm; UO2 kernel 0.5 mm, buffer 95 um, PyC 40, SiC 35, PyC 40.
# One pebble and its share of the voids at 61% packing, as a sphere with a white boundary.
PEBBLE = {'outer': 3.0, 'fuelled': 2.5, 'packing': .61, 'hm_grams': 7.0, 'kernel_rho': 10.4,
          'grain': (('fuel', .0250), ('buffer', .0345), ('pyc', .0385), ('sic', .0420), ('pyc', .0460))}

def pebble_parts(pct, tf, tg):
    fuel = oxide(PEBBLE['kernel_rho'], heavy(U235=pct))
    hm_per_cc = sum(n * MASS[k] for k, n in fuel.items() if k != 'O16') / AV
    count = round(PEBBLE['hm_grams'] / (hm_per_cc * 4 / 3 * math.pi * PEBBLE['grain'][0][1] ** 3))
    sic = 3.18 * AV / (MASS['Si'] + MASS['C'])
    return count, {'fuel': mat(tf, fuel), 'buffer': mat(tg, graphite(1.05)), 'pyc': mat(tg, graphite(1.90)),
                   'sic': mat(tg, {'Si': sic, 'C_graphite': sic}), 'moderator': mat(tg, graphite(1.74))}

def pebble(name, note, coolant, pct=8.5, tf=900, tg=900):
    count, m = pebble_parts(pct, tf, tg)
    m['coolant'] = coolant
    add(name, note, m, {'shape': 'sphere', 'pitch': round(PEBBLE['outer'] / PEBBLE['packing'] ** (1 / 3), 4),
        'zones': zones((PEBBLE['fuelled'], 'moderator'), (PEBBLE['outer'], 'moderator'), (None, 'coolant')),
        'grains': {'count': count, 'radii': zones(*((r, n) for n, r in PEBBLE['grain']))}})

HE = mat(800, helium(60, 800))
pebble('pebble/base', '8.5%, helium at 60 bar', HE)
pebble('pebble/hot-fuel', 'kernels 1500 K', HE, tf=1500)
pebble('pebble/hot-all', 'kernels and graphite 1500 K', HE, tf=1500, tg=1500)
pebble('pebble/steam-5', 'steam at 5 kg/m3 in the voids', mat(800, light_water(.005)))
pebble('pebble/steam-50', 'steam at 50 kg/m3 in the voids', mat(800, light_water(.050)))
pebble('pebble/flibe', 'FLiBe (99.995% Li-7) in the voids', mat(900, flibe(1.97)))
pebble('pebble/flibe-90pct', 'the FLiBe at 90% density', mat(900, flibe(1.97 * .9)))
pebble('pebble15/base', '15.5%, helium', HE, pct=15.5)
pebble('pebble15/hot-fuel', '15.5%, kernels 1500 K', HE, pct=15.5, tf=1500)
pebble('pebble15/steam-50', '15.5%, steam at 50 kg/m3', mat(800, light_water(.050)), pct=15.5)
pebble('pebble15/flibe', '15.5%, FLiBe', mat(900, flibe(1.97)), pct=15.5)

# ------------------------------------------------------------------ 6. Fast
# metal: U-10Zr, 15% U235, 75% smear density, 7.55 mm pin (HT9) at 8.91 mm: an advanced burner size
# ebr2:  U-10Zr, 67% U235, 4.42 mm pin (316) at 5.66 mm: EBR-II driver fuel
# mox:   (U,Pu)O2, 20% Pu in depleted U, 6.55 mm pin (316) at 7.75 mm: Phenix size
FAST = {
    'metal': dict(fuel_r=.3215, pin_r=.3775, pitch=.891, clad=ht9, tf=800,
                  fuel=by_weight(15.8 * .75, {'U235': .9 * .15, 'U238': .9 * .85, 'Zr': .1})),
    'ebr2': dict(fuel_r=.1905, pin_r=.221, pitch=.566, clad=ss316, tf=800,
                 fuel=by_weight(15.8 * .75, {'U235': .9 * .67, 'U238': .9 * .33, 'Zr': .1})),
    'mox': dict(fuel_r=.2825, pin_r=.3275, pitch=.775, clad=ss316, tf=1500,
                fuel=oxide(9.9, heavy(U235=.2 * .8, **{k: 20 * x for k, x in PU.items()}))),
}
NA_RHO, PB_RHO = .85, 10.5

def fast(name, note, design, coolant, tf=None):
    f = FAST[design]
    add(name, note, {'fuel': mat(tf or f['tf'], f['fuel']), 'clad': mat(750, f['clad']()),
                     'coolant': mat(750, coolant)},
        {'shape': 'hex', 'pitch': f['pitch'],
         'zones': zones((f['fuel_r'], 'fuel'), (f['pin_r'], 'clad'), (None, 'coolant'))})

for design, what in (('metal', 'U-10Zr at 15%'), ('mox', '(U,Pu)O2, 20% Pu')):
    for tag, liquid, rho in (('na', sodium, NA_RHO), ('pb', lead, PB_RHO)):
        fast('fast-%s-%s/full' % (design, tag), what, design, liquid(rho))
        fast('fast-%s-%s/void' % (design, tag), what + ', coolant at 1% density', design, liquid(rho * .01))
fast('fast-mox-na/cool-fuel', '(U,Pu)O2, fuel 900 K instead of 1500 K', 'mox', sodium(NA_RHO), tf=900)
fast('fast-ebr2-na/full', 'EBR-II driver, U-10Zr at 67%', 'ebr2', sodium(NA_RHO))
fast('fast-ebr2-na/void', 'EBR-II driver, sodium at 1% density', 'ebr2', sodium(NA_RHO * .01))

# ------------------------------------------------------------------ 7. Oddities
# ZEEP-like natural uranium rods (32.5 mm, 1 mm aluminium) standing in cold heavy water
add('odd/u-metal-d2o', 'natural uranium metal rods in D2O, no separate coolant, 300 K',
    {'fuel': mat(300, by_weight(18.9, NATURAL)), 'clad': mat(300, aluminium()),
     'moderator': mat(300, heavy_water(1.104, .9975))},
    {'shape': 'square', 'pitch': 18.0, 'zones': zones((1.625, 'fuel'), (1.725, 'clad'), (None, 'moderator'))})
add('odd/beryllium-helium', '20% UO2 pins, steel clad, helium annulus, beryllium block',
    {'fuel': mat(1200, oxide(10.0, heavy(U235=20))), 'clad': mat(900, ss316()),
     'coolant': mat(800, helium(70, 800)), 'moderator': mat(800, by_weight(1.82, {'Be': 1}, {'Be': 'Be_metal'}))},
    {'shape': 'hex', 'pitch': 4.0,
     'zones': zones((.50, 'fuel'), (.55, 'clad'), (.75, 'coolant'), (None, 'moderator'))})
for tag, rho in (('full', NA_RHO), ('void', NA_RHO * .01)):
    add('odd-pwr-sodium/' + tag, '5%% PWR pins in sodium at %g g/cc' % rho,
        {'fuel': mat(900, oxide(PWR_FUEL_DENSITY, heavy(U235=5))), 'clad': mat(750, zircaloy()),
         'coolant': mat(750, sodium(rho))}, pwr_cell())
TH_U233 = oxide(9.4 * (PWR['pellet'] / PWR['clad_in']) ** 2, {'Th232': .97, 'U233': .03})
for tag, rho, tf in (('hot', .70, 900), ('half-density', .35, 900), ('hot-fuel', .70, 1500)):
    pwr('odd-thorium/' + tag, 'ThO2 + 3%% U233 in the PWR lattice, water %g g/cc, fuel %g K' % (rho, tf),
        rho=rho, tf=tf, fuel=TH_U233)
for tag, rho in (('full', 1.97), ('half-density', .985), ('void', .0197)):
    add('odd-flibe-graphite/' + tag, '7 pins of 5%% UO2 in Ni alloy, FLiBe at %g g/cc, graphite block' % rho,
        {'fuel': mat(1200, oxide(10.2, heavy(U235=5))),
         'clad': mat(950, by_weight(8.86, {'Ni': .72, 'Mo': .16, 'Cr': .07, 'Fe': .05})),
         'coolant': mat(900, flibe(rho)), 'moderator': mat(900, graphite(1.74))},
        {'shape': 'hex', 'pitch': 12.0, 'zones': zones((2.2, 'coolant'), (None, 'moderator')),
         'pins': {'layout': layout(((1, 0, 0), (6, 1.4, 0))), 'radii': zones((.45, 'fuel'), (.50, 'clad'))}})

# ------------------------------------------------------------------ 8. Finite systems
def smear(name):
    """Homogenise a cell above by volume -> nuclides."""
    case = next(c for c in cases if c['name'] == name)
    cell, m, area = case['cell'], case['materials'], {}
    p, ball = cell['pitch'], cell['shape'] == 'sphere'
    size = (lambda r: 4 / 3 * math.pi * r ** 3) if ball else (lambda r: math.pi * r * r)
    total = {'square': p * p, 'hex': math.sqrt(3) / 2 * p * p, 'sphere': size(p)}[cell['shape']]
    def rings(rr, times, full=None):
        inner = 0
        for z in rr:
            outer = size(z['outer']) if z['outer'] else full
            area[z['material']] = area.get(z['material'], 0) + times * (outer - inner)
            inner = outer
        return times * inner
    rings(cell['zones'], 1, total)
    if 'grains' in cell:
        used = rings(cell['grains']['radii'], cell['grains']['count'])
        area[cell['zones'][0]['material']] -= used
    out = {}
    for k, a in area.items():
        for nuc, n in m[k]['nuclides'].items():
            out[nuc] = out.get(nuc, 0) + n * a / total
    return out

add('godiva', 'bare sphere of 94% uranium metal; measured k 1.000 +/- 0.001',
    {'fuel': mat(300, {'U234': 4.9184e-4, 'U235': 4.4994e-2, 'U238': 2.4984e-3})},
    finite={'shape': 'sphere', 'radius': 8.7407, 'material': 'fuel'})
# 5% uranium dissolved in graphite, 400 carbon atoms per uranium atom
c = graphite(1.70)['C_graphite']
add('finite/graphite-bare', '5% U + graphite, C/U = 400, homogeneous, 3.0 m across, 3.0 m high',
    {'core': mat(600, {'U235': c / 400 * .0506, 'U238': c / 400 * .9494, 'C_graphite': c})},
    finite={'shape': 'cylinder', 'radius': 150, 'height': 300, 'material': 'core'})
bed = mat(900, smear('pebble/base'))
bed_size = {'shape': 'cylinder', 'radius': 120, 'height': 300, 'material': 'core'}
add('finite/pebble-bare', 'the 8.5% pebble bed homogenised, 2.4 m across, 3 m high, bare', {'core': bed}, finite=bed_size)
add('finite/pebble-reflected', 'the same inside 60 cm of graphite all round',
    {'core': bed, 'reflector': mat(900, graphite(1.74))},
    finite={**bed_size, 'reflector': {'thickness': 60, 'material': 'reflector'}})
add('finite/pwr-bare', 'the 5% PWR cell homogenised, 2 m across, 2 m high, 600 K', {'core': mat(600, smear('pwr/hot'))},
    finite={'shape': 'cylinder', 'radius': 100, 'height': 200, 'material': 'core'})
add('finite/fast-bare', 'the (U,Pu)O2 sodium cell homogenised, 1.5 m across, 1 m high',
    {'core': mat(900, smear('fast-mox-na/full'))},
    finite={'shape': 'cylinder', 'radius': 75, 'height': 100, 'material': 'core'})
# The homogenised cores as infinite media too, so leakage can be separated from k-infinity
for name in ('graphite-bare', 'pebble-bare', 'pwr-bare', 'fast-bare'):
    src = next(c for c in cases if c['name'] == 'finite/' + name)
    add('infinite/' + name.replace('-bare', ''), 'finite/%s without leakage' % name, src['materials'],
        {'shape': 'square', 'pitch': 10.0, 'zones': zones((None, 'core'))})

# ------------------------------------------------------------------ 9. Other fuels
# Plutonium as lattice.ts has it: out of a power reactor, and for weapons (wt% of the Pu)
REACTOR_PU = {'Pu239': .60, 'Pu240': .24, 'Pu241': .10, 'Pu242': .06}
WEAPONS_PU = {'Pu239': .94, 'Pu240': .06}

def with_pu(pct, grade, u235=.25):
    """Plutonium in depleted uranium."""
    return heavy(U235=u235 * (1 - pct / 100), U238=(100 - u235) * (1 - pct / 100), **{k: pct * x for k, x in grade.items()})

def fuels(name, what, hm, *states):
    fuel = oxide(PWR_FUEL_DENSITY, hm)
    for tag, rho, tf in (('hot', .70, 900), ('void', .05, 900), ('hot-fuel', .70, 1500)):
        if tag in states:
            pwr(name + '/' + tag, what + ' in the PWR lattice, water %g g/cc, fuel %g K' % (rho, tf), rho=rho, tf=tf, fuel=fuel)
fuels('fuel-mox', '8% reactor plutonium', with_pu(8, REACTOR_PU), 'hot', 'void', 'hot-fuel')
fuels('fuel-mox-weapons', '4.5% weapons plutonium', with_pu(4.5, WEAPONS_PU), 'hot', 'void', 'hot-fuel')
fuels('fuel-heu', '93% uranium', heavy(U235=93), 'hot', 'void')
fuels('fuel-pu', 'nothing but reactor plutonium', dict(REACTOR_PU), 'hot', 'void')
for tag, hm in (('heu', heavy(U235=93)), ('pu', dict(REACTOR_PU))):
    count, m = pebble_parts(8.5, 900, 900)
    m['fuel'] = mat(900, oxide(PEBBLE['kernel_rho'], hm))
    m['coolant'] = HE
    # (a tenth of the kernels: 0.7 g of it to the pebble)
    add('fuel-pebble/' + tag, '0.7 g of heavy metal in a pebble, ' + tag, m,
        {'shape': 'sphere', 'pitch': round(PEBBLE['outer'] / PEBBLE['packing'] ** (1 / 3), 4),
         'zones': zones((PEBBLE['fuelled'], 'moderator'), (PEBBLE['outer'], 'moderator'), (None, 'coolant')),
         'grains': {'count': round(count / 10), 'radii': zones(*((r, n) for n, r in PEBBLE['grain']))}})
# Bare metal balls about the size of Godiva, Jezebel and Jezebel-23, of what the model has atoms of
for tag, radius, rho, hm in (('heu', 8.74, 18.74, heavy(U235=94)), ('pu', 6.385, 15.6, dict(WEAPONS_PU)), ('u233', 5.984, 18.4, heavy(U233=99))):
    add('fuel-ball/' + tag, 'bare metal ball, ' + tag, {'core': mat(300, by_weight(rho, hm))},
        finite={'shape': 'sphere', 'radius': radius, 'material': 'core'})
# 93% uranium through graphite, as in the nuclear rockets: 0.4 g of it to the cm3
add('fuel-rocket/heu', '93% uranium spread through graphite, 1 m across, 1.3 m high, 1500 K',
    {'core': mat(1500, {**graphite(1.70), **by_weight(.4, heavy(U235=93))})},
    finite={'shape': 'cylinder', 'radius': 50, 'height': 130, 'material': 'core'})
add('fuel-rocket/endless', 'the same without leakage', cases[-1]['materials'], {'shape': 'square', 'pitch': 10.0, 'zones': zones((None, 'core'))})

if __name__ == '__main__':
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'cases.json')
    with open(path, 'w') as f:
        f.write('[\n' + ',\n'.join(json.dumps(c) for c in cases) + '\n]\n')
    names = [c['name'] for c in cases]
    assert len(set(names)) == len(names)
    print(len(cases), 'cases;', 'library names needed:',
          ' '.join(sorted({n for c in cases for m in c['materials'].values() for n in m['nuclides']})))
