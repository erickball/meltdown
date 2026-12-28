/**
 * Water running over the ground in the 3D view: a ribbon laid on the ground
 * along the way it takes (../runoff.ts), its broken water carried along at
 * the stream's own speed.
 *
 * Only view3d.ts imports this (it pulls in three.js).
 */
import * as THREE from 'three';
import type { TerrainSpec } from '../../terrain-types';
import { pathHeadings, streamSpread, type Runoff } from '../runoff';
import { STREAM_ATTR, installStream, type StreamFlow } from './water';

/** Points across it. */
const ACROSS = 9;
/** It lies this far over the ground, m. */
const LIFT = 0.04;

/** The ground as it is drawn: flat triangles between cell centres, split as terrainMesh splits them. */
function drawnGround(spec: TerrainSpec, x: number, y: number): number {
  const fx = Math.min(spec.cols - 1, Math.max(0, (x - spec.origin.x) / spec.cellSize));
  const fy = Math.min(spec.rows - 1, Math.max(0, (y - spec.origin.y) / spec.cellSize));
  const i = Math.min(spec.cols - 2, Math.floor(fx)), j = Math.min(spec.rows - 2, Math.floor(fy));
  const u = fx - i, v = fy - j, h = (a: number, b: number) => spec.heights[(j + b) * spec.cols + i + a];
  return u >= v ? h(0, 0) + u * (h(1, 0) - h(0, 0)) + v * (h(1, 1) - h(1, 0))
    : h(0, 0) + v * (h(0, 1) - h(0, 0)) + u * (h(1, 1) - h(0, 1));
}

export class GroundStream {
  readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  private readonly flow: StreamFlow = { uGone: { value: 0 } };
  private speed = 0;
  private key = '';

  /** `finish` gives the material what all ground does (holes, shade). */
  constructor(finish: (mat: THREE.MeshStandardMaterial) => void) {
    const mat = new THREE.MeshStandardMaterial({ roughness: 0.15, metalness: 0, transparent: true, depthWrite: false });
    installStream(mat, this.flow);
    finish(mat);
    this.mesh = new THREE.Mesh(new THREE.BufferGeometry(), mat);
    this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
  }

  update(s: Runoff, spec: TerrainSpec): void {
    this.speed = s.speed;
    // Laid anew when it has changed enough to see
    const key = [s.path.length, Math.round(Math.log(s.width) * 20), Math.round(s.surface * 50), s.path[0].x, s.path[0].y].join();
    if (key === this.key) return;
    this.key = key;
    const pos: number[] = [], nrm: number[] = [], at: number[] = [], index: number[] = [];
    const heads = pathHeadings(s.path), end = Math.min(s.path.length - 1, s.meets + Math.max(1, Math.ceil(2 * s.width)));
    let along = 0;
    s.path.slice(0, end + 1).forEach((p, i) => {
      if (i > 0) along += Math.hypot(p.x - s.path[i - 1].x, p.y - s.path[i - 1].y);
      const w = s.width / 2 * streamSpread(along, s.width);
      for (let k = 0; k < ACROSS; k++) {
        const a = 2 * k / (ACROSS - 1) - 1;
        const x = p.x - heads[i].y * a * w, y = p.y + heads[i].x * a * w;
        const ground = drawnGround(spec, x, y);
        pos.push(x, Math.max(ground, s.surface) + LIFT, -y);
        nrm.push(0, 1, 0);
        // Lost in the standing water it runs into
        const left = (end - i) / Math.max(1, end - s.meets);
        at.push(along, a, a * w, Math.min(1, left) * Math.min(1, 0.4 + along));
        if (i > 0 && k > 0) {
          const v = pos.length / 3 - 1, back = v - ACROSS;
          index.push(back - 1, v - 1, back, v - 1, v, back);
        }
      }
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
    g.setAttribute(STREAM_ATTR, new THREE.Float32BufferAttribute(at, 4));
    g.setIndex(index);
    this.mesh.geometry.dispose();
    this.mesh.geometry = g;
  }

  /** The plant's clock has moved on by this many seconds of watching. */
  move(seconds: number): void { this.flow.uGone.value += this.speed * seconds; }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
