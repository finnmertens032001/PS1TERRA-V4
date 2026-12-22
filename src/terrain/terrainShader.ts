/**
 * PSX terrain material: quantized satellite tile multiplied with dual-scale procedural
 * grime detail up close, slope-based side-projected cliff rock strata, plus per-chunk R8
 * forest density shader blending:
 * - Close/mid forest floor needle & leaf litter darkening (covers bare ground between trees)
 * - Far-band noisy canopy crowns with self-shadowing, slope relief, and spruce/broadleaf tint
 */

import * as THREE from 'three';
import type { PsxSharedUniforms } from '../style/psxShaderChunks';

export function createTerrainMaterial(
  satTex: THREE.Texture,
  grimeMap: THREE.Texture,
  cliffMap: THREE.Texture,
  shared: PsxSharedUniforms,
  forestDensityMap?: THREE.Texture | null,
  forestCanopyMap?: THREE.Texture | null,
  forestFloorMap?: THREE.Texture | null,
): THREE.MeshLambertMaterial {
  const mat = new THREE.MeshLambertMaterial({
    map: satTex,
    color: 0xffffff,
    vertexColors: true,
    flatShading: false,
  });

  const hasForest = Boolean(forestDensityMap && forestCanopyMap && forestFloorMap);
  mat.customProgramCacheKey = () =>
    hasForest ? 'psx-terrain-v7-forest-redwood4' : 'psx-terrain-v6-redwood4';

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uGrimeMap = { value: grimeMap };
    shader.uniforms.uCliffMap = { value: cliffMap };
    shader.uniforms.uResolution = shared.uResolution;
    shader.uniforms.uSnapEnabled = shared.uSnapEnabled;
    shader.uniforms.uAffineEnabled = shared.uAffineEnabled;
    shader.uniforms.uCloudShadowTex = shared.uCloudShadowTex;
    shader.uniforms.uCloudShadowOffset = shared.uCloudShadowOffset;
    shader.uniforms.uCloudShadowScale = shared.uCloudShadowScale;
    shader.uniforms.uCloudCoverage = shared.uCloudCoverage;
    shader.uniforms.uCloudShadowsOn = shared.uCloudShadowsOn;
    shader.uniforms.uCameraPos = shared.uCameraPos;
    shader.uniforms.uTreeLineM = shared.uTreeLineM;
    shader.uniforms.uBaseElevation = shared.uBaseElevation;
    shader.uniforms.uForestMidRadiusM = shared.uForestMidRadiusM;
    shader.uniforms.uGladeGolden = shared.uGladeGolden;
    shader.uniforms.uGladeCount = shared.uGladeCount;
    shader.uniforms.uGladeCenters = shared.uGladeCenters;
    shader.uniforms.uRedwoodCount = shared.uRedwoodCount;
    shader.uniforms.uRedwoodCenters = shared.uRedwoodCenters;
    if (hasForest) {
      shader.uniforms.uForestDensityMap = { value: forestDensityMap };
      shader.uniforms.uForestCanopyMap = { value: forestCanopyMap };
      shader.uniforms.uForestFloorMap = { value: forestFloorMap };
    }

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform vec2 uResolution;
        uniform float uSnapEnabled;
        varying vec3 vTerrainWorldPos;
        varying vec3 vTerrainWorldNormal;
        varying vec3 vPsxTerrainAffine;`,
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
        vTerrainWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vTerrainWorldNormal = normalize(mat3(modelMatrix) * objectNormal);
        if (uSnapEnabled > 0.5) {
          vec2 grid = max(uResolution * 0.5, vec2(64.0));
          vec4 sn = gl_Position;
          sn.xy = floor((sn.xy / max(sn.w, 0.001)) * grid + 0.5) / grid * sn.w;
          gl_Position = sn;
        }
        vPsxTerrainAffine = vec3(vMapUv * gl_Position.w, gl_Position.w);`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform sampler2D uGrimeMap;
        uniform sampler2D uCliffMap;
        uniform float uAffineEnabled;
        uniform sampler2D uCloudShadowTex;
        uniform vec2 uCloudShadowOffset;
        uniform float uCloudShadowScale;
        uniform float uCloudCoverage;
        uniform float uCloudShadowsOn;
        uniform vec3 uCameraPos;
        uniform float uTreeLineM;
        uniform float uBaseElevation;
        uniform float uForestMidRadiusM;
        uniform float uGladeGolden;
        uniform float uGladeCount;
        uniform vec4 uGladeCenters[4];
        uniform float uRedwoodCount;
        uniform vec4 uRedwoodCenters[4];
        ${hasForest ? 'uniform sampler2D uForestDensityMap;\nuniform sampler2D uForestCanopyMap;\nuniform sampler2D uForestFloorMap;' : ''}
        varying vec3 vTerrainWorldPos;
        varying vec3 vTerrainWorldNormal;
        varying vec3 vPsxTerrainAffine;`,
      )
      .replace(
        '#include <map_fragment>',
        `#ifdef USE_MAP
          vec2 satUv = vMapUv;
          if (uAffineEnabled > 0.5) {
            float invW = 1.0 / max(abs(vPsxTerrainAffine.z), 0.35);
            vec2 aff = vPsxTerrainAffine.xy * invW;
            satUv = mix(vMapUv, aff, 0.45);
          }
          vec4 sampledDiffuseColor = texture2D( map, satUv );
          vec3 grime = texture2D( uGrimeMap, vTerrainWorldPos.xz * 0.045 ).rgb;
          vec3 grimeMicro = texture2D( uGrimeMap, vTerrainWorldPos.xz * 0.22 ).rgb;
          vec3 detail = clamp(grime * grimeMicro * 1.95, vec3(0.55), vec3(1.28));
          sampledDiffuseColor.rgb = max(sampledDiffuseColor.rgb * mix(vec3(1.0), detail, 0.55), vec3(0.035));

          ${
            hasForest
              ? `
          // Per-chunk R8 forest density blending (under-canopy litter near player + crown relief far away)
          float fDen = texture2D(uForestDensityMap, vMapUv).r;
          if (fDen > 0.06) {
            float camDist = length(vTerrainWorldPos - uCameraPos);
            float fSmooth = smoothstep(0.08, 0.72, fDen);
            float elevM = vTerrainWorldPos.y; // mesh heights are already absolute metres
            float altRatio = clamp(elevM / max(uTreeLineM, 100.0), 0.0, 1.2);
            float coniferMix = smoothstep(0.32, 0.62, altRatio);

            // Near/mid forest floor needle & leaf litter + canopy occlusion darkening
            vec3 floorTex = texture2D(uForestFloorMap, vTerrainWorldPos.xz * 0.075).rgb;
            vec3 litterTint = mix(vec3(1.05, 0.96, 0.84), vec3(0.76, 0.84, 0.72), coniferMix);
            vec3 forestGround = floorTex * litterTint;
            float nearFloorBlend = fSmooth * 0.72 * (1.0 - smoothstep(uForestMidRadiusM * 0.65, uForestMidRadiusM * 1.05, camDist));
            sampledDiffuseColor.rgb = mix(sampledDiffuseColor.rgb, forestGround, nearFloorBlend);
            // Under-canopy ground darkening (acts as forest-wide soft occlusion)
            sampledDiffuseColor.rgb *= mix(1.0, 0.60, fSmooth * (1.0 - smoothstep(uForestMidRadiusM * 0.75, uForestMidRadiusM * 1.15, camDist)));

            // Far canopy crown texture with slope fake-relief & spruce vs broadleaf tint
            float farCanopyStart = max(240.0, uForestMidRadiusM * 0.58);
            float farBlend = smoothstep(farCanopyStart, uForestMidRadiusM * 1.08, camDist) * fSmooth;
            if (farBlend > 0.01) {
              vec3 canopyA = texture2D(uForestCanopyMap, vTerrainWorldPos.xz * 0.019).rgb;
              vec3 canopyB = texture2D(uForestCanopyMap, vTerrainWorldPos.xz * 0.0085 + vec2(0.37, 0.61)).rgb;
              vec3 canopy = canopyA * 0.68 + canopyB * 0.32;
              vec3 speciesTint = mix(vec3(1.06, 1.12, 0.88), vec3(0.72, 0.86, 0.76), coniferMix);
              // Subtle vertical crown relief along slope aspect + shaded gullies
              float slopeRelief = clamp(0.84 + vTerrainWorldNormal.x * 0.16 - vTerrainWorldNormal.z * 0.22, 0.66, 1.16);
              vec3 farForestCol = canopy * speciesTint * slopeRelief;
              sampledDiffuseColor.rgb = mix(sampledDiffuseColor.rgb, farForestCol, farBlend * 0.90);
            }
          }
          `
              : ''
          }

          // Side-projected cracked cliff rock on steep faces (prevents stretched satellite UVs)
          float slope = 1.0 - clamp(vTerrainWorldNormal.y, 0.0, 1.0);
          float cliffMask = smoothstep(0.16, 0.36, slope);
          if (cliffMask > 0.01) {
            vec3 nAbs = abs(vTerrainWorldNormal);
            vec2 cliffUv = (nAbs.x > nAbs.z)
              ? vTerrainWorldPos.zy * 0.032
              : vTerrainWorldPos.xy * 0.032;
            vec3 cliffCol = texture2D(uCliffMap, cliffUv).rgb;
            cliffCol *= mix(vec3(1.0), sampledDiffuseColor.rgb * 1.55 + vec3(0.18), 0.25);
            sampledDiffuseColor.rgb = mix(sampledDiffuseColor.rgb, cliffCol, cliffMask);
          }

          // Subtle moving ground cloud shadow multiply matching the sky cloud plane
          if (uCloudShadowsOn > 0.5) {
            vec2 cUv = vTerrainWorldPos.xz * uCloudShadowScale + uCloudShadowOffset;
            float cDen = texture2D(uCloudShadowTex, cUv).r;
            float cThresh = mix(0.76, 0.24, clamp(uCloudCoverage, 0.0, 1.0));
            float cMask = smoothstep(cThresh, cThresh + 0.22, cDen);
            sampledDiffuseColor.rgb *= mix(1.0, 0.80, cMask);
          }

          if (uGladeGolden > 0.005 && uGladeCount > 0.5 && cliffMask < 0.35) {
            float gClear = 0.0;
            float gRim = 0.0;
            for (int gi = 0; gi < 4; gi++) {
              vec4 g = uGladeCenters[gi];
              if (g.w < 0.5) continue;
              float nd = length(vTerrainWorldPos.xz - g.xy) / max(12.0, g.z);
              gClear = max(gClear, 1.0 - smoothstep(0.60, 1.08, nd));
              gRim = max(gRim, smoothstep(0.62, 0.94, nd) * (1.0 - smoothstep(1.06, 1.46, nd)));
            }
            if (gClear > 0.01 || gRim > 0.01) {
              float mPatch = sin(vTerrainWorldPos.x * 0.075) * cos(vTerrainWorldPos.z * 0.071) * 0.5 + 0.5;
              vec3 gladeGrass = mix(vec3(0.46, 0.66, 0.16), vec3(0.76, 0.78, 0.22), mPatch);
              vec3 warmLeafBed = vec3(0.68, 0.42, 0.14);
              sampledDiffuseColor.rgb = mix(sampledDiffuseColor.rgb, gladeGrass, gClear * uGladeGolden * 0.72);
              sampledDiffuseColor.rgb = mix(sampledDiffuseColor.rgb, warmLeafBed, gRim * uGladeGolden * 0.44);
            }
          }

          if (uRedwoodCount > 0.5 && cliffMask < 0.35) {
            float rwFloor = 0.0;
            for (int ri = 0; ri < 4; ri++) {
              vec4 rw = uRedwoodCenters[ri];
              if (rw.w < 0.5) continue;
              float nd = length(vTerrainWorldPos.xz - rw.xy) / max(18.0, rw.z);
              rwFloor = max(rwFloor, 1.0 - smoothstep(0.72, 1.18, nd));
            }
            if (rwFloor > 0.01) {
              float fernPatch = sin(vTerrainWorldPos.x * 0.068) * cos(vTerrainWorldPos.z * 0.062) * 0.5 + 0.5;
              float mossMask = smoothstep(0.46, 0.78, fernPatch);
              vec3 rwCol = mix(vec3(0.44, 0.26, 0.14), vec3(0.24, 0.46, 0.15), mossMask * 0.68);
              sampledDiffuseColor.rgb = mix(sampledDiffuseColor.rgb, rwCol, rwFloor * 0.80);
            }
          }

          diffuseColor *= sampledDiffuseColor;
        #endif`,
      );
  };

  return mat;
}
