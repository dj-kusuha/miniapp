import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const browserType = process.env.BROWSER_ENGINE === 'webkit' ? webkit : chromium;
const root = process.env.MINIAPP_DOCS_ROOT ?? fileURLToPath(new URL('../../docs/', import.meta.url));
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.wasm': 'application/wasm' };
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname.replace(/\/$/, '/index.html');
  const path = resolve(root, '.' + pathname);
  if (!path.startsWith(resolve(root) + sep)) return res.writeHead(404).end();
  try {
    const body = await readFile(path);
    res.writeHead(200, { 'Content-Type': mime[extname(path)] ?? 'application/octet-stream' }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
const base = process.env.MINIAPP_BASE_URL ?? `http://127.0.0.1:${server.address().port}/backgammon/`;
let browser;
try {
  browser = await browserType.launch({ executablePath: process.env.BROWSER_PATH });
  for (const variant of ['simd', 'scalar']) {
    // Only the forced fallback run supplies a simulated transport failure.
    const context = await browser.newContext();
    if (variant === 'scalar') {
      await context.route('**/bg_engine_simd.wasm', (route) => route.fulfill({ status: 503 }));
    }
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(() => {
      const random = Math.random;
      const opening = [0.85, 0.02];
      Math.random = () => opening.shift() ?? random();
      localStorage.setItem('backgammon_speed', '0.1');
    });
    await page.goto(base + '?wasmPreview=1');
    await page.locator('#loading').getByText(/準備できました/).waitFor();
    await page.waitForFunction((expected) => {
      const status = window.__BG_BACKEND_DIAG__;
      return status?.wasmPreview && status.workerPool.allWasm
        && status.mainThreadBackend.activeBackend === 'wasm'
        && status.mainThreadBackend.wasmVariant === expected
        && status.workerPool.wasmVariants.length === 1 && status.workerPool.wasmVariants[0] === expected;
    }, variant);
    const beginnerPolicy = await page.evaluate(async () => {
      const asset = (file) => new URL(file, location.href).href;
      const [{ agentFor, levelById }, { NeuralNet }] = await Promise.all([
        import(asset('src/agent.js')), import(asset('src/nn.js')),
      ]);
      const agent = agentFor(await NeuralNet.load(asset('src/model.json')), 'beginner');
      return { blot: agent.blotPenalty, configuredBlot: levelById('beginner').blotPenalty, noise: agent.noise };
    });
    assert(beginnerPolicy.blot > 0);
    assert.equal(beginnerPolicy.blot, beginnerPolicy.configuredBlot);
    assert.equal(beginnerPolicy.noise, 0);
    await page.locator('#start').click();
    await page.locator('#advice-button').click();
    await page.locator('#advice').waitFor({ state: 'visible' });
    assert.match(await page.locator('#advice').innerText(), /最善手.*\d+\/\d+/);
    const firstSource = page.locator('#board .point.selectable, #board .bar.selectable').first();
    await firstSource.click();
    await firstSource.click();
    await page.locator('#record summary').click();
    await page.waitForFunction(() => /\d+\/\d+/.test(document.querySelector('#mat').textContent));
    assert.equal(await page.evaluate(() => window.__BG_BACKEND_DIAG__.runtimeError), null);
    assert.deepEqual(errors, []);
    console.log(`miniapp ${browserType.name()} ${variant}: main + Worker, game, hint, MAT`);
    await context.close();
  }

  for (const scenario of ['scalar', 'js', 'pending-scalar']) {
    const context = await browser.newContext();
    const pending = scenario === 'pending-scalar';
    const expected = scenario === 'js' ? 'js' : 'scalar';
    const { promise: heldResponse, resolve: releaseScalar } = Promise.withResolvers();
    let requestsForMainScalar = 0;
    await context.route(/\.wasm\?main-fallback$/, async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('_scalar.wasm')) {
        requestsForMainScalar += 1;
        if (pending) await heldResponse;
      }
      if (scenario === 'js' || path.endsWith('_simd.wasm')) return route.fulfill({ status: 503 });
      return route.continue();
    });
    await context.addInitScript(() => {
      const random = Math.random;
      const rolls = [0.85, 0.02, 0.40, 0.20, 0.40, 0.20];
      Math.random = () => rolls.shift() ?? random();
      localStorage.setItem('backgammon_speed', '0.1');
      // Mark the page's own requests so newly created Worker slots aren't intercepted.
      const fetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        if (window.__failThinkingWorker && (typeof input === 'string' || input instanceof URL)) {
          const url = new URL(input, location.href);
          if (url.pathname.endsWith('.wasm')) {
            url.search = 'main-fallback';
            return fetch(url, init);
          }
        }
        return fetch(input, init);
      };
      const BrowserWorker = window.Worker;
      window.Worker = class extends BrowserWorker {
        postMessage(payload, ...rest) {
          if (window.__failThinkingWorker && payload.kind !== 'load' && payload.kind !== 'status') {
            queueMicrotask(() => this.onerror(new ErrorEvent('error', { message: 'test: Worker stopped' })));
            return;
          }
          return super.postMessage(payload, ...rest);
        }
      };
    });
    try {
      const page = await context.newPage();
      await page.goto(base);
      await page.locator('#loading').getByText(/準備できました/).waitFor();
      const initial = await page.evaluate(() => window.__BG_BACKEND_DIAG__);
      assert.equal(initial.workerPool.allWasm, true);
      assert.equal(initial.mainThreadBackend.wasmReady, false);
      await page.locator('#start').click();

      if (pending) {
        await page.evaluate(async () => {
          const { Agent } = await import(new URL('src/agent.js', location.href).href);
          const shouldDouble = Agent.prototype.shouldDouble;
          window.__cubeBackends = [];
          Agent.prototype.shouldDouble = function (game, match) {
            window.__cubeBackends.push(this.resolveBackend({ board: game.board }));
            return shouldDouble.call(this, game, match);
          };
        });
      }
      await page.evaluate(() => { window.__failThinkingWorker = true; });
      const scalarRequest = page.waitForRequest(/bg_engine_scalar\.wasm\?main-fallback$/);
      await page.locator('#advice-button').click();
      await scalarRequest;
      await page.locator('#advice').waitFor({ state: 'visible' });
      assert.match(await page.locator('#advice').innerText(), /最善手.*\d+\/\d+/);
      if (pending) {
        assert.equal(await page.evaluate(() => window.__BG_BACKEND_DIAG__.mainThreadBackend.activeBackend), 'js');
      }

      const firstSource = page.locator('#board .point.selectable, #board .bar.selectable').first();
      await firstSource.click();
      await firstSource.click();
      await page.locator('#record summary').click();
      await page.waitForFunction(() => /\d+\/\d+/.test(document.querySelector('#mat').textContent));

      if (pending) {
        // Both turns and the CPU's cube decision must finish while the request is still held.
        await page.waitForFunction(() => {
          const row = document.querySelector('#mat').textContent.split('\n').find((line) => /^\s*1\)/.test(line));
          return row && (row.match(/\d{2}:\s+(?:bar|\d+)\/(?:off|\d+)/g) ?? []).length === 2;
        });
        assert.deepEqual(await page.evaluate(() => window.__cubeBackends), ['js']);
        assert.equal(await page.evaluate(() => window.__BG_BACKEND_DIAG__.mainThreadBackend.activeBackend), 'js');
        assert.equal(requestsForMainScalar, 1);
        releaseScalar();
      }

      await page.waitForFunction((variant) => {
        const status = window.__BG_BACKEND_DIAG__.mainThreadBackend;
        return variant === 'scalar'
          ? status.activeBackend === 'wasm' && status.wasmVariant === 'scalar'
          : status.activeBackend === 'js' && Boolean(status.fallbackReason);
      }, expected);
      if (pending) {
        const roll = page.locator('#roll');
        if (await roll.isVisible()) await roll.click();
        await page.locator('#advice-button').click();
        await page.locator('#advice').waitFor({ state: 'visible' });
        assert.match(await page.locator('#advice').innerText(), /最善手.*\d+\/\d+/);
      }
      assert.equal(await page.evaluate(() => window.__BG_BACKEND_DIAG__.runtimeError), null);
      assert.equal(requestsForMainScalar, 1);
      console.log(`miniapp ${browserType.name()}: Worker停止後のヒント・着手・MAT (${scenario})`);
    } finally {
      releaseScalar();
      await context.close();
    }
  }

  for (const [blocked, message] of [
    ['**/*.wasm', /WASM バイナリの取得に失敗しました/],
    ['**/worker.js', /Worker を初期化できませんでした/],
  ]) {
    const context = await browser.newContext();
    await context.route(blocked, (route) => route.fulfill({ status: 503 }));
    const page = await context.newPage();
    await page.goto(base + '?wasmPreview=1');
    await page.locator('#loading').getByText(message).waitFor();
    assert(await page.locator('#start').isDisabled());
    await context.close();
  }
  const rollback = await browser.newPage();
  await rollback.goto(base + '?backend=js');
  await rollback.locator('#loading').getByText(/準備できました（JS/).waitFor();
  assert.equal(await rollback.evaluate(() => window.__BG_BACKEND_DIAG__.workerPool.activeBackend), 'js');
  console.log('miniapp: WASM/Worker failure is visible, JS rollback works');
} finally {
  await browser?.close();
  await new Promise((closed) => server.close(closed));
}
