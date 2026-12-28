/**
 * Draws melted fuel in the 3D view: glowing drops going down between the
 * assemblies, the steam they leave behind in the water, and the mound of
 * debris on the pool's floor.
 *
 * Only view3d.ts imports this (it pulls in three.js).
 */
import * as THREE from 'three';
import { DROP_M, meltColor, meltHalo } from '../melt-fx';
import { dropAt, meltDrops, type Melt3D } from './melts';

export type { Melt3D } from './melts';

const MOST_DROPS = 2560, PUFFS = 4;
/** Drops are drawn this much larger than the melt they stand for: at a pool's length they would not show. */
const LARGER = 2;
/** Radii of the light round a drop, in the drop's own. */
const HALOS = [1.8, 3];

/** A unit mound: radius 1, height 1, lumpy. */
function mound(): THREE.BufferGeometry {
  const profile = Array.from({ length: 13 }, (_, i) => { const r = i / 12; return new THREE.Vector2(r, 1 - r * r); }).reverse();
  const g = new THREE.LatheGeometry(profile, 40), p = g.getAttribute('position');
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), z = p.getZ(i);
    p.setY(i, p.getY(i) * (1 + 0.22 * Math.sin(9 * x + 3 * z) * Math.sin(7 * z - 4 * x)));
  }
  g.computeVertexNormals();
  return g;
}

export class MeltFall {
  readonly group = new THREE.Group();
  private readonly drops = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 8, 6), new THREE.MeshBasicMaterial(), MOST_DROPS);
  private readonly steam = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 8, 6),
    new THREE.MeshBasicMaterial({ color: 0xeaf3f7, transparent: true, opacity: 0.32, depthWrite: false }), MOST_DROPS * PUFFS);
  /** The light round each drop: two shells, so that it fades outward. */
  private readonly halo = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 10, 8),
    new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.45, depthWrite: false, blending: THREE.AdditiveBlending }), MOST_DROPS * HALOS.length);
  private readonly heap = new THREE.Mesh(mound(), new THREE.MeshStandardMaterial({ roughness: 0.95, side: THREE.DoubleSide }));

  constructor() {
    for (const m of [this.drops, this.halo, this.steam]) { m.frustumCulled = false; m.count = 0; }
    this.group.add(this.heap, this.drops, this.halo, this.steam);
  }

  update(m: Melt3D, seconds: number): void {
    const place = new THREE.Matrix4(), colour = new THREE.Color(), r = LARGER * DROP_M / 2;
    const glow = (K: number, of = meltColor): THREE.Color => { const c = of(K); return colour.setRGB(c.r / 255, c.g / 255, c.b / 255, THREE.SRGBColorSpace); };
    let n = 0, puffs = 0;
    for (const d of meltDrops(m.melt, seconds)) {
      if (n === MOST_DROPS) break;
      const p = dropAt(m, d), long = d.wet >= 0 ? 1.3 : 2.6;
      this.drops.setMatrixAt(n, place.makeScale(r, r * long, r).setPosition(p.x, p.z, -p.y));
      this.drops.setColorAt(n, glow(d.K));
      HALOS.forEach((f, i) => {
        const at = n * HALOS.length + i;
        this.halo.setMatrixAt(at, place.makeScale(f * r, f * r * (d.wet >= 0 ? 1 : 1.5), f * r).setPosition(p.x, p.z, -p.y));
        this.halo.setColorAt(at, glow(d.K, meltHalo));
      });
      n++;
      if (d.wet < 0) continue;
      for (let k = 1; k <= PUFFS; k++) {
        const z = d.z + 0.1 * k;
        if (z > m.melt.surface) break;
        const s = r * (0.6 + 0.25 * k), wander = 0.05 * k * Math.sin(40 * d.own + 5 * k);
        this.steam.setMatrixAt(puffs++, place.makeScale(s, s, s).setPosition(p.x + wander, m.floor + z, -p.y + wander * Math.cos(9 * k)));
      }
    }
    this.drops.count = n;
    this.halo.count = n * HALOS.length;
    this.steam.count = puffs;
    this.drops.instanceMatrix.needsUpdate = this.halo.instanceMatrix.needsUpdate = this.steam.instanceMatrix.needsUpdate = true;
    for (const m of [this.drops, this.halo]) if (m.instanceColor) m.instanceColor.needsUpdate = true;
    const heap = m.melt.heap;
    this.heap.visible = heap !== null;
    if (heap) {
      this.heap.scale.set(heap.radius, heap.height, heap.radius);
      this.heap.position.set(m.x, m.floor + 0.01, -m.y);
      this.heap.material.color.setRGB(0.05, 0.045, 0.04);
      this.heap.material.emissive.copy(glow(heap.K));
    }
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const m of [this.drops, this.halo, this.steam]) m.dispose();
    for (const m of [this.drops, this.halo, this.steam, this.heap]) { m.geometry.dispose(); (m.material as THREE.Material).dispose(); }
  }
}
