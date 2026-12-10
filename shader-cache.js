export const DATA_BIT_COUNT = 25;
export const ECC_BIT_COUNT = 6;
export const CODEWORD_BITS = DATA_BIT_COUNT + ECC_BIT_COUNT; // 31 shaders per slot (positions 0..30)
export const SHADERS_PER_SLOT = 1 + CODEWORD_BITS; // 32 IDs per slot: 1 marker + 31 bit shaders
export const MAX_GENERATIONS = 64;
export const MAX_YEAR_OFFSET_SEC = 366 * 86_400;
export const WRITE_BATCH_SIZE = 6;

const CALIBRATION_ID_BASE = 1_000_000_000;
const CALIBRATION_ID_SPAN = 1_000_000_000;

/**
 * Extended Hamming (31, 25) SECDED layout across positions 0..30:
 * - Position 0: overall even parity across all 31 bits (0..30).
 * - Positions 1, 2, 4, 8, 16: Hamming parity bits (even parity over positions 1..30 with matching bit set).
 * - Remaining 25 positions in 3..30: 25-bit payload (offsetSec + 1, MSB-safe positive integer).
 */
export const HAMMING_PARITY_POSITIONS = [1, 2, 4, 8, 16];
export const DATA_POSITIONS = [
  3, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30,
];

const DATA_BIT_BY_POS = new Map(DATA_POSITIONS.map((pos, bitIndex) => [pos, bitIndex]));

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
  // Allow minor clock skew (+120s) while catching impossible/future timestamps.
  return offsetSec <= nowOffset + 120;
}

export function markerShaderId(generation) {
  return generation * SHADERS_PER_SLOT;
}

export function codewordShaderId(generation, position) {
  return generation * SHADERS_PER_SLOT + 1 + position;
}

export function allSlotCodewordShaderIds(generation) {
  const ids = [];
  for (let pos = 0; pos < CODEWORD_BITS; pos++) {
    ids.push(codewordShaderId(generation, pos));
  }
  return ids;
}

export function describeCodewordPosition(pos) {
  if (pos === 0) {
    return { kind: "ecc", label: "ECC P0", detail: "общая чётность", dataBitIndex: null };
  }
  if (HAMMING_PARITY_POSITIONS.includes(pos)) {
    return { kind: "ecc", label: `ECC P${pos}`, detail: `Хэмминг (поз. ${pos})`, dataBitIndex: null };
  }
  const dataBitIndex = DATA_BIT_BY_POS.get(pos) ?? null;
  return { kind: "data", label: `Бит ${dataBitIndex}`, detail: `поз. ${pos}`, dataBitIndex };
}

export function bitsFromOffset(offsetSec) {
  const bits = [];
  for (let bitIndex = 0; bitIndex < DATA_BIT_COUNT; bitIndex++) {
    bits.push(((offsetSec >> bitIndex) & 1) === 1 ? 1 : 0);
  }
  return bits;
}

/**
 * Encodes a 25-bit timestamp offset (stored as payload = offsetSec + 1 so 0 is reserved
 * for empty slots) into a 31-bit Extended Hamming SECDED codeword (positions 0..30).
 */
export function encodeHammingSECDED(offsetSec) {
  const payload = offsetSec + 1;
  if (!Number.isInteger(payload) || payload <= 0 || payload >= (1 << DATA_BIT_COUNT)) {
    throw new RangeError(`Недопустимое смещение timestamp: ${offsetSec}`);
  }

  const bits = new Array(CODEWORD_BITS).fill(0);

  for (let bitIndex = 0; bitIndex < DATA_BIT_COUNT; bitIndex++) {
    bits[DATA_POSITIONS[bitIndex]] = ((payload >> bitIndex) & 1) === 1 ? 1 : 0;
  }

  for (const parityPos of HAMMING_PARITY_POSITIONS) {
    let parity = 0;
    for (let pos = 1; pos < CODEWORD_BITS; pos++) {
      if ((pos & parityPos) !== 0 && pos !== parityPos) {
        parity ^= bits[pos];
      }
    }
    bits[parityPos] = parity;
  }

  let overall = 0;
  for (let pos = 1; pos < CODEWORD_BITS; pos++) {
    overall ^= bits[pos];
  }
  bits[0] = overall;

  return bits;
}

/**
 * Decodes a 31-bit Extended Hamming SECDED codeword:
 * - 0 errors: exact decode.
 * - 1 error (positions 0..30): automatically corrects the flipped bit.
 * - 2+ errors (including all-ones 31/31 and 30/31 polluted slots): returns uncorrectable.
 */
export function decodeHammingSECDED(rawBits) {
  if (!Array.isArray(rawBits) || rawBits.length !== CODEWORD_BITS) {
    throw new RangeError(`Ожидалось ${CODEWORD_BITS} бит.`);
  }

  const bits = rawBits.map((b) => (b ? 1 : 0));

  let syndrome = 0;
  for (const parityPos of HAMMING_PARITY_POSITIONS) {
    let parity = 0;
    for (let pos = 1; pos < CODEWORD_BITS; pos++) {
      if ((pos & parityPos) !== 0) {
        parity ^= bits[pos];
      }
    }
    if (parity !== 0) {
      syndrome |= parityPos;
    }
  }

  let overallParity = 0;
  for (let pos = 0; pos < CODEWORD_BITS; pos++) {
    overallParity ^= bits[pos];
  }

  let status = "ok";
  let correctedPos = null;

  if (syndrome === 0 && overallParity === 0) {
    status = "ok";
  } else if (syndrome === 0 && overallParity === 1) {
    bits[0] ^= 1;
    correctedPos = 0;
    status = "corrected";
  } else if (syndrome >= 1 && syndrome < CODEWORD_BITS && overallParity === 1) {
    bits[syndrome] ^= 1;
    correctedPos = syndrome;
    status = "corrected";
  } else {
    // Either syndrome === 31 (out of 0..30 range, e.g. 31/31 all-ones) or
    // overallParity === 0 with non-zero syndrome (double-bit error, e.g. 30/31).
    return {
      ok: false,
      status: "uncorrectable",
      syndrome,
      overallParity,
      correctedPos: null,
      payload: null,
      offsetSec: null,
      bits,
    };
  }

  let payload = 0;
  for (let bitIndex = 0; bitIndex < DATA_BIT_COUNT; bitIndex++) {
    if (bits[DATA_POSITIONS[bitIndex]] === 1) {
      payload |= 1 << bitIndex;
    }
  }

  if (payload === 0) {
    return {
      ok: false,
      status: "empty",
      syndrome,
      overallParity,
      correctedPos,
      payload: 0,
      offsetSec: null,
      bits,
    };
  }

  return {
    ok: true,
    status,
    syndrome,
    overallParity,
    correctedPos,
    payload,
    offsetSec: payload - 1,
    bits,
  };
}

function mix32(value) {
  let x = value | 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
}

function seedFromId(id, epochYear) {
  const mixedA = mix32((id ^ Math.imul(epochYear, 0x9e3779b1)) | 0);
  const mixedB = mix32((Math.imul(id + 1, 0x85ebca6b) ^ Math.imul(epochYear + 13, 0x27d4eb2d)) | 0);
  const seedX = 0.25 + (mixedA / 4_294_967_296) * 4.5;
  const seedY = 0.25 + (mixedB / 4_294_967_296) * 4.5;
  return [seedX, seedY];
}

function randomCalibrationId() {
  const [raw = 0] = crypto.getRandomValues(new Uint32Array(1));
  return CALIBRATION_ID_BASE + (raw % CALIBRATION_ID_SPAN);
}

/**
 * Compact compile-tuned probe shader (~15-20 ms cold compile vs ~1.5-2 ms cached hit).
 * Executes 1x1 pixel with maxSteps = 1 so draw overhead stays near zero while the
 * GPU compiler still optimizes the full branchy SDF/shading AST for each unique shaderId.
 */
export function probeShaderSourceFromId(id, epochYear) {
  const [seedX, seedY] = seedFromId(id, epochYear);
  const seed = `${seedX.toFixed(7)}, ${seedY.toFixed(7)}`;

  return /* glsl */ `#version 300 es
precision highp float;
uniform vec2 resolution;
uniform int maxSteps;
out vec4 color;

const int shaderScheme = 3;
const int shaderId = ${id};
const int shaderEpochYear = ${epochYear};
const vec2 seed = vec2(${seed});
const mat2 tilt = mat2(0.73, -0.68, 0.68, 0.73);
const mat2 roll = mat2(0.92, 0.392, -0.392, 0.92);

float field(vec3 p) {
  p.xy = roll * p.xy;
  p.yz = tilt * p.yz;
  float idBias = float(shaderId & 1023) * 0.000019 + float((shaderEpochYear + shaderScheme) & 255) * 0.000013;
  float ring = length(p.xz) - 0.96;
  float angle = atan(p.z, p.x);
  float wave = sin(angle * 5.0 + p.y * 6.0 + seed.x + idBias)
    + 0.6 * cos(angle * 3.0 - p.y * 4.0 - seed.y);
  return length(vec2(ring, p.y)) - (0.34 + 0.072 * wave);
}

void main() {
  vec2 uv = (2.0 * gl_FragCoord.xy - resolution) / max(resolution.y, 1.0);
  float phase = float(shaderId & 255) * 0.00031;
  vec3 acc = vec3(0.05, 0.03, 0.08) + vec3(seed.x, seed.y, phase) * 0.0002;
  vec3 origin = vec3(0.0, 0.0, 4.5);
  vec3 dir = normalize(vec3(uv, -2.8));
  float t = 2.6;
  bool hit = false;

  for (int i = 0; i < 24; i++) {
    if (i >= maxSteps) break;
    float d = field(origin + dir * t);
    if (d < 0.002) {
      hit = true;
      break;
    }
    t += d * 0.72;
    if (t > 6.2) break;
  }

  if (hit) {
    vec3 p = origin + dir * t;
    float a = atan(p.z, p.x);
    float b = atan(p.y, length(p.xz) - 0.96);
    float stripe = 0.5 + 0.5 * cos(23.0 * b + 7.0 * a + sin(a * 5.0 + seed.y) * 1.9);
    float aa = clamp(fwidth(stripe) * 0.35, 0.04, 0.4);
    float band = smoothstep(0.68 - aa, 0.68 + aa, stripe);
    float spec = pow(max(dot(normalize(p), normalize(vec3(-0.6, 0.85, 0.9) - dir)), 0.0), 16.0);
    acc += vec3(0.58, 0.34, 0.96) * (0.25 + 0.55 * band) + vec3(0.8, 0.6, 1.0) * (0.3 * spec);
  }

  color = vec4(acc, 1.0);
}
`;
}

/**
 * Full-quality decorative preview shader (rendered once on the visible canvas).
 */
const previewFragmentSource = /* glsl */ `#version 300 es
precision highp float;
uniform vec2 resolution;
out vec4 color;

const vec2 seed = vec2(0.4136791, 0.6724231);
const mat2 tilt = mat2(0.73, -0.68, 0.68, 0.73);
const mat2 roll = mat2(0.92, 0.392, -0.392, 0.92);

vec3 objectSpace(vec3 p) {
  p.xy = roll * p.xy;
  p.yz = tilt * p.yz;
  return p;
}

float surface(vec3 p) {
  vec3 q = objectSpace(p);
  float ring = length(q.xz) - 0.96;
  float angle = atan(q.z, q.x);
  float rib = sin(angle * 5.0 + q.y * 6.0 + seed.x);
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
  vec2 grid = abs(fract(uv * 21.0 + 0.5) - 0.5);
  float dots = 1.0 - smoothstep(0.035, 0.098, length(grid));
  float halo = exp(-1.55 * dot(uv, uv));
  float side = exp(-3.3 * dot(uv + vec2(0.47, 0.17), uv + vec2(0.47, 0.17)));
  return vec3(0.044, 0.031, 0.077)
    + halo * vec3(0.076, 0.031, 0.126)
    + side * vec3(0.071, 0.02, 0.079)
    + dots * vec3(0.074, 0.054, 0.102);
}

void main() {
  vec2 uv = (2.0 * gl_FragCoord.xy - resolution) / max(resolution.y, 1.0);
  vec3 outputColor = background(uv);
  vec3 origin = vec3(0.0, 0.0, 4.7);
  vec3 direction = normalize(vec3(uv, -2.95));
  float travel = 2.9;
  bool hit = false;

  for (int step = 0; step < 72; step++) {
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

// MessageChannel avoids Chrome's 4 ms minimum clamp on nested setTimeout(0) calls.
const yieldQueue = [];
const yieldChannel = typeof MessageChannel !== "undefined" ? new MessageChannel() : null;
if (yieldChannel) {
  yieldChannel.port1.onmessage = () => {
    const resolve = yieldQueue.shift();
    if (resolve) resolve();
  };
}

function nextTick() {
  if (!yieldChannel) {
    return new Promise((resolve) => window.setTimeout(resolve, 0));
  }
  return new Promise((resolve) => {
    yieldQueue.push(resolve);
    yieldChannel.port2.postMessage(null);
  });
}

let lastUiYield = 0;
async function yieldIfDue(intervalMs = 32) {
  const now = performance.now();
  if (now - lastUiYield >= intervalMs) {
    lastUiYield = now;
    await nextTick();
  }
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
  if (maxSteps !== null) {
    const maxStepsLoc = gl.getUniformLocation(program, "maxSteps");
    if (maxStepsLoc !== null) {
      gl.uniform1i(maxStepsLoc, maxSteps);
    }
  }
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

function sampleFragmentSource(gl, fragmentSource) {
  const started = performance.now();
  const handle = startProgramBuild(gl, fragmentSource);

  try {
    verifyProgramLinked(gl, handle);
    const linked = performance.now();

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

/**
 * Core shader-cache engine centered around a single primitive:
 *   probeShader(id) -> generates shader #id, compiles & draws 1x1, and reports cache status.
 */
export function createShaderCache(gl, epochYear) {
  const parallelExt = gl.getExtension("KHR_parallel_shader_compile");
  let calibration = null;

  function sampleById(id) {
    return sampleFragmentSource(gl, probeShaderSourceFromId(id, epochYear));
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
   * Generates shader from integer `id`, compiles & executes 1x1,
   * and determines whether it was already cached by the GPU.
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
   * Compiles and draws a list of shader IDs in batches (only the 1-bits need to be compiled!).
   */
  async function writeShaders(ids, onProgress) {
    const startedAll = performance.now();
    const items = [];

    for (let offset = 0; offset < ids.length; offset += WRITE_BATCH_SIZE) {
      const chunk = ids.slice(offset, offset + WRITE_BATCH_SIZE);
      const batchStart = performance.now();
      const pending = [];

      try {
        for (const id of chunk) {
          pending.push({ id, handle: startProgramBuild(gl, probeShaderSourceFromId(id, epochYear)) });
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
    const handle = startProgramBuild(gl, previewFragmentSource);
    try {
      verifyProgramLinked(gl, handle);
      gl.disable(gl.SCISSOR_TEST);
      drawProgram(gl, handle.program, gl.drawingBufferWidth, gl.drawingBufferHeight, null);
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

/**
 * Writes ONLY the 1-bits of the 31-bit Hamming SECDED codeword into `generation`.
 * 0-bits are skipped completely (zero shaders compiled for 0s).
 */
async function writeCodewordToSlot(cache, generation, offsetSec, phaseLabel, onProgress) {
  const codeword = encodeHammingSECDED(offsetSec);
  const oneSpecs = [];
  for (let pos = 0; pos < CODEWORD_BITS; pos++) {
    if (codeword[pos] === 1) {
      oneSpecs.push({ pos, shaderId: codewordShaderId(generation, pos) });
    }
  }

  const summary = await cache.writeShaders(
    oneSpecs.map((spec) => spec.shaderId),
    ({ completed, total }) => {
      onProgress?.({
        phase: "write",
        label: `${phaseLabel} (слот #${generation}): ${completed}/${total} «1»-шейдеров…`,
        current: completed,
        total,
      });
    },
  );

  const timingById = new Map(summary.items.map((item) => [item.id, item]));
  const writes = codeword.map((bit, pos) => {
    const shaderId = codewordShaderId(generation, pos);
    const item = timingById.get(shaderId);
    return {
      pos,
      bit,
      shaderId,
      compiled: bit === 1,
      avgMs: item?.avgMs ?? null,
      batchMs: item?.batchMs ?? null,
      ...describeCodewordPosition(pos),
    };
  });

  return {
    codeword,
    writes,
    onesCount: oneSpecs.length,
    zerosCount: CODEWORD_BITS - oneSpecs.length,
    summary,
  };
}

/**
 * Full client-only first-visit timestamp protocol (1 shader per bit + Hamming SECDED):
 * 1. Calibrate GPU shader cache timings.
 * 2. Probe presence marker #0:
 *    - Cold -> first visit! Encode 25-bit timestamp into 31-bit Hamming SECDED codeword
 *      and compile ONLY the 1-bits (~15 shaders on average).
 *    - Warm -> scan markers #1, #2... until first cold marker `g` (which sets marker `g`).
 *      Probe all 31 shaders of slot `g - 1` (warm = 1, cold = 0):
 *      - Valid (0 errors or 1 bit auto-corrected by Hamming) -> preserve original first-visit
 *        timestamp via copy-on-read into slot `g` (compiling only 1-bits).
 *      - Polluted (31/31 or 30/31 warm), empty (0), 2+ bit error, or out-of-range ->
 *        marker `g` is already set; write fresh timestamp into slot `g`.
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

  // Branch A: First visit (marker #0 compiled cold and is now cached).
  if (!marker0.cached) {
    const offsetSec = getCurrentOffsetSec(epoch.epochUnixSec);
    const unixSec = epoch.epochUnixSec + offsetSec;
    const writeResult = await writeCodewordToSlot(
      cache,
      0,
      offsetSec,
      "Запись timestamp (только биты «1»)",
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
      writes: writeResult.writes,
      onesCount: writeResult.onesCount,
      zerosCount: writeResult.zerosCount,
      writeSummary: writeResult.summary,
      elapsedMs: performance.now() - startedTotal,
    };
  }

  // Branch B: Returning browser. Find first cold marker `g` -> active slot is `g - 1`,
  // and probing `g` automatically installs presence marker `g`.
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
      elapsedMs: performance.now() - startedTotal,
    };
  }

  // Probe all 31 shaders of readGeneration (warm = 1, cold = 0).
  const reads = [];
  const rawBits = new Array(CODEWORD_BITS).fill(0);
  let warmCount = 0;
  let coldCount = 0;
  let uncertainCount = 0;

  for (let pos = 0; pos < CODEWORD_BITS; pos++) {
    onProgress?.({
      phase: "read",
      label: `Чтение шейдера ${pos + 1}/${CODEWORD_BITS} (слот #${readGeneration})…`,
      current: pos + 1,
      total: CODEWORD_BITS,
    });
    await yieldIfDue();

    const probe = cache.probeShader(codewordShaderId(readGeneration, pos));
    let rawBit;
    if (probe.state === "warm") {
      rawBit = 1;
      warmCount += 1;
    } else if (probe.state === "cold") {
      rawBit = 0;
      coldCount += 1;
    } else {
      // Midpoint tie-breaker; Hamming SECDED will automatically correct a 1-bit miss
      // or reject a 2+ bit mismatch.
      rawBit = probe.totalMs < midpoint ? 1 : 0;
      uncertainCount += 1;
    }

    rawBits[pos] = rawBit;
    reads.push({
      pos,
      probe,
      rawBit,
      finalBit: rawBit,
      corrected: false,
      ...describeCodewordPosition(pos),
    });
  }

  const decoded = decodeHammingSECDED(rawBits);
  if (decoded.ok && decoded.correctedPos !== null) {
    const target = reads[decoded.correctedPos];
    if (target) {
      target.finalBit = decoded.bits[decoded.correctedPos];
      target.corrected = true;
    }
  }

  const validTimestamp = decoded.ok && isValidOffsetSec(decoded.offsetSec, epoch.epochUnixSec);

  if (validTimestamp) {
    const confidence =
      decoded.status === "ok" && uncertainCount === 0 ? "high" : "corrected";

    // Copy-on-read: preserve the exact first-visit timestamp in nextGeneration
    // by compiling ONLY its 1-bits.
    const migration = await writeCodewordToSlot(
      cache,
      nextGeneration,
      decoded.offsetSec,
      "Перенос первого timestamp",
      onProgress,
    );

    return {
      kind: "return",
      epoch,
      cache,
      calibration,
      markerProbes,
      offsetSec: decoded.offsetSec,
      unixSec: epoch.epochUnixSec + decoded.offsetSec,
      confidence,
      eccStatus: decoded.status,
      correctedPos: decoded.correctedPos,
      correctedMeta: decoded.correctedPos !== null ? describeCodewordPosition(decoded.correctedPos) : null,
      readGeneration,
      writtenGeneration: nextGeneration,
      reads,
      warmCount,
      coldCount,
      uncertainCount,
      migrationWrites: migration.writes,
      migrationOnesCount: migration.onesCount,
      migrationSummary: migration.summary,
      elapsedMs: performance.now() - startedTotal,
    };
  }

  // Fallback: slot is polluted (31/31 or 30/31 in cache), empty (0), double-bit corrupted,
  // or out of valid year range. Marker #nextGeneration is already installed -> write fresh timestamp.
  const pollutedThreshold = CODEWORD_BITS - 2; // 29..31 warm
  const reason =
    warmCount >= pollutedThreshold
      ? "polluted-slot"
      : coldCount >= pollutedThreshold || decoded.status === "empty"
        ? "empty-slot"
        : decoded.status === "uncorrectable"
          ? "double-error"
          : "out-of-range";

  const freshOffsetSec = getCurrentOffsetSec(epoch.epochUnixSec);
  const freshUnixSec = epoch.epochUnixSec + freshOffsetSec;
  const reseed = await writeCodewordToSlot(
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
    readGeneration,
    writtenGeneration: nextGeneration,
    reads,
    warmCount,
    coldCount,
    uncertainCount,
    reseedWrites: reseed.writes,
    reseedOnesCount: reseed.onesCount,
    reseedSummary: reseed.summary,
    elapsedMs: performance.now() - startedTotal,
  };
}
