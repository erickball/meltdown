/**
 * The gauges as things in the 3D scene (gauges.ts says which and where): a
 * thin post on the component and a face on it, turned to the eye. What
 * stands in front of one hides it.
 *
 * Only view3d.ts imports this (it pulls in three.js).
 */
import * as THREE from 'three';
import { FACE, type Gauge3D } from './gauges';
import { DIAL_RADIUS } from '../components';
import type { Vec3 } from './types';

/** Pixels per unit of a face. */
const FINE = 5;
/** Smaller than this on the glass (px across the dial) a face cannot be read, and is left as it is. */
const READABLE_PX = 8;
const REDRAW_MS = 250;
/** Post: clear height under the lowest face and thickness, in dials. */
const STEM = 0.35, THICK = 0.05;

interface Post { face: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>; stem: THREE.Mesh; canvas: HTMLCanvasElement; texture: THREE.CanvasTexture;
  at: THREE.Vector3; half: number; off: number; drawn?: string }

export class GaugePosts {
  readonly group = new THREE.Group();
  private readonly posts = new Map<string, Post>();
  private readonly steel = new THREE.MeshStandardMaterial({ color: '#20242a', roughness: 0.5 });
  private layout = '';
  private lastDrawn = -Infinity;

  /** `surface`: the height at which a line straight down from a point meets a component, null if it misses it. */
  set(gauges: Gauge3D[], pixelsPerMetre: (p: Vec3) => number | null, surface: (p: Vec3, componentId: string) => number | null): void {
    const layout = gauges.map(g => `${g.id},${g.foot.x},${g.foot.y},${g.foot.z},${g.place},${g.dial}`).join('|');
    if (layout !== this.layout) {
      this.clear();
      this.layout = layout;
      for (const g of gauges) this.build({ ...g, foot: { ...g.foot, z: surface(g.foot, g.on) ?? g.foot.z } });
      this.lastDrawn = -Infinity;
    }
    const now = performance.now();
    if (now - this.lastDrawn < REDRAW_MS) return;
    this.lastDrawn = now;
    for (const g of gauges) {
      const p = this.posts.get(g.id)!;
      // (every face once, however small, so none is blank)
      if (p.drawn === g.key || (p.drawn !== undefined && !((pixelsPerMetre(g.foot) ?? 0) * g.dial > READABLE_PX))) continue;
      p.drawn = g.key;
      const ctx = p.canvas.getContext('2d')!;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, p.canvas.width, p.canvas.height);
      ctx.setTransform(FINE, 0, 0, FINE, 0, 0);
      g.draw(ctx);
      p.texture.needsUpdate = true;
    }
  }

  private build(g: Gauge3D): void {
    const unit = g.dial / (2 * DIAL_RADIUS), h = FACE.height * unit;
    const canvas = document.createElement('canvas');
    canvas.width = FACE.width * FINE;
    canvas.height = FACE.height * FINE;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const face = new THREE.Mesh(new THREE.PlaneGeometry(FACE.width * unit, h),
      new THREE.MeshBasicMaterial({ map: texture, alphaTest: 0.5 }));
    const low = g.lift + STEM * g.dial + g.place * h, from = g.place === 0 ? 0 : low - h / 2, to = low + h / 2;
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(THICK / 2 * g.dial, THICK / 2 * g.dial, to - from, 8), this.steel);
    stem.position.set(g.foot.x, g.foot.z + (from + to) / 2, -g.foot.y);
    this.group.add(face, stem);
    this.posts.set(g.id, { face, stem, canvas, texture, at: new THREE.Vector3(g.foot.x, g.foot.z + low + h / 2, -g.foot.y), half: h / 2, off: THICK * g.dial });
  }

  /** Turn every face to the eye, off its post by enough that the post does not cut through it as it leans back to face an eye above. */
  face(camera: THREE.Camera): void {
    const toEye = new THREE.Vector3(), lean = Math.abs(camera.getWorldDirection(new THREE.Vector3()).y);
    for (const p of this.posts.values()) {
      p.face.quaternion.copy(camera.quaternion);
      p.face.position.copy(p.at).addScaledVector(toEye.copy(camera.position).sub(p.at).normalize(), p.off + p.half * lean);
    }
  }

  /** Put every gauge away; the next `set` stands them on what is then drawn. */
  clear(): void {
    this.layout = '';
    for (const p of this.posts.values()) {
      p.face.geometry.dispose();
      p.face.material.dispose();
      p.stem.geometry.dispose();
      p.texture.dispose();
    }
    this.posts.clear();
    this.group.clear();
  }

  dispose(): void {
    this.clear();
    this.steel.dispose();
  }
}
