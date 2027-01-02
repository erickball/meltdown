# lopsided homogeneous cores in OpenMC: k and fissions by level (8, from the bottom) and ring (4, equal volume)
import openmc,json,sys,math,os
import numpy as np
HERE=os.path.dirname(os.path.abspath(__file__))+'/'    # cross sections: OPENMC_CROSS_SECTIONS, as for ../run-openmc.py
B={'H_H2O':('H1','c_H_in_H2O'),'C_graphite':('C','c_Graphite')}
C=json.load(open(HERE+'cases.json'))
name=sys.argv[1]; c=C[name]; os.environ['OMP_NUM_THREADS']='1'
def mat(m):
    o=openmc.Material(temperature=m['temperature'])
    for n,d in m['nuclides'].items():
        x=B.get(n,(n,None)); 
        (o.add_nuclide if any(ch.isdigit() for ch in x[0]) else o.add_element)(x[0],d)
        if x[1]: o.add_s_alpha_beta(x[1])
    o.set_density('sum'); return o
M={k:mat(m) for k,m in c['materials'].items()}
R,H,t=c['radius'],c['height'],c.get('reflector',0)
vac=dict(boundary_type='vacuum'); cells=[]
zs=[0]+[H*f for f in c.get('axial',[])]+[H]; rs=[R*f for f in c.get('radial',[])]+[R]
Z=[openmc.ZPlane(z,**(vac if not t and z in(0,H) else {})) for z in zs]; Q=[openmc.ZCylinder(r=r,**(vac if not t and r==R else {})) for r in rs]
for i in range(len(zs)-1):
    for j in range(len(rs)):
        reg=+Z[i]&-Z[i+1]&-Q[j]
        if j: reg&=+Q[j-1]
        cells.append(openmc.Cell(fill=M[c['map'][i][j]],region=reg))
if t:
    a,b,q=openmc.ZPlane(-t,**vac),openmc.ZPlane(H+t,**vac),openmc.ZCylinder(r=R+t,**vac)
    cells.append(openmc.Cell(fill=M['reflector'],region=+a&-b&-q&~(+Z[0]&-Z[-1]&-Q[-1])))
m=openmc.Model(openmc.Geometry(cells),openmc.Materials(M.values())); s=m.settings
s.particles,s.inactive,s.batches=12000,120,int(sys.argv[2]); s.temperature={'method':'interpolation','default':300.0,'tolerance':200}; s.output={'tallies':False,'summary':False}
s.source=openmc.IndependentSource(space=openmc.stats.CylindricalIndependent(openmc.stats.PowerLaw(0,R*.99,1),openmc.stats.Uniform(0,2*math.pi),openmc.stats.Uniform(0,H)))
T=openmc.Tally(name='f'); T.filters=[openmc.MeshFilter(openmc.CylindricalMesh(r_grid=[R*math.sqrt(i/4) for i in range(5)],z_grid=[H*i/8 for i in range(9)]))]; T.scores=['fission']; m.tallies.append(T)
d='/tmp/regions-'+name; os.makedirs(d,exist_ok=True)
sp=openmc.StatePoint(m.run(cwd=d,output=False,threads=1)); k=sp.keff; x=sp.get_tally(name='f'); f=x.mean.ravel().reshape(8,-1); e=x.std_dev.ravel().reshape(8,-1)
json.dump({'k':[k.n,k.s],'f':(f/f.sum()).tolist(),'e':(e/f.sum()).tolist()},open(HERE+'mc-'+name+'.json','w')); print(name,k)
