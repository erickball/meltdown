import * as fs from 'fs';
const D='/tmp/claude-0/s/837793389017/scratchpad/s2/',R='/home/user/meltdown/src/simulation/';
const {solve}=await import(D+'rz.ts') as any,{solveCell,plainMaterial}=await import(R+'lattice-cell.ts') as any,{GROUP_ENERGY:E,GROUPS:G}=await import(R+'neutron-data.ts') as any;
const SETS:Record<string,number[]>={'2':[0.625],'4':[8.21e5,5530,0.625],'8':[2.231e6,8.21e5,1.11e5,5530,48.052,4,0.625]};
const few=(s:any,cuts:number[],w:Float64Array)=>{const n=cuts.length+1,of=Array.from({length:G},(_,g)=>cuts.filter(c=>E[g]<=c*1.0001).length),z=()=>new Float64Array(n),phi=z();
 const o:any={n,D:z(),remove:z(),production:z(),fission:z(),chi:z(),scatter:new Float64Array(n*n)};
 for(let g=0;g<G;g++){const i=of[g],f=w[g];phi[i]+=f;o.D[i]+=f/(3*s.transport[g]);o.remove[i]+=f*s.absorption[g];o.production[i]+=f*s.production[g];o.fission[i]+=f*s.fission[g];o.chi[i]+=s.chi[g];for(let h=0;h<G;h++)if(of[h]!==i){o.scatter[i*n+of[h]]+=f*s.scatter[g*G+h];o.remove[i]+=f*s.scatter[g*G+h];}}
 for(let i=0;i<n;i++){for(const k of['D','remove','production','fission'])o[k][i]/=phi[i];for(let j=0;j<n;j++)o.scatter[i*n+j]/=phi[i];}return o;};
const L51=await import(D+'leak.ts') as any;
const C=JSON.parse(fs.readFileSync(D+'cases.json','utf8'));
for(const [name,c] of Object.entries(C) as any){ const f=D+'mc-'+name+'.json'; if(!fs.existsSync(f))continue; const mc=JSON.parse(fs.readFileSync(f,'utf8'));
 const sm:any={};let top=0;for(const k in c.materials)if(k!=='reflector'){const q=solveCell({shape:'sphere',zones:[{outer:1,material:c.materials[k]}]});sm[k]=q.smeared;top=Math.max(top,q.kInf);}
 L51.setG(51); const pm=c.reflector&&plainMaterial(c.materials.reflector,c.reflector); const sph=Math.PI/Math.sqrt((2.405/c.radius)**2+(Math.PI/c.height)**2); const k51=L51.wholeCore(sm.a,sph,pm&&{thickness:c.reflector,material:pm},false).k,Z=(globalThis as any).LAST;
 console.log('\n'+name+'  Monte Carlo k '+mc.k[0].toFixed(4)+' +- '+(mc.k[1]*1e5).toFixed(0));
 for(const [gs,nr,nz,own] of [['2',8,24,1],['4',8,24,0],['4',8,24,1],['8',8,24,1],['4',12,48,1],['8',12,48,1]] as any){const cuts=SETS[gs];
  const F:any={};for(const k in sm)F[k]=few(sm[k],cuts,own?sm[k].flux.map((x:number,g:number)=>x*Z.core[g]/sm.a.flux[g]):sm[k].flux); const t=c.reflector; if(t)F.reflector=few({...plainMaterial(c.materials.reflector,t),chi:new Float64Array(G)},cuts,own?Z.refl:sm.a.flux);
  const r=[0];for(let j=1;j<=nr;j++)r.push(c.radius*Math.sqrt(j/nr)); const z:number[]=[];for(let i=0;i<=nz;i++)z.push(c.height*i/nz);
  const nl=t?4:0;let zz=z,rr=r;if(t){for(let i=1;i<=nl;i++)rr.push(c.radius+t*(i/nl)**1.5);zz=[...Array.from({length:nl},(_,i)=>-t*((nl-i)/nl)**1.5),...z,...Array.from({length:nl},(_,i)=>c.height+t*((i+1)/nl)**1.5)];}
  const ax=[...(c.axial??[]),1],ra=[...(c.radial??[]),1];
  const what=(i:number,j:number)=>{const zm=(zz[i]+zz[i+1])/2/c.height,rm=(rr[j]+rr[j+1])/2/c.radius;if(zm<0||zm>1||rm>1)return F.reflector;return F[c.map[ax.findIndex(a=>zm<a)][ra.findIndex(a=>rm<a)]];};
  const s=solve({r:rr,z:zz,what},top*1.01);
  const lev=new Array(8).fill(0),rin=new Array(4).fill(0);for(let i=0;i<nz;i++)for(let j=0;j<nr;j++){const x=s.fission[(i+nl)*s.J+j];lev[Math.floor(i*8/nz)]+=x;rin[Math.floor(j*4/nr)]+=x;}
  const L=mc.f.map((a:number[])=>a.reduce((x,y)=>x+y,0)),Q=[0,1,2,3].map(j=>mc.f.reduce((x:number,a:number[])=>x+a[j],0));
  if(gs==='2')console.log('   MC share by level %',L.map((x:number)=>(100*x).toFixed(1)).join(' '),'| by ring',Q.map((x:number)=>(100*x).toFixed(1)).join(' '));
  console.log(`  ${gs} groups ${nr}x${nz} ${own?'own spectra':'cell spectra'}: k off ${(1e5*(1/mc.k[0]-1/s.k)).toFixed(0).padStart(5)}  levels`,lev.map(x=>(100*x).toFixed(1)).join(' '),'| rings',rin.map(x=>(100*x).toFixed(1)).join(' '),`  ${s.ms.toFixed(0)} ms, ${s.it} rounds`);
 }}
