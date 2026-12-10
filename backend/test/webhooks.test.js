// Run: cd backend && npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createHandler, verifyWebhookHmac } = require('../functions/webhooks');

const APPS = {
  'cid-a': { appId: 'app-a', clientId: 'cid-a', clientSecret: 'secret-a' },
  'cid-b': { appId: 'app-b', clientId: 'cid-b', clientSecret: 'secret-b' },
};
const sign = (body, secret) => crypto.createHmac('sha256', secret).update(body).digest('base64');

function event(body, hmac, { shop = 'shop1.myshopify.com', topic = 'app/uninstalled', base64 = false } = {}) {
  return {
    headers: { 'X-Shopify-Topic': topic, 'X-Shopify-Hmac-Sha256': hmac, 'X-Shopify-Shop-Domain': shop },
    body: base64 ? Buffer.from(body).toString('base64') : body,
    isBase64Encoded: base64,
  };
}

function setup() {
  const calls = [];
  const handler = createHandler({
    loadApps: async () => APPS,
    deleteParams: async (appId, shop) => { calls.push([appId, shop]); return ['x', 'y']; },
  });
  return { handler, calls };
}

const BODY = '{"id":1,"domain":"shop1.myshopify.com"}';

test('unsigned request: 401, nothing deleted', async () => {
  const { handler, calls } = setup();
  const res = await handler({ headers: { 'X-Shopify-Topic': 'app/uninstalled', 'X-Shopify-Shop-Domain': 'shop1.myshopify.com' }, body: BODY });
  assert.equal(res.statusCode, 401);
  assert.deepEqual(calls, []);
});

test('wrongly signed request: 401, nothing deleted', async () => {
  const { handler, calls } = setup();
  for (const hmac of [sign(BODY, 'not-our-secret'), 'garbage', '', sign(BODY, '')]) {
    const res = await handler(event(BODY, hmac));
    assert.equal(res.statusCode, 401, `hmac=${hmac}`);
  }
  assert.deepEqual(calls, []);
});

test('signature over a different body: 401', async () => {
  const { handler, calls } = setup();
  const res = await handler(event(BODY + ' ', sign(BODY, 'secret-a')));
  assert.equal(res.statusCode, 401);
  assert.deepEqual(calls, []);
});

test('signed uninstall deletes only the signing app for that shop', async () => {
  const { handler, calls } = setup();
  const res = await handler(event(BODY, sign(BODY, 'secret-b')));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls, [['app-b', 'shop1.myshopify.com']]);
});

test('base64-encoded body is verified over the decoded bytes', async () => {
  const { handler, calls } = setup();
  const res = await handler(event(BODY, sign(BODY, 'secret-a'), { base64: true }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls, [['app-a', 'shop1.myshopify.com']]);
});

test('signed uninstall with a non-myshopify shop value deletes nothing', async () => {
  const { handler, calls } = setup();
  for (const shop of ['shop1', 'x/../../apps/app-a', 'shop1.myshopify.com/', 'evil.com', 'SHOP.myshopify.com']) {
    const res = await handler(event(BODY, sign(BODY, 'secret-a'), { shop }));
    assert.equal(res.statusCode, 200, shop);
  }
  assert.deepEqual(calls, []);
});

test('other signed topics are acknowledged without deleting', async () => {
  const { handler, calls } = setup();
  const res = await handler(event(BODY, sign(BODY, 'secret-a'), { topic: 'shop/update' }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls, []);
});

test('verifyWebhookHmac never throws on odd input', () => {
  assert.equal(verifyWebhookHmac(Buffer.from(BODY), 'AAAA', 'secret-a'), false);
  assert.equal(verifyWebhookHmac(Buffer.from(BODY), undefined, 'secret-a'), false);
  assert.equal(verifyWebhookHmac(Buffer.from(BODY), sign(BODY, ''), ''), false);
});

test('deleteShopCredentials deletes the exact app/shop path only, under the lock', async () => {
  const { deleteShopCredentials } = require('../functions/credentials');
  const params = new Set([
    '/shopify/duxly-connection/shops/app-a/shop1.myshopify.com/access-token',
    '/shopify/duxly-connection/shops/app-a/shop1.myshopify.com/scopes',
    '/shopify/duxly-connection/shops/app-b/shop1.myshopify.com/access-token',
    '/shopify/duxly-connection/shops/app-a/shop10.myshopify.com/access-token',
  ]);
  const paths = [];
  const ssm = {
    send: async (cmd) => {
      const i = cmd.input;
      switch (cmd.constructor.name) {
        case 'GetParametersByPathCommand':
          paths.push(i.Path);
          return { Parameters: [...params].filter((n) => n.startsWith(`${i.Path}/`)).map((Name) => ({ Name })) };
        case 'PutParameterCommand':
          if (params.has(i.Name) && i.Overwrite === false) throw Object.assign(new Error('x'), { name: 'ParameterAlreadyExists' });
          params.add(i.Name);
          return {};
        case 'DeleteParameterCommand':
          if (!params.delete(i.Name)) throw Object.assign(new Error('x'), { name: 'ParameterNotFound' });
          return {};
        default:
          throw new Error(cmd.constructor.name);
      }
    },
  };
  await deleteShopCredentials('app-a', 'shop1.myshopify.com', ssm);
  assert.deepEqual(paths, ['/shopify/duxly-connection/shops/app-a/shop1.myshopify.com']);
  assert.deepEqual([...params].sort(), [
    '/shopify/duxly-connection/shops/app-a/shop10.myshopify.com/access-token',
    '/shopify/duxly-connection/shops/app-b/shop1.myshopify.com/access-token',
  ]);
});
