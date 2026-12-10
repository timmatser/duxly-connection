/**
 * Credentials Helper Module
 * Handles loading and storing credentials for multi-app support
 */

const { SSMClient, GetParameterCommand, GetParametersByPathCommand, PutParameterCommand, DeleteParameterCommand } = require('@aws-sdk/client-ssm');

const ssmClient = new SSMClient({ region: process.env.AWS_REGION || 'eu-central-1' });
const PREFIX = process.env.PARAMETER_STORE_PREFIX || '/shopify/duxly-connection';

// Cache for app credentials lookup by client_id
let appCredentialsCache = null;
let cacheTimestamp = 0;
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Get app credentials (client_id and client_secret) from Parameter Store
 * @param {string} appId - The app identifier (e.g., 'duxly-connection-hart-beach')
 * @returns {Promise<{clientId: string, clientSecret: string}>}
 */
async function getAppCredentials(appId) {
  const [clientIdResponse, clientSecretResponse] = await Promise.all([
    ssmClient.send(new GetParameterCommand({
      Name: `${PREFIX}/apps/${appId}/client-id`,
      WithDecryption: false,
    })),
    ssmClient.send(new GetParameterCommand({
      Name: `${PREFIX}/apps/${appId}/client-secret`,
      WithDecryption: true,
    })),
  ]);

  return {
    clientId: clientIdResponse.Parameter.Value,
    clientSecret: clientSecretResponse.Parameter.Value,
  };
}

/**
 * Get shop access token from Parameter Store
 * @param {string} appId - The app identifier
 * @param {string} shop - The shop domain (e.g., 'myshop.myshopify.com')
 * @returns {Promise<string>} The access token
 */
async function getShopAccessToken(appId, shop) {
  const response = await ssmClient.send(new GetParameterCommand({
    Name: `${PREFIX}/shops/${appId}/${shop}/access-token`,
    WithDecryption: true,
  }));

  return response.Parameter.Value;
}

/**
 * Per-shop lock around anything that obtains or replaces a shop's token pair
 * (code grant, refresh, delete). Shopify retires every other refresh token when
 * a new one is acquired, so two of these overlapping can leave a retired pair in
 * SSM. Creating a parameter with Overwrite=false is atomic in SSM; a lock older
 * than LOCK_STALE_MS belongs to a crashed run and is taken over.
 *
 * @param {number} waitMs how long to wait for a held lock; 0 = give up at once
 * @returns {Promise<{acquired: boolean, result?: any}>} fn's result when acquired
 */
const LOCK_STALE_MS = 2 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withShopLock(appId, shop, fn, { waitMs = 0, ssm = ssmClient, clock = () => Date.now() } = {}) {
  const name = `${PREFIX}/shops/${appId}/${shop}/refresh-lock`;
  const create = () => ssm.send(new PutParameterCommand({ Name: name, Value: String(clock()), Type: 'String', Overwrite: false }));
  const deadline = clock() + waitMs;
  let acquired = false;
  for (;;) {
    try {
      await create();
      acquired = true;
      break;
    } catch (err) {
      if (err.name !== 'ParameterAlreadyExists') throw err;
    }
    const held = await ssm.send(new GetParameterCommand({ Name: name })).catch(() => null);
    if (held && clock() - Number(held.Parameter.Value) >= LOCK_STALE_MS) {
      await ssm.send(new DeleteParameterCommand({ Name: name })).catch(() => {});
      continue;
    }
    if (clock() >= deadline) break;
    await sleep(500);
  }
  if (!acquired) return { acquired: false };
  try {
    return { acquired: true, result: await fn() };
  } finally {
    await ssm.send(new DeleteParameterCommand({ Name: name })).catch(() => {});
  }
}

/**
 * Store shop credentials in Parameter Store.
 *
 * For an expiring token (tokenData.refresh_token present) the refresh token is
 * written FIRST: if a later write fails, the stored refresh token is still the
 * newest one Shopify issued, and the refresher can recover from it. The expiry
 * times go last, so a half-written set looks stale and is refreshed again.
 *
 * @param {string} appId
 * @param {string} shop
 * @param {{access_token: string, scope?: string, expires_in?: number,
 *          refresh_token?: string, refresh_token_expires_in?: number}} tokenData
 * @param {{ssm?: object, now?: number, installed?: boolean}} [opts]
 *        installed=false for a refresh (keeps installed-at and scopes as they are)
 */
async function storeShopCredentials(appId, shop, tokenData, { ssm = ssmClient, now = Date.now(), installed = true } = {}) {
  const basePath = `${PREFIX}/shops/${appId}/${shop}`;
  const put = (name, value, type = 'String') => ssm.send(new PutParameterCommand({
    Name: `${basePath}/${name}`,
    Value: value,
    Type: type,
    Description: `Shopify ${name} for ${shop} (app: ${appId})`,
    Overwrite: true,
  }));
  const iso = (seconds) => new Date(now + seconds * 1000).toISOString();

  if (tokenData.refresh_token) {
    await put('refresh-token', tokenData.refresh_token, 'SecureString');
    await put('access-token', tokenData.access_token, 'SecureString');
    await put('access-token-expires-at', iso(tokenData.expires_in));
    await put('refresh-token-expires-at', iso(tokenData.refresh_token_expires_in));
  } else {
    await put('access-token', tokenData.access_token, 'SecureString');
    // A non-expiring install replaces an earlier expiring one: drop its leftovers
    // so the refresher stops touching this shop.
    for (const name of ['refresh-token', 'access-token-expires-at', 'refresh-token-expires-at']) {
      await ssm.send(new DeleteParameterCommand({ Name: `${basePath}/${name}` })).catch((err) => {
        if (err.name !== 'ParameterNotFound') throw err;
      });
    }
  }

  if (installed) {
    await put('scopes', tokenData.scope || '');
    await put('installed-at', new Date(now).toISOString());
    // A fresh authorisation ends any refresh-failure episode.
    await ssm.send(new DeleteParameterCommand({ Name: `${basePath}/refresh-failed-at` })).catch((err) => {
      if (err.name !== 'ParameterNotFound') throw err;
    });
  }
}

/**
 * Delete every parameter under /shops/{appId}/{shop}/ (exact path, one app),
 * whatever was stored there: token, refresh token, expiry times, scopes.
 * @returns {Promise<string[]>} the deleted parameter names
 */
async function deleteShopCredentials(appId, shop, ssm = ssmClient) {
  // Under the lock, so a refresh in flight cannot write the pair back afterwards.
  // Past the wait, delete anyway: an uninstall must not be blocked by a stuck lock.
  const { acquired, result } = await withShopLock(appId, shop, () => deleteShopParams(appId, shop, ssm), { waitMs: 15000, ssm });
  return acquired ? result : deleteShopParams(appId, shop, ssm);
}

async function deleteShopParams(appId, shop, ssm) {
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
  return names.filter((n) => !n.endsWith('/refresh-lock')); // our own lock is not a credential
}

/**
 * Whether this app requests expiring offline tokens at install.
 * Opt-in per app via {PREFIX}/apps/{appId}/expiring-tokens = "true". Required by
 * Shopify for every app created on or after 1 Dec 2026; apps created before
 * keep non-expiring tokens unless switched.
 */
async function usesExpiringTokens(appId) {
  try {
    const res = await ssmClient.send(new GetParameterCommand({ Name: `${PREFIX}/apps/${appId}/expiring-tokens` }));
    return (res.Parameter.Value || '').trim().toLowerCase() === 'true';
  } catch (err) {
    if (err.name === 'ParameterNotFound') return false;
    throw err;
  }
}

/**
 * Load all app credentials from Parameter Store
 * Returns a map of client_id -> { appId, clientId, clientSecret }
 */
async function loadAllAppCredentials() {
  const now = Date.now();
  if (appCredentialsCache && (now - cacheTimestamp) < CACHE_TTL_MS) {
    return appCredentialsCache;
  }

  const apps = {};
  let nextToken;

  do {
    const response = await ssmClient.send(new GetParametersByPathCommand({
      Path: `${PREFIX}/apps/`,
      Recursive: true,
      WithDecryption: true,
      NextToken: nextToken,
    }));

    for (const param of response.Parameters || []) {
      // Parse path: /shopify/duxly-connection/apps/{appId}/{key}
      const parts = param.Name.replace(`${PREFIX}/apps/`, '').split('/');
      if (parts.length >= 2) {
        const appId = parts[0];
        const key = parts[1];
        if (!apps[appId]) {
          apps[appId] = { appId };
        }
        if (key === 'client-id') {
          apps[appId].clientId = param.Value;
        } else if (key === 'client-secret') {
          apps[appId].clientSecret = param.Value;
        }
      }
    }

    nextToken = response.NextToken;
  } while (nextToken);

  // Create lookup map by client_id
  const credentialsByClientId = {};
  for (const appId of Object.keys(apps)) {
    const app = apps[appId];
    if (app.clientId && app.clientSecret) {
      credentialsByClientId[app.clientId] = {
        appId: app.appId,
        clientId: app.clientId,
        clientSecret: app.clientSecret,
      };
    }
  }

  appCredentialsCache = credentialsByClientId;
  cacheTimestamp = now;
  return credentialsByClientId;
}

/**
 * Find app credentials by client_id (Shopify API key)
 * @param {string} clientId - The Shopify client_id / API key
 * @returns {Promise<{appId: string, clientId: string, clientSecret: string}|null>}
 */
async function findAppByClientId(clientId) {
  const credentials = await loadAllAppCredentials();
  return credentials[clientId] || null;
}

/**
 * Get the OAuth scopes configured for an app from Parameter Store.
 * Lets each app request only the scopes its project needs, instead of one
 * hardcoded list shared by every client. Returns null when no per-app scopes
 * param exists, so the caller can fall back to a default.
 * @param {string} appId - The app identifier
 * @returns {Promise<string|null>} Comma-separated scope string, or null
 */
async function getAppScopes(appId) {
  try {
    const response = await ssmClient.send(new GetParameterCommand({
      Name: `${PREFIX}/apps/${appId}/scopes`,
      WithDecryption: false,
    }));
    const value = (response.Parameter.Value || '').trim();
    return value || null;
  } catch (err) {
    if (err.name === 'ParameterNotFound') return null;
    throw err;
  }
}

module.exports = {
  getAppCredentials,
  getAppScopes,
  getShopAccessToken,
  storeShopCredentials,
  deleteShopCredentials,
  findAppByClientId,
  loadAllAppCredentials,
  usesExpiringTokens,
  withShopLock,
  PREFIX,
};
