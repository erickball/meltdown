/**
 * The boards with writing on them in the 3D view (Sign3D): wall plaques and
 * controllers' screens. Each is a thin box whose front carries a picture of
 * its text.
 *
 * Only view3d.ts imports this (it pulls in three.js).
 */
import * as THREE from 'three';
import type { ScreenContent, ScreenTone } from './controller-display';
import type { Sign3D } from './types';

/** Pixels across a board's picture. */
const PIXELS = 512;
/** A screen smaller than this on the glass (px across) cannot be read, and is left as it is. */
const READABLE_PX = 24;
/** Screens are written again at most this often (ms). */
const REWRITE_MS = 250;
/** Finest view of a board at a slant. */
const ANISOTROPY = 8;

const PLAQUE = '#17324d', PLAQUE_EDGE = '#e8e4d4', PLAQUE_TEXT = '#f6f3e8';
const SCREEN = '#07121a';
const TONES: Record<ScreenTone, string> = {
  plain: '#d5e6ee', dim: '#7fa3b5', good: '#5fe38a', warn: '#ffb347', bad: '#ff5d4d', value: '#7fe0ff',
};
const FONT = '"Segoe UI", "Helvetica Neue", Arial, sans-serif';

interface Board { sign: Sign3D; mesh: THREE.Mesh; canvas?: HTMLCanvasElement; texture?: THREE.CanvasTexture; written?: string }

export class SignBoards {
  readonly meshes: THREE.Mesh[] = [];
  private readonly boards: Board[] = [];
  private readonly textures: THREE.Texture[] = [];
  private lastWritten = -Infinity;

  /** `lit` readies the material of a board the room's light falls on (a screen gives its own). */
  constructor(signs: Sign3D[], lit: (m: THREE.MeshStandardMaterial) => void) {
    const plaques = new Map<string, THREE.Texture>();
    const edge = new THREE.MeshStandardMaterial({ color: PLAQUE_EDGE, roughness: 0.6 });
    // (a screen's sides as dark as its face: pale ones show round it as a dashed line)
    const bezel = new THREE.MeshStandardMaterial({ color: SCREEN, roughness: 0.6 });
    lit(edge);
    lit(bezel);
    for (const sign of signs) {
      const geometry = new THREE.BoxGeometry(sign.width, sign.height, sign.depth);
      geometry.translate(0, 0, -sign.depth / 2);   // the face is where the sign is
      let front: THREE.Material;
      const board: Partial<Board> = { sign };
      if (sign.kind === 'plaque') {
        const h = Math.round(PIXELS * sign.height / sign.width), key = `${h}|${(sign.lines ?? []).join('\n')}`;
        let map = plaques.get(key);
        if (!map) { map = this.texture(plaquePicture(sign.lines ?? [], h)); plaques.set(key, map); }
        front = new THREE.MeshStandardMaterial({ map, roughness: 0.5 });
        lit(front as THREE.MeshStandardMaterial);
      } else {
        const canvas = board.canvas = document.createElement('canvas');
        canvas.width = PIXELS;
        canvas.height = Math.round(PIXELS * sign.height / sign.width);
        const c = canvas.getContext('2d')!;
        c.fillStyle = SCREEN;
        c.fillRect(0, 0, canvas.width, canvas.height);
        board.texture = this.texture(canvas);
        front = new THREE.MeshBasicMaterial({ map: board.texture });
      }
      // (BoxGeometry's faces: +x -x +y -y +z -z)
      const mesh = board.mesh = new THREE.Mesh(geometry, [0, 1, 2, 3, 4, 5].map(i => i === 4 ? front : sign.kind === 'screen' ? bezel : edge));
      mesh.position.set(sign.center.x, sign.center.z, -sign.center.y);
      mesh.rotation.y = Math.atan2(sign.facing.x, -sign.facing.y);
      mesh.receiveShadow = sign.kind === 'plaque';
      mesh.userData.partId = sign.part;
      this.meshes.push(mesh);
      this.boards.push(board as Board);
    }
  }

  private texture(canvas: HTMLCanvasElement): THREE.CanvasTexture {
    const t = new THREE.CanvasTexture(canvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = ANISOTROPY;
    this.textures.push(t);
    return t;
  }

  /** Take down the boards whose stretch of wall is cut away: `gone` says whether the part is, at a point. */
  hideCut(gone: (part: string, p: THREE.Vector3) => boolean): void {
    const p = new THREE.Vector3();
    for (const { sign: s, mesh } of this.boards) {
      mesh.visible = ![-1, 1].some(e =>
        gone(s.part, p.set(s.center.x - e * s.facing.y * s.width / 2, s.center.z, -(s.center.y + e * s.facing.x * s.width / 2))));
    }
  }

  /**
   * Write what the screens show now. `pixelsPerMetre` is the size on the
   * glass of a metre at a point (null: behind the eye); `content` a
   * controller's screens (null: dark).
   */
  writeScreens(pixelsPerMetre: (p: Sign3D['center']) => number | null, content: (controllerId: string) => ScreenContent[] | null): void {
    const now = performance.now();
    if (now - this.lastWritten < REWRITE_MS) return;
    this.lastWritten = now;
    const asked = new Map<string, ScreenContent[] | null>();
    for (const b of this.boards) {
      const shows = b.sign.shows;
      if (!shows || !b.canvas || !((pixelsPerMetre(b.sign.center) ?? 0) * b.sign.width > READABLE_PX)) continue;
      let all = asked.get(shows.controllerId);
      if (all === undefined) asked.set(shows.controllerId, all = content(shows.controllerId));
      const mine = all?.[shows.screen] ?? null, key = JSON.stringify(mine);
      if (key === b.written) continue;
      b.written = key;
      drawScreen(b.canvas, mine);
      b.texture!.needsUpdate = true;
    }
  }

  /** The pictures; the meshes go with the model they were made for. */
  dispose(): void {
    for (const t of this.textures) t.dispose();
  }
}

/** The largest type, up to `most`, at which the text fits `width`. */
function fitted(c: CanvasRenderingContext2D, text: string, weight: string, most: number, width: number): number {
  c.font = `${weight} ${most}px ${FONT}`;
  const w = c.measureText(text).width;
  return w > width ? most * width / w : most;
}

function plaquePicture(lines: string[], h: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = PIXELS;
  canvas.height = h;
  const c = canvas.getContext('2d')!;
  c.fillStyle = PLAQUE;
  c.fillRect(0, 0, PIXELS, h);
  c.strokeStyle = PLAQUE_EDGE;
  c.lineWidth = 6;
  c.strokeRect(10, 10, PIXELS - 20, h - 20);
  c.fillStyle = PLAQUE_TEXT;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  const room = h - 50, shares = lines.map((_, i) => i === 0 ? 1.5 : 1), sum = shares.reduce((a, b) => a + b, 0);
  let y = 25;
  lines.forEach((text, i) => {
    const tall = room * shares[i] / sum, weight = i === 0 ? '600' : '400';
    c.font = `${weight} ${fitted(c, text, weight, 0.8 * tall, PIXELS - 60)}px ${FONT}`;
    c.fillText(text, PIXELS / 2, y + tall / 2);
    y += tall;
  });
  return canvas;
}

function drawScreen(canvas: HTMLCanvasElement, content: ScreenContent | null): void {
  const c = canvas.getContext('2d')!, W = canvas.width, H = canvas.height, edge = 24;
  c.fillStyle = content ? SCREEN : '#020304';
  c.fillRect(0, 0, W, H);
  if (!content) return;
  c.textAlign = 'left';
  c.textBaseline = 'middle';
  const foot = content.bar ? 56 : 0;
  const sum = content.lines.reduce((a, l) => a + l.size, 0), unit = Math.min(64, (H - 2 * edge - foot) / sum);
  let y = edge;
  for (const l of content.lines) {
    const tall = unit * l.size;
    c.font = `600 ${fitted(c, l.text, '600', 0.8 * tall, W - 2 * edge)}px ${FONT}`;
    c.fillStyle = TONES[l.tone];
    c.fillText(l.text, edge, y + tall / 2);
    y += tall;
  }
  if (content.bar) {
    const x = (f: number) => edge + f * (W - 2 * edge), top = H - edge - 30;
    c.fillStyle = '#17303d';
    c.fillRect(x(0), top, x(1) - x(0), 26);
    c.fillStyle = TONES.value;
    c.fillRect(x(0), top, x(content.bar.fraction) - x(0), 26);
    c.fillStyle = TONES.warn;
    for (const f of content.bar.limits) c.fillRect(x(f) - 2, top - 7, 4, 40);
  }
}
