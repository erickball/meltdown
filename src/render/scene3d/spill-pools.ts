/**
 * Salt or metal lying on a floor in the 3D view (../spill-marks.ts says how
 * much): a round pool under its break, at true size, or the whole floor of a
 * room it fills. In the open it lies flat however the ground slopes.
 *
 * Only view3d.ts imports this (it pulls in three.js).
 */
import * as THREE from 'three';
import type { SpillMark } from '../spill-marks';
import type { BreakMark3D } from './break-marks';
import { standing } from './pebble-marks';

/** A pool a centimetre deep is raised this much, m, to be seen on its floor from afar. */
const LIFT = 0.03;

interface Pool { mesh: THREE.Mesh; mat: THREE.MeshStandardMaterial; square: boolean }

export class SpillPools {
  readonly group = new THREE.Group();
  private readonly pools = new Map<string, Pool>();

  update(marks: readonly SpillMark[], breaks: readonly BreakMark3D[]): void {
    const at = new Map(breaks.map(b => [b.id, b]));
    for (const [id, p] of this.pools) if (!marks.some(m => m.id === id && at.has(m.breakNodeId))) this.drop(id, p);
    for (const m of marks) {
      const from = at.get(m.breakNodeId);
      if (!from) continue;
      const room = from.room, plan = room?.plan;
      const inside = !plan ? Infinity : 'round' in plan ? plan.round : Math.min(plan.along, plan.across);
      const square = plan !== undefined && !('round' in plan) && m.radius > inside;
      let p = this.pools.get(m.id);
      if (p && p.square !== square) { this.drop(m.id, p); p = undefined; }
      if (!p) {
        const mat = new THREE.MeshStandardMaterial({ roughness: 0.3, metalness: 0.1 });
        const shape = square ? new THREE.BoxGeometry(2, 1, 2) : new THREE.CylinderGeometry(1, 1, 1, 96);
        this.pools.set(m.id, p = { mesh: new THREE.Mesh(shape.translate(0, 0.5, 0), mat), mat, square });
        p.mesh.receiveShadow = true;
        this.group.add(p.mesh);
      }
      p.mat.color.setRGB(m.color.r / 255, m.color.g / 255, m.color.b / 255, THREE.SRGBColorSpace);
      const r = Math.min(m.radius, inside), h = m.depth + LIFT;
      // Plant z is up; three's y is
      if (square && plan && !('round' in plan) && room) {
        // As much of the floor as it covers, the long way of the room
        const along = Math.min(plan.along, Math.PI * m.radius ** 2 / (4 * plan.across));
        const a = Math.max(-plan.along + along, Math.min(plan.along - along, (from.foot.x - room.x) * plan.c + (from.foot.y - room.y) * plan.s));
        p.mesh.position.set(room.x + a * plan.c, from.floor, -(room.y + a * plan.s));
        p.mesh.rotation.y = Math.atan2(plan.s, plan.c);
        p.mesh.scale.set(along, h, plan.across);
      } else {
        const foot = room ? standing(room, from.foot.x, from.foot.y, r) : from.foot;
        p.mesh.position.set(foot.x, from.floor, -foot.y);
        p.mesh.scale.set(r, h, r);
      }
    }
  }

  private drop(id: string, p: Pool): void {
    p.mesh.removeFromParent();
    p.mesh.geometry.dispose();
    p.mat.dispose();
    this.pools.delete(id);
  }

  clear(): void { this.update([], []); }
}
