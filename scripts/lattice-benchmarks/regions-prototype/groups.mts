// k of whole cores with the 51 groups collapsed to a few, each by the cell's own flux
import * as fs from 'fs';
const R='/home/user/meltdown/src/simulation/';
const {solveCore}=await import(R+'lattice.ts') as any, {GROUP_ENERGY:E,GROUPS:G}=await import(R+'neutron-data.ts') as any;
const {solveCell,plainMaterial}=await import(R+'lattice-cell.ts') as any;
// small-G copy of the sphere solver
let src=fs.readFileSync(R+'core-leakage.ts','utf8').replace(/import \{ GROUPS, GROUP_ENERGY \} from '.\/neutron-data';/,'const GROUP_ENERGY:any=[]; export let GROUPS=51; export const setG=(g:number)=>{GROUPS=g;};').replace(/const SLOWNESS[\s\S]*?\n\}\);/,'const SLOWNESS:number[]=new Array(51).fill(0);').replace("'./lattice-cell'","'"+R+"lattice-cell'");
fs.writeFileSync('/tmp/claude-0/s/837793389017/scratchpad/s2/leak.ts',src);
const L=await import('/tmp/claude-0/s/837793389017/scratchpad/s2/leak.ts') as any;
const collapse=(s:any,cuts:number[],w:Float64Array)=>{const n=cuts.length+1,of=Array.from({length:G},(_,g)=>cuts.filter(c=>E[g]<=c*1.0001).length);
 const z=()=>new Float64Array(n),phi=z(),D=z(),o:any={flux:phi,transport:z(),absorption:z(),production:z(),fission:z(),chi:z(),scatter:new Float64Array(n*n),beta:0,lambda:0};
 for(let g=0;g<G;g++){const i=of[g],f=w[g];phi[i]+=f;D[i]+=f/(3*s.transport[g]);for(const k of['absorption','production','fission'])o[k][i]+=f*s[k][g];o.chi[i]+=s.chi[g];
  for(let h=0;h<G;h++) if(of[h]!==i)o.scatter[i*n+of[h]]+=f*s.scatter[g*G+h];}
 for(let i=0;i<n;i++){for(const k of['absorption','production','fission'])o[k][i]/=phi[i];for(let j=0;j<n;j++)o.scatter[i*n+j]/=phi[i];o.transport[i]=phi[i]/(3*D[i]);
  let out=o.absorption[i];for(let j=0;j<n;j++)out+=o.scatter[i*n+j];o.scatter[i*n+i]=o.transport[i]-out;} return o;};
const SETS:Record<string,number[]>={'2':[0.625],'4':[8.21e5,5530,0.625],'6':[1.353e6,1.11e5,906.898,4,0.625],'8':[2.231e6,8.21e5,1.11e5,5530,48.052,4,0.625],'12':[3.679e6,1.353e6,5e5,1.11e5,9118,906.898,48.052,4,1.123,0.625,0.14]};
const d=`/home/user/meltdown/`;
const H=await import(d+'scripts/lib/sim-harness.ts') as any; const log=console.log; 
const cores:any={}; console.log=()=>{};console.warn=()=>{};
for(const f of ['htgr','xe100','pwr','fhr']){try{const s=H.buildSimFromFile('src/presets/'+f+'.json');cores[f]=s.state.neutronics.latticeParams;}catch(e){log(f,String(e).slice(0,100))}}
cores.pwrbig={enrichment:.03,fuelMaterial:'UO2',rodDiameter:.0095,rodCount:50952,coreDiameter:3.37,activeHeight:3.66,refModeratorDensity:700,refFuelTemp:900};
cores.fast={enrichment:.2,fuelMaterial:'UO2',coolant:'lead',rodDiameter:.0095,rodCount:30000,coreDiameter:2,activeHeight:1,refModeratorDensity:10500,refFuelTemp:1200,refCoolantTemp:700};
cores.rbmk={enrichment:.018,fuelMaterial:'UO2',rodDiameter:.0136,cladThickness:.0009,rodCount:1661*18,coreDiameter:11.8,activeHeight:7,reflectorThickness:.5,refModeratorDensity:500,refFuelTemp:900,refCoolantTemp:557,refModeratorTemp:800,channels:{count:1661,rings:[{rods:6,radius:.016},{rods:12,radius:.031}],tubes:[{inner:.04,outer:.044,material:'zircaloy'}],moderator:'graphite'}};
console.log=log;
for(const [n,p] of Object.entries(cores)){ if(!p){log(n,'no lattice');continue;}
 const c=solveCore(p,{} as any).smeared?solveCore(p,{fuelTemp:(p as any).refFuelTemp,coolantDensity:(p as any).refModeratorDensity}):null as any;
 L.setG(51); const around=c.around&&{thickness:c.around.thickness,material:c.around.material},k0=L.wholeCore(c.smeared,c.sphere,around,false).k;
 let s=n.padEnd(8)+' kinf '+c.kInf.toFixed(4)+' k '+k0.toFixed(4)+' | few-group error pcm:';
 for(const [m,cuts] of Object.entries(SETS)){ const w=c.smeared.flux; L.setG(+m);
  const k=L.wholeCore(collapse(c.smeared,cuts,w),c.sphere,around&&{thickness:around.thickness,material:collapse({...around.material,chi:new Float64Array(G)},cuts,w)},false).k; s+=`  ${m}: ${(1e5*(1/k0-1/k)).toFixed(0)}`;}
 log(s);}
