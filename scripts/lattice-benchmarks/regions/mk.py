# writes cases.json, which mc.py and scripts/test-core-regions.ts read
import json,os
S=os.path.dirname(os.path.abspath(__file__))+'/'
bed={"C_graphite":0.052534,"U235":8.2226e-06,"U238":8.7395e-05,"O16":0.00019123,"Si":0.00021429}
refl={"temperature":900,"nuclides":{"C_graphite":0.087241}}
def m(n,T=900,**x): d=dict(n); d.update({k:d.get(k,0)+v for k,v in x.items()}); return {"temperature":T,"nuclides":d}
pwr={"U235":0.0003899,"U238":0.0073143,"O16":0.028364,"Zr":0.0043553,"H_H2O":0.025911}
half=dict(pwr,H_H2O=pwr['H_H2O']/2,O16=pwr['O16']-pwr['H_H2O']/4)
# an RBMK's channels stirred into their graphite, per cm3 of core: 1.8% fuel, water 0.5 or 0.04 g/cm3
def rb(w): return {"U235":4.0e-5*.55,"U238":2.15e-3*.55,"O16":4.38e-3*.55+3.34e-2*w*.06,"Zr":1.9e-3,"C_graphite":0.0725,"H_H2O":6.69e-2*w*.06}
C={
 'bed-even':{"materials":{"a":m(bed),"reflector":refl},"radius":120,"height":900,"reflector":60,"map":[["a"]]},
 'bed-rodded-top':{"materials":{"a":m(bed),"b":m(bed,B10=2.5e-6),"reflector":refl},"radius":120,"height":900,"reflector":60,"axial":[.625],"map":[["a"],["b"]]},
 'bed-steam-bottom':{"materials":{"a":m(bed),"b":m(bed,H_H2O=6e-4,O16=3e-4),"reflector":refl},"radius":120,"height":900,"reflector":60,"axial":[.375],"map":[["b"],["a"]]},
 'pwr-half-voided':{"materials":{"a":m(pwr,600),"b":m(half,600)},"radius":120,"height":300,"axial":[.5],"map":[["a"],["b"]]},
 'pwr-rodded-middle':{"materials":{"a":m(pwr,600),"b":m(pwr,600,B10=2e-5)},"radius":150,"height":300,"radial":[.5],"map":[["b","a"]]},
 'rbmk-even':{"materials":{"a":m(rb(.5),800),"reflector":dict(refl,temperature=800)},"radius":590,"height":700,"reflector":50,"map":[["a"]]},
 'rbmk-void-bottom':{"materials":{"a":m(rb(.5),800),"b":m(rb(.04),800),"reflector":dict(refl,temperature=800)},"radius":590,"height":700,"reflector":50,"axial":[.5],"map":[["b"],["a"]]},
}
json.dump(C,open(S+'cases.json','w'))
