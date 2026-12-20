const rank = { single: 1, double: 2, family: 3 };
const words = { ground: 1, first: 1, second: 2, third: 3, fourth: 4, top: 4 };
export const id = value => value == null ? '' : String(value);
export const roomId = r => id(r?.room ?? r?.number ?? r);
export const bookingId = b => id(b?.booking_id ?? b?.bookingId ?? b?.id).trim().replace(/^b[\s_-]*(\d+)$/i, 'B$1');
export const floorOf = r => Number(r?.floor ?? Math.floor(Number(roomId(r)) / 100));
export function normalizeType(value) {
  if (value && typeof value === 'object') return normalizeType(value.new ?? value.new_value ?? value.to ?? value.value ?? value.type ?? value.room_type);
  const s = String(value ?? '').trim().toLowerCase().replace(/[_-]/g,' ');
  if (/\bfamily\b|\btriple\b|\bquad\b/.test(s)) return 'family';
  if (/\bdouble\b|\btwin\b|\bqueen\b|\bking\b/.test(s)) return 'double';
  if (/\bsingle\b/.test(s)) return 'single';
  return '';
}
export const typeOf = r => {
  const t = normalizeType(r?.type ?? r?.room_type);
  if (rank[t]) return t;
  const n = Number(roomId(r)) % 100;
  return n === 5 ? 'family' : n <= 2 ? 'single' : 'double';
};
export const bool = value => value === true || value === 1 || ['true', 'yes', '1'].includes(String(value).trim().toLowerCase());
export const occupied = r => !['', '0', 'null', 'none', 'false', 'undefined'].includes(id(r?.occupied_by).toLowerCase());
export const cleanerPresent = r => !['', '0', 'null', 'none', 'false', 'undefined', 'no'].includes(id(r?.cleaner_inside).toLowerCase());
export const knownVacancy = r => Object.hasOwn(r, 'occupied_by') && Object.hasOwn(r, 'cleaner_inside');
export const ready = r => knownVacancy(r) && !occupied(r) && bool(r.clean) && !cleanerPresent(r);
export const normStatus = b => String(b?.status ?? '').toLowerCase().replace(/[ -]+/g, '_');
export const terminal = b => /cancel|checked_out|depart|no_show|left|completed|expired|walked|abandon/.test(normStatus(b));
export const staying = b => /checked_in|checkedin|in_house|staying|occupied/.test(normStatus(b));
export const hotelMinutes = value => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const match = String(value ?? '').match(/(?:^|[ T])([01]?\d|2[0-3]):([0-5]\d)\s*(am|pm)?/i);
  if (!match) return null;
  const hour = match[3] ? +match[1] % 12 + (/pm/i.test(match[3]) ? 12 : 0) : +match[1];
  return hour * 60 + +match[2];
};
export const formatTime = value => Number.isFinite(value) ? String(Math.floor(value / 60)).padStart(2, '0') + ':' + String(Math.floor(value % 60)).padStart(2, '0') : '--:--';

export function preferences(b) {
  const c = String(b.comment ?? '').toLowerCase().replace(/[’‘]/g, "'");
  let floor = null, avoidFloor = null, direction = 0, exact = null, near = null, requiredFloor = false;
  const stepFree = bool(b.step_free) || /wheelchair|mobility|cannot (?:use|climb|manage) (?:stairs|steps)|can.t (?:use|climb|manage) (?:stairs|steps)|(?:no|avoid) stairs|stairs.*(?:difficult|problem)|step[- ]free|ground[- ]floor only|walking (?:difficulty|aid)|crutches|walking stick|bad knee|knee surgery|limited mobility|can.t manage steps/.test(c);
  const floorMatch = c.match(/\b(?:floor|level)\s*([1-4])\b|\b([1-4])(?:st|nd|rd|th)?\s*(?:floor|level)\b|\b(ground|first|second|third|fourth|top)\s*[- ]?floor\b/);
  if (floorMatch) {
    floor = +(floorMatch[1] ?? floorMatch[2] ?? words[floorMatch[3]]);
    const prefix = c.slice(Math.max(0, floorMatch.index - 30), floorMatch.index);
    if (/\b(?:avoid|not|no|away from|anything but)\b[^.!,;]{0,25}$/.test(prefix)) { avoidFloor = floor; floor = null; }
    requiredFloor = /\b(?:must|need|only|require|cannot|can't|essential)\b/.test(c);
  }
  if (/low(?:er|est)? floor|near reception|close to reception|as low as|downstairs|not too high|close to the ground/.test(c)) direction = -1;
  if (/high(?:er|est)? floor|upper floor|as high as|upstairs|highest possible/.test(c)) direction = 1;
  let nearMatch = c.match(/(?:next to|beside|adjacent to|close to|near|same floor as)\s+(?:room\s*)?([1-4]0[1-5])\b/);
  if (nearMatch) near = nearMatch[1];
  else if (/\broom\s*[1-4]0[1-5]\b/.test(c)) exact = c.match(/\broom\s*([1-4]0[1-5])\b/)[1];
  const avoidRoom = c.match(/(?:avoid|not|anything but|away from)\s+(?:room\s*)?([1-4]0[1-5])\b/)?.[1];
  if (avoidRoom === exact) exact = null;
  // The matcher cannot establish minimum capacity without a known type.
  const knownType = normalizeType(b.room_type) || normalizeType(b.type) || normalizeType(b.requested_room_type) || normalizeType(b.roomType);
  const baseType = knownType;
  let requested = baseType;
  if (/\bfamily room\b|\b(?:two|three|four|[234]) (?:kids|children)\b|\b(?:extra|another) (?:child|kid)\b|\broom for (?:three|four|3|4)\b/.test(c)) requested = 'family';
  else if (rank[baseType] < 2 && /\b(?:double|twin|queen|king) (?:room|bed)\b|\b(?:bigger|larger|wider) (?:bed|room)\b|\b(?:share|sharing) (?:a|the|one) bed\b|\b(?:sister|brother|partner|wife|husband|friend|boyfriend|girlfriend) (?:is |will be |will )?joining\b|\b(?:two|2) of us\b|\b(?:room|bed) for (?:two|2)\b|\bnot a single\b/.test(c)) requested = 'double';
  if (/\b(?:top|upper) half\b/.test(c)) floor = 3;
  const minFloor = /(?:or (?:higher|above)|and above|at least (?:floor )?[1-4]|(?:top|upper) half)/.test(c) ? floor : null;
  const maxFloor = /(?:or (?:lower|below)|and below|no higher than)/.test(c) ? floor : null;
  const access = stepFree || /(?:can.?t|cannot|unable to|difficulty with|trouble with|struggle with|not able to|avoid).{0,28}(?:stairs|steps)|(?:stairs|steps).{0,30}(?:hard|impossible|struggle|unable)|without (?:any )?(?:steps|stairs)|no (?:steps|flights of stairs)|walk(?:ing)? frame|stair[- ]free/.test(c);
  return { stepFree: access, floor, minFloor, maxFloor, avoidFloor, direction, exact, near, avoidRoom, requiredFloor, requested, baseType, knownType };
}

export function compatible(b, r, excluded = new Set()) {
  const p = preferences(b);
  if (!p.knownType || !ready(r) || excluded.has(roomId(r))) return false;
  const accessKnown = /^(true|false|yes|no|0|1)$/i.test(String(b.step_free ?? '').trim());
  if (!accessKnown && floorOf(r) !== 1) return false;
  if (rank[typeOf(r)] < rank[p.baseType]) return false;
  if (p.stepFree && floorOf(r) !== 1) return false;
  // Room comments are preferences; missing a preference is better than
  // losing the reservation. Accessibility, booked size and live safety stay hard.
  return true;
}

export function roomCost(b, r, future = []) {
  const p = preferences(b), f = floorOf(r), n = roomId(r);
  const sizeDiff = rank[typeOf(r)] - rank[p.requested];
  let cost = sizeDiff < 0 ? 220 * -sizeDiff : 18 * sizeDiff;
  if (p.floor && (p.minFloor ? f < p.minFloor : p.maxFloor ? f > p.maxFloor : f !== p.floor)) cost += 120 + 8 * Math.abs(f - p.floor);
  if (p.avoidFloor === f) cost += 100;
  if (p.avoidRoom === n) cost += 150;
  if (p.direction < 0) cost += 5 * (f - 1);
  if (p.direction > 0) cost += 5 * (4 - f);
  if (p.exact && p.exact !== n) cost += 110;
  if (p.near) cost += Math.floor(Number(p.near) / 100) === f ? 2 * Math.abs(Number(p.near) - Number(n)) : 70;
  if (!p.stepFree && f === 1 && p.floor !== 1) cost += 35;
  // Reserve scarce rooms for known later guests with access/type requirements.
  for (const other of future) {
    const q = preferences(other);
    if (compatible(other, r)) {
      if (q.stepFree && !p.stepFree) cost += 12;
      if (q.exact === n || (q.floor === f && p.floor !== f)) cost += 6;
      if (q.requested === 'family' && p.requested !== 'family' && typeOf(r) === 'family') cost += 4;
    }
  }
  return cost;
}

export function planAssignments(waiters, rooms, excluded = new Set(), future = []) {
  const choices = new Map(waiters.map(b => [bookingId(b), rooms
    .filter(r => compatible(b, r, excluded))
    .sort((a, z) => roomCost(b, a, future) - roomCost(b, z, future) || Number(roomId(a)) - Number(roomId(z)))]));
  const sorted = [...waiters].sort((a, b) => (a.waitSince ?? 0) - (b.waitSince ?? 0) ||
    choices.get(bookingId(a)).length - choices.get(bookingId(b)).length);
  // Min-cost maximum matching: maximize served arrivals, then prefer earlier arrivals
  // and minimize upgrades, comment mismatches and resource scarcity across the group.
  const n = sorted.length, m = rooms.length, sink = n + m + 1;
  const graph = Array.from({ length: sink + 1 }, () => []);
  function edge(a, b, cost, meta = null) {
    const e = { to: b, rev: graph[b].length, cap: 1, cost, meta };
    graph[a].push(e); graph[b].push({ to: a, rev: graph[a].length - 1, cap: 0, cost: -cost });
  }
  const indexes = new Map(rooms.map((r, j) => [roomId(r), 1 + n + j]));
  sorted.forEach((b, i) => {
    edge(0, 1 + i, i * 1000);
    for (const r of choices.get(bookingId(b)) ?? []) edge(1 + i, indexes.get(roomId(r)), roomCost(b, r, future), r);
  });
  rooms.forEach((r, j) => edge(1 + n + j, sink, 0));
  for (;;) {
    const dist = Array(sink + 1).fill(Infinity), prev = Array(sink + 1).fill(null);
    dist[0] = 0;
    for (let pass = 0; pass < sink; pass++) {
      let changed = false;
      for (let u = 0; u <= sink; u++) {
        if (!Number.isFinite(dist[u])) continue;
        graph[u].forEach((e, i) => {
          if (e.cap && dist[u] + e.cost < dist[e.to]) { dist[e.to] = dist[u] + e.cost; prev[e.to] = [u, i]; changed = true; }
        });
      }
      if (!changed) break;
    }
    if (!prev[sink]) break;
    for (let v = sink; v !== 0;) {
      const [u, i] = prev[v], e = graph[u][i];
      e.cap = 0; graph[v][e.rev].cap = 1; v = u;
    }
  }
  return sorted.flatMap((b, i) => {
    const match = graph[i + 1].find(e => e.meta && e.cap === 0);
    return match ? [{ booking: b, room: match.meta }] : [];
  });
}

export function classifyMessage(text) {
  const s = String(text ?? '').toLowerCase().replace(/[’‘]/g, "'");
  const t = new Set();
  const has = re => re.test(s);
  const harm = has(/\b(?:fire|smoke|sparks?|electrocut\w*|electric shock|exposed wire|burning|gas leak|gas smell|smell gas|carbon monoxide|flood\w*|ceiling.*(?:leak|water|collaps)|water.*ceiling|ceiling.*water|scald\w*|broken glass|injur\w*|hurt|unsafe|danger\w*|threat\w*|harass\w*|assault\w*|medical emergency|can't breathe|cannot breathe|slip hazard|slippery floor|slipped|door.*(?:won't|cannot|can't|doesn't) lock|lock.*broken|socket.*crackl\w*|trying to (?:enter|break into|get into) my room)\b/);
  const fault = has(/\b(?:broken|not working|isn't working|doesn't work|won't work|stopped working|not heating|not cooling|no hot water|no cold water|no water|no heating|no electricity|no power|leak\w*|drip\w*|clog\w*|block\w* drain|overflow\w*|toilet.*(?:flush|block)|(?:air ?con|a\/c|\bac\b|heater|heating|shower|tap|faucet|sink|toilet|light|lamp|tv|television|fridge|refrigerator|socket|window|lock|door).*?(?:fault|won't|can't|cannot|doesn't|isn't|not working|broken|stuck|out of order|dead|crackling)|(?:smoke|sparks?|exposed wire|gas leak|flood\w*|water.*ceiling)|shower.*(?:cold|no hot water))\b/);
  const repair = fault || has(/(?:burning|sparking|smoking|hot).{0,45}(?:socket|outlet|plug|wire)|(?:socket|outlet|plug|wire).{0,45}(?:burning|sparking|smoking|hot)|no funciona|no hay agua caliente|poca agua|ne fonctionne pas|en panne|funktioniert nicht|won.t turn on|doesn.t turn on|not draining|won.t drain|won.t flush|no water pressure/);
  const physical = repair || has(/\b(?:dirty|unclean|mould|mold|damp|stain\w*|smell\w*|odou?r|bedbugs?|bugs in|insects in|cockroach\w*|no towels|missing towels|missing bedding|room.*(?:too hot|too cold))\b/);
  if (physical) t.add('room_problem');
  if (has(/\b(?:noise|noisy|loud|shouting|music|banging|party|partying|can't sleep|cannot sleep|kept awake|disturb\w*)\b/)) t.add('noise');
  if (has(/\b(?:late arrival|late check[- ]?in|arriv\w*.*(?:late|after midnight|at midnight|later than|after 2[0-3]:|tonight)|flight.*delay|train.*delay|running late|won't arrive until|check in.*late|getting (?:there|in).*late)\b/)) t.add('late_arrival');
  if (has(/\b(?:early check[- ]?in|check[- ]?in early|arriv\w*.*early|room early|is it possible to check in.*(?:before|morning)|check in.*before|earlier check|check[- ]?in.*(?:\b(?:[6-9]|1[012])\s*(?::\d\d)?\s*a\.?m\.?|this morning|at noon))\b/)) t.add('early_checkin');
  if (has(/\b(?:refund\w*|money back|reimburse\w*|compensat\w*|discount|return.*payment|credit.*back|partial refund|give.*money.*back|waive.*charge)\b/)) t.add('refund');
  if (has(/\b(?:lost|left behind|left my|forgot my|forgotten|missing (?:wallet|passport|phone|bag|laptop|keys|charger|watch|suitcase|earrings)|found property)\b/)) t.add('lost_property');
  if (has(/(?:flight|train|plane|bus).{0,30}delay\w*|(?:get (?:there|to you|in)|reach|arrive|check in).{0,35}(?:1[01]\s*pm|2[1-3]:\d\d|midnight)|llegar.{0,18}tarde/)) t.add('late_arrival');
  if (has(/before (?:the |normal |official |our )?check[- ]?in|(?:room|check in|arrive|get in).{0,30}(?:earlier|ahead of time)|antes del check/)) t.add('early_checkin');
  if (/darwaza.*lock nahi|lock nahi ho/.test(s)) {
    t.add('room_problem'); t.add('safety');
    return { topics:[...t], escalate:true, repair:true, seriousRoomHazard:false };
  }
  if (/refund from my last hotel|refund.*(?:came through|already received)/.test(s)) t.delete('refund');
  if (/should(?:n't| not) have to pay|don't think.*have to pay/.test(s)) t.add('refund');
  if (/keep it down|quieten down/.test(s)) t.add('noise');
  if (/housekeeping find|handed in|anyone found/.test(s)) t.add('lost_property');
  if (/later than we said|don't give our room away/.test(s)) t.add('late_arrival');
  if (/get into the room sooner|check in sooner/.test(s)) t.add('early_checkin');
  if (/chemist nearby|pharmacy nearby/.test(s)) t.add('question');
  if (harm) t.add('safety');
  if (!t.size || has(/\b(?:breakfast|parking|wifi|wi-fi|restaurant|laundry|check[- ]?out time|checkout time|directions|luggage storage|opening hours|hotel address|reception hours)\b/)) t.add('question');
  const seriousRoomHazard = harm && physical && has(/\b(?:fire|smoke|sparks?|gas leak|smell gas|gas smell|flood\w*|ceiling.*(?:water|leak|collaps)|water.*ceiling|exposed wire|electric shock|electrocut\w*)\b/);
  if (t.has('lost_property') && /(?:in|at|near) (?:the )?(?:breakfast area|restaurant|parking lot)/.test(s) && !/what time|how much|opening hours/.test(s)) t.delete('question');
  return { topics: [...t], escalate: t.has('refund') || harm, repair, seriousRoomHazard };
}

export function makeReply(text, p = classifyMessage(text)) {
  const t = new Set(p.topics), parts = [];
  if (t.size === 1 && p.repair && /ducha|no funciona|agua caliente/i.test(text)) return 'Lamento el problema. Avisaremos al equipo de mantenimiento para que revise la habitación cuanto antes. ¿Podemos acceder a la habitación?';
  if (t.has('safety')) parts.push('I am sorry this is happening. Please move away from the hazard to a safe area and contact reception immediately. We are escalating this urgently to the manager.');
  if (t.has('room_problem')) parts.push(p.repair ? 'Thank you for reporting the room fault. We will arrange maintenance as soon as possible and check that the issue is resolved.' : 'I am sorry about the condition of your room. Reception will investigate and arrange an appropriate resolution.');
  if (t.has('noise')) parts.push('I am sorry for the disturbance. Reception will investigate the noise and follow up.');
  if (t.has('late_arrival')) parts.push('Thank you for letting us know about your later arrival. We have noted your update. Please contact reception if your arrival time changes again.');
  if (t.has('early_checkin')) parts.push('We have noted your early check-in request. We will check room availability on arrival and can only provide a room once it is ready.');
  if (t.has('refund')) parts.push('I understand your concern and have escalated your refund request to the manager, who will review it. We cannot confirm any refund before that review.');
  if (t.has('lost_property')) parts.push('We will ask the team to check for your belongings. Please share a description and where you last saw the item so we can assist.');
  if (t.has('question')) {
    const s = String(text).toLowerCase();
    parts.push(/wifi|wi-fi/.test(s) ? 'Reception can provide the current Wi-Fi details securely.' :
      /breakfast|parking|restaurant|laundry|check[- ]?out|directions|luggage/.test(s) ? 'Reception can confirm the current information for your stay. We will check the details for you.' :
      'Thank you for your message. Reception will help with your request and confirm the details.');
  }
  return parts.join(' ');
}

