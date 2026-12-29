// 盤面および 198 次元エンコード入力から O(1) で局面フェーズ・進行度バケット ID を導出する純粋関数群。
//
// 正本は Python 版 `backgammon/phase.py` および Rust 版 `bg-core/src/phase.rs`。
// 境界値および IEEE 754 float32 (`Math.fround`) の丸め順序を含め完全一致させる。

import { WHITE, BLACK } from './board.js';

export const ROUTING_PHASE_PROGRESS8_DISCRETE = 'phase_progress8_discrete';
export const PHASE_PROGRESS8_NUM_HEADS = 8;

export const CONTACT_PIP_HIGH = 350.0;
export const CONTACT_PIP_LOW = 110.0;
export const RACE_PIP_HIGH = 150.0;
export const RACE_PIP_LOW = 20.0;

/**
 * `(hasContact, totalPips)` から `phase_progress8_discrete` バケット ID (`0..7`) を計算する。
 *
 * @param {boolean} hasContact
 * @param {number} totalPips
 * @returns {number}
 */
export function phaseProgress8BucketFromStats(hasContact, totalPips) {
  const tp = Math.fround(totalPips);
  if (hasContact) {
    const num = Math.fround(CONTACT_PIP_HIGH - tp);
    const den = Math.fround(CONTACT_PIP_HIGH - CONTACT_PIP_LOW);
    let pContact = Math.fround(num / den);
    if (pContact < 0) pContact = 0;
    else if (pContact > 1) pContact = 1;
    const bin = Math.floor(Math.fround(pContact * 6.0));
    return bin < 0 ? 0 : bin > 5 ? 5 : bin;
  }
  const num = Math.fround(RACE_PIP_HIGH - tp);
  const den = Math.fround(RACE_PIP_HIGH - RACE_PIP_LOW);
  let pRace = Math.fround(num / den);
  if (pRace < 0) pRace = 0;
  else if (pRace > 1) pRace = 1;
  const bin = Math.floor(Math.fround(pRace * 2.0));
  return 6 + (bin < 0 ? 0 : bin > 1 ? 1 : bin);
}

/**
 * `Board` から直接 O(1) で `phase_progress8_discrete` バケット ID (`0..7`) を計算する。
 * White / Black 対称であり、`phaseProgress8BucketFromFeatures` と完全一致する。
 *
 * @param {import('./board.js').Board} board
 * @returns {number}
 */
export function phaseProgress8BucketFromBoard(board) {
  const barW = board.bar[WHITE] ?? board.bar[0] ?? 0;
  const barB = board.bar[BLACK] ?? board.bar[1] ?? 0;
  let pipWhite = barW * 25;
  let pipBlack = barB * 25;
  let whiteMax = -1;
  let blackMin = 24;

  const points = board.points;
  for (let pt = 0; pt < 24; pt += 1) {
    const v = points[pt];
    if (v > 0) {
      pipWhite += v * (pt + 1);
      if (pt > whiteMax) whiteMax = pt;
    } else if (v < 0) {
      pipBlack += (-v) * (24 - pt);
      if (pt < blackMin) blackMin = pt;
    }
  }

  const hasContact = barW > 0
    || barB > 0
    || (whiteMax >= 0 && blackMin < 24 && whiteMax > blackMin);
  return phaseProgress8BucketFromStats(hasContact, pipWhite + pipBlack);
}

/**
 * 198 次元以上のエンコード入力から O(1) で `phase_progress8_discrete` バケット ID (`0..7`) を計算する。
 *
 * @param {ArrayLike<number>} feat
 * @returns {number}
 */
export function phaseProgress8BucketFromFeatures(feat) {
  if (!feat || feat.length < 198) {
    throw new Error(`198 次元以上の入力が必要です: len=${feat?.length ?? 0}`);
  }

  let pipSelf = 0.0;
  let pipOpp = 0.0;
  let minSelf = 24;
  let maxOpp = -1;

  for (let i = 0; i < 24; i += 1) {
    const base = i * 8;
    const s0 = Math.fround(feat[base]);
    const s1 = Math.fround(feat[base + 1]);
    const s2 = Math.fround(feat[base + 2]);
    const s3 = Math.fround(feat[base + 3]);
    const o0 = Math.fround(feat[base + 4]);
    const o1 = Math.fround(feat[base + 5]);
    const o2 = Math.fround(feat[base + 6]);
    const o3 = Math.fround(feat[base + 7]);

    const countSelf = Math.fround(
      Math.fround(Math.fround(s0 + Math.fround(2.0 * s1)) + Math.fround(3.0 * s2))
      + Math.fround(2.0 * s3),
    );
    const countOpp = Math.fround(
      Math.fround(Math.fround(o0 + Math.fround(2.0 * o1)) + Math.fround(3.0 * o2))
      + Math.fround(2.0 * o3),
    );

    pipSelf = Math.fround(pipSelf + Math.fround(countSelf * (24 - i)));
    pipOpp = Math.fround(pipOpp + Math.fround(countOpp * (i + 1)));

    if (Math.fround(Math.fround(s0 + s1) + s2) > 0.5 && i < minSelf) minSelf = i;
    if (Math.fround(Math.fround(o0 + o1) + o2) > 0.5 && i > maxOpp) maxOpp = i;
  }

  const barSelf = Math.fround(Math.fround(feat[192]) * 2.0);
  const barOpp = Math.fround(Math.fround(feat[193]) * 2.0);
  pipSelf = Math.fround(pipSelf + Math.fround(barSelf * 25.0));
  pipOpp = Math.fround(pipOpp + Math.fround(barOpp * 25.0));

  const hasContact = barSelf > 0.5 || barOpp > 0.5 || minSelf < maxOpp;
  const totalPips = Math.fround(pipSelf + pipOpp);
  return phaseProgress8BucketFromStats(hasContact, totalPips);
}
