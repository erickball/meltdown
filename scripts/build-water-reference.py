"""
Water and steam properties from IAPWS-95, for scripts/test-water-iapws.ts to hold
the game's tables to. Writes scripts/lib/water-reference.json.

    pip install iapws && python scripts/build-water-reference.py

Single phase, per point: T (K), P (bar), density (kg/m3), internal energy (J/kg),
heat capacity at constant volume (J/kg-K), stiffness rho*c^2 (Pa: what a full
volume's pressure rises by per unit of its mass added at its own enthalpy), and
dP/dU at constant volume, times volume (Grueneisen, -).
Film: the steam against a wall 300 K over saturation, at the mean temperature:
Tsat, bar, density, viscosity, conductivity, heat capacity at constant pressure;
and the saturated water's density and heat of vaporization.
Saturation: T, P, both densities and enthalpies, surface tension, and the
liquid's viscosity and conductivity (by IAPWS's own formulas).
"""
import json
from pathlib import Path
from iapws import IAPWS95, IAPWS97


def point(T, bar):
    w = IAPWS95(T=T, P=bar / 10)
    e = 1e-3 * T / 300
    hot, cold = IAPWS95(T=T + e, rho=w.rho), IAPWS95(T=T - e, rho=w.rho)
    grun = (hot.P - cold.P) * 1e6 / ((hot.u - cold.u) * 1e3 * w.rho)
    return dict(T=T, bar=bar, rho=w.rho, u=w.u * 1e3, cv=w.cv * 1e3, stiff=w.rho * w.w ** 2, grun=grun)


def saturated(T):
    f, g, f97 = IAPWS95(T=T, x=0), IAPWS95(T=T, x=1), IAPWS97(T=T, x=0)
    return dict(T=T, bar=f.P * 10, rhoF=f.rho, rhoG=g.rho, hF=f.h * 1e3, hG=g.h * 1e3,
                sigma=f97.sigma, muF=f97.mu, kF=f97.k)


def film(bar):
    f, g = IAPWS97(P=bar / 10, x=0), IAPWS97(P=bar / 10, x=1)
    Ts = g.T
    w = IAPWS97(T=Ts + 150, P=bar / 10)
    return dict(Tsat=Ts, bar=bar, rho=w.rho, mu=w.mu, k=w.k, cp=w.cp * 1e3, rhoF=f.rho, hfg=(g.h - f.h) * 1e3)


water = [(T, b) for T in (290, 330, 373, 450, 500, 550, 573, 600) for b in (30, 70, 155, 250)
         if b > saturated(T)['bar'] + 2]
steam = [(T, b) for T, b in (
    (320, 0.05), (400, 1), (600, 1), (900, 1), (460, 10), (650, 10), (900, 10), (570, 70), (650, 70),
    (850, 70), (625, 155), (700, 155), (840, 165))]
out = dict(water=[point(*p) for p in water], steam=[point(*p) for p in steam],
           film=[film(b) for b in (1.01325, 10, 70, 155)],
           saturation=[saturated(T) for T in (280, 300, 320, 350, 373.15, 420, 450, 500, 550, 590, 620, 640)])
text = '{\n' + ',\n'.join(
    f' "{k}": [\n' + ',\n'.join('  ' + json.dumps({a: float(f'{b:.7g}') for a, b in r.items()}) for r in rows) + '\n ]'
    for k, rows in out.items()) + '\n}\n'
(Path(__file__).parent / 'lib' / 'water-reference.json').write_text(text)
