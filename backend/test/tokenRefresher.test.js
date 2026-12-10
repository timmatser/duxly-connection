// Run: cd backend && npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRefresher } = require('../functions/tokenRefresher');
const { storeShopCredentials } = require('../functions/credentials');

const P = '/shopify/duxly-connection/shops';
const NOW = Date.parse('2026-12-10T12:00:00Z');
const tick = () => new Promise((r) => setImmediate(r));

/** In-memory SSM with versions, enough for the commands the code sends. */
function fakeSsm(initial = {}) {
  const params = new Map(Object.entries(initial).map(([k, v]) => [k, { Value: v, Version: 1 }]));
  const writes = [];
  return {
    params,
    writes,
    get: (name) => params.get(name)?.Value,
    async send(cmd) {
      await tick();
      const i = cmd.input;
      switch (cmd.constructor.name) {
        case 'GetParametersByPathCommand':
          return { Parameters: [...params].filter(([n]) => n.startsWith(i.Path.replace(/\/?$/, '/'))).map(([Name, p]) => ({ Name, ...p })) };
        case 'GetParameterCommand': {
          const p = params.get(i.Name);
          if (!p) throw Object.assign(new Error('nf'), { name: 'ParameterNotFound' });
          return { Parameter: { Name: i.Name, ...p } };
        }
        case 'PutParameterCommand': {
          const old = params.get(i.Name);
          if (old && i.Overwrite === false) throw Object.assign(new Error('exists'), { name: 'ParameterAlreadyExists' });
          params.set(i.Name, { Value: i.Value, Version: (old?.Version || 0) + 1 });
          if (!i.Name.endsWith('/refresh-lock')) writes.push(i.Name.split('/').pop());
          return {};
        }
        case 'DeleteParameterCommand':
          if (!params.delete(i.Name)) throw Object.assign(new Error('nf'), { name: 'ParameterNotFound' });
          return {};
        default:
          throw new Error(`unexpected ${cmd.constructor.name}`);
      }
    },
  };
}

function shopParams(appId, shop, { accessIn, refreshToken = 'R0', refreshIn = 80 * 86400e3 } = {}) {
  const b = `${P}/${appId}/${shop}`;
  return {
    [`${b}/access-token`]: 'A0',
    [`${b}/refresh-token`]: refreshToken,
    [`${b}/access-token-expires-at`]: new Date(NOW + accessIn).toISOString(),
    [`${b}/refresh-token-expires-at`]: new Date(NOW + refreshIn).toISOString(),
    [`${b}/scopes`]: 'read_products',
  };
}

/** Shopify's refresh grant: hands out numbered pairs, refuses unknown refresh tokens. */
function fakeShopify({ status } = {}) {
  let n = 0;
  const valid = new Set(['R0']);
  const calls = [];
  const refresh = async (shop, clientId, clientSecret, refreshToken) => {
    calls.push(refreshToken);
    await tick();
    if (status) return { ok: false, status, body: { error: 'invalid_request' } };
    if (!valid.has(refreshToken)) return { ok: false, status: 401, body: { error: 'invalid_request' } };
    n += 1;
    valid.add(`R${n}`);
    return { ok: true, status: 200, body: { access_token: `A${n}`, refresh_token: `R${n}`, expires_in: 3600, refresh_token_expires_in: 7776000, scope: 'read_products' } };
  };
  return { refresh, calls, valid };
}

function setup(initial, shopifyOpts) {
  const ssm = fakeSsm(initial);
  const shopify = fakeShopify(shopifyOpts);
  const rows = [];
  const handler = createRefresher({
    ssm,
    getApp: async () => ({ clientId: 'cid', clientSecret: 'sec' }),
    refresh: shopify.refresh,
    logError: async (row) => { rows.push(row); return true; },
    store: (a, s, body, o) => storeShopCredentials(a, s, body, { ...o, ssm }),
    clock: () => NOW,
  });
  return { ssm, shopify, rows, handler };
}

const B = `${P}/app-a/s1.myshopify.com`;

test('refreshes a token due within 40 minutes and stores the new pair', async () => {
  const { ssm, handler } = setup(shopParams('app-a', 's1.myshopify.com', { accessIn: 20 * 60e3 }));
  const { results } = await handler({});
  assert.equal(results['app-a/s1.myshopify.com'], 'refreshed');
  assert.equal(ssm.get(`${B}/access-token`), 'A1');
  assert.equal(ssm.get(`${B}/refresh-token`), 'R1');
  assert.equal(ssm.get(`${B}/access-token-expires-at`), new Date(NOW + 3600e3).toISOString());
  assert.equal(ssm.get(`${B}/scopes`), 'read_products'); // a refresh leaves install data alone
  // Refresh token first, expiry last: a crash part-way leaves a recoverable state.
  assert.deepEqual(ssm.writes, ['refresh-token', 'access-token', 'access-token-expires-at', 'refresh-token-expires-at']);
});

test('leaves fresh tokens and non-expiring shops alone', async () => {
  const { shopify, handler } = setup({
    ...shopParams('app-a', 's1.myshopify.com', { accessIn: 50 * 60e3 }),
    [`${P}/app-b/legacy.myshopify.com/access-token`]: 'shpat_legacy',
  });
  const { results } = await handler({});
  assert.deepEqual(results, {});
  assert.deepEqual(shopify.calls, []);
});

test('two refreshes at once leave one consistent, working pair behind', async () => {
  const { ssm, shopify, handler } = setup(shopParams('app-a', 's1.myshopify.com', { accessIn: 5 * 60e3 }));
  const [a, b] = await Promise.all([handler({}), handler({})]);
  const outcomes = [a.results['app-a/s1.myshopify.com'], b.results['app-a/s1.myshopify.com']].sort();
  assert.deepEqual(outcomes, ['busy', 'refreshed']);
  assert.equal(shopify.calls.length, 1, 'only one refresh reached Shopify');
  assert.equal(ssm.get(`${B}/refresh-lock`), undefined, 'lock released');
  const stored = ssm.get(`${B}/refresh-token`);
  assert.ok(shopify.valid.has(stored), 'stored refresh token is one Shopify issued');
  assert.equal(ssm.get(`${B}/access-token`), stored.replace('R', 'A'), 'access token belongs to the stored refresh token');
  // And the next refresh from what is stored works.
  ssm.params.get(`${B}/access-token-expires-at`).Value = new Date(NOW).toISOString();
  assert.equal((await handler({})).results['app-a/s1.myshopify.com'], 'refreshed');
});

test('a refused refresh token writes one duxly-errors row per incident, cleared on success', async () => {
  const { ssm, rows, shopify, handler } = setup(shopParams('app-a', 's1.myshopify.com', { accessIn: 5 * 60e3 }), { status: 401 });
  assert.equal((await handler({})).results['app-a/s1.myshopify.com'], 'failed');
  assert.deepEqual((await handler({})).results, {}, 'a refused token is not retried until reauthorised');
  assert.equal(shopify.calls.length, 1);
  assert.equal(rows.length, 1);
  assert.match(rows[0].message, /reauthorise/);
  assert.match(ssm.get(`${B}/refresh-failed-at`), /permanent$/);
  assert.equal(ssm.get(`${B}/refresh-lock`), undefined);
  // The merchant reauthorises: the callback stores a new pair and ends the episode.
  await storeShopCredentials('app-a', 's1.myshopify.com', { access_token: 'A9', refresh_token: 'R0', expires_in: 60, refresh_token_expires_in: 7776000, scope: 'x' }, { ssm, now: NOW });
  assert.equal(ssm.get(`${B}/refresh-failed-at`), undefined);
});

test('a failed duxly-errors write sets no marker, so the next run reports again', async () => {
  const { ssm, handler, rows } = setup(shopParams('app-a', 's1.myshopify.com', { accessIn: 5 * 60e3 }), { status: 401 });
  let ok = false;
  const h = createRefresher({
    ssm,
    getApp: async () => ({ clientId: 'cid', clientSecret: 'sec' }),
    refresh: async () => ({ ok: false, status: 401, body: { error: 'invalid_request' } }),
    logError: async (row) => { rows.push(row); return ok; },
    clock: () => NOW,
  });
  await h({});
  assert.equal(ssm.get(`${B}/refresh-failed-at`), undefined);
  ok = true;
  await h({});
  assert.equal(rows.length, 2);
  assert.ok(ssm.get(`${B}/refresh-failed-at`));
});

test('token-endpoint bodies never reach the error message', async () => {
  const ssm = fakeSsm(shopParams('app-a', 's1.myshopify.com', { accessIn: 5 * 60e3 }));
  const rows = [];
  const h = createRefresher({
    ssm,
    getApp: async () => ({ clientId: 'cid', clientSecret: 'sec' }),
    refresh: async () => ({ ok: true, status: 200, body: { access_token: 'shpat_SECRET', expires_in: 3600 } }),
    logError: async (row) => { rows.push(row); return true; },
    clock: () => NOW,
  });
  await h({});
  assert.equal(rows.length, 1);
  assert.doesNotMatch(JSON.stringify(rows), /shpat_SECRET/);
});

test('an uninstall waits for a refresh in flight, and the refresh cannot write the pair back', async () => {
  const { deleteShopCredentials } = require('../functions/credentials');
  const ssm = fakeSsm(shopParams('app-a', 's1.myshopify.com', { accessIn: 5 * 60e3 }));
  let deletion;
  const h = createRefresher({
    ssm,
    getApp: async () => ({ clientId: 'cid', clientSecret: 'sec' }),
    refresh: async () => {
      // The uninstall webhook arrives while Shopify is answering the refresh.
      deletion = deleteShopCredentials('app-a', 's1.myshopify.com', ssm);
      await new Promise((r) => setTimeout(r, 50));
      return { ok: true, status: 200, body: { access_token: 'A1', refresh_token: 'R1', expires_in: 3600, refresh_token_expires_in: 7776000 } };
    },
    logError: async () => true,
    clock: () => NOW,
  });
  assert.equal((await h({})).results['app-a/s1.myshopify.com'], 'refreshed');
  await deletion;
  assert.deepEqual([...ssm.params.keys()].filter((k) => k.startsWith(B)), [], 'nothing left for the uninstalled shop');
});

test('a shop deleted between listing and refresh is skipped without an alarm', async () => {
  const { ssm, rows, shopify, handler } = setup(shopParams('app-a', 's1.myshopify.com', { accessIn: 5 * 60e3 }));
  const origSend = ssm.send.bind(ssm);
  let done = false;
  ssm.send = async (cmd) => {
    const out = await origSend(cmd);
    if (!done && cmd.constructor.name === 'GetParametersByPathCommand') {
      done = true;
      for (const k of [...ssm.params.keys()]) if (k.startsWith(B)) ssm.params.delete(k);
    }
    return out;
  };
  assert.equal((await handler({})).results['app-a/s1.myshopify.com'], 'gone');
  assert.equal(rows.length, 0);
  assert.deepEqual(shopify.calls, []);
  assert.deepEqual([...ssm.params.keys()].filter((k) => k.startsWith(B)), []);
});

test('a run that saw the old expiry skips once the lock holder has refreshed', async () => {
  const { ssm, shopify, handler } = setup(shopParams('app-a', 's1.myshopify.com', { accessIn: 5 * 60e3 }));
  // Run B lists the shops (old expiry), then run A refreshes completely, then B continues.
  const origSend = ssm.send.bind(ssm);
  let hooked = false;
  ssm.send = async (cmd) => {
    const out = await origSend(cmd);
    if (!hooked && cmd.constructor.name === 'GetParametersByPathCommand') {
      hooked = true;
      assert.equal((await handler({})).results['app-a/s1.myshopify.com'], 'refreshed');
    }
    return out;
  };
  assert.equal((await handler({})).results['app-a/s1.myshopify.com'], 'skipped');
  assert.equal(shopify.calls.length, 1);
  assert.equal(ssm.get(`${B}/refresh-token`), 'R1');
});

test('a stale lock from a crashed run is taken over', async () => {
  const { ssm, handler } = setup({
    ...shopParams('app-a', 's1.myshopify.com', { accessIn: 5 * 60e3 }),
    [`${B}/refresh-lock`]: String(NOW - 5 * 60e3),
  });
  assert.equal((await handler({})).results['app-a/s1.myshopify.com'], 'refreshed');
  assert.equal(ssm.get(`${B}/refresh-lock`), undefined);
});

test('flag is cleared after a successful refresh', async () => {
  const { ssm, rows, handler } = setup({
    ...shopParams('app-a', 's1.myshopify.com', { accessIn: 5 * 60e3 }),
    [`${B}/refresh-failed-at`]: '2026-12-10T11:00:00Z',
  });
  assert.equal((await handler({})).results['app-a/s1.myshopify.com'], 'refreshed');
  assert.equal(ssm.get(`${B}/refresh-failed-at`), undefined);
  assert.equal(rows.length, 0);
});

test('expired refresh token: one row, no call to Shopify', async () => {
  const { shopify, rows, handler } = setup(shopParams('app-a', 's1.myshopify.com', { accessIn: -60e3, refreshIn: -1 }));
  assert.equal((await handler({})).results['app-a/s1.myshopify.com'], 'failed');
  assert.deepEqual(shopify.calls, []);
  assert.equal(rows.length, 1);
});

test('a reinstall during the refresh wins; no alarm', async () => {
  const ssm0 = shopParams('app-a', 's1.myshopify.com', { accessIn: 5 * 60e3 });
  const { ssm, rows, handler } = setup(ssm0);
  // The reinstall stores a new pair while the refresh request is in flight.
  const origSend = ssm.send.bind(ssm);
  let swapped = false;
  ssm.send = async (cmd) => {
    const out = await origSend(cmd);
    if (!swapped && cmd.constructor.name === 'GetParameterCommand' && cmd.input.WithDecryption) {
      swapped = true;
      await origSend({ constructor: { name: 'PutParameterCommand' }, input: { Name: `${B}/refresh-token`, Value: 'R-install' } });
      await origSend({ constructor: { name: 'PutParameterCommand' }, input: { Name: `${B}/access-token`, Value: 'A-install' } });
    }
    return out;
  };
  assert.equal((await handler({})).results['app-a/s1.myshopify.com'], 'superseded');
  assert.equal(ssm.get(`${B}/refresh-token`), 'R-install');
  assert.equal(ssm.get(`${B}/access-token`), 'A-install');
  assert.equal(rows.length, 0);
});

test('on-demand: force refreshes an older token, not one issued in the last minute', async () => {
  const older = setup(shopParams('app-a', 's1.myshopify.com', { accessIn: 50 * 60e3 }));
  assert.equal((await older.handler({ appId: 'app-a', shop: 's1.myshopify.com', force: true })).results['app-a/s1.myshopify.com'], 'refreshed');

  const fresh = setup(shopParams('app-a', 's1.myshopify.com', { accessIn: 3600e3 - 10e3 }));
  assert.deepEqual((await fresh.handler({ appId: 'app-a', shop: 's1.myshopify.com', force: true })).results, {});
  assert.deepEqual(fresh.shopify.calls, []);

  const unknown = setup({});
  assert.equal((await unknown.handler({ appId: 'x', shop: 'y.myshopify.com', force: true })).results['x/y.myshopify.com'], 'unknown');
});

test('a non-expiring install removes leftovers of an earlier expiring one', async () => {
  const ssm = fakeSsm(shopParams('app-a', 's1.myshopify.com', { accessIn: 0 }));
  await storeShopCredentials('app-a', 's1.myshopify.com', { access_token: 'shpat_x', scope: 'read_products' }, { ssm, now: NOW });
  assert.equal(ssm.get(`${B}/access-token`), 'shpat_x');
  assert.equal(ssm.get(`${B}/refresh-token`), undefined);
  assert.equal(ssm.get(`${B}/access-token-expires-at`), undefined);
  assert.ok(ssm.get(`${B}/installed-at`));
});
