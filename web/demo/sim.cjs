require('../src/demo/planner.js'); const P = globalThis.Planner;
const net = new P.Network(require('./data/town.json'));
const todo = new Set(net.S.filter(s => s.homes > 0).map(s => s.idx));
let done = 0, walks = 0, t0 = Date.now(), lens = [], over = 0, maxT = 0;
while (todo.size && walks < 400) {
  const t = Date.now();
  const ms = P.discover(net, todo, 2.25, { slate: 3 });
  maxT = Math.max(maxT, Date.now() - t);
  if (!ms.length) break;
  const m = ms[0]; walks++; lens.push(m.miles); if (m.miles > 2.25 + 1e-6) over++;
  for (const i of m.walk.credited) { todo.delete(i); done += net.S[i].homes; }
  // sanity: closed walk
  const L = P.line(net, m.walk);
}
lens.sort((a,b)=>a-b);
console.log({walks, done, total: net.totalHomes, left: todo.size, over, median: lens[lens.length>>1].toFixed(2), short: lens.filter(x=>x<0.3).length, secs: (Date.now()-t0)/1000, maxDiscoverMs: maxT});
