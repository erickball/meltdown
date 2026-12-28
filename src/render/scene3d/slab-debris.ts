/**
 * The pieces and the dust of floor slabs that have given way, in the 3D view
 * (slab-break.ts says where they are). The torn rim they leave is part of the
 * model (scene-model.ts addTornSlab).
 *
 * Only view3d.ts imports this (it pulls in three.js).
 */
import * as THREE from 'three';
import { hotColor, incandescentIntensity } from '../incandescence';
import { brokenSlabKey, dustNow, piecesNow, type PlacedSlab } from '../slab-break';

/** Whether a plan point is in the part of a building, given its centre, that the cutaway leaves out. */
export type IsCut = (centre: { x: number; y: number }, at: { x: number; y: number }) => boolean;

const MOST_PUFFS = 40;

/** A lump of broken concrete filling a unit cube, corners knocked off. */
function lump(): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(1, 1, 1, 2, 1, 2).toNonIndexed(), pos = g.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    // Moved by where it is, so that corners shared by faces stay together
    const n = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5, k = 1 - 0.28 * (n - Math.floor(n));
    pos.setXYZ(i, x * k, y * (0.75 + 0.25 * k), z * k);
  }
  g.computeVertexNormals();
  return g;
}

class Debris {
  readonly pieces: THREE.InstancedMesh;
  readonly dust: THREE.InstancedMesh;
  private readonly dustMat = new THREE.MeshStandardMaterial({ color: '#cfc8ba', roughness: 1, transparent: true, depthWrite: false });
  private settled = false;
  /** Which pieces the cutaway hid last time. */
  private hidden = '';

  constructor(readonly key: string, count: number, material: THREE.Material) {
    this.pieces = new THREE.InstancedMesh(lump(), material, count);
    this.pieces.castShadow = this.pieces.receiveShadow = true;
    this.dust = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 2), this.dustMat, MOST_PUFFS);
    // They move, far from where the geometry was made
    this.pieces.frustumCulled = this.dust.frustumCulled = false;
  }

  /** True when any piece may have moved, or gone into the cutaway or come out of it. */
  update({ slab, x, y, ground }: PlacedSlab, isCut: IsCut): boolean {
    if (slab.coverK !== undefined) {
      // Pieces of a pool's cover, as hot as it was and has become
      const mat = this.pieces.material as THREE.MeshStandardMaterial;
      mat.emissive.set(hotColor('#8f8d86', slab.coverK));
      mat.emissiveIntensity = incandescentIntensity(slab.coverK);
    }
    const puffs = dustNow(slab).slice(0, MOST_PUFFS);
    const M = new THREE.Matrix4(), turn = new THREE.Quaternion(), at = new THREE.Vector3(), size = new THREE.Vector3();
    this.dust.visible = puffs.length > 0;
    this.dust.count = puffs.length;
    // Many puffs overlap: each is far thinner than the cloud
    if (puffs.length > 0) this.dustMat.opacity = puffs[0].alpha * 0.35;
    puffs.forEach((p, k) => this.dust.setMatrixAt(k, M.compose(at.set(x + p.x, ground + p.z, -(y + p.y)), turn, size.setScalar(p.r))));
    this.dust.instanceMatrix.needsUpdate = true;

    const done = slab.pieces.every(p => slab.age >= p.lands.t);
    // The floors are not drawn in the cutaway, so a piece lying there would hang in the air
    const now = piecesNow(slab), cut = now.map(p => isCut({ x, y }, { x: x + p.x, y: y + p.y })), hidden = cut.map(Number).join('');
    if (done && this.settled && hidden === this.hidden) return false;
    this.settled = done;
    this.hidden = hidden;
    // Plant z is up; three's y is
    now.forEach((p, k) => {
      turn.setFromAxisAngle(at.set(Math.cos(p.about), 0, -Math.sin(p.about)), p.angle);
      if (cut[k]) size.setScalar(0);
      else size.set(p.size.x, p.size.z, p.size.y);
      this.pieces.setMatrixAt(k, M.compose(at.set(x + p.x, ground + p.z, -(y + p.y)), turn, size));
    });
    this.pieces.instanceMatrix.needsUpdate = true;
    return true;
  }

  dispose(): void {
    for (const m of [this.pieces, this.dust]) {
      m.removeFromParent();
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
      m.dispose();
    }
  }
}

export class SlabDebrisView {
  readonly group = new THREE.Group();
  private readonly shown = new Map<string, Debris>();
  /** Draws nothing, but has the shaders made with the rest of the scene's: made as a floor goes, they would stop the picture. */
  private idle: Debris | null = null;

  /** `concrete` makes the material of the pieces. */
  constructor(private readonly concrete: () => THREE.Material) {}

  /** True when anything that casts a shadow may have moved. */
  update(debris: readonly PlacedSlab[], isCut: IsCut): boolean {
    let moved = false;
    const id = (d: PlacedSlab) => `${d.slab.buildingId}:${d.slab.index}`;
    for (const [k, was] of this.shown) {
      const d = debris.find(q => id(q) === k);
      if (d && brokenSlabKey([d.slab]) === was.key) continue;
      was.dispose();
      this.shown.delete(k);
      moved = true;
    }
    for (const d of debris) {
      let v = this.shown.get(id(d));
      if (!v) {
        v = new Debris(brokenSlabKey([d.slab]), d.slab.pieces.length, this.concrete());
        this.shown.set(id(d), v);
        this.group.add(v.pieces, v.dust);
      }
      if (v.update(d, isCut)) moved = true;
    }
    return moved;
  }

  /** Get ready for floors to go. */
  prepare(): void {
    if (this.idle) return;
    this.idle = new Debris('', 1, this.concrete());
    this.idle.pieces.count = this.idle.dust.count = 0;
    this.group.add(this.idle.pieces, this.idle.dust);
  }

  /** Put everything away, to be made afresh on the next update; the result frees what it took. */
  clear(): () => void {
    const old = [...this.shown.values(), ...(this.idle ? [this.idle] : [])];
    this.shown.clear();
    this.idle = null;
    for (const d of old) this.group.remove(d.pieces, d.dust);
    return () => { for (const d of old) d.dispose(); };
  }
}
