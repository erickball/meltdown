"""
Half-lives and decay branching of the nuclides the consequence model follows,
written to src/consequences/nuclide-data.json.

Source: ICRP Publication 107, as redistributed (with the notice it asks for) by
the Python package radioactivedecay 0.6.1. Nothing here is typed in by hand but
the list of nuclides. A daughter that is not on the list is dropped: it is
stable, or too long-lived to matter, or follows its parent so fast that dose
coefficients count it with the parent.

    pip install radioactivedecay==0.6.1
    python scripts/build-nuclide-data.py
"""
import json
from pathlib import Path
import radioactivedecay as rd

# By how they leave the fuel (the MACCS / NUREG-1465 grouping), then silver,
# which matters for coated-particle fuel and is not in the LWR lists.
GROUPS = {
    "noble": "Kr-85 Kr-85m Kr-87 Kr-88 Xe-131m Xe-133 Xe-133m Xe-135 Xe-135m Xe-138",
    "iodine": "I-131 I-132 I-133 I-134 I-135",
    "cesium": "Rb-86 Rb-88 Cs-134 Cs-136 Cs-137 Cs-138",
    "tellurium": "Sb-127 Sb-129 Te-127 Te-127m Te-129 Te-129m Te-131 Te-131m Te-132",
    "strontium": "Sr-89 Sr-90 Sr-91 Sr-92",
    "barium": "Ba-137m Ba-139 Ba-140",
    "ruthenium": "Co-58 Co-60 Mo-99 Tc-99m Ru-103 Ru-105 Ru-106 Rh-105 Rh-106",
    "lanthanum": "Y-90 Y-91 Y-91m Y-92 Y-93 Zr-95 Zr-97 Nb-95 Nb-97 La-140 La-141 La-142 "
                 "Pr-143 Pr-144 Nd-147 Am-241 Cm-242 Cm-244",
    "cerium": "Ce-141 Ce-143 Ce-144 Np-239 Pu-238 Pu-239 Pu-240 Pu-241",
    "silver": "Ag-110m Ag-111",
}

group = {n: g for g, names in GROUPS.items() for n in names.split()}
out = {}
for name in group:
    nuc = rd.Nuclide(name)
    daughters = {d: b for d, b in zip(nuc.progeny(), nuc.branching_fractions()) if d in group}
    out[name] = {"group": group[name], "halfLife": float(nuc.half_life("s")), "daughters": daughters}

# Parents before daughters, so chains solve in one pass down the list
order, seen = [], set()
def visit(n):
    if n in seen: return
    seen.add(n)
    for d in out[n]["daughters"]: visit(d)
    order.append(n)
for n in out: visit(n)
order.reverse()

path = Path(__file__).resolve().parent.parent / "src/consequences/nuclide-data.json"
body = ",\n".join(f"  {json.dumps(n)}: {json.dumps(out[n])}" for n in order)
path.write_text("{\n" + body + "\n}\n", newline="\n")
print(f"{len(order)} nuclides -> {path}")
