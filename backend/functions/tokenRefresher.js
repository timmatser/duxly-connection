/**
 * Token Refresher: the ONE writer of expiring Shopify offline tokens.
 *
 * Apps on expiring tokens (apps/{appId}/expiring-tokens = "true") get a 1-hour
 * access token and a 90-day refresh token. This function keeps
 * shops/{appId}/{shop}/access-token fresh in SSM, so every consumer (Lambda,
 * script) only reads that parameter, exactly as for a non-expiring token.
 *
 * Why one writer: two processes refreshing from the same refresh token each get
 * a different new pair, and the one stored last may already be retired. The
 * function runs with reserved concurrency 1, so refreshes never overlap; that is
 * the lock. On top of that a refresh is only stored if the refresh token in SSM
 * is still the one it used (a reinstall in the meantime wins).
 *
 * Events:
 *   scheduled (every 15 min)      refresh every token that expires within REFRESH_WITHIN_MS
 *   {appId, shop, force?: true}   refresh one shop now (a consumer that got a 401).
 *                                 A refresh done in the last MIN_AGE_MS is not repeated.
 *
 * A failure that needs a human (refresh token rejected or expired, or the access
 * token runs out while refreshing keeps failing) writes ONE row to duxly-errors
 * and marks the shop with refresh-failed-at until a refresh succeeds again.
 */

const crypto = require('crypto');
const { SSMClient, GetParametersByPathCommand, GetParameterCommand, PutParameterCommand, DeleteParameterCommand } = require('@aws-sdk/client-ssm');
const { DynamoDBClient, PutItemCommand } = require('@aws-sdk/client-dynamodb');
const { getAppCredentials, storeShopCredentials, withShopLock, PREFIX } = require('./credentials');

const REFRESH_WITHIN_MS = 40 * 60 * 1000; // a consumer always reads a token with >= 25 min left
const MIN_AGE_MS = 60 * 1000;
const STOP_STARTING_WITH_MS_LEFT = 30 * 1000; // what is left over is due next run, still 25+ min before expiry
const APP_NAME = 'duxly-connection';

const ssmClient = new SSMClient({ region: process.env.AWS_REGION || 'eu-central-1' });
const ddbClient = new DynamoDBClient({ region: process.env.AWS_REGION || 'eu-central-1' });

/** Every shop that holds a refresh token, with its stored expiry times. */
async function listExpiringShops(ssm) {
  const shops = new Map();
  let nextToken;
  do {
    const res = await ssm.send(new GetParametersByPathCommand({ Path: `${PREFIX}/shops/`, Recursive: true, NextToken: nextToken }));
    for (const p of res.Parameters || []) {
      const [appId, shop, key] = p.Name.slice(`${PREFIX}/shops/`.length).split('/');
      if (!key || key === 'refresh-lock') continue;
      const id = `${appId}/${shop}`;
      if (!shops.has(id)) shops.set(id, { appId, shop, values: {} });
      // SecureStrings come back encrypted here; only the plain-text keys are used.
      shops.get(id).values[key] = p.Value;
    }
    nextToken = res.NextToken;
  } while (nextToken);

  return [...shops.values()]
    .filter((s) => 'refresh-token' in s.values)
    .map((s) => ({
      appId: s.appId,
      shop: s.shop,
      accessExpiresAt: Date.parse(s.values['access-token-expires-at']) || 0,
      refreshExpiresAt: Date.parse(s.values['refresh-token-expires-at']) || 0,
      failedAt: s.values['refresh-failed-at'] || null,
    }));
}

/** Shopify's refresh grant. Returns {ok, status, body}. Never throws on an HTTP error. */
async function shopifyRefresh(shop, clientId, clientSecret, refreshToken) {
  const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken }).toString(),
    signal: AbortSignal.timeout(20000),
  });
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  return { ok: res.ok, status: res.status, body };
}

async function logErrorSafe({ severity, message, details, source }, ddb = ddbClient) {
  try {
    const now = new Date().toISOString();
    const errorId = crypto.randomUUID();
    await ddb.send(new PutItemCommand({
      TableName: 'duxly-errors',
      Item: {
        PK: { S: `APP#${APP_NAME}` },
        SK: { S: `ERR#${now}#${errorId}` },
        errorId: { S: errorId },
        appName: { S: APP_NAME },
        severity: { S: severity },
        status: { S: 'new' },
        message: { S: message },
        details: { S: details || '' },
        source: { S: source },
        createdAt: { S: now },
        updatedAt: { S: now },
        ttl: { N: String(Math.floor(Date.now() / 1000) + 90 * 24 * 3600) },
      },
    }));
    return true;
  } catch (e) {
    console.error(`[duxly-errors] Failed to log error: ${e.message} | Original: ${message}`);
    return false;
  }
}

const notFound = (err) => err?.name === 'ParameterNotFound';

/** Shopify's error code only: a token-endpoint body can contain a token. */
function describe(res) {
  const code = res.body?.error ? String(res.body.error) : 'no error code';
  return `HTTP ${res.status} ${code}`.slice(0, 120);
}

function createRefresher({ ssm = ssmClient, getApp = getAppCredentials, refresh = shopifyRefresh, logError = logErrorSafe, store = storeShopCredentials, clock = () => Date.now() } = {}) {
  const base = (appId, shop) => `${PREFIX}/shops/${appId}/${shop}`;
  const readRefreshToken = (appId, shop) => ssm
    .send(new GetParameterCommand({ Name: `${base(appId, shop)}/refresh-token`, WithDecryption: true }))
    .then((r) => r.Parameter.Value, (err) => { if (notFound(err)) return null; throw err; });

  /**
   * One duxly-errors row per failure episode. The marker is only set once the
   * row is written, so a failed write is retried next run instead of going silent.
   * kind 'permanent' (Shopify refuses the refresh token) stops further attempts
   * until a new authorisation clears the marker; 'transient' keeps retrying.
   */
  async function markFailed(target, kind, message, details) {
    if (target.failedAt) {
      console.error(`Still failing (reported ${target.failedAt}): ${message}`);
      return;
    }
    console.error(message);
    if (!(await logError({ severity: 'error', message, details, source: 'tokenRefresher' }))) return;
    await ssm.send(new PutParameterCommand({
      Name: `${base(target.appId, target.shop)}/refresh-failed-at`,
      Value: `${new Date(clock()).toISOString()} ${kind}`,
      Type: 'String',
      Overwrite: true,
    }));
  }

  async function clearFailed(target) {
    if (!target.failedAt) return;
    await ssm.send(new DeleteParameterCommand({ Name: `${base(target.appId, target.shop)}/refresh-failed-at` })).catch((err) => {
      if (!notFound(err)) throw err;
    });
  }

  /** @returns {'refreshed'|'skipped'|'busy'|'gone'|'superseded'|'failed'|'transient'} */
  async function refreshOne(target, { force = false } = {}) {
    const { acquired, result } = await withShopLock(target.appId, target.shop, () => refreshLocked(target, force), { ssm, clock });
    return acquired ? result : 'busy';
  }

  async function refreshLocked(target, force) {
    const { appId, shop } = target;
    const now = clock();
    const label = `app ${appId} on ${shop}`;

    // Re-read under the lock: whoever held it before may have refreshed, reinstalled or deleted.
    const presented = await readRefreshToken(appId, shop);
    if (presented === null) return 'gone';
    const exp = await ssm.send(new GetParameterCommand({ Name: `${base(appId, shop)}/access-token-expires-at` })).catch(() => null);
    const storedExp = Date.parse(exp?.Parameter?.Value) || 0;
    if (storedExp !== target.accessExpiresAt && storedExp - now >= (force ? 0 : REFRESH_WITHIN_MS)) {
      return 'skipped';
    }

    if (target.refreshExpiresAt && target.refreshExpiresAt <= now) {
      await markFailed(target, 'permanent', `Shopify refresh token expired for ${label}: the merchant must open the app again to reauthorise`, '');
      return 'failed';
    }

    const { clientId, clientSecret } = await getApp(appId);
    let res;
    try {
      res = await refresh(shop, clientId, clientSecret, presented);
    } catch (e) {
      res = { ok: false, status: 0, body: { error: e.name } };
    }

    if (!res.ok || !res.body?.access_token || !res.body?.refresh_token) {
      const why = describe(res);
      if (res.status === 400 || res.status === 401) {
        if ((await readRefreshToken(appId, shop)) !== presented) return 'superseded';
        const message = res.body?.error === 'invalid_client'
          ? `Shopify rejected the client credentials of ${appId} while refreshing ${shop} (${why}): check the app's client secret in SSM`
          : `Shopify refused the refresh token for ${label} (${why}): the merchant must open the app again to reauthorise`;
        await markFailed(target, res.body?.error === 'invalid_client' ? 'transient' : 'permanent', message, why);
        return 'failed';
      }
      if (target.accessExpiresAt - now < 15 * 60 * 1000) {
        await markFailed(target, 'transient', `Shopify token refresh keeps failing for ${label}; the access token expires ${new Date(target.accessExpiresAt).toISOString()} (${why})`, why);
        return 'failed';
      }
      console.warn(`Transient refresh failure for ${label}, retried next run: ${why}`);
      return 'transient';
    }

    // Store only if the pair we refreshed is still the stored one. Reinstalls and
    // deletes take the same lock, so this is a second line of defence.
    if ((await readRefreshToken(appId, shop)) !== presented) {
      console.warn(`Refresh token for ${label} changed or was deleted during the refresh; keeping that`);
      return 'superseded';
    }

    await store(appId, shop, res.body, { ssm, now, installed: false });
    await clearFailed(target);
    console.log(`Refreshed ${label}: access token valid until ${new Date(now + res.body.expires_in * 1000).toISOString()}`);
    return 'refreshed';
  }

  async function handler(event = {}, context = {}) {
    const remaining = () => (context.getRemainingTimeInMillis ? context.getRemainingTimeInMillis() : Infinity);
    const now = clock();
    let shops;
    try {
      shops = await listExpiringShops(ssm);
    } catch (e) {
      // Nothing gets refreshed this run; within the hour every expiring token is dead.
      await logError({ severity: 'critical', message: `Token refresher cannot list shops: ${e.message}`, details: String(e.stack || e), source: 'tokenRefresher' });
      throw e;
    }

    let targets;
    if (event.appId && event.shop) {
      const t = shops.find((s) => s.appId === event.appId && s.shop === event.shop);
      if (!t) return { results: { [`${event.appId}/${event.shop}`]: 'unknown' } };
      // A token issued in the last minute is the answer to a parallel 401: don't refresh again.
      const issuedRecently = t.accessExpiresAt - now > 3600 * 1000 - MIN_AGE_MS;
      const due = t.accessExpiresAt - now < REFRESH_WITHIN_MS || (event.force && !issuedRecently);
      targets = due ? [t] : [];
      if (due) t.force = !!event.force;
    } else {
      targets = shops.filter((s) => s.accessExpiresAt - now < REFRESH_WITHIN_MS);
    }
    // Shopify refused these for good: wait for the merchant to reauthorise (the callback clears the marker).
    targets = targets.filter((t) => !String(t.failedAt || '').endsWith('permanent'));

    const results = {};
    for (const t of targets) {
      const key = `${t.appId}/${t.shop}`;
      if (remaining() < STOP_STARTING_WITH_MS_LEFT) {
        results[key] = 'deferred';
        continue;
      }
      try {
        results[key] = await refreshOne(t, { force: t.force });
      } catch (e) {
        console.error(`Refresh of ${key} crashed:`, e);
        results[key] = 'transient';
        if (t.accessExpiresAt - now < 15 * 60 * 1000) {
          await markFailed(t, 'transient', `Shopify token refresh crashed for app ${t.appId} on ${t.shop} and the access token expires soon: ${e.message}`, String(e.stack || e)).catch(() => {});
          results[key] = 'failed';
        }
      }
    }
    console.log(`Token refresher: ${shops.length} expiring shops, ${targets.length} due`, JSON.stringify(results));
    return { results };
  }

  return handler;
}

exports.handler = createRefresher();
exports.createRefresher = createRefresher;
exports.listExpiringShops = listExpiringShops;
