/**
 * From the 3D scene to the screen: the scene is drawn in linear light into
 * an off-screen picture, contact shading is worked out from that picture's
 * own depth, and the two are put together, tone mapped and shown.
 *
 * Only view3d.ts imports this (it pulls in three.js).
 *
 * WHY NOT THREE'S OWN PASS. three.js ships ambient-occlusion passes, but they
 * redraw the scene with a plain material to get its depth and normals. That
 * redraw knows nothing of our cutaway (a discard in each part's shader), so
 * it would shade the picture as if every shell were closed. They also expect
 * an ordinary depth buffer and ours is logarithmic. This one reads the depth
 * of the picture actually drawn, so whatever is on screen is what it shades.
 *
 * CONTACT SHADING (ambient occlusion) darkens a point by how much of its sky
 * nearby surfaces cover: corners, the foot of a vessel, the gap behind a
 * pipe. The method is McGuire's scalable ambient obscurance: for samples on
 * a spiral round the pixel, each sampled point above the surface's tangent
 * plane adds shade, less the further off it is. The normal comes from the
 * depth too. The radius is a fixed share of the distance to the point, so it
 * covers the same patch of screen whether a whole site or one valve fills it.
 *
 * It costs fill rate, so it all happens at half resolution: the depth is
 * first turned into distances there (one in four pixels), the shade sampled
 * from those with a 4x4 pattern of spiral rotations, and averaged over 4x4
 * (which removes the pattern exactly). Each full pixel then takes the nearest
 * four. Both averages leave out neighbours at a different distance, so shade
 * does not leak across an outline.
 *
 * TONE MAPPING is Khronos PBR Neutral, made to leave colours alone below its
 * highlight range: the parts' fluid colours have to match the legend.
 */
import * as THREE from 'three';

/** Contact shading reaches this share of the distance from the eye to the point. */
const AO_RADIUS = 0.06;
/** How dark full cover gets: a factor on the summed cover. */
const AO_STRENGTH = 2.4;
/** Cover within this angle of the tangent plane (its sine) is ignored: a round wall is drawn with 48 flat facets, 7.5 degrees apart (0.13). */
const AO_BIAS = 0.14;
const AO_SAMPLES = 10;
/** Turns the sample spiral makes: prime to the sample count, so samples do not line up in arms. */
const AO_TURNS = 3;
/** Neighbours whose distance differs by more than this share are across an outline, and not averaged. */
const AO_EDGE = 0.02;
const MSAA_SAMPLES = 4;

const SCREEN_VERT = /* glsl */`
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

/** Distances past this are sky (half floats reach 65504). */
const SKY_DIST = '60000.0';

/** Distance along the view axis back out of three's logarithmic depth (logdepthbuf_fragment: log2(1 + w) / log2(1 + far)). */
const DEPTH_GLSL = /* glsl */`
uniform highp sampler2D tDepth;
uniform float uLogFar;
float axialAt(ivec2 p) {
  float d = texelFetch(tDepth, p, 0).r;
  return d >= 1.0 ? ${SKY_DIST} : exp2(d * uLogFar) - 1.0;
}
`;

const DIST_FRAG = /* glsl */`
${DEPTH_GLSL}
void main() {
  gl_FragColor = vec4(axialAt(min(ivec2(gl_FragCoord.xy) * 2, textureSize(tDepth, 0) - 1)), 0.0, 0.0, 1.0);
}
`;

const AO_FRAG = /* glsl */`
uniform highp sampler2D tDist;
uniform vec4 uRay;   // a half-resolution pixel's view ray at unit distance: xy = offset, zw = step per pixel
uniform float uPixelsPerRadian;   // half-resolution pixels per unit of (offset / distance)

vec3 pointAt(ivec2 p) {
  return vec3(uRay.xy + uRay.zw * vec2(p), -1.0) * texelFetch(tDist, p, 0).r;
}

void main() {
  ivec2 size = textureSize(tDist, 0);
  ivec2 here = ivec2(gl_FragCoord.xy);
  float dist = texelFetch(tDist, here, 0).r;
  if (dist >= ${SKY_DIST}) { gl_FragColor = vec4(1.0, dist, 0.0, 1.0); return; }
  vec3 P = pointAt(here);
  // The normal from the neighbours on whichever side is nearer in depth, so an outline does not bend it
  vec3 r = pointAt(min(here + ivec2(1, 0), size - 1)) - P, l = P - pointAt(max(here - ivec2(1, 0), ivec2(0)));
  vec3 u = pointAt(min(here + ivec2(0, 1), size - 1)) - P, d = P - pointAt(max(here - ivec2(0, 1), ivec2(0)));
  bool useL = here.x == size.x - 1 || (here.x > 0 && abs(l.z) < abs(r.z));
  bool useD = here.y == size.y - 1 || (here.y > 0 && abs(d.z) < abs(u.z));
  vec3 N = normalize(cross(useL ? l : r, useD ? d : u));

  float R = ${AO_RADIUS.toFixed(4)} * dist;
  float R2 = R * R;
  float pxR = ${AO_RADIUS.toFixed(4)} * uPixelsPerRadian;
  ivec2 cell = here & 3;
  float turn = float((cell.x * 4 + cell.y * 7 + (cell.x ^ cell.y) * 5) & 15) / 16.0 * 6.2831853;
  float sum = 0.0;
  for (int i = 0; i < ${AO_SAMPLES}; i++) {
    float a = (float(i) + 0.5) / float(${AO_SAMPLES});
    float ang = a * ${(AO_TURNS * 2 * Math.PI).toFixed(5)} + turn;
    ivec2 q = here + ivec2(a * pxR * vec2(cos(ang), sin(ang)));
    if (any(lessThan(q, ivec2(0))) || any(greaterThanEqual(q, size))) continue;
    vec3 v = pointAt(q) - P;
    float vv = dot(v, v);
    float f = max(1.0 - vv / R2, 0.0);
    sum += f * f * f * max(dot(v, N) / sqrt(vv + 1e-6 * R2) - ${AO_BIAS.toFixed(3)}, 0.0);
  }
  gl_FragColor = vec4(1.0 - min(${(AO_STRENGTH * 3).toFixed(3)} * sum / float(${AO_SAMPLES}), 1.0), dist, 0.0, 1.0);
}
`;

/** Average n x n shade texels from 'first' on, those at distance 'dist' only; with none (a line a pixel wide) no shade is known, so none is put. */
const AVERAGE_GLSL = /* glsl */`
uniform highp sampler2D tAO;
float shadeAt(ivec2 first, int n, float dist) {
  ivec2 last = textureSize(tAO, 0) - 1;
  float sum = 0.0, weight = 0.0;
  for (int j = 0; j < n; j++) for (int i = 0; i < n; i++) {
    vec2 s = texelFetch(tAO, clamp(first + ivec2(i, j), ivec2(0), last), 0).rg;
    float w = max(1.0 - abs(s.g - dist) / (${AO_EDGE.toFixed(3)} * dist), 0.0);
    sum += s.r * w; weight += w;
  }
  return weight > 0.0 ? sum / weight : 1.0;
}
`;

const BLUR_FRAG = /* glsl */`
${AVERAGE_GLSL}
void main() {
  ivec2 here = ivec2(gl_FragCoord.xy);
  float dist = texelFetch(tAO, here, 0).g;
  gl_FragColor = vec4(shadeAt(here - 1, 4, dist), dist, 0.0, 1.0);
}
`;

const SHOW_FRAG = /* glsl */`
${DEPTH_GLSL}
${AVERAGE_GLSL}
uniform sampler2D tColor;
uniform bool uShade;
uniform vec2 uHaze;   // the fog's near and far: haze lies in front of the shade
void main() {
  ivec2 here = ivec2(gl_FragCoord.xy);
  vec3 c = texelFetch(tColor, here, 0).rgb;
  if (uShade) {
    float dist = axialAt(here);
    if (dist < uHaze.y) c *= mix(shadeAt(here / 2, 2, dist), 1.0, smoothstep(uHaze.x, uHaze.y, dist));
  }
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class Picture {
  /** Is contact shading on? */
  public contactShading = true;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly sceneTarget: THREE.WebGLRenderTarget;
  private readonly distTarget: THREE.WebGLRenderTarget;
  private readonly aoTarget: THREE.WebGLRenderTarget;
  private readonly blurTarget: THREE.WebGLRenderTarget;
  private readonly distMaterial: THREE.ShaderMaterial;
  private readonly aoMaterial: THREE.ShaderMaterial;
  private readonly blurMaterial: THREE.ShaderMaterial;
  private readonly showMaterial: THREE.ShaderMaterial;
  private readonly quad: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly quadScene = new THREE.Scene();
  private readonly quadCamera = new THREE.Camera();
  private readonly size = new THREE.Vector2();

  constructor(renderer: THREE.WebGLRenderer) {
    this.renderer = renderer;
    if (!renderer.extensions.has('EXT_color_buffer_float')) {
      throw new Error('3D view: this browser\'s WebGL cannot draw to floating-point pictures (EXT_color_buffer_float), which the lighting needs.');
    }
    renderer.toneMapping = THREE.NeutralToneMapping;   // three applies it on the way to the screen only
    this.sceneTarget = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType, samples: MSAA_SAMPLES,
      depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType),
    });
    const half = (format: THREE.PixelFormat, type: THREE.TextureDataType) => new THREE.WebGLRenderTarget(1, 1, {
      type, format, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
    });
    this.distTarget = half(THREE.RedFormat, THREE.FloatType);
    this.aoTarget = half(THREE.RGFormat, THREE.HalfFloatType);
    this.blurTarget = half(THREE.RGFormat, THREE.HalfFloatType);
    const logFar = { value: 1 };
    const depth = { tDepth: { value: this.sceneTarget.depthTexture }, uLogFar: logFar };
    const pass = (fragmentShader: string, uniforms: Record<string, THREE.IUniform>) => new THREE.ShaderMaterial({
      vertexShader: SCREEN_VERT, fragmentShader, uniforms, depthTest: false, depthWrite: false, blending: THREE.NoBlending,
    });
    this.distMaterial = pass(DIST_FRAG, { ...depth });
    this.aoMaterial = pass(AO_FRAG, {
      tDist: { value: this.distTarget.texture }, uRay: { value: new THREE.Vector4() }, uPixelsPerRadian: { value: 1 },
    });
    this.blurMaterial = pass(BLUR_FRAG, { tAO: { value: this.aoTarget.texture } });
    this.showMaterial = pass(SHOW_FRAG, {
      ...depth, tColor: { value: this.sceneTarget.texture }, tAO: { value: this.blurTarget.texture },
      uShade: { value: true }, uHaze: { value: new THREE.Vector2(1, 2) },
    });
    // One triangle over the whole screen
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    this.quad = new THREE.Mesh(g, this.showMaterial);
    this.quad.frustumCulled = false;
    this.quadScene.add(this.quad);
  }

  /** Match the renderer's drawing buffer. */
  resize(): void {
    this.renderer.getDrawingBufferSize(this.size);
    const w = this.size.x, h = this.size.y;
    this.sceneTarget.setSize(w, h);
    for (const t of [this.distTarget, this.aoTarget, this.blurTarget]) t.setSize(Math.ceil(w / 2), Math.ceil(h / 2));
  }

  render(scene: THREE.Scene, camera: THREE.PerspectiveCamera): void {
    const r = this.renderer;
    this.sceneTarget.resolveDepthBuffer = this.contactShading;   // only the shading reads the depth
    r.setRenderTarget(this.sceneTarget);
    r.render(scene, camera);
    const show = this.showMaterial.uniforms;
    show.uLogFar.value = Math.log2(camera.far + 1);   // shared with the distance pass
    show.uShade.value = this.contactShading;
    if (scene.fog instanceof THREE.Fog) show.uHaze.value.set(scene.fog.near, scene.fog.far);
    if (this.contactShading) {
      const u = this.aoMaterial.uniforms;
      // Half pixel p was read at full pixel 2p: its ndc is (2p + 0.5) / size * 2 - 1, and the ray (ndc + P[8,9]) / P[0,5]
      const e = camera.projectionMatrix.elements, w = this.sceneTarget.width, h = this.sceneTarget.height;
      u.uRay.value.set((1 / w - 1 + e[8]) / e[0], (1 / h - 1 + e[9]) / e[5], 4 / w / e[0], 4 / h / e[5]);
      u.uPixelsPerRadian.value = e[5] * h / 4;
      this.draw(this.distMaterial, this.distTarget);
      this.draw(this.aoMaterial, this.aoTarget);
      this.draw(this.blurMaterial, this.blurTarget);
    }
    this.draw(this.showMaterial, null);
  }

  private draw(material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null): void {
    this.quad.material = material;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.quadScene, this.quadCamera);
  }

  dispose(): void {
    this.sceneTarget.depthTexture?.dispose();
    this.sceneTarget.dispose();
    for (const t of [this.distTarget, this.aoTarget, this.blurTarget]) t.dispose();
    for (const m of [this.distMaterial, this.aoMaterial, this.blurMaterial, this.showMaterial]) m.dispose();
    this.quad.geometry.dispose();
  }
}
