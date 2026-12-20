export const BASE = 'https://ai-interview.azzurrohotels.com/api/hotel/v1';
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class ApiError extends Error {
  constructor(message, status = 0, response = null) {
    super(message); this.status = status; this.response = response;
  }
}

export class HotelAPI {
  constructor(key, { base = BASE, interval = 270, timeout = 5000, onTime = () => {} } = {}) {
    this.key = key; this.base = base.replace(/\/$/, ''); this.interval = interval;
    this.timeout = timeout; this.onTime = onTime; this.last = 0; this.tail = Promise.resolve();
  }
  request(method, path, body) {
    const call = this.tail.then(() => this.send(method, path, body));
    this.tail = call.catch(() => {});
    return call;
  }
  async send(method, path, body) {
    await sleep(Math.max(0, this.last + this.interval - Date.now()));
    this.last = Date.now();
    let res;
    try {
      res = await fetch(this.base + path, {
        method, headers: { Authorization: 'Bearer ' + this.key, Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.timeout)
      });
    } catch (err) { throw new ApiError('Network error or timeout: ' + err.message); }
    let obj;
    const raw = await res.text();
    try { obj = JSON.parse(raw); } catch { throw new ApiError('Non-JSON response', res.status); }
    if (obj?.hotel_time !== undefined) this.onTime(obj.hotel_time);
    if (res.status === 429) {
      const delay = Number(res.headers.get('retry-after'));
      this.last = Date.now() + (Number.isFinite(delay) && delay > 0 ? delay * 1000 : 1000);
    }
    if (!res.ok || obj?.ok === false || obj?.success === false || obj?.error) {
      const detail = obj?.error?.message ?? obj?.error ?? obj?.message ?? obj?.detail ?? res.statusText;
      throw new ApiError(typeof detail === 'string' ? detail : JSON.stringify(detail), res.status, obj);
    }
    return obj;
  }
  get(path) { return this.request('GET', path); }
  post(path, body) { return this.request('POST', path, body); }
}
