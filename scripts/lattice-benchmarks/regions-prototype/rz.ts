// Few-group diffusion on a cylinder of rings and levels; prototype
export interface Few { n:number; D:Float64Array; remove:Float64Array; production:Float64Array; chi:Float64Array; scatter:Float64Array; fission:Float64Array }
export interface Mesh { r:number[]; z:number[]; what:(i:number,j:number)=>Few; }  // edges, cm; material of level i ring j
/** power iteration with shift, banded direct solve. Order: level, ring, group */
export function solve(m:Mesh, guess=1){
  const J=m.r.length-1,I=m.z.length-1,n=m.what(0,0).n,N=I*J*n,w=J*n;
  const V=(i:number,j:number)=>Math.PI*(m.r[j+1]**2-m.r[j]**2)*(m.z[i+1]-m.z[i]);
  const at=(i:number,j:number,g:number)=>(i*J+j)*n+g;
  const mk=(shift:number)=>{const A=new Float64Array(N*(2*w+1));const add=(p:number,q:number,v:number)=>{A[p*(2*w+1)+q-p+w]+=v;};
   for(let i=0;i<I;i++)for(let j=0;j<J;j++){const s=m.what(i,j),v=V(i,j),dz=m.z[i+1]-m.z[i],dr=m.r[j+1]-m.r[j];
    for(let g=0;g<n;g++){const p=at(i,j,g);add(p,p,v*s.remove[g]);
     for(let h=0;h<n;h++){ if(h!==g)add(p,at(i,j,h),-v*s.scatter[h*n+g]); add(p,at(i,j,h),-v*s.chi[g]*s.production[h]/shift);}
     const face=(area:number,half:number,i2:number,j2:number,half2:number)=>{ const inside=i2>=0&&i2<I&&j2<J; const c=area/(half/s.D[g]+(inside?half2/m.what(i2,j2).D[g]:3*.7104)); add(p,p,c); if(inside)add(p,at(i2,j2,g),-c);};
     const az=Math.PI*(m.r[j+1]**2-m.r[j]**2);
     face(az,dz/2,i-1,j,i?(m.z[i]-m.z[i-1])/2:0); face(az,dz/2,i+1,j,i<I-1?(m.z[i+2]-m.z[i+1])/2:0);
     if(j)face(2*Math.PI*m.r[j]*dz,dr/2,i,j-1,(m.r[j]-m.r[j-1])/2); face(2*Math.PI*m.r[j+1]*dz,dr/2,i,j+1,j<J-1?(m.r[j+2]-m.r[j+1])/2:0);
    }} return A;};
  const t0=performance.now();
  let shift=guess; const A=mk(shift),W=2*w+1;
  for(let p=0;p<N;p++){const d=1/A[p*W+w];for(let q=p+1;q<Math.min(N,p+w+1);q++){const o=q*W+p-q+w,f=A[o]*d;if(!f)continue;A[o]=f;const a=q*W-q+w,b=p*W-p+w,end=Math.min(N,p+w+1);for(let c=p+1;c<end;c++)A[a+c]-=f*A[b+c];}}
  let flux=new Float64Array(N).fill(1),k=0;const src=(f:Float64Array)=>{const o=new Float64Array(I*J);for(let i=0;i<I;i++)for(let j=0;j<J;j++){const s=m.what(i,j);let x=0;for(let g=0;g<n;g++)x+=f[at(i,j,g)]*s.production[g];o[i*J+j]=x*V(i,j);}return o;};
  let F=src(flux),tot=F.reduce((a,b)=>a+b),it=0;F=F.map(x=>x/tot);
  for(;it<3000;it++){const q=new Float64Array(N);for(let i=0;i<I;i++)for(let j=0;j<J;j++){const s=m.what(i,j);for(let g=0;g<n;g++)q[at(i,j,g)]=s.chi[g]*F[i*J+j];}
   for(let p=0;p<N;p++){let x=q[p];for(let c=Math.max(0,p-w);c<p;c++)x-=A[p*W+c-p+w]*q[c];q[p]=x;}
   for(let p=N-1;p>=0;p--){let x=q[p];for(let c=p+1;c<Math.min(N,p+w+1);c++)x-=A[p*W+c-p+w]*q[c];q[p]=x/A[p*W+w];}
   const G=src(q);tot=G.reduce((a,b)=>a+b);const k2=1/(1/shift+1/tot);let ch=0;const H=G.map(x=>x/tot);H.forEach((x,i)=>{ch=Math.max(ch,Math.abs(x-F[i]))});F=H;const done=Math.abs(k2-k)<1e-7&&ch<1e-6;k=k2;if(done){flux=q;break;}flux=q;}
  const fis=new Float64Array(I*J);for(let i=0;i<I;i++)for(let j=0;j<J;j++){const s=m.what(i,j);for(let g=0;g<n;g++)fis[i*J+j]+=flux[at(i,j,g)]*s.fission[g]*V(i,j);}
  const ft=fis.reduce((a,b)=>a+b);return{k,fission:fis.map(x=>x/ft),I,J,N,it,ms:performance.now()-t0,flux};}
