// SPDX-License-Identifier: GPL-3.0-only
// Browser translation of upstream lib/services/trackers/simkl/{simkl_auth_service,
// simkl_client,simkl_tracker}.dart. Preserve the upstream ID-only request
// bodies, endpoint behavior and event model. Do not implement catalog guessing.
import {communityRatings} from './ratings.js';
import {VERSION, id} from './core.js';
import {plexExternalIds as simklMovieIds} from './external-ids.js';
export {plexExternalIds as simklMovieIds} from './external-ids.js';

export const SIMKL_CLIENT_ID = 'ec68bc6a9d04b3c50af8cc495f9c9bf478c2371b979aed7e3385bdb771b9b18d';
const BASE = 'https://api.simkl.com';
const SCOPE = 'media:read media:write';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const WRITE_GAP_MS = 1000;
const SAVED_RETRY_BASE_MS = 60000;
const SAVED_RETRY_MAX_MS = 3600000;
const PERSONAL_RATING_TTL_MS = 5 * 60 * 1000;

// Index the downloaded list once rather than scanning it for every title.
// First-match order matches the original list traversal, including unrated titles.
function indexPersonalRatings(data, bucket) {
  const entries = Array.isArray(data) ? data :
    (Array.isArray(data?.[bucket]) ? data[bucket] : []);
  const index = new Map();
  entries.forEach((entry, order) => {
    const ids = (bucket === 'movies' ? entry?.movie : entry?.show)?.ids || entry?.ids || {};
    const amount = Number(entry?.user_rating ?? entry?.rating);
    const score = Number.isFinite(amount) && amount > 0 ? Math.min(10, Math.round(amount)) : null;
    for (const [kind, value] of Object.entries(ids)) {
      if (value == null) continue;
      const key = kind + ':' + String(value);
      if (!index.has(key)) index.set(key, {order, score});
    }
  });
  return index;
}
function matchPersonalRating(index, ids) {
  let first;
  for (const [kind, value] of Object.entries(ids)) {
    if (value == null) continue;
    const candidate = index.get(kind + ':' + String(value));
    if (candidate && (!first || candidate.order < first.order)) first = candidate;
  }
  return first;
}

// Persisted stops from earlier versions may contain title/year fields, while
// current ones are ID-only. Compare media identity, not serialized payloads.
function stopIdentityKey(body) {
  const identity = body?.movie || body?.show;
  const ids = identity?.ids;
  if (!ids || typeof ids !== 'object') return null;
  const parts = Object.keys(ids).sort().filter(key => ids[key] != null && ids[key] !== '')
    .map(key => key + '=' + String(ids[key]));
  if (!parts.length) return null;
  if (body.movie) return 'movie:' + parts.join('|');
  if (!body.episode) return null;
  return 'episode:' + parts.join('|') + ':' + body.episode.season + ':' + body.episode.number;
}

function endpoint(path) {
  const url = new URL(path, BASE);
  // OAuth V2 endpoints are NOT normal Simkl API requests. Plezy's original
  // working client posts client_id/scope in the form body to a bare OAuth URL.
  // Do not add regular API identity query parameters to OAuth grant requests.
  if (!path.startsWith('/oauth2/')) {
    url.searchParams.set('client_id', SIMKL_CLIENT_ID);
    url.searchParams.set('app-name', 'plezy');
    url.searchParams.set('app-version', VERSION);
  }
  return url.href;
}
function oauthFailure(label, result) {
  const data = result && result.data || {};
  // Simkl includes a structured OAuth error and sometimes an explanation on
  // HTTP 400. Show the reason, never tokens, device codes or full responses.
  const code = typeof data.error === 'string' && /^[a-z_]{2,40}$/.test(data.error)
    ? data.error : '';
  const description = typeof data.error_description === 'string'
    ? data.error_description : (typeof data.message === 'string' ? data.message : '');
  const safeDescription = description.replace(/[A-Za-z0-9_\-]{24,}/g, '[redacted]')
    .replace(/[\r\n\t]+/g, ' ').slice(0, 160);
  return new Error(label + ' (HTTP ' + result.status + (code ? ': ' + code : '') + ').' +
    (safeDescription ? ' ' + safeDescription : ''));
}
async function send(path, {form, body, token, signal, timeout = 15000} = {}) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', abort);
  }
  const timer = setTimeout(abort, timeout);
  try {
    const response = await fetch(endpoint(path), {
      method: form || body ? 'POST' : 'GET',
      headers: {
        Accept: 'application/json',
        ...((form || body) ? {'Content-Type': 'application/json'} : {}),
        ...((body || token) ? {'simkl-api-key': SIMKL_CLIENT_ID} : {}),
        ...(token ? {Authorization: 'Bearer ' + token} : {})
      },
      // webOS-specific OAuth adaptation: native Plezy uses form bodyFields,
      // but the tested LG browser received HTTP 400 "Invalid JSON request"
      // until OAuth device/token requests were serialized as JSON.
      // Keep upstream grant fields, scope and headers; do not infer behavior.
      body: form || body ? JSON.stringify(form || body) : undefined,
      signal: controller.signal
    });
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (_) { /* Status still determines failure. */ }
    return {status: response.status, data, retryAfter: response.headers.get('Retry-After')};
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Simkl request cancelled or timed out.');
    throw new Error('Simkl is unreachable from this TV. Check the network, TLS certificate and CORS support.');
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', abort);
  }
}
export function parseSession(response, previous) {
  const scope = response && (response.scope || previous?.scope);
  if (!response || typeof response.access_token !== 'string' ||
      !response.access_token.startsWith('simkl_at_') ||
      typeof scope !== 'string' || !scope.split(' ').includes('media:write')) {
    throw new Error('Simkl did not grant a writable session. Reconnect with media:write permission.');
  }
  const refreshToken = response.refresh_token || (previous && previous.refreshToken);
  if (!refreshToken || typeof refreshToken !== 'string') throw new Error('Simkl omitted the refresh token.');
  const expires = Number(response.expires_in);
  if (!Number.isFinite(expires) || expires <= 0) throw new Error('Simkl returned an invalid token lifetime.');
  return {accessToken: response.access_token, refreshToken, expiresAt: Date.now() + expires * 1000,
    scope: response.scope || previous?.scope, pendingStops: previous?.pendingStops || [], retryNotBefore: previous?.retryNotBefore || 0};
}
export function validSession(session) {
  return !!(session && typeof session.accessToken === 'string' &&
    session.accessToken.startsWith('simkl_at_') && typeof session.refreshToken === 'string' &&
    session.refreshToken && Number.isFinite(session.expiresAt) &&
    typeof session.scope === 'string' && session.scope.split(' ').includes('media:write'));
}
export async function beginSimklLink(signal) {
  const result = await send('/oauth2/device', {form: {client_id: SIMKL_CLIENT_ID, scope: SCOPE}, signal});
  if (result.status !== 200) throw oauthFailure('Simkl device linking failed', result);
  const code = result.data;
  if (!code.device_code || !code.user_code || !code.verification_uri) throw new Error('Simkl returned an incomplete link code.');
  return code;
}
export async function pollSimklLink(code, signal) {
  const result = await send('/oauth2/token', {form: {grant_type: DEVICE_GRANT,
    client_id: SIMKL_CLIENT_ID, device_code: code.device_code}, signal});
  if (result.status === 200) return {session: parseSession(result.data)};
  const error = result.data && result.data.error;
  if (error === 'slow_down') return {pending: true, slowDown: true};
  if (error === 'authorization_pending' || result.status >= 500) return {pending: true};
  if (error === 'access_denied' || error === 'expired_token' || error === 'invalid_client') {
    throw new Error('Simkl authorization ' + (error === 'access_denied' ? 'was declined.' : 'expired or was rejected.'));
  }
  throw oauthFailure('Simkl authorization failed', result);
}
// Native SimklTracker.needsFribb is false. Simkl maps Plex catalog IDs
// itself, including TVDB episode numbering; do not remap through anime lists.
function identifiedPayload(item, ids) {
  if (!Object.keys(ids).length) return null;
  if (item.type === 'movie') return {movie: {ids}};
  const raw = item.raw;
  if (item.type !== 'episode' || !raw || raw.parentIndex == null || raw.index == null ||
      !Number.isInteger(Number(raw.parentIndex)) || !Number.isInteger(Number(raw.index)) ||
      Number(raw.parentIndex) < 0 || Number(raw.index) < 1) return null;
  return {show: {ids}, episode: {season: Number(raw.parentIndex), number: Number(raw.index)}};
}
export function scrobblePayload(item, show) {
  if (!item?.raw) return null;
  return identifiedPayload(item, simklMovieIds(item.type === 'movie' ? item.raw : show?.raw || show));
}
export function progressPercent(position, duration, ended = false) {
  if (ended) return 100;
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position)) return null;
  return Math.round(Math.max(0, Math.min(100, position / duration * 100)) * 100) / 100;
}

// Only send events when media state changes. Plex still owns its separate
// 10-second heartbeat to keep its own progress / session state up to date.
export class SimklTracker {
  constructor(getSession, setSession, onError = () => {}) {
    this.getSession = getSession;
    this.setSession = setSession;
    this.onError = onError;
    this.queue = Promise.resolve();
    this.refreshTask = null;
    this.refreshDelay = this.refreshRetryAt = 0;
    this.lastWrite = 0;
    this.holdUntil = Number(this.getSession()?.retryNotBefore) || 0;
    this.epoch = 0;
    this.personalRatingSnapshots = new Map();
    this.personalRatingToken = null;
    this.personalRatingGeneration = 0;
   }
  invalidatePersonalRatings(bucket) {
    // Series can be stored in either shows or anime.
    if (bucket === 'shows') {
      this.personalRatingSnapshots.delete('shows');
      this.personalRatingSnapshots.delete('anime');
    } else if (bucket) this.personalRatingSnapshots.delete(bucket);
    else this.personalRatingSnapshots.clear();
    ++this.personalRatingGeneration;
  }
  syncPersonalRatingAccount(session) {
    const token = validSession(session) ? session.accessToken : null;
    if (token !== this.personalRatingToken) {
      this.invalidatePersonalRatings();
      this.personalRatingToken = token;
    }
  }
  reset() {
    // Pending writes from a disconnected account must never be sent using
    // credentials for a different account linked on the same TV.
    ++this.epoch;
    this.refreshDelay = this.refreshRetryAt = 0;
    this.holdUntil = 0; this.lastWrite = 0;
    this.invalidatePersonalRatings();
    this.personalRatingToken = null;
  }
  async itemPayload(api, item) {
    // Match TrackerIdResolver: fetch the movie or parent SHOW identity through
    // the dedicated includeGuids request, independently of display metadata.
    const itemId = item.type === 'movie' ? item.id :
      item.type === 'episode' ? item.raw?.grandparentRatingKey : null;
    if (!itemId) return scrobblePayload(item);
    const ids = await api.fetchExternalIds(itemId);
    return identifiedPayload(item, ids);
  }
  createPlayback(api, item) {
    if (api?.server?.kind !== 'plex' || !validSession(this.getSession())) return null;
    const context = this.itemPayload(api, item), epoch = this.epoch;
    // A failure to look up Plex show identifiers must not interrupt playback.
    context.catch(() => {});
    let lastAction = null, stopped = false;
    const stopId = id();
    return {
      event: (action, position, duration, ended = false) => {
        if (stopped || !['start', 'pause', 'stop'].includes(action)) return Promise.resolve();
        if (action === 'pause' && lastAction !== 'start') return Promise.resolve();
        if (action === 'start' && lastAction === 'start') return Promise.resolve();
        if (action === 'stop' && lastAction === null) { stopped = true; return Promise.resolve(); }
        const percent = progressPercent(position, duration, ended);
        if (percent === null) return Promise.resolve();
        if (action === 'stop') stopped = true;
        lastAction = action;
        this.queue = this.queue.catch(() => {}).then(async () => {
          if (this.epoch !== epoch || !validSession(this.getSession())) return;
          const payload = await context;
          if (!payload || this.epoch !== epoch) return;
          const body = {...payload, progress: percent};
          // The live viewing always takes precedence over old queued stops.
          // Save the final stop first so it survives an offline/error response.
          if (action === 'stop') this.saveStop(stopId, body, epoch);
          await this.scrobble(action, body, epoch);
          if (action === 'stop') this.removeStop(stopId, epoch);
          else {
            // A successful new start supersedes a saved stop for the same
            // movie/episode. Replaying the old STOP would end the new viewing.
            if (action === 'start') this.removeStopsForIdentity(body, epoch);
            // Stale retries are best-effort maintenance, never UI errors or a
            // reason for a valid playback event to fail.
            await this.retryPendingStops(epoch, 1);
          }
        }).catch(error => this.onError(error.message));
        return this.queue;
      }
    };
  }
  // Explicit Plex mark watched/unwatched also syncs to Simkl, even if the
  // movie/episode was never opened in the player.
  markWatched(api, item, watched) {
    if (api?.server?.kind !== 'plex' || !validSession(this.getSession())) return Promise.resolve();
    const context = this.itemPayload(api, item), epoch = this.epoch;
    context.catch(() => {});
    this.queue = this.queue.catch(() => {}).then(async () => {
      if (this.epoch !== epoch || !validSession(this.getSession())) return;
      const payload = await context;
      if (!payload || this.epoch !== epoch) return;
      // A manual watch-state decision supersedes a queued playback stop for
      // this same title (especially Mark unwatched after a failed watched stop).
      const key = stopIdentityKey(payload);
      this.setSession({...this.getSession(), pendingStops: this.pendingStops().filter(entry => {
        if (key) return stopIdentityKey(entry.body) !== key;
        const {progress, ...media} = entry.body;
        return JSON.stringify(media) !== JSON.stringify(payload);
      })});
      const body = payload.movie ? {movies: [payload.movie]} : {
        shows: [{...payload.show, seasons: [{number: payload.episode.season,
          episodes: [{number: payload.episode.number}]}]}]
      };
      return this.post('/sync/history' + (watched ? '' : '/remove'), body, false, epoch);
    }).catch(error => this.onError(error.message));
    return this.queue;
  }
  pendingStops() {
    const pending = this.getSession()?.pendingStops;
    return Array.isArray(pending) ? pending.filter(entry => entry && typeof entry.id === 'string'
      && entry.body && Number.isFinite(entry.body.progress)
      && (entry.body.movie || (entry.body.show && entry.body.episode))).slice(-50) : [];
  }
  saveStop(stopId, body, epoch) {
    if (epoch !== this.epoch || !validSession(this.getSession())) return;
    const key = stopIdentityKey(body);
    const pending = this.pendingStops().filter(entry => entry.id !== stopId &&
      (!key || stopIdentityKey(entry.body) !== key));
    if (pending.length >= 50) throw new Error('Simkl has 50 unsent stops. Use Retry saved updates in settings.');
    this.setSession({...this.getSession(), pendingStops: pending.concat({id: stopId, body})});
  }
  removeStop(stopId, epoch) {
    if (epoch === this.epoch && validSession(this.getSession())) {
      this.setSession({...this.getSession(), pendingStops: this.pendingStops().filter(entry => entry.id !== stopId)});
    }
  }
  removeStopsForIdentity(body, epoch) {
    const key = stopIdentityKey(body);
    if (!key || epoch !== this.epoch || !validSession(this.getSession())) return;
    const pending = this.pendingStops();
    const remaining = pending.filter(entry => stopIdentityKey(entry.body) !== key);
    if (remaining.length !== pending.length)
      this.setSession({...this.getSession(), pendingStops: remaining});
  }
  postponeStop(entry, epoch) {
    if (epoch !== this.epoch || !validSession(this.getSession())) return;
    const attempts = Math.min(16, (Number(entry.attempts) || 0) + 1);
    const delay = Math.min(SAVED_RETRY_MAX_MS, SAVED_RETRY_BASE_MS * Math.pow(2, attempts - 1));
    this.setSession({...this.getSession(), pendingStops: this.pendingStops().map(saved =>
      saved.id === entry.id ? {...saved, attempts, retryAfter: Date.now() + delay} : saved)});
  }
  async retryPendingStops(epoch = this.epoch, limit = 50, manual = false) {
    // Rate-limit holds apply to the entire account. Don't repeatedly try
    // saved stops during the hold, including after an app restart.
    if (this.holdUntil > Date.now()) {
      if (manual) throw new Error('Simkl is rate limited. Saved stops will be retried after the hold.');
      return;
    }
    let failure, attempted = 0;
    for (const entry of this.pendingStops()) {
      if (epoch !== this.epoch || !validSession(this.getSession())) return;
      if (!manual && Number(entry.retryAfter) > Date.now()) continue;
      if (attempted++ >= limit) break;
      try {
        await this.scrobble('stop', entry.body, epoch);
        this.removeStop(entry.id, epoch);
      } catch (error) {
        if (epoch !== this.epoch || !validSession(this.getSession())) return;
        if (error.simklPermanent) {
          // id_err, not_found and item_not_found are permanent ID failures.
          // No Plex ID is stored with this stop to repair it in-place.
          // Discard instead of poisoning every subsequent playback.
          this.removeStop(entry.id, epoch);
          continue;
        }
        this.postponeStop(entry, epoch);
        failure = error;
        if (this.holdUntil > Date.now()) break;
      }
    }
    // Automatic retries are silent maintenance. An explicit Settings retry
    // may report an actionable transient/account failure.
    if (manual && failure) throw failure;
  }
  retryPending() {
    const epoch = this.epoch;
    this.queue = this.queue.catch(() => {}).then(() => this.retryPendingStops(epoch, 50, true))
      .catch(error => this.onError(error.message));
    return this.queue;
  }
  async getCommunityRatings(raw, kind, request) {
    const epoch=this.epoch;
    let session=this.getSession();
    if (!validSession(session) || this.holdUntil>Date.now()) return [];
    if (session.expiresAt<Date.now()+60000) session=await this.refresh();
    if (epoch!==this.epoch) return [];
    try {
      const result=await communityRatings(raw,kind,request,session.accessToken);
      return epoch===this.epoch?result:[];
    } catch (error) {
      if (error.status!==401 || epoch!==this.epoch) throw error;
      session=this.getSession()?.accessToken!==session.accessToken?this.getSession():await this.refresh();
      if (epoch!==this.epoch || !validSession(session)) return [];
      const result=await communityRatings(raw,kind,request,session.accessToken);
      return epoch===this.epoch?result:[];
    }
  }
  // TrackerRatingSource from upstream SimklTracker: only movies/shows,
  // /sync/ratings/{movies,shows,anime} for reads, matching external IDs.
  async ratingIds(api,item) {
    if (!api || !item) return {};
    const raw=item.raw||{};
    let ids=simklMovieIds(raw);
    if (!Object.keys(ids).length && api.fetchExternalIds)
      ids=await api.fetchExternalIds(item.id);
    return ids;
  }
  personalRatingBucket(bucket) {
    const previous = this.personalRatingSnapshots.get(bucket);
    if (previous && (previous.promise || Date.now() - previous.at < PERSONAL_RATING_TTL_MS))
      return previous.promise || Promise.resolve(previous.index);

    const epoch = this.epoch, generation = this.personalRatingGeneration;
    const task = (async () => {
      let session = this.getSession();
      if (!validSession(session)) return null;
      if (session.expiresAt < Date.now() + 60000) session = await this.refresh();
      if (epoch !== this.epoch) return null;
      let response = await send('/sync/ratings/' + bucket, {token: session.accessToken});
      if (response.status === 401 && epoch === this.epoch) {
        // Use an existing refresh where possible; do not refresh per title.
        session = this.getSession()?.accessToken !== session.accessToken ?
          this.getSession() : await this.refresh();
        if (epoch !== this.epoch || !validSession(session)) return null;
        response = await send('/sync/ratings/' + bucket, {token: session.accessToken});
      }
      if (epoch !== this.epoch) return null;
      if (response.status !== 200)
        throw new Error('Simkl rating lookup failed (HTTP ' + response.status + ').');
      return indexPersonalRatings(response.data, bucket);
    })();
    const record = {promise: task, index: null, at: 0};
    this.personalRatingSnapshots.set(bucket, record);
    // Do not retain failed requests or responses superseded by a rating change.
    task.then(index => {
      if (index && epoch === this.epoch && generation === this.personalRatingGeneration &&
          this.personalRatingSnapshots.get(bucket) === record) {
        record.promise = null;
        record.index = index;
        record.at = Date.now();
      }
    }, () => {
      if (this.personalRatingSnapshots.get(bucket) === record)
        this.personalRatingSnapshots.delete(bucket);
    });
    return task;
  }
  async getTitleRating(api,item) {
    if (!['movie','show'].includes(item?.type)) return null;
    const session = this.getSession();
    this.syncPersonalRatingAccount(session);
    if (!validSession(session)) return null;
    const epoch = this.epoch;
    const ids = await this.ratingIds(api,item);
    if (epoch !== this.epoch || !Object.keys(ids).length) return null;
    const buckets = item.type === 'movie' ? ['movies'] : ['shows','anime'];
    for (const bucket of buckets) {
      const current = this.getSession();
      this.syncPersonalRatingAccount(current);
      if (!validSession(current)) return null;
      const generation = this.personalRatingGeneration;
      const index = await this.personalRatingBucket(bucket);
      if (epoch !== this.epoch) return null;
      this.syncPersonalRatingAccount(this.getSession());
      // Never publish a stale in-flight read after a write or account change.
      if (generation !== this.personalRatingGeneration)
        return this.getTitleRating(api,item);
      if (!index) return null;
      const matched = matchPersonalRating(index, ids);
      if (matched) return matched.score;
    }
    return null;
  }
  async rateTitle(api,item,score) {
    if(!['movie','show'].includes(item?.type))throw Error('Simkl only rates movies and series.');
    if(!validSession(this.getSession()))throw Error('Connect Simkl to rate a title.');
    const ids=await this.ratingIds(api,item);
    if(!Object.keys(ids).length)throw Error('Plex has no external IDs for this Simkl rating.');
    if(score!==null&&(!Number.isInteger(score)||score<1||score>10))
      throw Error('Invalid Simkl rating.');
    const bucket=item.type==='movie'?'movies':'shows',payload={[bucket]:[{ids,...(score===null?{}:{rating:score})}]};
    const epoch=this.epoch;
    const task=this.queue.catch(()=>{}).then(async()=>{
      await this.post(score===null?'/sync/ratings/remove':'/sync/ratings',payload,false,epoch);
      if (epoch===this.epoch && validSession(this.getSession()))
        this.invalidatePersonalRatings(bucket);
    });
    this.queue=task;
    return task;
  }
  async refresh() {
    if (!this.refreshTask) {
      if (Date.now() < this.refreshRetryAt)
        throw new Error('Simkl token refresh is on hold. Try again later.');
      const epoch = this.epoch;
      this.refreshTask = (async () => {
        const existing = this.getSession();
        if (!validSession(existing)) throw new Error('Connect Simkl to continue tracking.');
        const res = await send('/oauth2/token', {form: {grant_type: 'refresh_token',
          client_id: SIMKL_CLIENT_ID, refresh_token: existing.refreshToken}});
        if (this.epoch !== epoch) throw new Error('Simkl account changed during token refresh.');
        if (res.status !== 200) {
          // A gateway can also return 400/401/403. Keep saved stops unless
          // the OAuth server explicitly rejects this grant.
          if ([400, 401, 403].includes(res.status) && res.data?.error === 'invalid_grant')
            this.setSession(null);
          throw new Error('Simkl token refresh failed (HTTP ' + res.status + ').');
        }
        const session = parseSession(res.data, existing);
        session.pendingStops = this.pendingStops();
        session.retryNotBefore = this.holdUntil;
        this.setSession(session);
        this.refreshDelay = this.refreshRetryAt = 0;
        // An ordinary token refresh keeps the same account's snapshots.
        if (this.personalRatingToken === existing.accessToken)
          this.personalRatingToken = session.accessToken;
        return session;
      })().catch(error => {
        // Retry on the next request, without a timer running during playback.
        if (epoch === this.epoch && validSession(this.getSession())) {
          this.refreshDelay = Math.min(300000, this.refreshDelay * 2 || 5000);
          this.refreshRetryAt = Date.now() + this.refreshDelay;
        }
        throw error;
      }).finally(() => { this.refreshTask = null; });
    }
    return this.refreshTask;
  }
  // Upstream SimklTracker.scrobble sends the ID-only object without any
  // catalog search, fuzzy matching, or second request after a 404.
  async scrobble(action, body, epoch = this.epoch) {
    // Migrate saved pre-fix stops too: native Plezy never sends empty IDs or
    // title/year guesses. Such old rows cannot be recovered: they stored no
    // Plex rating key. A new viewing resolves fresh server IDs.
    const identity = body.movie || body.show;
    if (!identity || !Object.keys(identity.ids || {}).length) return;
    const payload = body.movie ? {movie: {ids: identity.ids}} :
      {show: {ids: identity.ids}, episode: body.episode};
    return this.post('/scrobble/' + action, {...payload, progress: body.progress}, action === 'stop', epoch);
  }
  async post(path, body, allowConflict = false, epoch = this.epoch) {
    if (epoch !== this.epoch || !validSession(this.getSession())) return;
    // Do not leave every later playback event waiting behind a daily quota.
    if (this.holdUntil > Date.now()) throw new Error('Simkl updates are on hold. Saved stops can be retried later.');
    const waiting = this.lastWrite + WRITE_GAP_MS - Date.now();
    if (waiting > 0) await new Promise(resolve => setTimeout(resolve, waiting));
    if (epoch !== this.epoch) return;
    let current = this.getSession();
    if (!validSession(current)) return;
    if (current.expiresAt < Date.now() + 60000) current = await this.refresh();
    if (epoch !== this.epoch) return;
    const post = token => send(path, {body, token});
    this.lastWrite = Date.now();
    let result = await post(current.accessToken);
    if (epoch !== this.epoch) return;
    if (result.status === 401) {
      // Refresh once and replay only with a valid new token.
      current = this.getSession()?.accessToken !== current.accessToken ? this.getSession() : await this.refresh();
      if (epoch !== this.epoch || !validSession(current)) return;
      const delay = this.lastWrite + WRITE_GAP_MS - Date.now();
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      if (epoch !== this.epoch) return;
      this.lastWrite = Date.now();
      result = await post(current.accessToken);
      if (epoch !== this.epoch) return;
    }
    if (result.status === 409 && allowConflict) return;
    if (result.status === 429 || result.status === 412 ||
        (result.status === 400 && result.data?.error === 'RATE_LIMIT')) {
      const code = result.data?.error;
      const quota = ['user_limit_exceeded', 'app_limit_exceeded'].includes(code);
      let hold = result.status === 412 ? 300000 : result.status === 400 ? 5000
        : code === 'rate_limit' ? 2000 : quota ? 3600000 : 60000;
      if (result.status === 429 && code !== 'rate_limit' && result.retryAfter) {
        const delay = /^\d+$/.test(result.retryAfter) ? Number(result.retryAfter) * 1000
          : Date.parse(result.retryAfter) - Date.now();
        if (Number.isFinite(delay) && delay > 0) hold = Math.max(hold, delay);
      }
      this.holdUntil = Date.now() + hold;
      this.setSession({...this.getSession(), retryNotBefore: this.holdUntil});
      throw new Error('Simkl rate limited this update. Final stops are saved for the next action or Retry in settings.');
    }
    if (result.status === 404 && path.indexOf('/scrobble/') === 0 &&
        ['id_err', 'not_found', 'item_not_found'].includes(result.data?.error)) {
      const media = body?.movie || body?.show || {};
      const idKeys = Object.keys(media.ids || {});
      const error = new Error('Simkl could not match this title (HTTP 404: ' + result.data.error +
        '). IDs: ' + (idKeys.length ? idKeys.join(', ') : 'none') +
        '; title: ' + (media.title ? 'present' : 'missing') +
        '; year: ' + (media.year ? 'present' : 'missing') +
        '. Check the title and IDs in Plex and whether Simkl has this item.');
      error.simklPermanent = true;
      throw error;
    }
    if (result.status < 200 || result.status >= 300) {
      const code = typeof result.data?.error === 'string' && /^[a-z_]{2,40}$/.test(result.data.error)
        ? ' · ' + result.data.error : '';
      throw new Error('Simkl tracking rejected ' + path + ' (HTTP ' + result.status + code + ').');
    }
  }
}
