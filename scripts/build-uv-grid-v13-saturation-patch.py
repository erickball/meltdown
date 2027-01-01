"""
Saturation patch for the v13 (u, v) grid: the saturated-vapour line itself.

WHAT WAS WRONG. v13's vapor columns start 20 kJ/kg ABOVE the saturated-vapour
line, so for the first 20 kJ/kg of superheat the runtime extrapolated its
local plane down from the rows above. Steam's cv rises towards saturation, so
the plane comes in cold: vapour just outside the dome read up to 0.6 K below
the two-phase mixture just inside it, at every density. Steam crossing the
line cooled as it was heated, which nothing that solves through the surface
can live with (found 2026-12-31: a pressurizer drained until dry stopped the
run, "[StiffConvection] 'pzr-1#upper' does not warm when heated").

WHAT. One point for every row of the saturation table the runtime draws the
dome with, on the vapour side: (u_g, v_g, T, P) copied from that table, so the
grid and the dome share their points exactly.

THE TOPS. The runtime takes the grid's hot edge to be the highest point in
each 0.01-wide slice of log10(v). A saturation point alone in its slice would
BE the edge there. Each of those slices gets a second point at the height the
edge already has (the chord between the neighbouring columns' tops), solved
from the same IAPWS-IF97, so the edge stays where it was.

COMPATIBILITY. Existing points are carried through byte-identical. Before
writing, the solver re-solves the existing tops and refuses to proceed unless
they reproduce to 0.02 K / 0.02%.

Usage: python scripts/build-uv-grid-v13-saturation-patch.py   (needs iapws, scipy)
Writes public/uv_grid_data_v13_filtered.json and the scripts/ copy in place
(git holds the old). Run it again whenever the saturation table gains rows: it
adds the ones the grid has not got, and refuses if there are none.
"""

import json
import math
from bisect import bisect_right
from pathlib import Path

from iapws import IAPWS97
from scipy.optimize import brentq

HERE = Path(__file__).parent
GRID_PATH = HERE.parent / 'public' / 'uv_grid_data_v13_filtered.json'
DOME_PATH = HERE / 'saturation_dome_iapws.json'

R_WATER = 0.461526e-3    # MPa m3/(kg K)
P_FLOOR = 6.1125e-4      # MPa, just above IF97's lower limit
P_MAX = 100.0            # MPa, IF97 below 1073 K
EDGE_BIN = 0.01          # log10(v), HOT_EDGE_BIN_LOGV in water-properties-v4.ts
# The runtime reads vapour from this grid only for v > 2 v_crit; denser states
# are anchored to the liquid line. One table row beyond that is enough.
V_VAPOR_MIN = 2 * 0.00288


def P_for_T(T, v):
    """P such that v(T, P) = v, or None outside IF97."""
    P0 = R_WATER * T / v
    lo, hi = max(P_FLOOR, 0.3 * P0), min(P_MAX, 1.5 * P0)
    if T > 1073.15:
        hi = min(hi, 50.0)
    f = lambda P: IAPWS97(T=T, P=P).v - v
    try:
        if f(lo) * f(hi) > 0:
            return None
    except NotImplementedError:
        return None
    return brentq(f, lo, hi, xtol=1e-14, rtol=8.9e-16, maxiter=300)


def solve_point(u, v, T_near):
    """(u, v) -> T, P from IF97, searching around a temperature known to be close."""
    def off(T):
        P = P_for_T(T, v)
        if P is None:
            raise ValueError(f'no IF97 state at T={T} K, v={v} m3/kg')
        return IAPWS97(T=T, P=P).u - u
    T = brentq(off, T_near - 6.0, min(T_near + 6.0, 2273.15), xtol=1e-9, maxiter=200)
    return T, P_for_T(T, v)


def main():
    data = json.loads(GRID_PATH.read_text())
    points = data['points']
    dome = json.loads(DOME_PATH.read_text())['raw_data']
    slice_of = lambda v: math.floor(math.log10(v) / EDGE_BIN)

    edge = {}
    for p in points:
        if p['region'] != 'compressed_liquid':
            k = slice_of(p['v'])
            if k not in edge or p['u'] > edge[k]['u']:
                edge[k] = p
    tops = sorted(edge.values(), key=lambda p: p['v'])
    log_v = [math.log10(p['v']) for p in tops]

    held = {(p['u'], p['v']) for p in points}
    line = [r for r in dome if r['v_g'] >= V_VAPOR_MIN]
    line.append(max((r for r in dome if r['v_g'] < V_VAPOR_MIN), key=lambda r: r['v_g']))
    line.sort(key=lambda r: r['v_g'])
    line = [r for r in line if (r['u_g'], r['v_g']) not in held]
    if not line:
        raise SystemExit('REFUSING: the whole saturated-vapour line is already in the grid')

    added, checked, worst_T, worst_P = [], set(), 0.0, 0.0
    for r in line:
        added.append({'u': r['u_g'], 'v': r['v_g'], 'T_K': r['T_K'], 'T_C': r['T_K'] - 273.15,
                      'P_MPa': r['P_MPa'], 'region': 'vapor'})
        k = slice_of(r['v_g'])
        if k in edge:
            continue
        i = bisect_right(log_v, math.log10(r['v_g']))
        a, b = tops[i - 1], tops[i]
        for p in (a, b):
            if id(p) not in checked:
                checked.add(id(p))
                T, P = solve_point(p['u'], p['v'], min(p['T_K'], 2270.0))
                worst_T = max(worst_T, abs(T - p['T_K']))
                worst_P = max(worst_P, abs(P / p['P_MPa'] - 1))
        t = (math.log10(r['v_g']) - log_v[i - 1]) / (log_v[i] - log_v[i - 1])
        u = a['u'] + t * (b['u'] - a['u'])
        T, P = solve_point(u, r['v_g'], min(a['T_K'] + t * (b['T_K'] - a['T_K']), 2270.0))
        edge[k] = {'u': u}
        added.append({'u': u, 'v': r['v_g'], 'T_K': T, 'T_C': T - 273.15, 'P_MPa': P, 'region': 'vapor'})

    print(f'{len(line)} saturation points, {len(added) - len(line)} tops')
    print(f'Self-check on {len(checked)} existing tops: worst dT = {worst_T:.6f} K, worst dP = {worst_P * 100:.6f}%')
    if worst_T > 0.02 or worst_P > 2e-4:
        raise SystemExit('REFUSING: patch solver does not reproduce the existing surface')

    data['points'] = points + added
    data['n_points'] = len(data['points'])
    note = (' + saturation patch (the saturated-vapour line, from the runtime\'s own '
                            'saturation table, and hot-edge points over it; same IAPWS-IF97 source, self-checked)')
    if note not in data['description']:
        data['description'] += note
    text = json.dumps(data, indent=2)
    # LF on every platform (.gitattributes), and both copies the runtime loads:
    # public/ in the browser, scripts/ in Node.
    GRID_PATH.write_text(text, newline='\n')
    (HERE / 'uv_grid_data_v13_filtered.json').write_text(text, newline='\n')
    print(f'Wrote {GRID_PATH} (+ scripts copy) with {len(data["points"])} points (+{len(added)})')


if __name__ == '__main__':
    main()
