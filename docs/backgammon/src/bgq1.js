// BGQ1 バイナリフォーマット（NNUE 型 int16 Layer0 + int8/int16 隠れ密層 + f32 出力層 +
// 任意 LayerStacks / Money・Match CubeHead 同梱）のパーサおよび純 JS 参照整数推論。
// Python (`backgammon/quantize.py`) / Rust (`bg-core/src/nn_quant.rs`) / C# (`Bgq1.cs`)
// と整数部（lastHidden）でビット完全一致する。

import {
  PHASE_PROGRESS8_NUM_HEADS,
  ROUTING_PHASE_PROGRESS8_DISCRETE,
  phaseProgress8BucketFromFeatures,
} from './phase.js';

export const BGQ1_VERSION = 1;
export const BGQ1_HEADER_LEN = 20;
export const BGQ1_FLAG_LAYER_STACKS = 0x01;
export const BGQ1_FLAG_CUBE_HEAD = 0x02;
export const BGQ1_VALID_FLAGS_MASK = BGQ1_FLAG_LAYER_STACKS | BGQ1_FLAG_CUBE_HEAD;
export const BGQ1_LS_SUBHEADER_LEN = 4;

export const BGQ1_DTYPE_INT8 = 1;
export const BGQ1_DTYPE_INT16 = 2;

export const BGQ1_ACT_CRELU = 3;
export const BGQ1_ACT_SCRELU = 4;

export const BGQ1_CUBE_HEAD_MASK_MONEY = 0x01;
export const BGQ1_CUBE_HEAD_MASK_MATCH = 0x02;
export const BGQ1_CUBE_HEAD_VALID_MASK = BGQ1_CUBE_HEAD_MASK_MONEY | BGQ1_CUBE_HEAD_MASK_MATCH;
export const BGQ1_CUBE_HEAD_ACT_SILU = 1;
export const BGQ1_CUBE_HEAD_SECTION_HEADER_LEN = 4;
export const BGQ1_CUBE_HEAD_HEADER_LEN = 12;

const QA_PRE = 256;
const QA_ACT_INT8 = 128;
const QA_ACT_INT16 = 256;
const REQUANT_IDENTITY_MULT = 1 << 24;
const INT8_WEIGHT_MAX = 127;
const INT16_WEIGHT_MAX = 16383;
const INT32_MAX = 0x7FFFFFFF;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** IEEE 802.3 CRC32（Python `zlib.crc32` / Rust `crc32_ieee` / C# `Bgq1Model.ComputeCrc32` と同一）。 */
export function crc32Ieee(bytes, length = bytes.byteLength) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (~crc) >>> 0;
}

/** 入力を独立コピーした `Uint8Array` へ正規化する。 */
function toUint8ArrayCopy(input) {
  if (input instanceof Uint8Array) {
    return new Uint8Array(input);
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input.slice(0));
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(
      input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength),
    );
  }
  throw new Error('BGQ1 データは Uint8Array または ArrayBuffer を指定してください');
}

/** 先頭 4 バイトが BGQ1 マジックか判定する。 */
export function isBgq1Bytes(data) {
  if (!data) return false;
  let u8;
  if (data instanceof Uint8Array) {
    u8 = data;
  } else if (data instanceof ArrayBuffer) {
    u8 = new Uint8Array(data);
  } else if (ArrayBuffer.isView(data)) {
    u8 = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  } else {
    return false;
  }
  return (
    u8.byteLength >= 4
    && u8[0] === 0x42 // 'B'
    && u8[1] === 0x47 // 'G'
    && u8[2] === 0x51 // 'Q'
    && u8[3] === 0x31 // '1'
  );
}

function readDenseLayer(view, bytes, state, inDim, outDim, { isInt8, qaAct, qmax, label }) {
  const wCount = inDim * outDim;
  const wBytes = wCount * (isInt8 ? 1 : 2);
  const vecBytes = outDim * 4;
  const need = vecBytes * 2 + wBytes;
  if (state.offset + need > state.payloadLen) {
    throw new Error(`BGQ1 ${label} が途中で切れています`);
  }

  const requantMult = new Int32Array(outDim);
  for (let j = 0; j < outDim; j += 1) {
    const m = view.getInt32(state.offset + j * 4, true);
    if (m <= 0) {
      throw new Error(`BGQ1 ${label} requant_mult[${j}] に非正値が含まれています: ${m}`);
    }
    requantMult[j] = m;
  }
  state.offset += vecBytes;

  const macBound = inDim * qaAct * qmax;
  if (macBound > INT32_MAX) {
    throw new Error(`BGQ1 ${label} の積和上界 (${macBound}) が i32 上限を超えています`);
  }
  const maxBiasAbs = INT32_MAX - macBound;
  const biasQ = new Int32Array(outDim);
  for (let j = 0; j < outDim; j += 1) {
    const b = view.getInt32(state.offset + j * 4, true);
    if (Math.abs(b) > maxBiasAbs) {
      throw new Error(
        `BGQ1 ${label} bias_q[${j}]=${b} が i32 アキュムレータ安全上界 (±${maxBiasAbs}) を超えています`,
      );
    }
    biasQ[j] = b;
  }
  state.offset += vecBytes;

  let weightsQ;
  if (isInt8) {
    weightsQ = new Int8Array(wCount);
    for (let i = 0; i < wCount; i += 1) {
      const w = view.getInt8(state.offset + i);
      if (w < -qmax || w > qmax) {
        throw new Error(`BGQ1 ${label} Int8 重み ${w} が許容範囲 [-${qmax}, ${qmax}] 外です`);
      }
      weightsQ[i] = w;
    }
    state.offset += wCount;
  } else {
    weightsQ = new Int16Array(wCount);
    for (let i = 0; i < wCount; i += 1) {
      const w = view.getInt16(state.offset + i * 2, true);
      if (w < -qmax || w > qmax) {
        throw new Error(`BGQ1 ${label} Int16 重み ${w} が許容範囲 [-${qmax}, ${qmax}] 外です`);
      }
      weightsQ[i] = w;
    }
    state.offset += wCount * 2;
  }

  return { inDim, outDim, requantMult, biasQ, weightsQ };
}

function readOutputLayer(view, state, inLast, outLast, label) {
  const wCount = inLast * outLast;
  const need = (wCount + outLast) * 4;
  if (state.offset + need > state.payloadLen) {
    throw new Error(`BGQ1 ${label} が途中で切れています`);
  }
  const wOut = new Float32Array(wCount);
  for (let i = 0; i < wCount; i += 1) {
    const v = view.getFloat32(state.offset + i * 4, true);
    if (!Number.isFinite(v)) {
      throw new Error(`BGQ1 ${label} 重み[${i}] が非有限値です: ${v}`);
    }
    wOut[i] = v;
  }
  state.offset += wCount * 4;

  const bOut = new Float32Array(outLast);
  for (let i = 0; i < outLast; i += 1) {
    const v = view.getFloat32(state.offset + i * 4, true);
    if (!Number.isFinite(v)) {
      throw new Error(`BGQ1 ${label} バイアス[${i}] が非有限値です: ${v}`);
    }
    bOut[i] = v;
  }
  state.offset += outLast * 4;
  return { wOut, bOut };
}

function readCubeHeadDict(view, bytes, state, expectedHiddenDim, isMoney) {
  const label = isMoney ? 'money CubeHead' : 'match CubeHead';
  if (state.offset + BGQ1_CUBE_HEAD_HEADER_LEN > state.payloadLen) {
    throw new Error(`BGQ1 ${label} ヘッダが途中で切れています`);
  }
  const hiddenDim = view.getUint16(state.offset, true);
  const contextDim = view.getUint16(state.offset + 2, true);
  const mlpDim = view.getUint16(state.offset + 4, true);
  const actCode = bytes[state.offset + 6];
  const reserved = bytes[state.offset + 7];
  const baselineX = view.getFloat32(state.offset + 8, true);
  state.offset += BGQ1_CUBE_HEAD_HEADER_LEN;

  if (reserved !== 0) {
    throw new Error(`BGQ1 ${label} 予約領域が非ゼロです: ${reserved}`);
  }
  if (actCode !== BGQ1_CUBE_HEAD_ACT_SILU) {
    throw new Error(`BGQ1 ${label} 未対応の活性化コードです: ${actCode}`);
  }
  if (hiddenDim !== expectedHiddenDim) {
    throw new Error(
      `BGQ1 ${label} hidden_dim (${hiddenDim}) が last_hidden_dim (${expectedHiddenDim}) と一致しません`,
    );
  }
  const validCtx = isMoney ? (contextDim === 4 || contextDim === 5) : (contextDim === 8);
  if (!validCtx) {
    throw new Error(`BGQ1 ${label} context_dim (${contextDim}) が不正です`);
  }
  if (mlpDim < 1) {
    throw new Error(`BGQ1 ${label} mlp_dim は 1 以上が必要です: ${mlpDim}`);
  }
  if (!Number.isFinite(baselineX) || !(baselineX > 0 && baselineX < 1)) {
    throw new Error(`BGQ1 ${label} baseline_x が不正です: ${baselineX}`);
  }

  const inDim = hiddenDim + contextDim;
  const w1Count = inDim * mlpDim;
  const need = (w1Count + mlpDim + mlpDim + 1) * 4;
  if (state.offset + need > state.payloadLen) {
    throw new Error(`BGQ1 ${label} 重みが途中で切れています`);
  }

  const W1 = new Array(inDim);
  for (let i = 0; i < inDim; i += 1) {
    const row = new Array(mlpDim);
    for (let j = 0; j < mlpDim; j += 1) {
      const v = view.getFloat32(state.offset + (i * mlpDim + j) * 4, true);
      if (!Number.isFinite(v)) {
        throw new Error(`BGQ1 ${label} W1 に非有限値が含まれています`);
      }
      row[j] = v;
    }
    W1[i] = row;
  }
  state.offset += w1Count * 4;

  const b1 = new Array(mlpDim);
  for (let j = 0; j < mlpDim; j += 1) {
    const v = view.getFloat32(state.offset + j * 4, true);
    if (!Number.isFinite(v)) {
      throw new Error(`BGQ1 ${label} b1 に非有限値が含まれています`);
    }
    b1[j] = v;
  }
  state.offset += mlpDim * 4;

  const W2 = new Array(mlpDim);
  for (let j = 0; j < mlpDim; j += 1) {
    const v = view.getFloat32(state.offset + j * 4, true);
    if (!Number.isFinite(v)) {
      throw new Error(`BGQ1 ${label} W2 に非有限値が含まれています`);
    }
    W2[j] = [v];
  }
  state.offset += mlpDim * 4;

  const b2Val = view.getFloat32(state.offset, true);
  if (!Number.isFinite(b2Val)) {
    throw new Error(`BGQ1 ${label} b2 に非有限値が含まれています`);
  }
  state.offset += 4;

  return {
    hidden_dim: hiddenDim,
    context_dim: contextDim,
    mlp_dim: mlpDim,
    baseline_x: baselineX,
    W1,
    b1,
    W2,
    b2: [b2Val],
  };
}

/**
 * BGQ1 バイナリを CRC32 検証付きで完全パースする。
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} data
 */
export function parseBgq1(data) {
  const rawBytes = toUint8ArrayCopy(data);
  if (rawBytes.byteLength < BGQ1_HEADER_LEN + 4) {
    throw new Error(`BGQ1 バイナリが短すぎます: ${rawBytes.byteLength} bytes`);
  }
  const payloadLen = rawBytes.byteLength - 4;
  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const expectedCrc = view.getUint32(payloadLen, true);
  const actualCrc = crc32Ieee(rawBytes, payloadLen);
  if (actualCrc !== expectedCrc) {
    throw new Error(
      `BGQ1 CRC32 不一致: got 0x${actualCrc.toString(16).padStart(8, '0')}, `
      + `expected 0x${expectedCrc.toString(16).padStart(8, '0')}`,
    );
  }
  if (!isBgq1Bytes(rawBytes)) {
    throw new Error('BGQ1 マジック不一致');
  }

  const version = view.getUint16(4, true);
  if (version !== BGQ1_VERSION) {
    throw new Error(`未対応の BGQ1 バージョン: ${version}`);
  }
  const dtypeCode = rawBytes[6];
  if (dtypeCode !== BGQ1_DTYPE_INT8 && dtypeCode !== BGQ1_DTYPE_INT16) {
    throw new Error(`未知の量子化型コード: ${dtypeCode}`);
  }
  const isInt8 = dtypeCode === BGQ1_DTYPE_INT8;
  const dtype = isInt8 ? 'int8' : 'int16';

  const actCode = rawBytes[7];
  let activation;
  if (actCode === BGQ1_ACT_CRELU) activation = 'crelu';
  else if (actCode === BGQ1_ACT_SCRELU) activation = 'screlu';
  else throw new Error(`量子化モデルで未対応の活性化コード: ${actCode}`);

  const outTfCode = rawBytes[8];
  let outputTransform;
  if (outTfCode === 0) outputTransform = 'independent_sigmoid';
  else if (outTfCode === 1) outputTransform = 'hierarchical_cumulative_v1';
  else throw new Error(`未知の出力変換コード: ${outTfCode}`);

  const perspCode = rawBytes[9];
  let perspective;
  if (perspCode === 0) perspective = 'white';
  else if (perspCode === 1) perspective = 'mover';
  else throw new Error(`未知の視点コード: ${perspCode}`);

  const numLayers = rawBytes[10];
  const flags = rawBytes[11];
  if ((flags & ~BGQ1_VALID_FLAGS_MASK) !== 0) {
    throw new Error(`未対応の BGQ1 flags: ${flags}`);
  }
  const isLayerStacks = (flags & BGQ1_FLAG_LAYER_STACKS) !== 0;
  const hasCubeHeads = (flags & BGQ1_FLAG_CUBE_HEAD) !== 0;

  const qaPre = view.getUint16(12, true);
  const qaAct = view.getUint16(14, true);
  const requantShift = rawBytes[16];
  const reserved = rawBytes[17];
  const headerPad = view.getUint16(18, true);

  if (reserved !== 0 || headerPad !== 0) {
    throw new Error('BGQ1 ヘッダ予約領域が非ゼロです');
  }
  if (numLayers < 2) {
    throw new Error(`BGQ1 層数が不足しています: ${numLayers}`);
  }
  if (qaPre !== QA_PRE) {
    throw new Error(`未対応の qa_pre (expected ${QA_PRE}): ${qaPre}`);
  }
  const expectedQaAct = isInt8 ? QA_ACT_INT8 : QA_ACT_INT16;
  if (qaAct !== expectedQaAct) {
    throw new Error(`qa_act 不一致: got ${qaAct}, want ${expectedQaAct}`);
  }
  if (requantShift === 0 || requantShift > 30) {
    throw new Error(`不正な requant_shift: ${requantShift}`);
  }

  const state = { offset: BGQ1_HEADER_LEN, payloadLen };
  let trunkLayers = 0;
  let headRouting = '';
  let numHeads = 0;
  if (isLayerStacks) {
    if (state.offset + BGQ1_LS_SUBHEADER_LEN > payloadLen) {
      throw new Error('BGQ1 LayerStacks サブヘッダが途中で切れています');
    }
    trunkLayers = rawBytes[state.offset];
    const routingCode = rawBytes[state.offset + 1];
    numHeads = rawBytes[state.offset + 2];
    const lsReserved = rawBytes[state.offset + 3];
    state.offset += BGQ1_LS_SUBHEADER_LEN;
    if (lsReserved !== 0) {
      throw new Error('BGQ1 LayerStacks 予約領域が非ゼロです');
    }
    if (trunkLayers < 1 || trunkLayers >= numLayers) {
      throw new Error(`BGQ1 LayerStacks trunk_layers が範囲外です: ${trunkLayers}`);
    }
    if (routingCode !== 0) {
      throw new Error(`未知の BGQ1 LayerStacks routing コード: ${routingCode}`);
    }
    headRouting = ROUTING_PHASE_PROGRESS8_DISCRETE;
    if (numHeads !== PHASE_PROGRESS8_NUM_HEADS) {
      throw new Error(`BGQ1 LayerStacks num_heads 不一致: got ${numHeads}, want ${PHASE_PROGRESS8_NUM_HEADS}`);
    }
  }

  const dimsCount = numLayers + 1;
  if (state.offset + dimsCount * 2 > payloadLen) {
    throw new Error('BGQ1 次元テーブルが途中で切れています');
  }
  const dims = new Array(dimsCount);
  for (let i = 0; i < dimsCount; i += 1) {
    const d = view.getUint16(state.offset + i * 2, true);
    if (d === 0) {
      throw new Error(`BGQ1 次元[${i}] が 0 です`);
    }
    dims[i] = d;
  }
  state.offset += dimsCount * 2;

  const inputDim = dims[0];
  const outputDim = dims[numLayers];
  const lastHiddenDim = dims[numLayers - 1];
  if (isLayerStacks && inputDim < 198) {
    throw new Error(`BGQ1 LayerStacks 入力次元は 198 以上が必要です: ${inputDim}`);
  }
  if (outputTransform === 'hierarchical_cumulative_v1' && outputDim !== 5) {
    throw new Error('hierarchical_cumulative_v1 は 5 出力専用です');
  }

  if (state.offset + 8 > payloadLen) {
    throw new Error('BGQ1 Layer 0 メタデータが途中で切れています');
  }
  const scaleL0 = view.getFloat32(state.offset, true);
  const l0Mult = view.getInt32(state.offset + 4, true);
  state.offset += 8;
  if (!Number.isFinite(scaleL0) || scaleL0 <= 0) {
    throw new Error(`BGQ1 scale_l0 が不正です: ${scaleL0}`);
  }
  if (l0Mult <= 0) {
    throw new Error(`BGQ1 l0_mult が不正です: ${l0Mult}`);
  }

  const h0 = dims[1];
  const w0Count = inputDim * h0;
  if (state.offset + (w0Count + h0) * 2 > payloadLen) {
    throw new Error('BGQ1 Layer 0 重みが途中で切れています');
  }
  const w0Q = new Int16Array(w0Count);
  for (let i = 0; i < w0Count; i += 1) {
    const w = view.getInt16(state.offset + i * 2, true);
    if (w === -32768) {
      throw new Error('BGQ1 Layer 0 重みに -32768 が含まれています');
    }
    w0Q[i] = w;
  }
  state.offset += w0Count * 2;

  const b0Q = new Int16Array(h0);
  for (let i = 0; i < h0; i += 1) {
    const b = view.getInt16(state.offset + i * 2, true);
    if (b === -32768) {
      throw new Error('BGQ1 Layer 0 バイアスに -32768 が含まれています');
    }
    b0Q[i] = b;
  }
  state.offset += h0 * 2;

  const qmax = isInt8 ? INT8_WEIGHT_MAX : INT16_WEIGHT_MAX;
  const hiddenLayers = [];
  let heads = null;
  let wOut;
  let bOut;

  if (!isLayerStacks) {
    for (let idx = 1; idx < numLayers - 1; idx += 1) {
      hiddenLayers.push(readDenseLayer(view, rawBytes, state, dims[idx], dims[idx + 1], {
        isInt8, qaAct, qmax, label: `隠れ層 ${idx}`,
      }));
    }
    ({ wOut, bOut } = readOutputLayer(view, state, lastHiddenDim, outputDim, '出力層'));
  } else {
    for (let idx = 1; idx < trunkLayers; idx += 1) {
      hiddenLayers.push(readDenseLayer(view, rawBytes, state, dims[idx], dims[idx + 1], {
        isInt8, qaAct, qmax, label: `トランク隠れ層 ${idx}`,
      }));
    }
    heads = new Array(numHeads);
    for (let h = 0; h < numHeads; h += 1) {
      const headHidden = [];
      for (let idx = trunkLayers; idx < numLayers - 1; idx += 1) {
        headHidden.push(readDenseLayer(view, rawBytes, state, dims[idx], dims[idx + 1], {
          isInt8, qaAct, qmax, label: `ヘッド ${h} 隠れ層 ${idx}`,
        }));
      }
      const out = readOutputLayer(view, state, lastHiddenDim, outputDim, `ヘッド ${h} 出力層`);
      heads[h] = { hiddenLayers: headHidden, wOut: out.wOut, bOut: out.bOut };
    }
    wOut = heads[0].wOut;
    bOut = heads[0].bOut;
  }

  let cubeHeadMoneyData = null;
  let cubeHeadMatchData = null;
  if (hasCubeHeads) {
    if (state.offset + BGQ1_CUBE_HEAD_SECTION_HEADER_LEN > payloadLen) {
      throw new Error('BGQ1 CubeHead セクションヘッダが途中で切れています');
    }
    const presentMask = rawBytes[state.offset];
    const r0 = rawBytes[state.offset + 1];
    const r1 = rawBytes[state.offset + 2];
    const r2 = rawBytes[state.offset + 3];
    state.offset += BGQ1_CUBE_HEAD_SECTION_HEADER_LEN;
    if (r0 !== 0 || r1 !== 0 || r2 !== 0) {
      throw new Error('BGQ1 CubeHead セクション予約領域が非ゼロです');
    }
    if (presentMask === 0 || (presentMask & ~BGQ1_CUBE_HEAD_VALID_MASK) !== 0) {
      throw new Error(`BGQ1 CubeHead present_mask が不正です: 0x${presentMask.toString(16)}`);
    }
    if ((presentMask & BGQ1_CUBE_HEAD_MASK_MONEY) !== 0) {
      cubeHeadMoneyData = readCubeHeadDict(view, rawBytes, state, lastHiddenDim, true);
    }
    if ((presentMask & BGQ1_CUBE_HEAD_MASK_MATCH) !== 0) {
      cubeHeadMatchData = readCubeHeadDict(view, rawBytes, state, lastHiddenDim, false);
    }
  }

  if (state.offset !== payloadLen) {
    throw new Error(`BGQ1 ペイロード長不一致: offset=${state.offset}, payload=${payloadLen}`);
  }

  return {
    rawBytes,
    version,
    flags,
    dtype,
    isInt8,
    activation,
    isScrelu: activation === 'screlu',
    outputTransform,
    perspective,
    dims,
    inputDim,
    hiddenDims: dims.slice(1, -1),
    outputDim,
    lastHiddenDim,
    qaPre,
    qaAct,
    requantShift,
    scaleL0,
    l0Mult,
    w0Q,
    b0Q,
    hiddenLayers,
    wOut,
    bOut,
    isLayerStacks,
    trunkLayers,
    headRouting,
    numHeads,
    heads,
    cubeHeadMoneyData,
    cubeHeadMatchData,
  };
}

/**
 * BGQ1 のヘッダ・CRC32 を検証し、メタデータ要約のみを返す。
 * `prepare-assets.mjs` 等でのビルド時整合性検証にも使用する。
 */
export function parseBgq1Header(data) {
  const parsed = parseBgq1(data);
  return {
    version: parsed.version,
    flags: parsed.flags,
    dtype: parsed.dtype,
    activation: parsed.activation,
    outputTransform: parsed.outputTransform,
    perspective: parsed.perspective,
    dims: parsed.dims,
    architecture: parsed.isLayerStacks ? 'layer_stacks' : 'mlp',
    trunkLayers: parsed.trunkLayers,
    headRouting: parsed.headRouting,
    numHeads: parsed.numHeads,
    hasCubeHeadMoney: parsed.cubeHeadMoneyData !== null,
    hasCubeHeadMatch: parsed.cubeHeadMatchData !== null,
    bytes: parsed.rawBytes.byteLength,
  };
}

/** 純 JS での厳密整数順伝播（Python / Rust / C# と `lastHidden` ビット完全一致）。 */
export class Bgq1Evaluator {
  constructor(parsed) {
    this.parsed = parsed;
    const maxHidden = Math.max(...parsed.hiddenDims);
    this.l0Acc = new Int16Array(parsed.dims[1]);
    this.bufA = new Int32Array(maxHidden);
    this.bufB = new Int32Array(maxHidden);
    this.halfBig = 1n << BigInt(parsed.requantShift - 1);
    this.shiftBig = BigInt(parsed.requantShift);
  }

  activateInt(z) {
    const p = this.parsed;
    const c = z < 0 ? 0 : (z > p.qaPre ? p.qaPre : z);
    if (p.isInt8) {
      return p.isScrelu ? ((c * c + 256) >> 9) : ((c + 1) >> 1);
    }
    return p.isScrelu ? ((c * c + 128) >> 8) : c;
  }

  runLayer0(x, outAct) {
    const p = this.parsed;
    const h0 = p.dims[1];
    const acc = this.l0Acc;
    acc.set(p.b0Q);

    const w0Q = p.w0Q;
    const inDim = p.inputDim;
    for (let idx = 0; idx < inDim; idx += 1) {
      let x64 = x[idx];
      if (!Number.isFinite(x64)) continue;
      if (x64 < -65535.0) x64 = -65535.0;
      else if (x64 > 65535.0) x64 = 65535.0;
      const q = Math.floor(x64 * 32768.0 + 0.5);
      if (q === 0) continue;

      const wRow = idx * h0;
      if (q === 32768) {
        for (let j = 0; j < h0; j += 1) {
          acc[j] = (acc[j] + w0Q[wRow + j]) | 0;
        }
      } else {
        const qBig = BigInt(q);
        for (let j = 0; j < h0; j += 1) {
          const delta = Number(((BigInt(w0Q[wRow + j]) * qBig) + 16384n) >> 15n);
          acc[j] = (acc[j] + delta) | 0;
        }
      }
    }

    if (p.l0Mult === REQUANT_IDENTITY_MULT) {
      for (let j = 0; j < h0; j += 1) {
        outAct[j] = this.activateInt(acc[j]);
      }
    } else {
      const multBig = BigInt(p.l0Mult);
      const halfBig = this.halfBig;
      const shiftBig = this.shiftBig;
      for (let j = 0; j < h0; j += 1) {
        const z0 = Number(BigInt.asIntN(32, ((BigInt(acc[j]) * multBig) + halfBig) >> shiftBig)) | 0;
        outAct[j] = this.activateInt(z0);
      }
    }
  }

  runHiddenLayer(layer, curAct, nextAct) {
    const { inDim, outDim, biasQ, requantMult, weightsQ } = layer;
    for (let j = 0; j < outDim; j += 1) nextAct[j] = biasQ[j];
    for (let i = 0; i < inDim; i += 1) {
      const a = curAct[i];
      if (a === 0) continue;
      const row = i * outDim;
      for (let j = 0; j < outDim; j += 1) {
        nextAct[j] = (nextAct[j] + a * weightsQ[row + j]) | 0;
      }
    }
    const halfBig = this.halfBig;
    const shiftBig = this.shiftBig;
    for (let j = 0; j < outDim; j += 1) {
      const z = Number(BigInt.asIntN(32, ((BigInt(nextAct[j]) * BigInt(requantMult[j])) + halfBig) >> shiftBig)) | 0;
      nextAct[j] = this.activateInt(z);
    }
  }

  forwardToLastHiddenInt(x) {
    const p = this.parsed;
    let cur = this.bufA;
    let nxt = this.bufB;
    this.runLayer0(x, cur);

    for (let l = 0; l < p.hiddenLayers.length; l += 1) {
      this.runHiddenLayer(p.hiddenLayers[l], cur, nxt);
      const tmp = cur;
      cur = nxt;
      nxt = tmp;
    }

    if (p.isLayerStacks) {
      const bucket = phaseProgress8BucketFromFeatures(x);
      const head = p.heads[bucket];
      for (let l = 0; l < head.hiddenLayers.length; l += 1) {
        this.runHiddenLayer(head.hiddenLayers[l], cur, nxt);
        const tmp = cur;
        cur = nxt;
        nxt = tmp;
      }
      return { lastInt: cur, wOut: head.wOut, bOut: head.bOut };
    }
    return { lastInt: cur, wOut: p.wOut, bOut: p.bOut };
  }

  lastHidden(x) {
    const p = this.parsed;
    const { lastInt } = this.forwardToLastHiddenInt(x);
    const invQa = 1.0 / p.qaAct;
    const out = new Float32Array(p.lastHiddenDim);
    for (let i = 0; i < p.lastHiddenDim; i += 1) {
      out[i] = lastInt[i] * invQa;
    }
    return out;
  }

  predict(x) {
    const p = this.parsed;
    const { lastInt, wOut, bOut } = this.forwardToLastHiddenInt(x);
    const hLast = p.lastHiddenDim;
    const outDim = p.outputDim;
    const invQa = 1.0 / p.qaAct;
    const lastHidden = new Float32Array(hLast);
    for (let i = 0; i < hLast; i += 1) {
      lastHidden[i] = lastInt[i] * invQa;
    }
    const cond = new Float32Array(outDim);
    for (let j = 0; j < outDim; j += 1) {
      let sum = bOut[j];
      for (let i = 0; i < hLast; i += 1) {
        const h = lastHidden[i];
        if (h === 0) continue;
        sum = Math.fround(sum + Math.fround(h * wOut[i * outDim + j]));
      }
      const z = sum < -15 ? -15 : (sum > 15 ? 15 : sum);
      cond[j] = 1 / (1 + Math.exp(-z));
    }
    if (p.outputTransform === 'hierarchical_cumulative_v1') {
      const win = cond[0];
      const wg = Math.fround(win * cond[1]);
      const wbg = Math.fround(wg * cond[2]);
      const lose = Math.fround(1 - win);
      const lg = Math.fround(lose * cond[3]);
      const lbg = Math.fround(lg * cond[4]);
      return new Float32Array([win, wg, wbg, lg, lbg]);
    }
    return cond;
  }
}
