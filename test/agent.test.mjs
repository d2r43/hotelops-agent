import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { HotelAPI } from '../api.mjs';
import { HotelEngine } from '../engine.mjs';
import { compatible, planAssignments, classifyMessage, makeReply, preferences } from '../policy.mjs';

const room = (n, type = n % 100 === 5 ? 'family' : n % 100 <= 2 ? 'single' : 'double', extra = {}) =>
  ({ room: n, floor: Math.floor(n / 100), type, clean: true, cleaner_inside: false, occupied_by: null, ...extra });
const booking = (n, type = 'single', extra = {}) => ({ booking_id: n, guest: 'guest-' + n, room_type: type, step_free: false, status: 'booked', ...extra });

test('delayed flights, early check-in, lost property, bilingual repairs and electrical risk', () => {
  assert.deepEqual(classifyMessage("My flight is delayed, I'll only get to you around 11pm. Will someone be there?").topics, ['late_arrival']);
  assert.deepEqual(classifyMessage('Any chance we can get into the room a couple of hours before check-in?').topics, ['early_checkin']);
  assert.deepEqual(classifyMessage('I left my black jacket in the breakfast area, has anyone handed it in?').topics, ['lost_property']);
  const shower = classifyMessage('La ducha no funciona, sale muy poca agua. Pueden venir a arreglarla?');
  assert.equal(shower.repair, true);
  assert.deepEqual(shower.topics, ['room_problem']);
  const socket = classifyMessage('There is a burning smell coming from the power socket by my bed.');
  assert.ok(socket.escalate && socket.repair && socket.topics.includes('safety'));
});

test('sparse arrivals recover nested booking rows, including step-free and family requirements', async () => {
  const sent = [];
  const e = new HotelEngine({
    get: async () => ({bookings: [], incoming: [{bookingId:' b9001 ',roomType:'double',stepFree:true},
      {booking_id:'B9002',room_type:'family',step_free:false}, {booking_id:'B9003',room_type:'single',step_free:false,comment:'Please put me on floor 3 or higher.'},
      {booking_id:'B9004',room_type:'single',comment:'I cannot use stairs.'}]}),
    post: async (path,data) => {sent.push(data); return {}; }
  },{log:()=>{}});
  e.time=900;
  for(const n of [101,103,201,203,205,401]) e.rooms.set(String(n),room(n));
  for (let i=1;i<=4;i++) e.processEvent({event_id:i,type:'guest.arrived',occurred_at:'14:59',data:{booking_id:'B900'+i}});
  await e.recoverArrivals(); await e.allocate();
  assert.deepEqual(Object.fromEntries(sent.map(x=>[x.booking_id,x.room])),{B9001:103,B9002:205,B9003:401,B9004:101});
});

test('incomplete bookings stay pending; known family never downsized', async () => {
  const sent=[];
  const e=new HotelEngine({get:async()=>({bookings:[]}),post:async(path,b)=>{sent.push(b);return {}; }},{log:()=>{}});
  e.time=900;
  for(const n of [101,103,203]) e.rooms.set(String(n),room(n));
  e.upsert(booking('F','family'));
  for(const k of ['A','F']) e.processEvent({type:'guest.arrived',data:{booking_id:k},occurred_at:'15:00'});
  await e.recoverArrivals(); await e.allocate(); assert.equal(sent.length,0);
  e.time=910; await e.allocate();
  assert.deepEqual(sent,[]);
});

test('an occupied inspection room stays prioritized through a failed move and a clean snapshot',async()=>{
  let now=0, attempts=0;
  const sent=[];
  const rooms=[room(205,'family',{occupied_by:'X'}),room(305)];
  const e=new HotelEngine({get:async()=>({rooms}),post:async(path,body)=>{
    if(path==='/assign' && attempts++===0) throw new Error('The hotel system is not responding.');
    sent.push([path,body.room]); return {};
  }},{log:()=>{},now:()=>now});
  e.time=840; e.upsert(booking('X','family',{room:205,status:'checked_in'}));
  await e.syncRooms(); e.autoNotice('Rooms 202 and 205 must be empty and clean at 16:57 and stay that way for one hour.');
  await e.relocate(); await e.dispatchCleaning(); assert.equal(sent.length,0);
  now=3000; await e.syncRooms(); await e.relocate(); await e.dispatchCleaning();
  assert.deepEqual(sent,[['/assign',305],['/clean',205]]);
});

test('room rules prohibit smaller, inaccessible, dirty, occupied and cleaning-in-progress rooms', () => {
  const b = booking(1, 'double', { step_free: true });
  assert.equal(compatible(b, room(103)), true);
  assert.equal(compatible(b, room(105)), true);
  assert.equal(compatible(b, room(101)), false);
  assert.equal(compatible(b, room(203)), false);
  assert.equal(compatible(b, room(103, 'double', { clean: false })), false);
  assert.equal(compatible(b, room(103, 'double', { occupied_by: 9 })), false);
  assert.equal(compatible(b, room(103, 'double', { cleaner_inside: true })), false);
  assert.equal(compatible(b, room(103, 'double', { cleaner_inside: 'cleaner-1' })), false);
  assert.equal(compatible(b, room(103), new Set(['103'])), false);
});
test('matching gives a scarce first-floor room to the accessible guest and preserves capacity', () => {
  const b1 = booking('A'), b2 = booking('B', 'single', { step_free: true });
  const p = planAssignments([b1, b2], [room(101), room(201)]);
  assert.deepEqual(Object.fromEntries(p.map(x => [x.booking.booking_id, x.room.room])), { B: 101, A: 201 });
});
test('comment preferences choose correct floor and explicitly requested room', () => {
  assert.equal(preferences(booking('X', 'single', { comment: 'No stairs, please' })).stepFree, true);
  const choices = [room(101), room(201), room(301), room(401)];
  let p = planAssignments([booking('X', 'single', { comment: 'Could I have a room on the third floor?' })], choices);
  assert.equal(p[0].room.room, 301);
  p = planAssignments([booking('X', 'single', { comment: 'Please put me in room 401' })], choices);
  assert.equal(p[0].room.room, 401);
});
test('bigger bed comment prefers double and never leaves a guest without a booked-size room solely because of a floor preference', () => {
  const b = booking('X', 'single', { comment: 'My sister is joining me now, so we need a bigger bed than I booked.' });
  const p = planAssignments([b], [room(202), room(203), room(205)]);
  assert.equal(p[0].room.room, 203);
  const c = booking('Y', 'single', { comment: 'I need to be on floor 4 please.' });
  assert.equal(planAssignments([c], [room(201)])[0].room.room, 201);
  assert.equal(planAssignments([booking('Z', 'single', { step_free: true })], [room(201)]).length, 0);
});
test('booking updates normalize room types and unknown capacity stays pending', () => {
  const e = new HotelEngine({}, { log: () => {} });
  e.processEvent({ event_id: 1, type: 'booking.created', occurred_at: '11:00', data: { booking_id: 'X' } });
  e.upsert({ booking_id: 'X', room_type: 'single room' });
  assert.equal(e.bookings.get('X').room_type, 'single');
  e.processEvent({ event_id: 2, type: 'booking.changed', occurred_at: '11:10', data: { booking_id: 'X', change: { field: 'comment', new_value: 'Need bigger bed' } } });
  assert.equal(preferences(e.bookings.get('X')).requested, 'double');
  assert.equal(planAssignments([{ booking_id: 'U' }], [room(101), room(105)]).length, 0);
});
test('classification supports compound messages and escalation constraints', () => {
  const a = classifyMessage('The shower is leaking and there is water through the ceiling. I want my money back.');
  assert.deepEqual(new Set(a.topics), new Set(['room_problem', 'refund', 'safety']));
  assert.equal(a.repair, true); assert.equal(a.escalate, true);
  assert.match(makeReply('', a), /cannot confirm any refund/);
  const b = classifyMessage('There is loud music next door and I left my phone in the taxi.');
  assert.deepEqual(new Set(b.topics), new Set(['noise', 'lost_property']));
  assert.equal(b.escalate, false);
  assert.deepEqual(classifyMessage('My flight is delayed, I will arrive late').topics, ['late_arrival']);
  assert.deepEqual(classifyMessage('Can I check in at 10am?').topics, ['early_checkin']);
  assert.deepEqual(classifyMessage('What time is breakfast?').topics, ['question']);
});
test('rule-based notices parse room closure and worker availability', () => {
  const e = new HotelEngine({}, { log: () => {} });
  for (const r of [room(201), room(202), room(301)]) e.rooms.set(String(r.room), r);
  e.autoNotice('Floor 2 must be empty before 15:00. Only one cleaner is available.');
  assert.deepEqual([...e.blocked], ['201', '202']);
  assert.deepEqual([...e.evacuate], ['201', '202']);
  assert.equal(e.maxCleaners, 1);
  e.autoNotice('Room 301 is unavailable for new assignments.');
  assert.equal(e.blocked.has('301'), true);
  e.autoNotice('Room 301 is back in service and available again.');
  assert.equal(e.blocked.has('301'), false);
});
test('temporary inspector notice protects rooms through the entire time window and then returns them to inventory', () => {
  const e = new HotelEngine({}, { log: () => {} });
  e.time = 14 * 60 + 6;
  for (const r of [room(203), room(302), room(301)]) e.rooms.set(String(r.room), r);
  e.autoNotice('A safety inspector is coming. Rooms 203 and 302 must be empty and clean at 17:04 and stay that way for one hour. Guests in those rooms need to be moved.');
  assert.equal(e.blocked.has('203'), true);
  assert.equal(e.priorityClean.has('302'), true);
  e.time = 18 * 60 + 4; e.releaseTemporaryRooms();
  assert.equal(e.blocked.has('203'), true);
  e.time++; e.releaseTemporaryRooms();
  assert.equal(e.blocked.has('203'), false);
  assert.equal(e.blocked.has('302'), false);
});
test('duplicate reply response confirms a previous write and stops all retries', async () => {
  let count = 0;
  const e = new HotelEngine({ post: async () => { count++; throw new Error('This message already has a reply.'); } }, { log: () => {} });
  e.processEvent({ event_id: 1, type: 'message.received', occurred_at: '12:00', data: { message_id: 'M100', booking_id: 'X', text: 'I want a refund' } });
  await e.respond();
  await e.respond();
  assert.equal(count, 1);
  assert.equal(e.replies.has('M100'), true);
});
test('evacuation only relocates to a currently suitable room and leaves blocked rooms unavailable', async () => {
  const actions = [];
  const api = { post: async (path, body) => { actions.push({ path, body }); return { hotel_time: '12:10' }; } };
  const e = new HotelEngine(api, { log: () => {} });
  const b = booking('B', 'double', { room: 203, status: 'checked_in' });
  e.upsert(b);
  for (const r of [room(203, 'double', { occupied_by: 'B' }), room(201), room(303), room(403, 'double', { clean: false })]) e.rooms.set(String(r.room), r);
  e.autoNotice('Floor 2 must be empty before 13:00.');
  await e.relocate();
  assert.deepEqual(actions, [{ path: '/assign', body: { booking_id: 'B', room: 303 } }]);
  assert.equal(e.rooms.get('203').occupied_by, null);
  assert.equal(e.blocked.has('203'), true);
  assert.equal(e.stats.moves, 1);
});
test('API integration: current events override stale report, reply once, allocate and limit workers', async t => {
  const calls = [];
  let eventList = [
    { event_id: 1, type: 'booking.cancelled', occurred_at: '06:00', data: { booking_id: 'C' } },
    { event_id: 2, type: 'guest.arrived', occurred_at: '06:02', data: { booking_id: 'A' } },
    { event_id: 3, type: 'guest.arrived', occurred_at: '06:03', data: { booking_id: 'B' } },
    { event_id: 4, type: 'message.received', occurred_at: '06:04', data: { message_id: 'M1', booking_id: 'S', text: 'The toilet is broken. I want a refund.' } }
  ];
  let rooms = [
    room(101), room(201), room(202, 'single', { clean: false }), room(301, 'single', { clean: false }),
    room(302, 'single', { clean: false }), room(303, 'double', { occupied_by: 'S' })
  ];
  const bookings = [booking('A'), booking('B', 'single', { step_free: true }), booking('C'),
    booking('S', 'double', { room: 303, status: 'checked_in' })];
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer mock-key');
    const chunks = [];
    for await (const item of req) chunks.push(item);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const url = new URL(req.url, 'http://localhost');
    calls.push({ method: req.method, path: url.pathname, body });
    let result = { hotel_time: '06:05' };
    if (url.pathname === '/status') result.finished = false;
    else if (url.pathname === '/bookings') result.bookings = bookings;
    else if (url.pathname === '/rooms') result.rooms = rooms;
    else if (url.pathname === '/events') {
      result.events = eventList.filter(e => e.event_id > Number(url.searchParams.get('after')));
      result.next = result.events.at(-1)?.event_id ?? Number(url.searchParams.get('after'));
    } else if (url.pathname === '/assign') {
      const r = rooms.find(r => r.room === body.room);
      assert.equal(r.occupied_by, null); assert.equal(r.clean, true); r.occupied_by = body.booking_id;
    } else if (url.pathname === '/clean') {
      const r = rooms.find(r => r.room === body.room);
      assert.equal(r.occupied_by, null); assert.equal(r.clean, false); r.cleaner_inside = true;
    }
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(result));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const api = new HotelAPI('mock-key', { base: 'http://127.0.0.1:' + server.address().port, interval: 0 });
  const engine = new HotelEngine(api, { log: () => {} });
  await engine.cycle();
  assert.deepEqual(rooms.filter(r => ['A', 'B'].includes(r.occupied_by)).map(r => [r.room, r.occupied_by]), [[101, 'B'], [201, 'A']]);
  assert.equal(engine.bookings.get('C').status, 'cancelled');
  assert.equal(calls.filter(c => c.path === '/clean').length, 2);
  assert.equal(calls.filter(c => c.path === '/repair').length, 1);
  assert.equal(calls.find(c => c.path === '/reply').body.escalate, true);
  assert.equal(engine.cursor, 4);
  await engine.cycle();
  assert.equal(calls.filter(c => c.path === '/reply').length, 1);
  assert.equal(calls.filter(c => c.path === '/assign').length, 2);
  assert.equal(calls.filter(c => c.path === '/clean').length, 2);
  assert.equal(calls.filter(c => c.path === '/repair').length, 1);
  // Add an incident and a cleaning completion while retaining the same stale booking report.
  const cleaned = rooms.find(r => r.cleaner_inside);
  cleaned.clean = true; cleaned.cleaner_inside = false;
  eventList.push({ event_id: 5, type: 'cleaning.finished', occurred_at: '06:35', data: { room: cleaned.room } });
  await engine.cycle();
  assert.equal(calls.filter(c => c.path === '/clean').length, 3);
});
for (const base of [0,1]) test('fetches all booking pages, first page '+base,async()=>{
  const api={get:async path=>{
    const page=path==='/bookings'?base:base+1;
    if(path!=='/bookings') assert.equal(path,'/bookings?page='+(base+1));
    return {page,pages:2,report_time:'10:00',bookings:[page===base?booking('X'):booking('Y','double',{step_free:true})]};
  }};
  const e=new HotelEngine(api,{log:()=>{}}); await e.syncReport();
  assert.equal(e.bookings.size,2);
  assert.equal(compatible(e.bookings.get('Y'),room(405)),false);
});
test('fire door notice targets the floor above, moves its occupant and prevents reuse',async()=>{
  const sent=[];
  const e=new HotelEngine({post:async(path,b)=>{sent.push(b);return {}}},{log:()=>{}});
  for (const r of [room(305),room(405,'family',{occupied_by:'G'}),room(401)]) e.rooms.set(String(r.room),r);
  e.upsert(booking('G','family',{status:'checked_in',room:405}));
  e.autoNotice('The fire door on floor 3 is stuck. Until it is fixed tomorrow, nobody can stay above that floor. Guests who are up there need another room by 16:56, and nobody new can be sent there.');
  await e.relocate();
  assert.deepEqual(sent,[{booking_id:'G',room:305}]);
  assert.deepEqual([...e.blocked].sort(),['401','405']);
  e.time=1200;e.releaseTemporaryRooms();assert.ok(e.blocked.has('405'));
});
test('indirect preferences and service messages',()=>{
  const b=booking('A','family',{comment:'Top half of the building this time, please.'});
  assert.equal(planAssignments([b],[room(105),room(305)])[0].room.room,305);
  assert.equal(classifyMessage('The refund from my last hotel came through. Is Friday free?').escalate,false);
  assert.equal(classifyMessage('Kamre ka darwaza lock nahi ho raha').repair,true);
  assert.deepEqual(classifyMessage('Could we get into the room sooner than planned?').topics,['early_checkin']);
  assert.deepEqual(classifyMessage('Can you ask the group to keep it down?').topics,['noise']);
});

test('missing access data limits placement to floor one, including padded flags', () => {
  for (const v of [undefined, null, 'unknown', ' true ']) {
    const b = booking('guest', 'double', { step_free: v });
    assert.equal(compatible(b,room(303)),false);
    assert.equal(compatible(b,room(103)),true);
  }
});
test('mismatched report snapshots never commit a partial first page',async()=>{
  const e=new HotelEngine({get:async path=>({
    page:path==='/bookings'?1:2,pages:2,report_time:path==='/bookings'?'09:00':'10:00',
    bookings:[booking('partial')]
  })},{log:()=>{}});
  e.upsert(booking('existing'));
  await assert.rejects(e.syncReport(),/changed booking report/);
  assert.deepEqual([...e.bookings.keys()],['existing']);
});
test('an unavailable event stream prevents a stale assignment',async()=>{
  const e=new HotelEngine({get:async()=>{throw new Error('offline');},post:async()=>assert.fail('unexpected write')},{log:()=>{},now:()=>500});
  e.initialized=true; e.lastReport=400; e.lastStatus=400;
  e.upsert(booking('waiting','double',{status:'arrived'}));
  e.rooms.set('103',room(103));
  await e.cycle();
  assert.equal(e.stats.assignments,0);
});
test('clearing a notice block does not clear an unresolved repair hazard',async()=>{
  const e=new HotelEngine({},{log:()=>{}});
  e.rooms.set('203',room(203)); e.blocked.add('203'); e.faulted.add('203');
  e.queueCommand('unblock 203'); await e.runManual();
  assert.ok(e.excludes().has('203'));
});
