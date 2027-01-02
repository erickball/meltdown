#!/usr/bin/env python3
"""Monte Carlo reference values for the cells in cases.json -> references.json.

    python run-openmc.py --library /path/to/cross_sections.xml [--work DIR] [--threads 2]
                         [--only PREFIX ...] [--sigma 6e-4] [--rerun]

Needs the OpenMC Python package and executable, and a continuous-energy library
(ENDF/B-VIII.0 was used) with the thermal scattering tables named in BOUND below.
The model is built from the cell description alone; nothing here knows which reactor
it is looking at. The format is documented in make-cases.py.

Each finished case is kept in the work directory with the case it was run for, so a
stopped run carries on where it was and an edited case is run again. Asking for a smaller
--sigma later adds an independent run and averages k (the other tallies are the last run's).
Any case left out of a run keeps the entry it already has in references.json.

references.json, per case:
  k, sigma          k-infinity, or k-effective for a finite body
  absorption        {material: {nuclide: fraction of all absorptions, fission included}}
  fission           {nuclide: fraction of all fissions}
  fissionByEnergy   fractions of fissions caused above 0.1 MeV, 4 eV-0.1 MeV, 1-4 eV, below 1 eV
  absorptionByEnergy  {nuclide: [the same four bands], as fractions of all absorptions}
  nuFission, n2n, leakage   per source neutron: neutrons from fission, (n,2n) reactions, escapes
  volume            {material: cm3}, per cm of length for a 2-D cell
  flux              {fuel|coolant|moderator|...: 44 groups, highest energy first}: volume-averaged,
                    neutron cm per cm3 per source neutron. Materials not listed: not written.

Free-gas scattering is at constant cross section (no resonance upscatter in U238, which
would make fuel temperature coefficients somewhat more negative) and oxygen is free
everywhere. Graphite is ENDF's crystalline table, as the simple model's data uses. Swapping
in the 10%-porosity graphite table (RBMK, Magnox), or bound oxygen in the heavy water
(CANDU), moved k by about 100 pcm or less, no more than the statistical error.
Uranium-235 and -238 probability tables used 64 ladders, the other actinides 16.

Pebbles are slow (about 300 histories a second on 2 threads, 11,700 loose grains), so
theirs were run to about 0.0014-0.0019 rather than 0.0006-0.0009: --only pebble --sigma.
"""
import argparse, json, math, os, shutil, sys
import numpy as np
import openmc

GROUPS = [2.0e7, 6.0655e6, 3.679e6, 2.231e6, 1.353e6, 8.21e5, 5.0e5, 3.025e5, 1.83e5, 1.11e5, 6.734e4,
          4.085e4, 2.478e4, 1.503e4, 9.118e3, 5.530e3, 3.5191e3, 2.23945e3, 1.4251e3, 9.06898e2,
          3.67262e2, 1.48728e2, 7.55014e1, 4.8052e1, 2.77e1, 1.5968e1, 9.877, 4.0, 2.6, 1.5, 1.123,
          0.972, 0.85, 0.625, 0.4, 0.35, 0.28, 0.22, 0.14, 0.1, 0.067, 0.042, 0.025, 0.015, 1.0e-5]
BANDS = [0.0, 1.0, 4.0, 1.0e5, 2.0e7]
# library name -> (nuclide or element, thermal scattering table)
BOUND = {'H_H2O': ('H1', 'c_H_in_H2O'), 'D_D2O': ('H2', 'c_D_in_D2O'),
         'C_graphite': ('C', 'c_Graphite'), 'Be_metal': ('Be9', 'c_Be')}
FLUX_REGIONS = ('fuel', 'coolant', 'moderator', 'core', 'reflector')


def isotopes(name):
    """Library name -> ([(nuclide, atom fraction)], thermal table or None)."""
    base, table = BOUND.get(name, (name, None))
    if base[-1].isdigit():
        return [(base, 1.0)], table
    skip = {'O17', 'O18'}
    found = [(n, a) for n, a in openmc.data.isotopes(base) if n not in skip]
    total = sum(a for _, a in found)
    return [(n, a / total) for n, a in found], table


def make_materials(case):
    made, owner = {}, {}
    for name, spec in case['materials'].items():
        m = openmc.Material(name=name, temperature=spec['temperature'])
        m.set_density('sum')
        density = {}
        for lib, n in spec['nuclides'].items():
            parts, table = isotopes(lib)
            for nuc, a in parts:
                density[nuc] = density.get(nuc, 0) + a * n
                owner[nuc] = lib
            if table:
                m.add_s_alpha_beta(table)
        for nuc, n in density.items():
            m.add_nuclide(nuc, n, 'ao')
        m.set_density('atom/b-cm', sum(density.values()))
        made[name] = m
    return made, owner


def nested(surface, radii, fills, outside=None):
    """(cells, last surface) for concentric surfaces; `outside` fills everything beyond it."""
    cells, inner = [], None
    for r, fill in zip(radii, fills):
        s = surface(r)
        cells.append(openmc.Cell(fill=fill, region=-s if inner is None else +inner & -s))
        inner = s
    if outside is not None:
        cells.append(openmc.Cell(fill=outside, region=+inner))
    return cells, inner


def grains_in(cell_spec, mats, host, radius):
    """Zone 0 as a lattice holding whole coated particles at random places."""
    g = cell_spec['grains']
    radii = g['radii']
    sphere = lambda r: openmc.Sphere(r=r)
    particle = openmc.Universe(cells=nested(sphere, [z['outer'] for z in radii[:-1]],
                                            [mats[z['material']] for z in radii[:-1]], mats[radii[-1]['material']])[0])
    outer = radii[-1]['outer']
    centres = openmc.model.pack_spheres(radius=outer, region=-openmc.Sphere(r=radius),
                                        num_spheres=g['count'], seed=1)
    trisos = [openmc.model.TRISO(outer, particle, c) for c in centres]
    n = max(3, round(2 * radius / (9 * outer)))
    w = 2 * radius / n * 1.0001
    return openmc.model.create_triso_lattice(trisos, (-n * w / 2,) * 3, (w,) * 3, (n,) * 3, host)


def build_cell(spec, mats):
    """-> (root universe, source box, volumes per material)."""
    shape, p = spec['shape'], spec['pitch']
    ball = shape == 'sphere'
    size = (lambda r: 4 / 3 * math.pi * r ** 3) if ball else (lambda r: math.pi * r * r)
    surface = (lambda r: openmc.Sphere(r=r)) if ball else (lambda r: openmc.ZCylinder(r=r))
    if shape == 'square':
        bound, total = -openmc.model.RectangularPrism(p, p, boundary_type='reflective'), p * p
    elif shape == 'hex':
        edge, total = p / math.sqrt(3), math.sqrt(3) / 2 * p * p
        bound = -openmc.model.HexagonalPrism(edge_length=edge, boundary_type='reflective')
    elif ball:
        bound, total = -openmc.Sphere(r=p, boundary_type='white'), size(p)
    else:
        raise ValueError(shape)

    volume, cells, inner = {}, [], None
    grow = lambda name, v: volume.__setitem__(name, volume.get(name, 0) + v)
    for i, z in enumerate(spec['zones']):
        host = mats[z['material']]
        region = bound if inner is None else +inner & bound
        filled = total if z['outer'] is None else size(z['outer'])
        if z['outer'] is not None:
            s = surface(z['outer'])
            region = -s if inner is None else +inner & -s
        grow(z['material'], filled - (0 if inner is None else size(inner.r)))
        fill = host
        if i == 0 and 'grains' in spec:
            fill = grains_in(spec, mats, host, z['outer'])
            previous = 0
            for g in spec['grains']['radii']:
                v = spec['grains']['count'] * 4 / 3 * math.pi * g['outer'] ** 3
                grow(g['material'], v - previous)
                previous = v
            grow(z['material'], -previous)
        if i == 0 and 'pins' in spec:
            radii = spec['pins']['radii']
            layout = sorted(spec['pins']['layout'], key=lambda q: q['r'])
            for j, ring in enumerate(layout):
                for k in range(ring['n']):
                    a = ring.get('phase', 0) + 2 * math.pi * k / ring['n']
                    x, y = ring['r'] * math.cos(a), ring['r'] * math.sin(a)
                    pin, edge_of_pin = nested(lambda r: openmc.ZCylinder(x0=x, y0=y, r=r), [q['outer'] for q in radii],
                                 [mats[q['material']] for q in radii])
                    cells += pin
                    region &= +edge_of_pin
                previous = 0
                for q in radii:
                    v = ring['n'] * size(q['outer'])
                    grow(q['material'], v - previous)
                    previous = v
                grow(z['material'], -previous)
                # The coolant is cut by a circle between rings where one fits, purely so that
                # tracking has fewer pins to look at from each piece
                if j + 1 < len(layout):
                    low, high = ring['r'] + radii[-1]['outer'], layout[j + 1]['r'] - radii[-1]['outer']
                    if low < high:
                        between = openmc.ZCylinder(r=(low + high) / 2)
                        cells.append(openmc.Cell(fill=host, region=region & -between))
                        region = (-s if z['outer'] is not None else bound) & +between
        cells.append(openmc.Cell(fill=fill, region=region))
        if z['outer'] is not None:
            inner = s
    half = p if ball else p / (math.sqrt(3) if shape == 'hex' else 2)
    box = ((-half, -half, -half if ball else -1), (half, half, half if ball else 1))
    return openmc.Universe(cells=cells), box, volume


def build_finite(spec, mats):
    core, refl = mats[spec['material']], spec.get('reflector')
    r, t = spec['radius'], refl['thickness'] if refl else 0
    def body(extra, kind):
        if spec['shape'] == 'sphere':
            return -openmc.Sphere(r=r + extra, boundary_type=kind), 4 / 3 * math.pi * (r + extra) ** 3
        h = spec['height'] / 2 + extra
        return (-openmc.ZCylinder(r=r + extra, boundary_type=kind) & +openmc.ZPlane(-h, boundary_type=kind)
                & -openmc.ZPlane(h, boundary_type=kind)), math.pi * (r + extra) ** 2 * 2 * h
    inside, v = body(0, 'transmission' if refl else 'vacuum')
    cells, volume = [openmc.Cell(fill=core, region=inside)], {spec['material']: v}
    if refl:
        whole, w = body(t, 'vacuum')
        cells.append(openmc.Cell(fill=mats[refl['material']], region=whole & ~inside))
        volume[refl['material']] = volume.get(refl['material'], 0) + w - v
    h = r if spec['shape'] == 'sphere' else spec['height'] / 2
    return openmc.Universe(cells=cells), ((-r, -r, -h), (r, r, h)), volume


def sig(x, n=4):
    return float('%.*g' % (n, x))


def run(case, args, folder, sigma, seed):
    openmc.reset_auto_ids()
    mats, owner = make_materials(case)
    finite = 'finite' in case
    root, box, volume = (build_finite(case['finite'], mats) if finite else build_cell(case['cell'], mats))
    model = openmc.Model(geometry=openmc.Geometry(root), materials=openmc.Materials(mats.values()))
    model.materials.cross_sections = os.path.abspath(args.library)
    s = model.settings
    s.seed = seed
    s.particles, s.inactive = args.particles, 60 if finite else 8
    s.batches, s.trigger_active = s.inactive + 40, True
    s.trigger_max_batches, s.trigger_batch_interval = s.inactive + args.max_batches, 10
    s.keff_trigger = {'type': 'std_dev', 'threshold': sigma}
    # outside a table's range the nearest end is used: only the trace of carbon in cool CO2 needs it
    s.temperature = {'method': 'interpolation', 'default': 300.0, 'tolerance': 200}
    s.source = openmc.IndependentSource(space=openmc.stats.Box(*box), constraints={'fissionable': True})
    s.source_rejection_fraction = 1e-4      # kernels are a tiny part of the box
    s.output = {'tallies': False, 'summary': False}
    s.sourcepoint = {'write': False}

    by_material = openmc.MaterialFilter(list(mats.values()))
    nuclides = sorted(owner)
    regions = [m for m in mats if m in FLUX_REGIONS]
    def tally(name, filters, scores, nucs=None, estimator='analog'):   # analog: far cheaper per nuclide
        t = openmc.Tally(name=name)
        t.filters, t.scores, t.estimator = filters, scores, estimator
        if nucs: t.nuclides = nucs
        model.tallies.append(t)
    tally('absorption', [by_material], ['absorption'], nuclides)
    tally('bands', [openmc.EnergyFilter(BANDS)], ['absorption', 'fission'], nuclides)
    tally('flux', [openmc.MaterialFilter([mats[m] for m in regions]), openmc.EnergyFilter(GROUPS[::-1])], ['flux'], estimator='tracklength')
    tally('totals', [], ['nu-fission', '(n,2n)', 'absorption'])

    shutil.rmtree(folder, ignore_errors=True)
    os.makedirs(folder)
    state = model.run(threads=args.threads, cwd=folder, output=args.verbose)
    with openmc.StatePoint(state, autolink=False) as sp:
        mean = {n: sp.get_tally(name=n).mean for n in ('absorption', 'bands', 'flux', 'totals')}
        k = sp.keff
        leak = float(sum(r['mean'] for r in sp.global_tallies if r['name'] == b'leakage'))
    shutil.rmtree(folder)

    def add(d, key, v):
        d[key] = d.get(key, 0) + v
    a = mean['absorption'].reshape(len(mats), len(nuclides))
    total = a.sum()
    absorption = {}
    for m, row in zip(mats, a):
        d = absorption.setdefault(m, {})
        for nuc, v in zip(nuclides, row):
            add(d, owner[nuc], v / total)
    drop = lambda d: {n: sig(v, 3) for n, v in d.items() if v > 1e-5}
    bands = mean['bands'].reshape(4, len(nuclides), 2)[::-1]
    fissions = bands[:, :, 1].sum()
    fission, by_energy = {}, {}
    for j, nuc in enumerate(nuclides):
        add(fission, owner[nuc], bands[:, j, 1].sum() / fissions)
        add(by_energy, owner[nuc], bands[:, j, 0] / total)
    flux = mean['flux'].reshape(len(regions), len(GROUPS) - 1)[:, ::-1]
    nuf, n2n, _ = mean['totals'].ravel()
    return {
        'k': round(k.nominal_value, 5), 'sigma': round(k.std_dev, 5),
        'absorption': {m: drop(d) for m, d in absorption.items()},
        'fission': drop(fission),
        'fissionByEnergy': [sig(x) for x in bands[:, :, 1].sum(axis=1) / fissions],
        'absorptionByEnergy': {n: [sig(x, 3) for x in v] for n, v in by_energy.items() if v.sum() > 1e-4},
        'nuFission': round(float(nuf), 5), 'n2n': sig(float(n2n), 3), 'leakage': round(leak, 5),
        'volume': {m: sig(v, 5) for m, v in volume.items()},
        'flux': {m: [sig(x, 3) for x in f / volume[m]] for m, f in zip(regions, flux)},
    }


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--library', required=True, help='cross_sections.xml')
    ap.add_argument('--cases', default=os.path.join(here, 'cases.json'))
    ap.add_argument('--output', default=os.path.join(here, 'references.json'))
    ap.add_argument('--work', default='openmc-work')
    ap.add_argument('--threads', type=int, default=2)
    ap.add_argument('--particles', type=int, default=10000)
    ap.add_argument('--max-batches', type=int, default=1000)
    ap.add_argument('--sigma', type=float, default=6e-4, help='stop when k is known this well')
    ap.add_argument('--only', nargs='*', default=None, help='name prefixes')
    ap.add_argument('--rerun', action='store_true')
    ap.add_argument('--verbose', action='store_true')
    args = ap.parse_args()
    args.work = os.path.abspath(args.work)
    os.makedirs(args.work, exist_ok=True)
    openmc.config['cross_sections'] = os.path.abspath(args.library)
    cases = json.load(open(args.cases))
    known = json.load(open(args.output)) if os.path.exists(args.output) else {}

    for case in cases:
        name = case['name']
        cache = os.path.join(args.work, name.replace('/', '__') + '.json')
        physics = {x: case[x] for x in ('materials', 'cell', 'finite') if x in case}
        result, runs = None, 0
        if os.path.exists(cache) and not args.rerun:
            old = json.load(open(cache))
            result, runs = (old['result'], old.get('runs', 1)) if old['case'] == physics else (None, 0)
            if result is None:
                known.pop(name, None)      # the case has changed since
        rough = result is None or result['sigma'] > args.sigma * 1.05
        if rough and (args.only is None or any(name.startswith(x) for x in args.only)):
            # A case already known, but not well enough, gets an independent run to average in
            old = result
            need = args.sigma if old is None else 1 / math.sqrt(1 / args.sigma ** 2 - 1 / old['sigma'] ** 2)
            result = run(case, args, os.path.join(args.work, 'run-' + name.replace('/', '__')), need, 2 * runs + 1)
            if old is not None:
                a, b = old['sigma'] ** -2, result['sigma'] ** -2
                result['k'] = round((a * old['k'] + b * result['k']) / (a + b), 5)
                result['sigma'] = round((a + b) ** -.5, 5)
            with open(cache, 'w') as f:
                json.dump({'case': physics, 'runs': runs + 1, 'result': result}, f)
            print('%-32s %.5f +/- %.5f' % (name, result['k'], result['sigma']), flush=True)
        if result is not None:
            known[name] = result
        ordered = [(c['name'], known[c['name']]) for c in cases if c['name'] in known]
        with open(args.output + '.tmp', 'w') as f:
            f.write('{\n' + ',\n'.join(json.dumps(n) + ': ' + json.dumps(r, separators=(',', ':'))
                                       for n, r in ordered) + '\n}\n')
        os.replace(args.output + '.tmp', args.output)


if __name__ == '__main__':
    main()
