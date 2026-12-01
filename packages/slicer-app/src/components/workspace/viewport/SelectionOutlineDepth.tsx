import { createContext, useContext, useLayoutEffect, useMemo, type ReactNode } from 'react';
import { useFBO } from '@react-three/drei';
import * as THREE from 'three';

/** Reuse one depth target across selected volumes. Each outline samples its own
 * visible surface, including when translucent parts overlap in the viewport. */
export function SelectionOutlineDepthProvider({ children }: { children: ReactNode }) {
  const target = useFBO({ depthBuffer: true, type: THREE.UnsignedByteType });
  const pass = useMemo(() => {
    const scene = new THREE.Scene();
    const material = new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide });
    const empty = new THREE.BufferGeometry();
    const surface = new THREE.Mesh(empty, material);
    const projection = new THREE.Matrix4();
    surface.matrixAutoUpdate = false;
    scene.add(surface);
    return {
      texture: target.depthTexture!,
      projection,
      render(gl: THREE.WebGLRenderer, camera: THREE.Camera, source: THREE.BufferGeometry, matrix: THREE.Matrix4) {
        const previous = gl.getRenderTarget();
        const face = gl.getActiveCubeFace();
        const mip = gl.getActiveMipmapLevel();
        surface.geometry = source;
        surface.matrix.copy(matrix);
        surface.matrixWorldNeedsUpdate = true;
        projection.copy(camera.projectionMatrix);
        const autoReset = gl.info.autoReset;
        gl.info.autoReset = false;
        gl.setRenderTarget(target);
        try {
          gl.render(scene, camera);
        } finally {
          gl.info.autoReset = autoReset;
          gl.setRenderTarget(previous, face, mip);
          surface.geometry = empty;
        }
      },
      dispose() { empty.dispose(); material.dispose(); },
    };
  }, [target]);
  useLayoutEffect(() => () => pass.dispose(), [pass]);
  return <DepthContext.Provider value={pass}>{children}</DepthContext.Provider>;
}

type DepthPass = {
  texture: THREE.DepthTexture;
  projection: THREE.Matrix4;
  render(gl: THREE.WebGLRenderer, camera: THREE.Camera, source: THREE.BufferGeometry, matrix: THREE.Matrix4): void;
};
const DepthContext = createContext<DepthPass | null>(null);
export const useSelectionOutlineDepth = () => useContext(DepthContext)!;

/** Use the visible surface depth, as in Orca's DetectSilho, to distinguish
 * exposed silhouettes from internal faces of touching solids. */
export function filterOutlineByDepth(shader: THREE.WebGLProgramParametersWithUniforms, pass: DepthPass) {
  shader.uniforms.outlineDepth = { value: pass.texture };
  shader.uniforms.outlineProjection = { value: pass.projection };
  // Record the direction of drei's pixel extrusion. A cut cap beside a
  // real vertical edge must not borrow that edge's depth break sideways.
  shader.vertexShader = 'varying vec2 outlineDirection;\n' + shader.vertexShader.replace(
    '#include <project_vertex>', `#include <project_vertex>
    vec2 projectedNormal = (projectionMatrix * modelViewMatrix * vec4(normal, 0.0)).xy;
    outlineDirection = projectedNormal / max(length(projectedNormal), 1e-10);`);
  shader.fragmentShader = `
    varying vec2 outlineDirection;
    uniform highp sampler2D outlineDepth;
    uniform mat4 outlineProjection;
    uniform float thickness;
    float surfaceDepth(ivec2 pixel) {
      ivec2 size = textureSize(outlineDepth, 0);
      return texelFetch(outlineDepth, clamp(pixel, ivec2(0), size - 1), 0).r;
    }
    // Window depth is affine on a triangle. Check the full extrusion width:
    // an outline pixel can be three pixels away from the lettering or rim
    // that produced it. Sloped but continuous walls have zero residual.
    float surfaceBend(ivec2 p, ivec2 dir, float d) {
      return abs((surfaceDepth(p + dir) - d) + (surfaceDepth(p - dir) - d));
    }
    bool onSilhouette() {
      ivec2 p = ivec2(gl_FragCoord.xy);
      float d = surfaceDepth(p);
      if (d == 1.0) return true;
      // Project a 0.04 mm view-depth tolerance at this pixel's depth.
      float a = outlineProjection[2][2], b = outlineProjection[3][2];
      float c = outlineProjection[2][3], w = outlineProjection[3][3];
      float slope = a - c * (2.0*d - 1.0);
      float tolerance = 0.02 * slope*slope / abs(a*w - b*c);
      tolerance = max(tolerance, 4.0/16777216.0);
      for (int i = 1; i <= int(ceil(thickness)); ++i) {
        ivec2 offset = ivec2(round(outlineDirection * float(i)));
        if (surfaceBend(p, offset, d) > tolerance) return true;
      }
      return false;
    }
  ` + shader.fragmentShader.replace('#include <clipping_planes_fragment>',
    '#include <clipping_planes_fragment>\nif (!onSilhouette()) discard;');
}
