/**
 * Webhook Handler for Shopify App Events
 *
 * Handles app/uninstalled: deletes the stored credentials of the ONE app and
 * shop the webhook was signed for.
 *
 * Every client app posts to this same endpoint, and Shopify's request does not
 * say which app it is for. The signature does: it is an HMAC of the raw body
 * under that app's client secret, so the app whose secret verifies is the app
 * the webhook belongs to. Nothing is read from or deleted in SSM before that.
 */

const crypto = require('crypto');
const { loadAllAppCredentials, PREFIX } = require('./credentials');
const { SSMClient, GetParametersByPathCommand, DeleteParameterCommand } = require('@aws-sdk/client-ssm');

const ssmClient = new SSMClient({ region: process.env.AWS_REGION || 'eu-central-1' });

// Shopify sends the permanent myshopify domain. Anything else is refused
// before it can become part of an SSM path.
const SHOP_DOMAIN_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/**
 * The request body exactly as Shopify sent it. API Gateway may base64 it.
 * @returns {Buffer}
 */
function rawBody(event) {
  const body = event.body || '';
  return event.isBase64Encoded ? Buffer.from(body, 'base64') : Buffer.from(body, 'utf8');
}

/**
 * True when hmacHeader is the base64 HMAC-SHA256 of body under secret.
 * Constant-time; never throws on a malformed or wrong-length header.
 */
function verifyWebhookHmac(body, hmacHeader, secret) {
  if (!secret || typeof hmacHeader !== 'string' || !hmacHeader) return false;
  const expected = crypto.createHmac('sha256', secret).update(body).digest();
  const given = Buffer.from(hmacHeader, 'base64');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/**
 * The app whose client secret signed this body, or null.
 * @param {Object<string, {appId: string, clientSecret: string}>} apps
 */
function findSigningApp(body, hmacHeader, apps) {
  for (const app of Object.values(apps)) {
    if (verifyWebhookHmac(body, hmacHeader, app.clientSecret)) return app;
  }
  return null;
}

/**
 * Delete every parameter under /shops/{appId}/{shop}/ (exact path, one app).
 * Covers whatever the callback stores there, including refresh tokens.
 */
async function deleteShopParams(appId, shop, ssm = ssmClient) {
  const path = `${PREFIX}/shops/${appId}/${shop}`;
  const names = [];
  let nextToken;
  do {
    const res = await ssm.send(new GetParametersByPathCommand({ Path: path, Recursive: true, NextToken: nextToken }));
    for (const p of res.Parameters || []) names.push(p.Name);
    nextToken = res.NextToken;
  } while (nextToken);

  for (const name of names) {
    await ssm.send(new DeleteParameterCommand({ Name: name })).catch((err) => {
      if (err.name !== 'ParameterNotFound') throw err;
    });
    console.log(`Deleted parameter: ${name}`);
  }
  return names;
}

function createHandler({ loadApps = loadAllAppCredentials, deleteParams = deleteShopParams } = {}) {
  return async (event) => {
    try {
      const headers = {};
      for (const [key, value] of Object.entries(event.headers || {})) {
        headers[key.toLowerCase()] = value;
      }
      const topic = headers['x-shopify-topic'];
      const hmacHeader = headers['x-shopify-hmac-sha256'];
      const shop = headers['x-shopify-shop-domain'];

      if (!topic || !hmacHeader || !shop) {
        console.warn('Rejected webhook: missing Shopify headers');
        return { statusCode: 401, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Unauthorized' }) };
      }

      const app = findSigningApp(rawBody(event), hmacHeader, await loadApps());
      if (!app) {
        console.warn(`Rejected webhook: no app secret verifies the signature (topic=${topic}, shop=${shop})`);
        return { statusCode: 401, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Unauthorized' }) };
      }

      console.log(`Verified webhook: topic=${topic}, shop=${shop}, app=${app.appId}`);

      if (topic !== 'app/uninstalled') {
        return { statusCode: 200, headers: JSON_HEADERS, body: JSON.stringify({ message: 'Webhook received' }) };
      }

      if (!SHOP_DOMAIN_RE.test(shop)) {
        // Signed by Shopify but not a shop we can map to a path: do nothing.
        console.error(`Signed uninstall with unexpected shop domain, nothing deleted: ${shop}`);
        return { statusCode: 200, headers: JSON_HEADERS, body: JSON.stringify({ deleted: 0 }) };
      }

      const deleted = await deleteParams(app.appId, shop);
      console.log(`App ${app.appId} uninstalled from ${shop}: deleted ${deleted.length} parameters`);
      return { statusCode: 200, headers: JSON_HEADERS, body: JSON.stringify({ deleted: deleted.length }) };
    } catch (error) {
      console.error('Webhook error:', error);
      return { statusCode: 500, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Internal server error' }) };
    }
  };
}

exports.handler = createHandler();
exports.createHandler = createHandler;
exports.verifyWebhookHmac = verifyWebhookHmac;
exports.findSigningApp = findSigningApp;
exports.deleteShopParams = deleteShopParams;
exports.SHOP_DOMAIN_RE = SHOP_DOMAIN_RE;
