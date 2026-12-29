// Pruning Net（models/prune_net.json）同梱・2 段葉プルーニング・Worker アトミック load の検証。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  Agent,
  DEFAULT_LEAF_PRUNE_CANDIDATES,
  DEFAULT_LEAF_PRUNE_TOLERANCE,
  getPruneNet,
  setBearoffDatabase,
  setMoneyBearoffDatabase,
  setPruneNet,
  validatePruneNet,
} from '../../docs/backgammon/src/agent.js';
import { BearoffDatabase } from '../../docs/backgammon/src/bearoff.js';
import { MoneyBearoffDatabase } from '../../docs/backgammon/src/money-bearoff.js';
import { BLACK, Board, WHITE } from '../../docs/backgammon/src/board.js';
import { Game, ROLLING } from '../../docs/backgammon/src/game.js';
import { NeuralNet, flipPerspective } from '../../docs/backgammon/src/nn.js';
import { generateMoves } from '../../docs/backgammon/src/rules.js';

const EXPECTED_MODEL_SHA256 = 'ec7982052e640ecf200582b7ec2bc521387912d64bdf447cf6f024924dec9465';
const EXPECTED_PRUNE_BYTES = 317_305;
const EXPECTED_PRUNE_SHA256 = '9f8ba3f42bbdeb0be75a761b5157ad8d7b707093ceb5a4214214471532ff9379';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');
const srcDir = resolve(repoRoot, 'docs/backgammon/src');

const rawModel = readFileSync(resolve(srcDir, 'model.bgq1'));
const rawPrune = readFileSync(resolve(srcDir, 'prune_net.json'));
const rawBearoff = readFileSync(resolve(srcDir, 'bearoff-6x15.bin'));
const fixture = JSON.parse(readFileSync(resolve(here, 'prune-parity.json'), 'utf8'));

// 1. 実ファイル SHA-256 と構成の検証
const actualModelSha = createHash('sha256').update(rawModel).digest('hex');
const actualPruneSha = createHash('sha256').update(rawPrune).digest('hex');
assert.equal(actualModelSha, EXPECTED_MODEL_SHA256, 'model.bgq1 SHA-256 不一致');
assert.equal(rawPrune.byteLength, EXPECTED_PRUNE_BYTES, 'prune_net.json バイト数不一致');
assert.equal(actualPruneSha, EXPECTED_PRUNE_SHA256, 'prune_net.json SHA-256 不一致');
assert.equal(DEFAULT_LEAF_PRUNE_CANDIDATES, 7);
assert.equal(DEFAULT_LEAF_PRUNE_TOLERANCE, 0.2);

const net = NeuralNet.fromBgq1(rawModel);
const pruneData = JSON.parse(rawPrune.toString('utf8'));
const pruneNet = new NeuralNet(pruneData);
const bearoff = new BearoffDatabase(
  rawBearoff.buffer.slice(rawBearoff.byteOffset, rawBearoff.byteOffset + rawBearoff.byteLength),
);
assert.deepEqual(pruneNet.hiddenDims, [64, 32]);

setBearoffDatabase(bearoff);

// 2. pruneNet === net の厳密不変条件（White / Black 両手番、standalone MLP として pruneNet を使用）
{
  const plain = new Agent(pruneNet, 2, undefined, { bearoff, pruneNet: null, jacoby: true });
  const samePruned = new Agent(pruneNet, 2, undefined, { bearoff, pruneNet, jacoby: true });
  const sample = fixture.positions.slice(0, 2).concat(fixture.positions.slice(12, 14));
  for (const row of sample) {
    const board = Board.fromJson({ points: row.points, bar: row.bar, off: row.borne_off });
    const turn = row.turn === 'white' ? WHITE : BLACK;
    const eqDiff = Math.abs(
      plain.expectedEquityAfterMove(board, turn, turn)
      - samePruned.expectedEquityAfterMove(board, turn, turn),
    );
    assert.ok(eqDiff < 1e-6, `expectedEquityAfterMove 不一致 (${row.turn}): ${eqDiff}`);
    const v1 = plain.expectedVectorAfterMove(board, turn);
    const v2 = samePruned.expectedVectorAfterMove(board, turn);
    for (let k = 0; k < 5; k += 1) {
      assert.ok(Math.abs(v1[k] - v2[k]) < 1e-6, `expectedVectorAfterMove[${k}] 不一致`);
    }
    const moves = generateMoves(board, turn, row.roll[0], row.roll[1]);
    assert.equal(plain.selectMove(moves, turn), samePruned.selectMove(moves, turn));
  }
}

// 3. Rust 参照値との 24 局面パリティ（White 12 / Black 12）
{
  const agent = new Agent(net, 2, undefined, {
    bearoff,
    pruneNet,
    leafPruneCandidates: fixture.leaf_prune_candidates,
    leafPruneTolerance: fixture.leaf_prune_tolerance,
    jacoby: true,
    cubeLeafPlies: 1,
  });
  let maxVecDelta = 0;
  let moveMatches = 0;
  let doubleMatches = 0;
  let takeMatches = 0;

  for (const row of fixture.positions) {
    const board = Board.fromJson({ points: row.points, bar: row.bar, off: row.borne_off });
    const turn = row.turn === 'white' ? WHITE : BLACK;
    const moves = generateMoves(board, turn, row.roll[0], row.roll[1]);
    const pick = agent.selectMove(moves, turn);
    const chosen = moves[pick].resultingBoard;
    const boardEq = (
      chosen.points.every((v, idx) => v === row.resulting_points[idx])
      && chosen.bar.WHITE === row.resulting_bar[0]
      && chosen.bar.BLACK === row.resulting_bar[1]
      && chosen.off.WHITE === row.resulting_borne_off[0]
      && chosen.off.BLACK === row.resulting_borne_off[1]
    );
    if (boardEq) moveMatches += 1;

    const sv = agent.expectedVectorAfterMove(board, turn);
    for (let k = 0; k < 5; k += 1) {
      maxVecDelta = Math.max(maxVecDelta, Math.abs(sv[k] - row.search_vector_d1[k]));
    }

    const cg = new Game(board, Math.random, { jacoby: true });
    cg.currentPlayer = turn;
    cg.state = ROLLING;
    if (Boolean(agent.shouldDouble(cg)) === Boolean(row.should_double)) doubleMatches += 1;
    cg.proposeDouble();
    if (Boolean(agent.shouldAcceptDouble(cg)) === Boolean(row.should_accept_double)) takeMatches += 1;
  }

  assert.equal(moveMatches, fixture.positions.length, `2-ply 一致不足: ${moveMatches}/${fixture.positions.length}`);
  assert.ok(maxVecDelta < 2e-5, `SearchVector(d=1) 誤差超過: ${maxVecDelta}`);
  assert.equal(doubleMatches, fixture.positions.length, `ShouldDouble 一致不足: ${doubleMatches}/${fixture.positions.length}`);
  assert.equal(takeMatches, fixture.positions.length, `ShouldAcceptDouble 一致不足: ${takeMatches}/${fixture.positions.length}`);
}

// 4. white / mover 視点吸収 + 互換バリデーション
{
  assert.throws(
    () => validatePruneNet({ inputDim: 198, outputDim: 5, features: 'none', perspective: 'black', predict: () => [0.5, 0, 0, 0, 0] }),
    /perspective/,
  );
  assert.throws(
    () => validatePruneNet(net),
    /単独 MLP/,
  );
  assert.throws(
    () => validatePruneNet({ inputDim: 198, outputDim: 5, features: 'none', architecture: 'layer_stacks', perspective: 'white', predict: () => [0.5, 0, 0, 0, 0] }),
    /単独 MLP/,
  );
  function flipMoverFeaturesToWhite(feat) {
    const out = new Float64Array(198);
    for (let i = 0; i < 24; i += 1) {
      const src = (23 - i) * 8;
      const dst = i * 8;
      for (let k = 0; k < 4; k += 1) {
        out[dst + k] = feat[src + 4 + k];
        out[dst + 4 + k] = feat[src + k];
      }
    }
    out[192] = feat[193]; out[193] = feat[192];
    out[194] = feat[195]; out[195] = feat[194];
    out[196] = feat[197]; out[197] = feat[196];
    return out;
  }
  const moverPrune = {
    inputDim: 198, outputDim: 5, features: 'none', perspective: 'mover', _turn: WHITE,
    predict(feat) {
      return moverPrune._turn === WHITE
        ? pruneNet.predict(feat)
        : flipPerspective(pruneNet.predict(flipMoverFeaturesToWhite(feat)));
    },
    predictBatch(feats) { return feats.map((f) => moverPrune.predict(f)); },
  };
  const whiteAg = new Agent(net, 2, undefined, { bearoff, pruneNet, jacoby: true });
  const moverAg = new Agent(net, 2, undefined, { bearoff, pruneNet: moverPrune, jacoby: true });
  const pair = [
    fixture.positions.find((r) => r.turn === 'white'),
    fixture.positions.find((r) => r.turn === 'black'),
  ];
  for (const row of pair) {
    const board = Board.fromJson({ points: row.points, bar: row.bar, off: row.borne_off });
    const turn = row.turn === 'white' ? WHITE : BLACK;
    moverPrune._turn = turn === WHITE ? BLACK : WHITE;
    const dEq = Math.abs(
      whiteAg.expectedEquityAfterMove(board, turn, turn)
      - moverAg.expectedEquityAfterMove(board, turn, turn),
    );
    assert.ok(dEq < 1e-6, `mover 視点不一致 (${row.turn}): ${dEq}`);
  }
}

// 5. Worker 非同期 load アトミック化（重複 load / 省略 / 404 / HTTP 200 非互換 JSON）
{
  const workerScope = {
    messages: [],
    postMessage(msg) { this.messages.push(msg); },
  };
  const prevSelf = globalThis.self;
  const prevFetch = globalThis.fetch;
  const prevWarn = console.warn;
  const badPruneJson = JSON.stringify({ ...pruneData, perspective: 'black' });
  const warnings = [];
  globalThis.self = workerScope;
  console.warn = (...args) => warnings.push(args.join(' '));
  await import('../../docs/backgammon/src/worker.js');

  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  let fetchImpl = async () => new Response('unexpected', { status: 500 });
  globalThis.fetch = (url) => fetchImpl(url);
  const byId = (id) => workerScope.messages.find((m) => m.id === id);

  try {
    // 5a. 重複 load: 遅い loadA(pruneA) を loadB(省略) が追い越しても pruneA が混入しない
    const slowPrune = deferred();
    const asked = deferred();
    fetchImpl = async (url) => {
      if (url.endsWith('/modelA.bgq1') || url.endsWith('/modelB.bgq1')) return new Response(rawModel, { status: 200 });
      if (url.endsWith('/slow-prune.json')) { asked.resolve(); return slowPrune.promise; }
      return new Response('not found', { status: 404 });
    };
    const pA = workerScope.onmessage({
      data: { id: 'ov-A', kind: 'load', url: 'https://test.invalid/modelA.bgq1', pruneNetUrl: 'https://test.invalid/slow-prune.json' },
    });
    await asked.promise;
    await workerScope.onmessage({ data: { id: 'ov-B', kind: 'load', url: 'https://test.invalid/modelB.bgq1' } });
    assert.equal(byId('ov-B')?.ok, true);
    assert.equal(byId('ov-B')?.pruneNetLoaded, false);
    assert.equal(byId('ov-B')?.pruneNetStatus, 'disabled');
    assert.equal(getPruneNet(), null);
    slowPrune.resolve(new Response(rawPrune, { status: 200 }));
    await pA;
    assert.equal(byId('ov-A')?.ok, false, '追い越された load は明示的に ok:false を返す');
    assert.equal(byId('ov-A')?.superseded, true);
    assert.equal(getPruneNet(), null, '古い loadA の pruneNet が modelB へ混入しました');

    // 5b. HTTP 200 非互換 JSON -> load 時点で弾いて null フォールバック、後続 select も成功
    warnings.length = 0;
    fetchImpl = async (url) => {
      if (url.endsWith('/modelA.bgq1')) return new Response(rawModel, { status: 200 });
      if (url.endsWith('/bad-prune.json')) return new Response(badPruneJson, { status: 200 });
      return new Response('not found', { status: 404 });
    };
    await workerScope.onmessage({
      data: { id: 'bad-200', kind: 'load', url: 'https://test.invalid/modelA.bgq1', pruneNetUrl: 'https://test.invalid/bad-prune.json' },
    });
    assert.equal(byId('bad-200')?.ok, true);
    assert.equal(byId('bad-200')?.pruneNetLoaded, false);
    assert.equal(byId('bad-200')?.pruneNetStatus, 'fallback');
    assert.equal(getPruneNet(), null);
    assert.ok(warnings.length > 0);

    const row = fixture.positions[0];
    await workerScope.onmessage({
      data: {
        id: 'sel-after-bad', kind: 'select',
        board: { points: row.points, bar: row.bar, off: row.borne_off },
        player: row.turn.toUpperCase(), die1: row.roll[0], die2: row.roll[1], level: 'expert',
      },
    });
    assert.equal(byId('sel-after-bad')?.ok, true);

    // 5c. 正常ロードで pruneNet が有効になり、pruneNetLoaded / pruneNetStatus も正しく返る
    fetchImpl = async (url) => {
      if (url.endsWith('/modelA.bgq1')) return new Response(rawModel, { status: 200 });
      if (url.endsWith('/prune.json')) return new Response(rawPrune, { status: 200 });
      return new Response('not found', { status: 404 });
    };
    await workerScope.onmessage({
      data: { id: 'ok-prune', kind: 'load', url: 'https://test.invalid/modelA.bgq1', pruneNetUrl: 'https://test.invalid/prune.json' },
    });
    assert.equal(byId('ok-prune')?.ok, true);
    assert.equal(byId('ok-prune')?.pruneNetLoaded, true);
    assert.equal(byId('ok-prune')?.pruneNetStatus, 'loaded');
    assert.notEqual(getPruneNet(), null);

    // 5d. Money BG2N DB 再ロード時の stale promise 競合ガード:
    // 旧 URL A の遅延ロード中に load B が新 URL を確定・DB B をロード完了した後で、
    // A の遅延完了（成功 / 失敗の両ケース）が後着しても B の DB を上書き / null 化しないこと。
    const origMoneyLoad = MoneyBearoffDatabase.load;
    const rawMoneyDb = readFileSync(new URL('../../docs/backgammon/src/money-bg2n-6x6-v4.bin', import.meta.url));
    const realMoneyDb = new MoneyBearoffDatabase(
      rawMoneyDb.buffer.slice(rawMoneyDb.byteOffset, rawMoneyDb.byteOffset + rawMoneyDb.byteLength),
    );
    const makeTrackedMoneyDb = (tag) => {
      let lookups = 0;
      const wrapped = Object.create(realMoneyDb);
      wrapped.tag = tag;
      wrapped.lookupNormalized = (...args) => {
        lookups += 1;
        return realMoneyDb.lookupNormalized(...args);
      };
      wrapped.getLookups = () => lookups;
      return wrapped;
    };
    const bg2nPoints = Array(24).fill(0);
    bg2nPoints[0] = 2; bg2nPoints[1] = 2; bg2nPoints[2] = 1;
    bg2nPoints[23] = -2; bg2nPoints[22] = -2; bg2nPoints[21] = -1;
    const bg2nCubePayload = {
      kind: 'cube',
      board: { points: bg2nPoints, bar: [0, 0], off: [10, 10] },
      player: WHITE,
      cubeValue: 1,
      cubeOwner: null,
      jacoby: true,
      crawford: false,
      level: 'advanced',
      match: null,
      ask: 'double',
    };

    try {
      for (const outcome of ['resolve', 'reject']) {
        const dbA = makeTrackedMoneyDb(`A-${outcome}`);
        const dbB = makeTrackedMoneyDb(`B-${outcome}`);
        const slowMoneyA = deferred();
        const moneyAStarted = deferred();
        const urlA = `https://test.invalid/money-A-${outcome}.bin`;
        const urlB = `https://test.invalid/money-B-${outcome}.bin`;

        MoneyBearoffDatabase.load = async (url) => {
          if (url === urlA) {
            moneyAStarted.resolve();
            return slowMoneyA.promise;
          }
          if (url === urlB) return dbB;
          throw new Error(`unexpected moneyBearoffUrl: ${url}`);
        };
        fetchImpl = async (url) => {
          if (url.endsWith('/modelA.bgq1')) return new Response(rawModel, { status: 200 });
          return new Response('not found', { status: 404 });
        };

        // 1) load A（URL A）を確定し、cube 要求で遅延ロード A を開始
        await workerScope.onmessage({
          data: { id: `m-loadA-${outcome}`, kind: 'load', url: 'https://test.invalid/modelA.bgq1', moneyBearoffUrl: urlA, backend: 'js' },
        });
        assert.equal(byId(`m-loadA-${outcome}`)?.ok, true);
        const cubeA = workerScope.onmessage({ data: { id: `m-cubeA-${outcome}`, ...bg2nCubePayload } });
        await moneyAStarted.promise;

        // 2) A のロード完了前に load B（URL B）を確定し、cube B で DB B をロード完了させる
        await workerScope.onmessage({
          data: { id: `m-loadB-${outcome}`, kind: 'load', url: 'https://test.invalid/modelA.bgq1', moneyBearoffUrl: urlB, backend: 'js' },
        });
        assert.equal(byId(`m-loadB-${outcome}`)?.ok, true);
        await workerScope.onmessage({ data: { id: `m-cubeB1-${outcome}`, ...bg2nCubePayload } });
        assert.equal(byId(`m-cubeB1-${outcome}`)?.ok, true);
        const lookupsBeforeLateA = dbB.getLookups();
        assert.ok(lookupsBeforeLateA > 0, `${outcome}: B's Money DB must be active`);

        // 3) 遅延していた A の Promise を成功 or 失敗で後着完了させる
        if (outcome === 'resolve') {
          slowMoneyA.resolve(dbA);
        } else {
          slowMoneyA.reject(new Error('stale A 404'));
        }
        await cubeA;
        await Promise.resolve();

        // 4) 後着完了の後も B の DB がそのまま使われ、A の DB や null に上書きされていないこと
        await workerScope.onmessage({ data: { id: `m-cubeB2-${outcome}`, ...bg2nCubePayload } });
        assert.equal(byId(`m-cubeB2-${outcome}`)?.ok, true);
        assert.ok(
          dbB.getLookups() > lookupsBeforeLateA,
          `${outcome}: late stale Money DB ${outcome} must not overwrite or clear B's DB`,
        );
        assert.equal(dbA.getLookups(), 0, `${outcome}: stale DB A must never be installed`);
      }
    } finally {
      MoneyBearoffDatabase.load = origMoneyLoad;
      setMoneyBearoffDatabase(null);
    }
  } finally {
    setPruneNet(null);
    globalThis.fetch = prevFetch;
    globalThis.self = prevSelf;
    console.warn = prevWarn;
  }
}

console.log('Pruning Net: SHA-256 / 24局面 Rust パリティ / mover視点 / Worker アトミック load OK');
