export const BIT_COUNT = 25;
export const BIT_SHADER_COUNT = BIT_COUNT * 2;
export const SHADERS_PER_SLOT = 1 + BIT_SHADER_COUNT;
export const MAX_GENERATIONS = 64;
export const MAX_YEAR_OFFSET_SEC = 366 * 86_400;
export const WRITE_BATCH_SIZE = 6;

const PREVIEW_SHADER_ID = -1;
const CALIBRATION_ID_BASE = 1_000_000_000;
const CALIBRATION_ID_SPAN = 1_000_000_000;
const EARLY_EXIT_MIN_COLD_CONFIRMED = 2;
const EARLY_EXIT_MAX_WARM_POS = 0.32;

const vertexSource = /* glsl */ `#version 300 es
void main() {
  vec2 position = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(position * 2.0 - 1.0, 0.0, 1.0);
}
`;

const warmupSource = /* glsl */ `#version 300 es
precision highp float;
out vec4 color;
void main() {
  color = vec4(0.0, 0.0, 0.0, 1.0);
}
`;

export function getCurrentEpoch() {
  const year = new Date().getUTCFullYear();
  const epochUnixSec = Math.floor(Date.UTC(year, 0, 1) / 1000);
  return { year, epochUnixSec };
}

export function getCurrentOffsetSec(epochUnixSec) {
  return Math.max(0, Math.floor(Date.now() / 1000) - epochUnixSec);
}

export function isValidOffsetSec(offsetSec, epochUnixSec) {
  if (!Number.isInteger(offsetSec) || offsetSec < 0 || offsetSec >= MAX_YEAR_OFFSET_SEC) {
    return false;
  }
  const nowOffset = getCurrentOffsetSec(epochUnixSec);
  // Allow small clock skew (+120s) while rejecting corrupted upper bits.
  return offsetSec <= nowOffset + 120;
}

export function markerShaderId(generation) {
  return generation * SHADERS_PER_SLOT;
}

export function bitShaderId(generation, bitIndex, bitValue) {
  return generation * SHADERS_PER_SLOT + 1 + bitIndex * 2 + bitValue;
}

export function bitsFromOffset(offsetSec) {
  const bits = [];
  for (let bitIndex = 0; bitIndex < BIT_COUNT; bitIndex++) {
    bits.push(((offsetSec >> bitIndex) & 1) === 1 ? 1 : 0);
  }
  return bits;
}

export function offsetToWriteSpecs(generation, offsetSec) {
  const specs = [];
  for (let bitIndex = 0; bitIndex < BIT_COUNT; bitIndex++) {
    const bit = ((offsetSec >> bitIndex) & 1) === 1 ? 1 : 0;
    specs.push({
      bitIndex,
      bit,
      shaderId: bitShaderId(generation, bitIndex, bit),
    });
  }
  return specs;
}

export function allSlotBitShaderIds(generation) {
  const ids = [];
  for (let bitIndex = 0; bitIndex < BIT_COUNT; bitIndex++) {
    ids.push(bitShaderId(generation, bitIndex, 0));
    ids.push(bitShaderId(generation, bitIndex, 1));
  }
  return ids;
}

function mix32(value) {
  let x = value | 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
}

function seedFromId(id, epochYear) {
  const mixedA = mix32((id ^ Math.imul(epochYear, 0x9e3779b1)) | 0);
  const mixedB = mix32((Math.imul(id + 1, 0x85ebca6b) ^ Math.imul(epochYear + 7, 0x27d4eb2d)) | 0);
  const seedX = 0.25 + (mixedA / 4_294_967_296) * 4.5;
  const seedY = 0.25 + (mixedB / 4_294_967_296) * 4.5;
  return [seedX, seedY];
}

function randomCalibrationId() {
  const [raw = 0] = crypto.getRandomValues(new Uint32Array(1));
  return CALIBRATION_ID_BASE + (raw % CALIBRATION_ID_SPAN);
}

/**
 * Deterministically builds a GLSL ES 3.00 fragment shader for any integer ID.
 * The shader is compile-heavy (rich raymarching + normals + shading AST) yet
 * draw-light during probing because probes pass maxSteps = 1 on a 1x1 viewport.
 */
export function shaderSourceFromId(id, epochYear) {
  const [seedX, seedY] = seedFromId(id, epochYear);
  const seed = `${seedX.toFixed(7)}, ${seedY.toFixed(7)}`;

  return /* glsl */ `#version 300 es
precision highp float;
uniform vec2 resolution;
uniform int maxSteps;
out vec4 color;

const int shaderId = ${id};
const int shaderEpochYear = ${epochYear};
const vec2 seed = vec2(${seed});
const mat2 tilt = mat2(0.73, -0.68, 0.68, 0.73);
const mat2 roll = mat2(0.92, 0.392, -0.392, 0.92);

vec3 objectSpace(vec3 p) {
  p.xy = roll * p.xy;
  p.yz = tilt * p.yz;
  return p;
}

float surface(vec3 p) {
  vec3 q = objectSpace(p);
  float idBias = float(shaderId & 1023) * 0.000017 + float(shaderEpochYear & 255) * 0.000011;
  float ring = length(q.xz) - 0.96;
  float angle = atan(q.z, q.x);
  float rib = sin(angle * 5.0 + q.y * 6.0 + seed.x + idBias);
  float tube = 0.34 + 0.079 * rib + 0.048 * cos(angle * 3.0 - seed.y);
  return length(vec2(ring, q.y)) - tube;
}

vec3 normalAt(vec3 p) {
  vec2 e = vec2(0.0014, 0.0);
  return normalize(vec3(
    surface(p + e.xyy) - surface(p - e.xyy),
    surface(p + e.yxy) - surface(p - e.yxy),
    surface(p + e.yyx) - surface(p - e.yyx)
  ));
}

vec3 background(vec2 uv) {
  float idPhase = float(shaderId & 255) * 0.00023;
  vec2 grid = abs(fract(uv * 21.0 + 0.5 + idPhase) - 0.5);
  float dots = 1.0 - smoothstep(0.035, 0.098, length(grid));
  float halo = exp(-1.55 * dot(uv, uv));
  float side = exp(-3.3 * dot(uv + vec2(0.47, 0.17), uv + vec2(0.47, 0.17)));
  return vec3(0.044, 0.031, 0.077)
    + halo * vec3(0.076, 0.031, 0.126)
    + side * vec3(0.071, 0.02, 0.079)
    + dots * vec3(0.074, 0.054, 0.102)
    + vec3(seed.x, seed.y, idPhase) * 0.0001;
}

void main() {
  vec2 uv = (2.0 * gl_FragCoord.xy - resolution) / max(resolution.y, 1.0);
  vec3 outputColor = background(uv);
  vec3 origin = vec3(0.0, 0.0, 4.7);
  vec3 direction = normalize(vec3(uv, -2.95));
  float travel = 2.9;
  bool hit = false;

  for (int step = 0; step < 72; step++) {
    if (step >= maxSteps) break;
    float distanceToSurface = surface(origin + direction * travel);
    if (distanceToSurface < 0.0017) {
      hit = true;
      break;
    }
    travel += distanceToSurface * 0.69;
    if (travel > 6.4) break;
  }

  if (hit) {
    vec3 point = origin + direction * travel;
    vec3 normal = normalAt(point);
    vec3 q = objectSpace(point);
    float ringAngle = atan(q.z, q.x);
    float tubeAngle = atan(q.y, length(q.xz) - 0.96);
    float groovePhase = 29.0 * tubeAngle + 9.0 * ringAngle
      + sin(ringAngle * 7.0 + seed.y) * 2.4;
    float stripe = 0.5 + 0.5 * cos(groovePhase);
    float antiAlias = clamp(fwidth(groovePhase) * 0.25, 0.05, 0.43);
    float thread = smoothstep(0.72 - antiAlias, 0.72 + antiAlias, stripe);
    float weave = 0.52 + 0.16 * sin(ringAngle * 13.0 - tubeAngle * 5.0)
      + 0.11 * sin(ringAngle * 21.0 + tubeAngle * 8.0)
      + 0.07 * sin(ringAngle * 34.0 - tubeAngle * 13.0);
    vec3 light = normalize(vec3(-0.65, 0.9, 0.88));
    float diffuse = max(dot(normal, light), 0.0);
    float rim = pow(1.0 - max(dot(normal, -direction), 0.0), 2.5);
    float specular = pow(max(dot(normal, normalize(light - direction)), 0.0), 24.0);
    float tint = smoothstep(-0.58, 0.93, q.x + 0.35 * q.z);
    vec3 violet = vec3(0.54, 0.30, 0.98);
    vec3 pink = vec3(1.0, 0.37, 0.72);
    vec3 pigment = mix(violet, pink, tint);
    outputColor = pigment * (0.17 + 0.50 * diffuse) * (0.63 + 0.52 * weave);
    outputColor += pigment * thread * (0.11 + 0.24 * diffuse + 0.30 * rim);
    outputColor += vec3(0.69, 0.52, 1.0) * (0.23 * rim + 0.37 * specular);
  }

  color = vec4(outputColor, 1.0);
}
`;
}

function nextTick() {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

function startProgramBuild(gl, fragmentSource) {
  const program = gl.createProgram();
  const vertexShader = gl.createShader(gl.VERTEX_SHADER);
  const fragmentShader = gl.createShader(gl.FRAGMENT_SHADER);

  if (!program || !vertexShader || !fragmentShader) {
    gl.deleteShader(vertexShader);
    gl.deleteShader(fragmentShader);
    gl.deleteProgram(program);
    throw new Error("WebGL 2 не смог создать шейдерную программу.");
  }

  gl.shaderSource(vertexShader, vertexSource);
  gl.shaderSource(fragmentShader, fragmentSource);
  gl.compileShader(vertexShader);
  gl.compileShader(fragmentShader);
  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.linkProgram(program);

  return { program, vertexShader, fragmentShader };
}

function verifyProgramLinked(gl, handle) {
  if (!gl.getProgramParameter(handle.program, gl.LINK_STATUS)) {
    const log = [
      gl.getProgramInfoLog(handle.program),
      gl.getShaderInfoLog(handle.vertexShader),
      gl.getShaderInfoLog(handle.fragmentShader),
    ]
      .filter(Boolean)
      .join("\n");
    throw new Error(log || "Не удалось собрать шейдерную программу.");
  }
}

function destroyProgramHandle(gl, handle) {
  if (!handle) return;
  gl.deleteShader(handle.vertexShader);
  gl.deleteShader(handle.fragmentShader);
  gl.deleteProgram(handle.program);
}

function drawProgram(gl, program, width, height, maxSteps) {
  gl.useProgram(program);
  gl.viewport(0, 0, width, height);
  const resolutionLoc = gl.getUniformLocation(program, "resolution");
  if (resolutionLoc !== null) {
    gl.uniform2f(resolutionLoc, width, height);
  }
  const maxStepsLoc = gl.getUniformLocation(program, "maxSteps");
  if (maxStepsLoc !== null) {
    gl.uniform1i(maxStepsLoc, maxSteps);
  }
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

function sampleFragmentSource(gl, fragmentSource) {
  const started = performance.now();
  const handle = startProgramBuild(gl, fragmentSource);

  try {
    verifyProgramLinked(gl, handle);
    const linked = performance.now();

    // Probe executes 1x1 pixel with maxSteps = 1 so draw time stays near zero
    // while the compiler still processes the full shader AST and caches the binary.
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, 1, 1);
    drawProgram(gl, handle.program, 1, 1, 1);
    gl.finish();
    const finished = performance.now();

    if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) {
      throw new Error("WebGL 2 не завершил пробный кадр.");
    }
    return {
      buildMs: linked - started,
      totalMs: finished - started,
    };
  } finally {
    gl.useProgram(null);
    gl.disable(gl.SCISSOR_TEST);
    destroyProgramHandle(gl, handle);
  }
}

function fastestTiming(timings) {
  return timings.reduce((best, current) => (current.totalMs < best.totalMs ? current : best));
}

export function classifyTiming(ms, calibration) {
  if (!calibration || !calibration.distinguishable || calibration.gapMs <= 0) {
    return { state: "uncertain", position: 0.5 };
  }
  const position = (ms - calibration.warm.totalMs) / calibration.gapMs;
  if (position <= 0.38) return { state: "warm", position };
  if (position >= 0.62) return { state: "cold", position };
  return { state: "uncertain", position };
}

export function classifyBitPair(bitIndex, zero, one, calibration) {
  const fastMs = Math.min(zero.totalMs, one.totalMs);
  const slowMs = Math.max(zero.totalMs, one.totalMs);
  const diffMs = slowMs - fastMs;
  const gap = calibration.gapMs;
  const warmMs = calibration.warm.totalMs;

  if (!calibration.distinguishable || gap <= 0) {
    return { bitIndex, zero, one, bit: null, status: "uncertain", diffMs };
  }

  const fastPos = (fastMs - warmMs) / gap;
  const slowPos = (slowMs - warmMs) / gap;
  const winner = zero.totalMs < one.totalMs ? 0 : 1;

  if (fastPos <= 0.42 && slowPos >= 0.58 && diffMs >= Math.max(1, gap * 0.35)) {
    return { bitIndex, zero, one, bit: winner, status: "decoded", diffMs };
  }

  if (fastPos <= 0.46 && slowPos >= 0.46 && diffMs >= Math.max(1, gap * 0.22)) {
    return { bitIndex, zero, one, bit: winner, status: "weak", diffMs };
  }

  if (slowPos <= 0.46) {
    return { bitIndex, zero, one, bit: null, status: "both-warm", diffMs };
  }

  if (fastPos >= 0.54) {
    return { bitIndex, zero, one, bit: null, status: "both-cold", diffMs };
  }

  return { bitIndex, zero, one, bit: null, status: "uncertain", diffMs };
}

/**
 * Creates a shader-cache engine centered around a single primitive:
 *   probeShader(id) -> compiles/runs shader #id and reports whether it hit GPU cache.
 */
export function createShaderCache(gl, epochYear) {
  const parallelExt = gl.getExtension("KHR_parallel_shader_compile");
  let calibration = null;

  function sampleById(id) {
    return sampleFragmentSource(gl, shaderSourceFromId(id, epochYear));
  }

  async function calibrate(onProgress) {
    onProgress?.({ phase: "calibrate", label: "Прогрев контекста WebGL 2…", current: 1, total: 4 });
    await nextTick();
    sampleFragmentSource(gl, warmupSource);

    onProgress?.({ phase: "calibrate", label: "Прогрев компилятора шейдеров…", current: 2, total: 4 });
    await nextTick();
    const prime = sampleById(randomCalibrationId());

    onProgress?.({ phase: "calibrate", label: "Замер контрольного кэша (холодный / тёплый)…", current: 3, total: 4 });
    await nextTick();
    const idA = randomCalibrationId();
    const coldA = sampleById(idA);
    await nextTick();
    const warmA = sampleById(idA);

    await nextTick();
    const idB = randomCalibrationId();
    const coldB = sampleById(idB);
    await nextTick();
    const warmB1 = sampleById(idB);
    const warmB2 = sampleById(idB);

    const cold = fastestTiming([coldA, coldB]);
    const warm = fastestTiming([warmA, warmB1, warmB2]);
    const gapMs = cold.totalMs - warm.totalMs;
    const distinguishable = gapMs >= Math.max(1, cold.totalMs * 0.25);

    calibration = { prime, cold, warm, gapMs, distinguishable };
    onProgress?.({ phase: "calibrate", label: "Калибровка завершена", current: 4, total: 4 });
    return calibration;
  }

  /**
   * Core primitive: generates shader from integer `id`, compiles & executes 1x1,
   * and determines whether it was already present in the GPU shader cache.
   */
  function probeShader(id) {
    const timing = sampleById(id);
    const { state, position } = classifyTiming(timing.totalMs, calibration);
    return {
      id,
      cached: state === "warm",
      state,
      position,
      buildMs: timing.buildMs,
      totalMs: timing.totalMs,
    };
  }

  /**
   * Compiles and draws a list of shader IDs in parallel batches (used for writes
   * where individual per-shader timing isn't needed).
   */
  async function writeShaders(ids, onProgress) {
    const startedAll = performance.now();
    const items = [];

    for (let offset = 0; offset < ids.length; offset += WRITE_BATCH_SIZE) {
      const chunk = ids.slice(offset, offset + WRITE_BATCH_SIZE);
      const batchStart = performance.now();
      const pending = [];

      try {
        // Queue compile + link for the full batch so browser worker threads run in parallel.
        for (const id of chunk) {
          pending.push({ id, handle: startProgramBuild(gl, shaderSourceFromId(id, epochYear)) });
        }

        if (parallelExt) {
          while (
            pending.some(
              (entry) => !gl.getProgramParameter(entry.handle.program, parallelExt.COMPLETION_STATUS_KHR),
            )
          ) {
            await nextTick();
          }
        }

        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(0, 0, 1, 1);
        for (const entry of pending) {
          verifyProgramLinked(gl, entry.handle);
          drawProgram(gl, entry.handle.program, 1, 1, 1);
        }
        gl.finish();

        if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) {
          throw new Error("WebGL 2 не завершил пакетную запись шейдеров.");
        }
      } finally {
        gl.useProgram(null);
        gl.disable(gl.SCISSOR_TEST);
        for (const entry of pending) {
          destroyProgramHandle(gl, entry.handle);
        }
      }

      const batchMs = performance.now() - batchStart;
      const avgMs = batchMs / chunk.length;
      for (const id of chunk) {
        items.push({ id, batchMs, avgMs });
      }

      const completed = Math.min(offset + chunk.length, ids.length);
      onProgress?.({ completed, total: ids.length, batchMs });
      await nextTick();
    }

    return {
      totalMs: performance.now() - startedAll,
      parallelSupported: Boolean(parallelExt),
      batchSize: WRITE_BATCH_SIZE,
      count: ids.length,
      items,
    };
  }

  function drawPreview() {
    const handle = startProgramBuild(gl, shaderSourceFromId(PREVIEW_SHADER_ID, epochYear));
    try {
      verifyProgramLinked(gl, handle);
      gl.disable(gl.SCISSOR_TEST);
      drawProgram(gl, handle.program, gl.drawingBufferWidth, gl.drawingBufferHeight, 72);
    } finally {
      gl.useProgram(null);
      destroyProgramHandle(gl, handle);
    }
  }

  return {
    get calibration() {
      return calibration;
    },
    get parallelSupported() {
      return Boolean(parallelExt);
    },
    calibrate,
    probeShader,
    writeShaders,
    drawPreview,
  };
}

async function writeOffsetToSlot(cache, generation, offsetSec, phaseLabel, onProgress) {
  const specs = offsetToWriteSpecs(generation, offsetSec);
  const ids = specs.map((spec) => spec.shaderId);

  const summary = await cache.writeShaders(ids, ({ completed, total }) => {
    onProgress?.({
      phase: "write",
      label: `${phaseLabel} (слот #${generation}): ${completed}/${total} шейдеров…`,
      current: completed,
      total,
    });
  });

  const timingById = new Map(summary.items.map((item) => [item.id, item]));
  const writes = specs.map((spec) => {
    const item = timingById.get(spec.shaderId);
    return {
      bitIndex: spec.bitIndex,
      bit: spec.bit,
      shaderId: spec.shaderId,
      avgMs: item?.avgMs ?? 0,
      batchMs: item?.batchMs ?? 0,
    };
  });

  return { writes, summary };
}

/**
 * Full client-only first-visit timestamp protocol built purely on probeShader(id) + writeShaders(ids):
 * 1. Calibrate GPU shader cache timings.
 * 2. Probe presence marker #0:
 *    - Cold -> first visit! Write 25-bit timestamp offset (from Jan 1 UTC) into slot #0.
 *    - Warm -> scan markers #1, #2... until first cold marker `g` (which sets marker `g`).
 *      Read slot `g - 1` (50 shaders with early-exit on confirmed warm `0`-bits):
 *      - Decoded & valid -> preserve original first-visit timestamp via copy-on-read into slot `g`.
 *      - Polluted (50/50 cached) / empty / corrupted -> marker `g` is now set; write fresh timestamp into slot `g`.
 */
export async function detectFirstVisitTimestamp(gl, options = {}) {
  const { onProgress } = options;
  const startedTotal = performance.now();
  const epoch = getCurrentEpoch();
  const cache = createShaderCache(gl, epoch.year);

  const calibration = await cache.calibrate(onProgress);
  if (!calibration.distinguishable) {
    return {
      kind: "uncertain",
      reason: "no-signal",
      epoch,
      cache,
      calibration,
      markerProbes: [],
      elapsedMs: performance.now() - startedTotal,
    };
  }

  onProgress?.({ phase: "probe-marker", label: "Проверка маркера присутствия #0…", current: 1, total: 1 });
  await nextTick();
  const marker0 = cache.probeShader(markerShaderId(0));
  const markerProbes = [{ generation: 0, probe: marker0 }];

  if (marker0.state === "uncertain") {
    return {
      kind: "uncertain",
      reason: "marker-ambiguous",
      epoch,
      cache,
      calibration,
      markerProbes,
      elapsedMs: performance.now() - startedTotal,
    };
  }

  // Branch A: First visit (marker #0 was cold and has just been cached).
  if (!marker0.cached) {
    const offsetSec = getCurrentOffsetSec(epoch.epochUnixSec);
    const unixSec = epoch.epochUnixSec + offsetSec;
    const { writes, summary } = await writeOffsetToSlot(
      cache,
      0,
      offsetSec,
      "Запись 25-битного timestamp",
      onProgress,
    );

    return {
      kind: "first",
      epoch,
      cache,
      calibration,
      markerProbes,
      generation: 0,
      offsetSec,
      unixSec,
      writes,
      writeSummary: summary,
      elapsedMs: performance.now() - startedTotal,
    };
  }

  // Branch B: Returning browser. Find the first cold marker `g` -> active slot is `g - 1`,
  // and probing `g` automatically installs presence marker `g` for copy-on-read / reseed.
  let readGeneration = -1;
  let nextGeneration = -1;
  const midpoint = calibration.warm.totalMs + calibration.gapMs * 0.5;

  for (let generation = 1; generation <= MAX_GENERATIONS; generation++) {
    onProgress?.({
      phase: "probe-marker",
      label: `Поиск активного слота (маркер #${generation})…`,
      current: generation + 1,
      total: generation + 1,
    });
    await nextTick();
    const probe = cache.probeShader(markerShaderId(generation));
    markerProbes.push({ generation, probe });

    const isCold = probe.state === "cold" || (probe.state === "uncertain" && probe.totalMs >= midpoint);
    if (isCold) {
      readGeneration = generation - 1;
      nextGeneration = generation;
      break;
    }
  }

  if (readGeneration < 0) {
    return {
      kind: "corrupted",
      reason: "max-generations",
      epoch,
      cache,
      calibration,
      markerProbes,
      readGeneration: MAX_GENERATIONS,
      nextGeneration: MAX_GENERATIONS,
      reads: [],
      skippedCount: 0,
      elapsedMs: performance.now() - startedTotal,
    };
  }

  // Read the 25 bits (MSB -> LSB) using probeShader(id) with early-exit optimization.
  // Early-exit triggers only after >= 2 cold shaders are confirmed in this slot so a
  // fully polluted (50/50 cached) slot is never mistaken for all-zero bits.
  const reads = [];
  let coldSeenCount = 0;
  let earlyExitEnabled = true;
  let skippedCount = 0;
  let probedShaderCount = 0;

  for (let bitIndex = BIT_COUNT - 1; bitIndex >= 0; bitIndex--) {
    const step = BIT_COUNT - bitIndex;
    onProgress?.({
      phase: "read",
      label: `Чтение бита ${step}/${BIT_COUNT} (слот #${readGeneration})…`,
      current: step,
      total: BIT_COUNT,
    });
    await nextTick();

    const zero = cache.probeShader(bitShaderId(readGeneration, bitIndex, 0));
    probedShaderCount += 1;

    const canEarlyExit =
      earlyExitEnabled &&
      coldSeenCount >= EARLY_EXIT_MIN_COLD_CONFIRMED &&
      zero.state === "warm" &&
      zero.position <= EARLY_EXIT_MAX_WARM_POS;

    if (canEarlyExit) {
      skippedCount += 1;
      reads.push({
        bitIndex,
        zero,
        one: null,
        bit: 0,
        status: "early-exit",
        diffMs: null,
      });
      continue;
    }

    if (zero.state === "cold") {
      coldSeenCount += 1;
    }

    await nextTick();
    const one = cache.probeShader(bitShaderId(readGeneration, bitIndex, 1));
    probedShaderCount += 1;

    if (one.state === "cold") {
      coldSeenCount += 1;
    }

    const pair = classifyBitPair(bitIndex, zero, one, calibration);
    if (pair.status === "both-warm") {
      // Slot appears polluted — disable early-exit so all remaining bits are fully verified.
      earlyExitEnabled = false;
    }
    reads.push(pair);
  }

  const allDecoded = reads.every((entry) => entry.bit !== null);
  let decodedOffset = 0;
  if (allDecoded) {
    for (const entry of reads) {
      if (entry.bit === 1) {
        decodedOffset |= 1 << entry.bitIndex;
      }
    }
  }

  const validTimestamp = allDecoded && isValidOffsetSec(decodedOffset, epoch.epochUnixSec);

  if (allDecoded && validTimestamp) {
    const confidence = reads.every((entry) => entry.status === "decoded" || entry.status === "early-exit")
      ? "high"
      : "partial";

    // Copy-on-read: preserve the exact first-visit timestamp in nextGeneration
    // (whose marker was already cached during marker scan).
    const { writes: migrationWrites, summary: migrationSummary } = await writeOffsetToSlot(
      cache,
      nextGeneration,
      decodedOffset,
      "Перенос первого timestamp",
      onProgress,
    );

    return {
      kind: "return",
      epoch,
      cache,
      calibration,
      markerProbes,
      offsetSec: decodedOffset,
      unixSec: epoch.epochUnixSec + decodedOffset,
      confidence,
      readGeneration,
      writtenGeneration: nextGeneration,
      reads,
      skippedCount,
      probedShaderCount,
      migrationWrites,
      migrationSummary,
      elapsedMs: performance.now() - startedTotal,
    };
  }

  // Fallback: slot was polluted (all 50 shaders cached), empty, or unreadable.
  // Marker #nextGeneration is already set, so immediately record a fresh 25-bit timestamp.
  const bothWarmCount = reads.filter((entry) => entry.status === "both-warm").length;
  const bothColdCount = reads.filter((entry) => entry.status === "both-cold").length;
  const pollutedThreshold = Math.ceil(BIT_COUNT * 0.8);
  const reason =
    bothWarmCount >= pollutedThreshold
      ? "polluted-slot"
      : bothColdCount >= pollutedThreshold
        ? "empty-slot"
        : !allDecoded
          ? "partial-decode"
          : "out-of-range";

  const freshOffsetSec = getCurrentOffsetSec(epoch.epochUnixSec);
  const freshUnixSec = epoch.epochUnixSec + freshOffsetSec;
  const { writes: reseedWrites, summary: reseedSummary } = await writeOffsetToSlot(
    cache,
    nextGeneration,
    freshOffsetSec,
    `Новый маркер #${nextGeneration} · запись timestamp`,
    onProgress,
  );

  return {
    kind: "reseeded",
    reason,
    epoch,
    cache,
    calibration,
    markerProbes,
    offsetSec: freshOffsetSec,
    unixSec: freshUnixSec,
    badDecodedOffset: allDecoded ? decodedOffset : null,
    readGeneration,
    writtenGeneration: nextGeneration,
    reads,
    skippedCount,
    probedShaderCount,
    reseedWrites,
    reseedSummary,
    elapsedMs: performance.now() - startedTotal,
  };
}
