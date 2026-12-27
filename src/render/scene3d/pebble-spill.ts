/**
 * Spilled fuel pebbles in the 3D view: the ones falling out of a break, and
 * the heap they make (pebble-marks.ts says where and how many).
 *
 * Only view3d.ts imports this (it pulls in three.js).
 *
 * Everything is at true scale. As many pebbles are in the air as the
 * discharge puts there in the time one takes to fall, each leaving through
 * its own part of the hole. The heap is a cone with the pebbles of the bed on
 * its face, which stay where they are as it grows over them. Pebbles fall
 * while the plant's clock runs.
 */
import * as THREE from 'three';
import { pebbleFlight, type PebbleHeap3D, type PebbleSpill3D, type PebbleStream3D } from './pebble-marks';
import type { PartColor } from './types';

const G = 9.81;
/** Most pebbles drawn in the air at once; a chute cut right through puts some hundreds there. */
const MOST_FALLING = 2000;
const HEAP_SEGMENTS = 64;

function hash(n: number): number {
  const x = Math.sin(n * 91.7 + 47.3) * 21374.1234;
  return x - Math.floor(x);
}

function paint(mat: THREE.MeshStandardMaterial, c: PartColor): void {
  mat.color.setRGB(c.r, c.g, c.b, THREE.SRGBColorSpace);
  mat.emissive.copy(mat.color).multiplyScalar(c.glow);
}

class Stream {
  readonly mesh: THREE.InstancedMesh;
  private readonly mat = new THREE.MeshStandardMaterial({ roughness: 0.6, metalness: 0.1 });

  constructor() {
    this.mesh = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(0.5, 2), this.mat, MOST_FALLING);
    // They move every frame, far from where the geometry was made
    this.mesh.frustumCulled = false;
  }

  update(s: PebbleStream3D, seconds: number): void {
    paint(this.mat, s.color);
    const flight = pebbleFlight(s);
    const n = this.mesh.count = Math.min(MOST_FALLING, Math.round(s.rate * flight));
    const M = new THREE.Matrix4().makeScale(s.diameter, s.diameter, s.diameter);
    for (let k = 0; k < n; k++) {
      const u = s.seed + 50 + k * 5.31;
      const tau = ((seconds / flight + hash(u)) % 1) * flight, gone = s.speed * tau;
      // Somewhere in the round of the hole a whole pebble fits through
      const r = Math.max(0, s.width - s.diameter) / 2 * Math.sqrt(hash(u + 1)), turn = 2 * Math.PI * hash(u + 2);
      const across = r * Math.cos(turn), up = r * Math.sin(turn);
      // Plant z is up; three's y is
      M.setPosition(
        s.hole.x + s.out.x * gone - s.out.y * across,
        s.hole.z + up - G * tau * tau / 2,
        -(s.hole.y + s.out.y * gone + s.out.x * across));
      this.mesh.setMatrixAt(k, M);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mat.dispose();
    this.mesh.dispose();
  }
}

/** Drops what is no longer in `now`, and makes what is new. */
function match<T extends { dispose(): void }, M extends { id: string }>(have: Map<string, T>, now: readonly M[], make: (m: M) => T): void {
  for (const [id, t] of have) if (!now.some(m => m.id === id)) { t.dispose(); have.delete(id); }
  for (const m of now) if (!have.has(m.id)) have.set(m.id, make(m));
}

export class PebbleSpillView {
  readonly group = new THREE.Group();
  private readonly streams = new Map<string, Stream>();
  private readonly heaps = new Map<string, { mesh: THREE.Mesh; mat: THREE.MeshStandardMaterial; dispose(): void }>();

  /** `heapMaterial` is what a heap's face is made of: the bed's own pebbles. */
  constructor(private readonly heapMaterial: (h: PebbleHeap3D) => THREE.MeshStandardMaterial) {}

  update(spill: PebbleSpill3D, seconds: number): void {
    match(this.streams, spill.streams, () => { const s = new Stream(); this.group.add(s.mesh); return s; });
    for (const s of spill.streams) this.streams.get(s.id)!.update(s, seconds);
    match(this.heaps, spill.heaps, h => {
      const mat = this.heapMaterial(h);
      // Unit cone standing on its base, sized to the heap each frame
      const mesh = new THREE.Mesh(new THREE.ConeGeometry(1, 1, HEAP_SEGMENTS, 1, true).translate(0, 0.5, 0), mat);
      mesh.receiveShadow = true;
      this.group.add(mesh);
      return { mesh, mat, dispose: () => { mesh.removeFromParent(); mesh.geometry.dispose(); mat.dispose(); } };
    });
    for (const h of spill.heaps) {
      const { mesh, mat } = this.heaps.get(h.id)!;
      paint(mat, h.color);
      mesh.visible = h.height > h.diameter / 2;
      mesh.position.set(h.base.x, h.base.z, -h.base.y);
      mesh.scale.set(h.radius, h.height, h.radius);
    }
  }

  /** Put everything away, to be made afresh on the next update. */
  clear(): void {
    this.update({ streams: [], heaps: [] }, 0);
  }
}
