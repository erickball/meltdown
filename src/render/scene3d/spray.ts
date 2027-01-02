/**
 * A break in the 3D view: the crack in the wall, and what comes out of it.
 *
 * Only view3d.ts imports this (it pulls in three.js).
 *
 * The drops are the flow the simulation is passing, at true scale: together
 * they hold the volume that is in the air (flow times the time it takes to
 * fall), they leave the part of the crack that is under water at the
 * discharge's own speed, faster the deeper, and fall under gravity to what is
 * below. In a room they stop at its walls and run down them. A gas comes out as
 * puffs that spread and fade. They move while the
 * plant's clock does.
 */
import * as THREE from 'three';
import { roomReach, type BreakMark3D } from './break-marks';

const G = 9.81;
const DROPS = 700, PUFFS = 60;
/** How long a puff is followed, s. */
const PUFF_S = 0.8;
/** Drops are drawn this many times longer than wide, along their path. */
const STRETCH = 4;
/** A jet widens by this much of the distance it has gone. */
const JET_SPREAD = 0.07, PUFF_SPREAD = 0.35;
/** Narrowest a crack is drawn, m: a real one is millimetres wide, and would not be seen. */
const CRACK_WIDTH = 0.09;
const CRACK_OFF_WALL = 0.03;

function hash(n: number): number {
  const x = Math.sin(n * 91.7 + 47.3) * 21374.1234;
  return x - Math.floor(x);
}

const WATER_DROPS = '#b4d3e6';
const UP = new THREE.Vector3(0, 1, 0);

export class BreakSpray {
  readonly group = new THREE.Group();
  private readonly crack: THREE.Mesh;
  private crackKey = '';
  private readonly drops: THREE.InstancedMesh;
  private readonly puffs: THREE.InstancedMesh;

  constructor() {
    this.crack = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: '#0d0b0a', side: THREE.DoubleSide }));
    const ball = new THREE.IcosahedronGeometry(1, 1);
    this.drops = new THREE.InstancedMesh(ball, new THREE.MeshStandardMaterial({ color: WATER_DROPS, roughness: 0.25, transparent: true, opacity: 0.8 }), DROPS);
    this.puffs = new THREE.InstancedMesh(ball, new THREE.MeshStandardMaterial({ color: '#f2f4f5', roughness: 1, transparent: true, opacity: 0.12, depthWrite: false }), PUFFS);
    // They move every frame, far from where the geometry was made
    this.drops.frustumCulled = this.puffs.frustumCulled = false;
    this.group.add(this.crack, this.drops, this.puffs);
  }

  update(m: BreakMark3D, seconds: number): void {
    const key = [m.foot.x, m.foot.y, m.foot.z, m.top, m.seed].join();
    if (key !== this.crackKey) { this.crackKey = key; this.crack.geometry.dispose(); this.crack.geometry = crackGeometry(m); }
    // Only an outflow is seen: a break drawing air in shows its crack alone
    const volume = m.flow > 0 ? m.speed * m.area : 0;
    this.drops.visible = volume > 0 && m.liquid;
    this.puffs.visible = volume > 0 && !m.liquid;
    if (!(volume > 0)) return;
    const c = m.color, look = this.drops.material as THREE.MeshStandardMaterial;
    if (c) look.color.setRGB(c.r / 255, c.g / 255, c.b / 255, THREE.SRGBColorSpace); else look.color.set(WATER_DROPS);
    const mesh = m.liquid ? this.drops : this.puffs, n = m.liquid ? DROPS : PUFFS;
    // Plant z is up; three's y is
    const out = new THREE.Vector3(m.out.x, 0, -m.out.y), side = new THREE.Vector3(-out.z, 0, out.x);
    const at = new THREE.Vector3(), way = new THREE.Vector3(), v = new THREE.Vector3(), turn = new THREE.Quaternion(), size = new THREE.Vector3(), M = new THREE.Matrix4();
    const lo = m.liquid ? m.foot.z : m.wet, hi = m.liquid ? m.wet : m.top;
    // The water's surface stands in the opening: the flow goes as the root of
    // the depth below it. An opening wholly under water runs even.
    const surfaceIn = m.liquid && m.wet < m.top;
    for (let k = 0; k < n; k++) {
      const s = m.seed + 50 + k * 5.31, u = hash(s);
      const depth = surfaceIn ? Math.pow(u, 2 / 3) : u;
      const z0 = hi - depth * (hi - lo);
      const speed = m.speed * (surfaceIn ? 1.5 * Math.sqrt(depth) : 1);
      const flight = m.liquid ? Math.sqrt(2 * Math.max(z0 - m.land, 0.01) / G) : PUFF_S;
      const tau = ((seconds / flight + hash(s + 1)) % 1) * flight;
      let gone = speed * tau;
      const spread = m.liquid ? JET_SPREAD : PUFF_SPREAD;
      way.copy(out).multiplyScalar(1 + spread * (hash(s + 3) - 0.5)).addScaledVector(side, 2 * spread * (hash(s + 2) - 0.5));
      at.set(m.foot.x, z0, -m.foot.y).addScaledVector(out, CRACK_OFF_WALL);
      /** How much of the way to the wall is open to something this big across its middle. */
      const open = (z: number, margin: number) => m.room ? roomReach(m.room, at.x, -at.z, way.x, -way.z, z, margin) : Infinity;
      const r = Math.cbrt(volume * flight / n * 3 / (4 * Math.PI));
      if (m.liquid) {
        const w = r / Math.cbrt(STRETCH);
        at.y -= G * tau * tau / 2;
        v.copy(out).multiplyScalar(speed); v.y = -G * tau;
        // Its nose gets to the wall first; from then on it only falls
        const nose = w * STRETCH * speed / v.length();
        if (gone + nose >= open(at.y, 0)) { gone = Math.min(gone, open(at.y, w)); v.set(0, -1, 0); }
        turn.setFromUnitVectors(UP, v.normalize());
        size.set(w, w * STRETCH, w);
      } else {
        // A puff is squeezed by a space it does not fit in
        const free = m.room ? Math.min(open(z0, 0) * way.length(), m.room.top - m.room.bottom) / 2 : Infinity;
        const w = Math.min(r * (0.6 + tau / flight), free);
        gone = Math.min(gone, open(z0, w));
        if (m.room) at.y = Math.min(Math.max(at.y, m.room.bottom + w), m.room.top - w);
        turn.identity();
        size.setScalar(w);
      }
      at.addScaledVector(way, gone);
      mesh.setMatrixAt(k, M.compose(at, turn, size));
    }
    mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.group.removeFromParent();
    this.crack.geometry.dispose();
    for (const m of [this.crack, this.drops, this.puffs]) (m.material as THREE.Material).dispose();
    this.drops.geometry.dispose();
    this.drops.dispose();
    this.puffs.dispose();
  }
}

/** A jagged ribbon up the wall, tapering to its ends, with short forks off it. */
function crackGeometry(m: BreakMark3D): THREE.BufferGeometry {
  const tall = Math.max(m.top - m.foot.z, 0.3), mid = (m.top + m.foot.z) / 2;
  const width = Math.max(CRACK_WIDTH, m.area / tall), n = Math.max(6, Math.round(tall / 0.35)), jag = Math.min(0.22, tall * 0.12);
  const pos: number[] = [], index: number[] = [];
  /** Across the wall, up it. */
  const point = (a: number, z: number) => {
    pos.push(m.foot.x + m.out.x * CRACK_OFF_WALL - m.out.y * a, z, -(m.foot.y + m.out.y * CRACK_OFF_WALL + m.out.x * a));
    return pos.length / 3 - 1;
  };
  let left = -1, right = -1;
  for (let i = 0; i <= n; i++) {
    const t = i / n, a = i === 0 || i === n ? 0 : (hash(m.seed + i * 1.37) - 0.5) * 2 * jag, z = mid + (t - 0.5) * tall;
    const w = width / 2 * Math.min(1, 0.25 + 4 * Math.min(t, 1 - t));
    const l = point(a - w, z), r = point(a + w, z);
    if (i > 0) index.push(left, right, l, right, r, l);
    if (i > 0 && i < n && i % 3 === 1) {
      const to = i % 2 ? 1 : -1, reach = jag * (1.5 + 2 * hash(m.seed + 400 + i));
      index.push(l, r, point(a + to * reach, z + (hash(m.seed + 500 + i) - 0.3) * reach));
    }
    left = l; right = r;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(index);
  return g;
}
