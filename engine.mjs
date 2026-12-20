import { id, roomId, bookingId, floorOf, typeOf, normalizeType, occupied, ready, bool, cleanerPresent, knownVacancy, normStatus, terminal, staying, hotelMinutes,
  formatTime, compatible, preferences, planAssignments, roomCost, classifyMessage, makeReply } from './policy.mjs';

function unwrap(obj) { return obj?.data && !Array.isArray(obj.data) ? { ...obj, ...obj.data } : obj; }
// Some reports separate in-house and incoming guests or index rows by ID.
function reportRows(payload) {
  const rows = [];
  function walk(x, hint = '', depth = 0) {
    if (!x || typeof x !== 'object' || depth > 6) return;
    if (Array.isArray(x)) { for (const item of x) walk(item, '', depth + 1); return; }
    const obj = {};
    for (const [name, v] of Object.entries(x)) {
      const key = name.trim().replace(/([a-z])([A-Z])/g,'$1_$2').toLowerCase().replace(/[\s-]+/g,'_');
      obj[key] = v;
    }
    const raw = obj.booking_id ?? obj.booking_ref ?? obj.reservation_id ?? obj.id ?? (hint || null);
    if (raw != null && typeof raw !== 'object' && ['room_type','guest','status','comment','arrival_time','step_free','room','type'].some(k => k in obj)) {
      rows.push({ ...obj, booking_id: raw });
    }
    for (const [k, v] of Object.entries(x)) if (v && typeof v === 'object') walk(v, /^b[\s_-]*\d+$/i.test(k.trim()) ? k : '', depth + 1);
  }
  walk(payload);
  return rows;
}
function items(obj, name) {
  if (Array.isArray(obj)) return obj;
  if (Array.isArray(obj?.[name])) return obj[name];
  if (Array.isArray(obj?.data)) return obj.data;
  if (Array.isArray(obj?.data?.[name])) return obj.data[name];
  if (Array.isArray(obj?.items)) return obj.items;
  throw new Error('Unexpected response shape for ' + name);
}
const isWaiting = b => /^(waiting|arrived|waiting_for_room|awaiting_room|pending_assignment)$/.test(normStatus(b));
const already = err => /already (?:replied|answered|assigned|cleaning|being|in progress|scheduled|has (?:a )?reply|has (?:an )?answer)|duplicate|has (?:already )?been (?:replied|answered)|message already has a reply/i.test(err.message);
const asRoom = v => v && typeof v === 'object' ? v.room : v;
const finishedDay = s => {
  s = unwrap(s);
  return bool(s?.finished) || bool(s?.day_finished) || bool(s?.is_finished) || bool(s?.day_over) || bool(s?.done) || bool(s?.ended) ||
    ['finished', 'complete', 'completed', 'ended', 'done', 'day_finished', 'run_finished'].includes(String(s?.status ?? s?.state ?? '').toLowerCase());
};

export class HotelEngine {
  constructor(api, { log = console.log, now = () => Date.now() } = {}) {
    this.api = api; this.log = log; this.realNow = now; this.time = null; this.cursor = 0;
    this.bookings = new Map(); this.rooms = new Map(); this.seenEvents = new Set();
    this.eventFields = new Map(); this.arrivals = new Map(); this.activeAssignments = new Map();
    this.messages = new Map(); this.replies = new Set(); this.repairs = new Map(); this.completedRepairs = new Map();
    this.activeRepair = null; this.activeClean = new Map(); this.dirtySince = new Map();
    this.blocked = new Set(); this.releaseAt = new Map(); this.evacuate = new Set(); this.faulted = new Set(); this.priorityClean = new Set();
    this.maxCleaners = 2; this.repairer = true; this.noticeList = []; this.manual = [];
    this.cooldowns = new Map(); this.waitDiagnostics = new Map(); this.lastReport = -Infinity; this.lastStatus = -Infinity;
    this.lastRooms = -Infinity; this.lastEvents = -Infinity;
    this.reportIndex = new Map(); this.inspection = new Set(); this.lastRecovery = -Infinity;
    this.initialized = false; this.done = false;
    this.stats = { assignments: 0, moves: 0, cleanings: 0, replies: 0, repairs: 0, notices: 0, errors: 0 };
  }
  updateTime(value) { const m = hotelMinutes(value); if (m !== null) this.time = m; }
  say(kind, msg) { this.log(kind, msg, formatTime(this.time)); }
  at() { return this.time ?? 360; }
  rawRoom(r) { return this.rooms.get(id(r))?.room ?? Number(r); }
  excludes() { return new Set([...this.blocked, ...this.faulted]); }
  async read(path) {
    const obj = await this.api.get(path);
    this.updateTime(obj?.hotel_time);
    return obj;
  }
  async action(path, data, key, { cooldown = 3000, onAlready = false } = {}) {
    if ((this.cooldowns.get(key) ?? 0) > this.realNow()) return false;
    try {
      const obj = await this.api.post(path, data);
      this.updateTime(obj?.hotel_time); this.cooldowns.delete(key); return true;
    } catch (err) {
      if (onAlready && already(err)) { this.cooldowns.delete(key); return true; }
      this.cooldowns.set(key, this.realNow() + cooldown);
      this.stats.errors++;
      this.say('WARN', path + ' deferred: ' + err.message);
      return false;
    }
  }
  upsert(data, authoritative = false, occurred = this.at()) {
    if (!data || typeof data !== 'object') return;
    const { booking, changes, changed, change, fields, updates, ...rest } = data;
    const obj = v => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    const patch = { ...rest, ...(booking && typeof booking === 'object' ? booking : {}),
      ...obj(changes), ...obj(changed), ...obj(change), ...obj(fields), ...obj(updates) };
    for (const group of [changes, changed, change, fields, updates]) {
      if (Array.isArray(group)) for (const item of group) {
        if (item?.field || item?.name) patch[item.field ?? item.name] = item.new ?? item.new_value ?? item.to ?? item.value;
      }
    }
    // An update may be represented as {field, value}.
    if (typeof patch.field === 'string') patch[patch.field] = patch.new ?? patch.new_value ?? patch.to ?? patch.value;
    if (patch.roomType !== undefined && patch.room_type === undefined) patch.room_type = patch.roomType;
    if (patch.requested_room_type !== undefined && patch.room_type === undefined) patch.room_type = patch.requested_room_type;
    if (patch.type !== undefined && patch.room_type === undefined && normalizeType(patch.type)) patch.room_type = patch.type;
    if (patch.comments !== undefined && patch.comment === undefined) patch.comment = patch.comments;
    if (patch.stepFree !== undefined && patch.step_free === undefined) patch.step_free = patch.stepFree;
    for (const field of ['room_type', 'room', 'step_free', 'comment', 'arrival_time', 'nights', 'status', 'children']) {
      const v = patch[field];
      if (v && typeof v === 'object' && Object.hasOwn(v, 'new')) patch[field] = v.new;
      else if (v && typeof v === 'object' && Object.hasOwn(v, 'new_value')) patch[field] = v.new_value;
      else if (v && typeof v === 'object' && Object.hasOwn(v, 'to')) patch[field] = v.to;
      else if (v && typeof v === 'object' && Object.hasOwn(v, 'value')) patch[field] = v.value;
    }
    const k = bookingId(patch);
    if (!k) return;
    const b = this.bookings.get(k) ?? { booking_id: patch.booking_id ?? patch.id };
    const locked = this.eventFields.get(k) ?? new Map();
    for (const [field, value] of Object.entries(patch)) {
      if (['field', 'value', 'new', 'new_value', 'to', 'from', 'old'].includes(field) || value === undefined) continue;
      if (field === 'room_type' && !normalizeType(value)) continue;
      const stateField = ['status', 'room'].includes(field);
      // Cached reports can repair missing/outdated event fields once their
      // guaranteed hourly refresh has elapsed. Never undo live state transitions.
      const eventTooOld = !stateField && this.at() - (locked.get(field) ?? -Infinity) >= 60;
      if (authoritative || !locked.has(field) || eventTooOld || b[field] === undefined || b[field] === null) b[field] = field === 'room_type' ? normalizeType(value) : value;
      if (authoritative) locked.set(field, occurred);
    }
    this.bookings.set(k, b); this.eventFields.set(k, locked);
    if (terminal(b)) this.arrivals.delete(k);
    else if (isWaiting(b) && !this.arrivals.has(k)) this.arrivals.set(k, this.at());
  }
  async syncReport() {
    const obj = await this.read('/bookings');
    const rows = reportRows(obj);
    const first = Number(obj.page ?? 1), pages = Number(obj.pages ?? 1);
    if (![0,1].includes(first) || !Number.isInteger(pages) || pages < 1 || pages > 50)
      throw new Error('Unrecognized booking pagination. Check API report.');
    for (let i=1; i<pages; i++) {
      const page = first + i;
      const part = await this.read('/bookings?page=' + page);
      if (Number(part.page) !== page || Number(part.pages) !== pages ||
          (obj.report_time && part.report_time !== obj.report_time) || !Array.isArray(part.bookings))
        throw new Error('Incomplete or changed booking report at page ' + page + '. Retrying.');
      rows.push(...reportRows(part));
    }
    for (const b of rows) {
      this.upsert(b);
      const k = bookingId(b);
      if (normalizeType(b.room_type ?? b.type)) this.reportIndex.set(k.replace(/^B(?=\d+$)/,''), b);
    }
    const summary = JSON.stringify({keys: Object.keys(obj).slice(0,10), rows: rows.length,
      typed: rows.filter(b => normalizeType(b.room_type ?? b.type)).length,
      fields: Object.keys(rows[0] ?? {}), ids: rows.map(bookingId).slice(0,35)});
    if (summary !== this.reportSummary) { this.say('REPORT', summary); this.reportSummary = summary; }
    this.lastReport = this.realNow();
  }
  async recoverArrivals() {
    const incomplete = () => this.waiters().filter(b => !preferences(b).knownType || b.step_free == null);
    if (!incomplete().length) return;
    if (this.realNow() - this.lastRecovery > 3200) {
      this.lastRecovery = this.realNow();
      try { await this.syncReport(); }
      catch (err) {
        if ([401,403].includes(err.status)) throw err;
        this.say('WARN','Arrival report refresh failed: ' + err.message);
      }
    }
    for (const b of incomplete()) {
      const k = bookingId(b);
      const match = this.reportIndex.get(k.replace(/^B(?=\d+$)/,''));
      if (match) this.upsert({ ...match, booking_id: b.booking_id });
    }
  }
  async syncRooms() {
    const obj = await this.read('/rooms');
    const next = new Map();
    for (const r of items(obj, 'rooms')) {
      const k = roomId(r);
      if (!/^[1-4]0[1-5]$/.test(k)) continue;
      next.set(k, r);
      if (bool(r.clean)) { this.dirtySince.delete(k); this.activeClean.delete(k); if (!this.inspection.has(k)) this.priorityClean.delete(k); }
      else if (!occupied(r) && !this.dirtySince.has(k)) this.dirtySince.set(k, this.at());
    }
    if (!next.size) throw new Error('No room records; refusing room allocation with incomplete data');
    this.rooms = next;
    this.lastRooms = this.realNow();
    // Current room occupancy outweighs a cached report's status and assigned room.
    for (const b of this.bookings.values()) {
      const k = bookingId(b);
      for (const r of this.rooms.values()) {
        if (!occupied(r)) continue;
        const o = r.occupied_by;
        const oid = id(typeof o === 'object' ? o.booking_id ?? o.id ?? o.guest : o);
        if (oid === k || (b.guest && oid === id(b.guest))) {
          this.arrivals.delete(k); this.activeAssignments.delete(k);
          this.upsert({ booking_id: b.booking_id ?? b.id, room: r.room, status: 'checked_in' }, true);
          break;
        }
      }
    }
    for (const [k, info] of this.activeAssignments) {
      if (this.realNow() - info.sent > 6000) this.activeAssignments.delete(k);
    }
    for (const [k, started] of this.activeClean) {
      if (this.at() >= started + 40 && !cleanerPresent(this.rooms.get(k))) this.activeClean.delete(k);
    }
    if (this.activeRepair && this.at() >= this.activeRepair.started + 48) {
      this.say('WARN', 'Repair completion event not received for room ' + this.activeRepair.room + '; releasing worker after expected completion window.');
      this.activeRepair = null;
    }
  }
  processEvent(e) {
    const eventKey = id(e.event_id);
    if (eventKey && this.seenEvents.has(eventKey)) return;
    const d = e.data ?? {};
    const k = bookingId(d) || bookingId(d.booking);
    const when = hotelMinutes(e.occurred_at) ?? this.at();
    switch (e.type) {
      case 'booking.created': case 'booking.changed': {
        this.upsert(d, true, when);
        const b = this.bookings.get(k);
        if (b) this.say('BOOKING', JSON.stringify({ event: e.type, id: k, type: b.room_type ?? b.type, step_free: b.step_free, comment: b.comment, arrival_time: b.arrival_time }));
        break;
      }
      case 'booking.cancelled':
        if (k) { this.upsert({ booking_id: d.booking_id ?? k, status: 'cancelled' }, true, when); this.arrivals.delete(k); }
        break;
      case 'guest.arrived':
        if (k) {
          const arrival = Object.fromEntries(Object.entries(d).filter(([,v]) => v !== null && v !== ''));
          this.upsert({ ...arrival, booking_id: d.booking_id ?? k, status: 'arrived' }, true, when);
          this.arrivals.set(k, when); const b = this.bookings.get(k);
          this.say('ARRIVAL', 'Booking ' + k + ' arrived: ' + JSON.stringify({ type: b?.room_type ?? b?.type, step_free: b?.step_free, comment: b?.comment }));
        }
        break;
      case 'guest.checked_out':
        if (k) { this.upsert({ booking_id: d.booking_id ?? k, status: 'checked_out' }, true, when); this.arrivals.delete(k); }
        if (d.room != null) this.dirtySince.set(id(d.room), when);
        break;
      case 'guest.left': case 'guest.walked_out': case 'guest.no_show': case 'booking.expired':
        if (k) { this.upsert({ booking_id: d.booking_id ?? k, status: 'left' }, true, when); this.arrivals.delete(k); }
        break;
      case 'message.received': {
        const mid = id(d.message_id);
        if (mid && !this.replies.has(mid)) {
          const policy = classifyMessage(d.text);
          this.messages.set(mid, { ...d, policy, when, deadline: when + (policy.topics.includes('safety') ? 30 : 120) });
          this.say('MESSAGE', 'Message ' + mid + ': ' + policy.topics.join(', '));
          if (policy.repair) this.queueRepair({ booking: k, when, urgent: policy.topics.includes('safety'), hazard: policy.seriousRoomHazard,
            room: d.room ?? (staying(this.bookings.get(k)) ? this.bookings.get(k)?.room : undefined) });
        }
        break;
      }
      case 'cleaning.finished':
        this.activeClean.delete(id(d.room)); this.dirtySince.delete(id(d.room)); this.priorityClean.delete(id(d.room));
        this.say('CLEAN', 'Completed room ' + id(d.room)); break;
      case 'repair.finished':
        if (this.activeRepair?.room === id(d.room)) this.activeRepair = null;
        this.completedRepairs.set(id(d.room), when);
        for (const [key, job] of this.repairs) if (id(job.room) === id(d.room) && job.when <= when) this.repairs.delete(key);
        this.faulted.delete(id(d.room)); this.say('REPAIR', 'Completed room ' + id(d.room)); break;
      case 'notice':
        this.noticeList.push({ text: String(d.text ?? e.text ?? ''), when });
        this.stats.notices++; this.say('NOTICE', '\n' + this.noticeList.at(-1).text + '\nCheck this notice now. Type help for manual commands.');
        this.manual.push({ command: 'notice-auto', text: this.noticeList.at(-1).text });
        break;
      default: this.say('EVENT', 'Unhandled event type: ' + e.type);
    }
    if (eventKey) this.seenEvents.add(eventKey);
  }
  async syncEvents() {
    for (let page = 0; page < 20; page++) {
      const obj = await this.read('/events?after=' + encodeURIComponent(this.cursor));
      const events = items(obj, 'events');
      for (const e of events) this.processEvent(e);
      const next = obj?.next ?? obj?.data?.next ?? obj?.next_cursor ?? events.at(-1)?.event_id ?? this.cursor;
      const unchanged = id(next) === id(this.cursor);
      this.cursor = next;
      if (events.length < 50 || unchanged) break;
    }
    this.lastEvents = this.realNow();
  }
  findRoom(b) {
    if (!b) return null;
    const k = bookingId(b);
    for (const r of this.rooms.values()) {
      const o = r.occupied_by;
      const oid = id(o && typeof o === 'object' ? o.booking_id ?? o.id ?? o.guest : o);
      if (occupied(r) && (oid === k || (b.guest && oid === id(b.guest)))) return r;
    }
    const r = this.rooms.get(id(asRoom(b.room)));
    return r && occupied(r) && staying(b) ? r : null;
  }
  guestOf(r) {
    const o = r.occupied_by;
    const oid = id(o && typeof o === 'object' ? o.booking_id ?? o.id ?? o.guest : o);
    if (!occupied(r)) return null;
    return this.bookings.get(oid) ?? [...this.bookings.values()].find(b =>
      !terminal(b) && (id(b.guest) === oid || (id(asRoom(b.room)) === roomId(r) && staying(b)))) ?? null;
  }
  queueRepair(job) {
    const k = job.room != null ? 'room:' + id(job.room) : 'booking:' + id(job.booking);
    if (k === 'booking:') return;
    const prev = this.repairs.get(k);
    this.repairs.set(k, { ...prev, ...job, when: Math.min(prev?.when ?? job.when, job.when),
      urgent: Boolean(prev?.urgent || job.urgent), hazard: Boolean(prev?.hazard || job.hazard) });
  }
  async respond() {
    const pending = [...this.messages.values()].sort((a, b) => a.deadline - b.deadline);
    for (const m of pending.slice(0, 6)) {
      const mid = id(m.message_id);
      if (this.replies.has(mid)) { this.messages.delete(mid); continue; }
      const body = { message_id: m.message_id, text: makeReply(m.text, m.policy), topics: m.policy.topics, escalate: m.policy.escalate };
      if (await this.action('/reply', body, 'reply:' + mid, { onAlready: true })) {
        this.replies.add(mid); this.messages.delete(mid); this.stats.replies++;
        this.say('REPLY', mid + ' ' + body.topics.join(', ') + (body.escalate ? ' [ESCALATED]' : ''));
      }
    }
  }
  discoverFaults() {
    for (const [key, job] of this.repairs) {
      if (!job.room && job.booking) {
        const b = this.bookings.get(id(job.booking));
        const r = this.findRoom(b);
        // Remember the original fault location before a guest is moved.
        if (r) job.room = r.room;
      }
      if (job.room && (this.completedRepairs.get(id(job.room)) ?? -Infinity) >= job.when) {
        this.repairs.delete(key); continue;
      }
      if (job.hazard && job.room) { this.faulted.add(id(job.room)); this.evacuate.add(id(job.room)); }
    }
  }
  waiters() {
    return [...this.arrivals.entries()].map(([k, since]) => {
      const b = this.bookings.get(k);
      return b && !terminal(b) && this.at() < since + 30 && !this.findRoom(b) && !this.activeAssignments.has(k) ?
        { ...b, waitSince: since } : null;
    }).filter(Boolean);
  }
  future() {
    return [...this.bookings.values()].filter(b => !terminal(b) && !staying(b) && !this.arrivals.has(bookingId(b)) &&
      !this.findRoom(b) && !this.activeAssignments.has(bookingId(b)));
  }
  async assign(b, r, moving = false) {
    const k = bookingId(b), rk = roomId(r);
    const live = this.rooms.get(rk);
    if (!live || !compatible(b, live, this.excludes())) return false;
    if (!moving && this.findRoom(b)) { this.arrivals.delete(k); return false; }
    const old = this.findRoom(b);
    if (!preferences(b).knownType) {
      if (!this.waitDiagnostics.has(k)) this.say('REVIEW', k + ' missing booking details. Refreshing report before assigning.');
      this.waitDiagnostics.set(k,'missing'); return false;
    }
    if (moving && (!old || roomId(old) === rk)) return false;
    const succeeded = await this.action('/assign', { booking_id: b.booking_id ?? b.id, room: live.room }, 'assign:' + k, {cooldown: 850});
    if (!succeeded) return false;
    this.arrivals.delete(k);
    this.activeAssignments.set(k, { room: rk, sent: this.realNow() });
    this.upsert({ booking_id: b.booking_id ?? b.id, room: live.room, status: 'checked_in' }, true);
    // Update the in-cycle snapshot to prevent double assignment or cleaning an occupied room.
    this.rooms.set(rk, { ...live, occupied_by: b.booking_id ?? b.id });
    if (old) {
      const oldId = roomId(old);
      this.rooms.set(oldId, { ...old, occupied_by: null, clean: false });
      this.dirtySince.set(oldId, this.at());
      if (this.inspection.has(oldId)) this.priorityClean.add(oldId);
    }
    this.stats[moving ? 'moves' : 'assignments']++;
    this.say(moving ? 'MOVE' : 'ASSIGN', k + (old ? ' from ' + roomId(old) : '') + ' → room ' + rk);
    return true;
  }
  async relocate() {
    for (const rk of [...this.evacuate]) {
      const r = this.rooms.get(rk);
      if (!r || !occupied(r)) { this.evacuate.delete(rk); continue; }
      const b = this.guestOf(r);
      if (!b) { this.say('WARN', 'Evacuation needed for room ' + rk + '; unknown booking ID. Use bookings/rooms to inspect.'); continue; }
      const candidate = [...this.rooms.values()].filter(x => compatible(b, x, this.excludes()))
        .sort((a, z) => roomCost(b, a, this.future()) - roomCost(b, z, this.future()))[0];
      if (candidate) await this.assign(b, candidate, true);
      else this.say('WARN', 'No suitable safe room available to move booking ' + bookingId(b) + '.');
    }
  }
  async allocate() {
    for (const [k, since] of this.arrivals) {
      if (this.at() >= since + 30) {
        this.arrivals.delete(k);
        this.upsert({ booking_id: k, status: 'expired' }, true);
        this.say('WARN', 'Booking ' + k + ' exceeded its 30-minute arrival wait.');
      }
    }
    const waiters = this.waiters();
    const rooms = [...this.rooms.values()];
    const excluded = this.excludes();
    const plan = planAssignments(waiters, rooms, excluded, this.future());
    const planned = new Set(plan.map(p => bookingId(p.booking)));
    for (const b of waiters) {
      const k = bookingId(b);
      if (planned.has(k)) continue;
      const p = preferences(b);
      const available = rooms.filter(r => ready(r) && !excluded.has(roomId(r))).map(r => roomId(r) + '/' + typeOf(r));
      const diagnostic = JSON.stringify({ bookedType: p.knownType || 'unknown (report lookup)', requested: p.requested,
        stepFree: p.stepFree, preference: b.comment ?? '', available, eligible: rooms.filter(r => compatible(b, r, excluded)).map(roomId) });
      if (this.waitDiagnostics.get(k) !== diagnostic) {
        this.waitDiagnostics.set(k, diagnostic); this.say('WAIT', k + ' ' + diagnostic);
      }
    }
    for (const { booking, room } of plan) await this.assign(booking, room);
  }
  async dispatchRepair() {
    if (!this.repairer || this.activeRepair) return;
    const jobs = [...this.repairs.entries()].sort(([, a], [, b]) => Number(b.urgent) - Number(a.urgent) || a.when - b.when);
    for (const [key, job] of jobs) {
      const r = this.rooms.get(id(job.room));
      if (!r || cleanerPresent(r) || this.activeClean.has(roomId(r))) continue;
      const rid = roomId(r);
      if (await this.action('/repair', { room: r.room }, 'repair:' + rid, { onAlready: true })) {
        this.activeRepair = { room: rid, started: this.at() };
        for (const [other, j] of this.repairs) if (id(j.room) === rid) this.repairs.delete(other);
        this.stats.repairs++; this.say('REPAIR', 'Dispatched worker to room ' + rid);
        break;
      }
    }
  }
  async dispatchCleaning() {
    const busy = new Set([...this.activeClean.keys(), ...[...this.rooms.values()].filter(cleanerPresent).map(roomId)]);
    let capacity = Math.max(0, this.maxCleaners - busy.size);
    if (!capacity) return;
    const waiters = this.waiters();
    const urgency = r => {
      const rk = roomId(r), hypothetical = { ...r, clean: true, cleaner_inside: false };
      return (this.priorityClean.has(rk) ? 500 : 0) +
        (waiters.some(b => compatible(b, hypothetical, this.excludes())) ? 250 : 0) +
        Math.max(0, this.at() - (this.dirtySince.get(rk) ?? this.at()));
    };
    const queue = [...this.rooms.values()].filter(r => {
      const rk = roomId(r);
      return knownVacancy(r) && !occupied(r) && !cleanerPresent(r) && !busy.has(rk) &&
        (r.clean === false || r.clean === 0 || String(r.clean).toLowerCase() === 'false') &&
        !this.faulted.has(rk) && this.activeRepair?.room !== rk &&
        (!this.blocked.has(rk) || this.priorityClean.has(rk) || this.inspection.has(rk));
    }).sort((a, b) => urgency(b) - urgency(a));
    for (const r of queue) {
      if (!capacity) break;
      if (await this.action('/clean', { room: r.room }, 'clean:' + roomId(r), { onAlready: true })) {
        this.activeClean.set(roomId(r), this.at()); this.stats.cleanings++; capacity--;
        this.say('CLEAN', 'Dispatched cleaner to room ' + roomId(r));
      }
    }
  }
  selectRooms(tokens) {
    const result = new Set();
    for (const token of tokens) {
      const f = String(token).match(/^floor[:=]([1-4])$/i);
      if (f) for (const r of this.rooms.values()) { if (floorOf(r) === Number(f[1])) result.add(roomId(r)); }
      else if (this.rooms.has(id(token))) result.add(id(token));
    }
    return [...result];
  }
  autoNotice(text) {
    const s = text.toLowerCase().replace(/[’‘]/g, "'");
    const targeted = new Set([...s.matchAll(/\b([1-4]0[1-5])\b/g)].map(m => m[1]).filter(x => this.rooms.has(x)));
    const ord = { ground: 1, first: 1, second: 2, third: 3, fourth: 4 };
    for (const m of s.matchAll(/\b(?:floor|level)\s*([1-4])\b|\b([1-4])(?:st|nd|rd|th)?\s*(?:floor|level)\b|\b(ground|first|second|third|fourth)\s*[- ]?floor\b/g)) {
      const floor = Number(m[1] ?? m[2] ?? ord[m[3]]);
      const above = /\babove (?:that|this|the|floor|level)\b/.test(s);
      const below = /\bbelow (?:that|this|the|floor|level)\b/.test(s);
      for (const r of this.rooms.values()) {
        const f = floorOf(r);
        if (above ? f > floor : below ? f < floor : f === floor) targeted.add(roomId(r));
      }
    }
    // Only act automatically on clearly described operational instructions.
    const closure = /\b(?:evacuat\w*|close[ds]?|closure|out of service|unavailable|must be empty|must be vacant|no (?:new )?guests|do not (?:use|assign|occupy)|cannot be used|take.*out of service|block\w*|vacat\w*)\b/.test(s);
    const move = /\b(?:evacuat\w*|vacat\w*|must be empty|must be vacant|move (?:all|any|every|the) guests?|move everyone|everyone.*(?:must|needs to|should) move|relocat\w*|clear (?:all|the|these) rooms)\b/.test(s);
    const newOnly = /\b(?:new arrivals|new guests|new bookings|do not assign|no new)\b/.test(s) && !move;
    const open = /\b(?:reopen\w*|back in service|available again|lift.*restriction)\b/.test(s);
    const explicitRepair = /\b(?:repair|fix|maintenance)\b/.test(s) && /\b(?:must|need|send|dispatch|repair room|fix room|before|by)\b/.test(s);
    const explicitClean = /\b(?:clean|cleaning)\b/.test(s) && /\b(?:must|need|prioriti[sz]e|before|by|all)\b/.test(s);
    const until = s.match(/\buntil\s+(\d{1,2}:\d{2})\b/)?.[1];
    const start = s.match(/\b(?:at|by|before|from)\s+(\d{1,2}:\d{2})\b/)?.[1];
    const duration = s.match(/\b(?:stay (?:that way|empty|vacant|closed)(?: for)?|remain (?:empty|vacant|closed)(?: for)?|for)\s+(?:the next\s+)?(one|two|three|four|\d+)\s*(hours?|minutes?)\b/);
    const quantity = duration ? ({ one: 1, two: 2, three: 3, four: 4 }[duration[1]] ?? Number(duration[1])) : 0;
    const timedEnd = until ? hotelMinutes(until) : duration && start ? hotelMinutes(start) + quantity * (/hour/.test(duration[2]) ? 60 : 1) : null;
    if (/\b(?:only one cleaner|only 1 cleaner|one cleaner (?:is |has )?(?:ill|sick|left|unavailable|off))\b/.test(s)) this.maxCleaners = 1;
    if (/\b(?:both cleaners|two cleaners)\b.*\b(?:unavailable|off|sick)\b/.test(s)) this.maxCleaners = 0;
    if (/\b(?:both cleaners|two cleaners)\b.*\b(?:back|available again)\b/.test(s)) this.maxCleaners = 2;
    if (/\b(?:repairer|repair person|maintenance person)\b.*\b(?:unavailable|off sick|has left)\b/.test(s)) this.repairer = false;
    if (open) for (const rk of targeted) { this.blocked.delete(rk); this.releaseAt.delete(rk); this.evacuate.delete(rk); }
    const noStay = /(?:nobody|no one|no guests?) (?:can|may|must|should) (?:stay|remain)|need another room|must be moved/.test(s);
    if (closure || move || noStay) for (const rk of targeted) {
      this.blocked.add(rk);
      if (noStay) this.evacuate.add(rk);
      if (Number.isFinite(timedEnd) && timedEnd > this.at()) this.releaseAt.set(rk, timedEnd + 1);
      else this.releaseAt.delete(rk);
      if (!newOnly && (move || /\b(?:unsafe|danger\w*|evacuat\w*|closure|closed|close|out of service)\b/.test(s))) this.evacuate.add(rk);
    }
    if (explicitRepair && targeted.size <= 3) for (const rk of targeted) this.queueRepair({ room: this.rawRoom(rk), when: this.at(), urgent: true });
    if (explicitClean) for (const rk of targeted) {
      this.priorityClean.add(rk);
      if (closure || move) this.inspection.add(rk);
    }
    if (targeted.size) this.say('NOTICE', 'Detected target room(s): ' + [...targeted].join(', ') +
      (Number.isFinite(timedEnd) ? '. Temporary restriction ends at ' + formatTime(timedEnd) : '') + '. Review the exact instruction and use manual commands if necessary.');
    else this.say('NOTICE', 'No explicit room target recognized. Human review is required.');
  }
  releaseTemporaryRooms() {
    for (const [rk, minute] of this.releaseAt) if (this.at() >= minute) {
      this.releaseAt.delete(rk); this.blocked.delete(rk); this.evacuate.delete(rk);
      this.inspection.delete(rk); this.priorityClean.delete(rk);
      this.say('NOTICE', 'Temporary restriction expired for room ' + rk);
    }
  }
  printState(what = 'status') {
    if (what === 'rooms') {
      this.say('ROOMS', '\n' + [...this.rooms.values()].map(r => roomId(r) + ' | ' + r.type + ' | ' +
        (occupied(r) ? 'occupied: ' + id(r.occupied_by) : ready(r) ? 'ready' : 'dirty/busy') +
        (this.excludes().has(roomId(r)) ? ' | BLOCKED' : '')).join('\n')); return;
    }
    if (what === 'bookings') {
      this.say('BOOKINGS', '\n' + [...this.bookings.values()].filter(b => !terminal(b)).map(b =>
        bookingId(b) + ' | ' + String(b.guest ?? '') + ' | ' + normStatus(b) + ' | room ' + (b.room ?? '-') +
        ' | ' + (b.room_type ?? '?') + ' | ' + (b.comment ?? '')).join('\n')); return;
    }
    if (what === 'notice') {
      this.say('NOTICE', this.noticeList.length ? '\n' + this.noticeList.map(n => formatTime(n.when) + ' ' + n.text).join('\n') : 'No notices received yet.'); return;
    }
    this.say('STATE', JSON.stringify({ ...this.stats, waiting: this.waiters().length, pendingMessages: this.messages.size,
      dirty: this.dirtySince.size, activeCleaners: this.activeClean.size, repairQueue: this.repairs.size,
      repairActive: this.activeRepair?.room ?? null, blocked: [...this.excludes()], cursor: this.cursor }));
  }
  async runManual() {
    for (const item of this.manual.splice(0)) {
      const cmd = item.command, args = item.args ?? [];
      if (cmd === 'notice-auto') { this.autoNotice(item.text); continue; }
      if (['status', 'rooms', 'bookings', 'notice'].includes(cmd)) { this.printState(cmd); continue; }
      if (cmd === 'cleaners') { if (/^[012]$/.test(args[0] ?? '')) this.maxCleaners = Number(args[0]); else this.say('WARN', 'Use cleaners 0, 1 or 2'); continue; }
      if (cmd === 'repairer') { if (['on', 'off'].includes(args[0])) this.repairer = args[0] === 'on'; else this.say('WARN', 'Use repairer on/off'); continue; }
      if (cmd === 'move' || cmd === 'assign') {
        const b = this.bookings.get(id(args[0])), r = this.rooms.get(id(args[1]));
        if (!b || terminal(b) || !r) this.say('WARN', 'Use ' + cmd + ' BOOKING_ID ROOM_NUMBER (known active booking and room).');
        else if (cmd === 'assign' && !this.arrivals.has(bookingId(b))) this.say('WARN', 'Assignment refused: guest has not arrived.');
        else if (!(await this.assign(b, r, cmd === 'move'))) this.say('WARN', 'Assignment refused/deferred. Check vacancy, cleanliness, accessibility, room size and booking status.');
        continue;
      }
      const rooms = this.selectRooms(args);
      if (!rooms.length) { this.say('WARN', 'No matching rooms. Example: block 301 302 or evacuate floor:3'); continue; }
      for (const rk of rooms) {
        if (cmd === 'block') { this.blocked.add(rk); this.releaseAt.delete(rk); }
        else if (cmd === 'evacuate') { this.blocked.add(rk); this.releaseAt.delete(rk); this.evacuate.add(rk); }
        else if (cmd === 'unblock') {
          this.blocked.delete(rk); this.releaseAt.delete(rk); this.inspection.delete(rk);
          if (!this.faulted.has(rk)) this.evacuate.delete(rk);
        }
        else if (cmd === 'clean') this.priorityClean.add(rk);
        else if (cmd === 'repair') this.queueRepair({ room: this.rawRoom(rk), when: this.at(), urgent: true });
      }
      this.say('OPERATOR', cmd + ' ' + rooms.join(', '));
    }
  }
  queueCommand(line) {
    const [command, ...args] = line.trim().split(/\s+/);
    this.manual.push({ command: command.toLowerCase(), args });
  }
  async cycle() {
    // The hotel API occasionally fails. Optional report/status reads must not
    // starve the live room and event operations.
    if (!this.initialized || this.realNow() - this.lastStatus >= 4500) {
      this.lastStatus = this.realNow();
      try {
        const status = await this.read('/status');
        if (finishedDay(status)) { this.done = true; return; }
      } catch (err) {
        if (/day is over|day.*finished/i.test(err.message)) { this.done = true; return; }
        if (err.status === 401 || err.status === 403) throw err;
        this.say('WARN', 'Status temporarily unavailable: ' + err.message);
      }
    }
    if (!this.initialized || this.realNow() - this.lastReport >= 13000) {
      try { await this.syncReport(); }
      catch (err) {
        if (err.status === 401 || err.status === 403) throw err;
        this.lastReport = this.realNow() - 10000;
        this.say('WARN', 'Booking report unavailable: ' + err.message);
      }
    }
    try { await this.syncEvents(); }
    catch (err) {
      if (err.status === 401 || err.status === 403 || !this.initialized) throw err;
      if (/day is over|day.*finished/i.test(err.message)) { this.done = true; return; }
      this.say('WARN', 'Event poll temporarily unavailable: ' + err.message);
      // A missed event could be a cancellation or a room closure.
      // Keep the event cursor and retry before making any further assignments.
      return;
    }
    await this.recoverArrivals();
    await this.syncRooms();
    this.initialized = true;
    await this.runManual();
    this.releaseTemporaryRooms();
    this.discoverFaults();
    await this.relocate();
    await this.allocate();
    await this.respond();
    await this.dispatchRepair();
    await this.dispatchCleaning();
  }
}

