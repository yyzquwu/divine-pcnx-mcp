// Shared setup for property tests (prop-*.test.mjs) and invariant proofs (proof-*.test.mjs).
// Development-only: nothing in the service or the MCP process imports this file.
import fc from 'fast-check';

// The committed suite is deterministic: a fixed seed and a modest number of runs.
// Deep hunting: PCNX_PROP_RUNS=20000 PCNX_PROP_SEED=random node --test <file>
export const RUNS = Math.max(1, Number(process.env.PCNX_PROP_RUNS ?? 200) || 200);
export const SEED = process.env.PCNX_PROP_SEED === 'random' ? (Date.now() ^ (process.pid << 8)) | 0
  : Number.isInteger(Number(process.env.PCNX_PROP_SEED)) && process.env.PCNX_PROP_SEED ? Number(process.env.PCNX_PROP_SEED) : 20261203;
fc.configureGlobal({numRuns: RUNS, seed: SEED});
if (process.env.PCNX_PROP_SEED === 'random') console.log(`[prop] seed ${SEED}, runs ${RUNS}`);
export {fc};

// Cartesian product of finite lists, one tuple at a time: for (const [a, b] of product(as, bs)) ...
export function* product(...lists) {
  if (!lists.length) { yield []; return; }
  const [head, ...rest] = lists;
  for (const h of head) for (const tail of product(...rest)) yield [h, ...tail];
}
// Every subset of a small list (2^n of them).
export function* subsets(list) {
  for (let mask = 0; mask < 2 ** list.length; mask++) yield list.filter((_, i) => mask & (1 << i));
}

// Exhaustive breadth-first exploration of a transition system.
//   initial:   array of start states (plain JSON-like data; never mutated by apply)
//   actions:   state => iterable of actions enabled in that state
//   apply:     (state, action) => next state, or an array of next states (may be async)
//   invariant: (state, {depth, path}) => true/undefined when it holds; false or a string when violated (may be async)
//   key:       state => string identity used to recognise a state seen before (default JSON.stringify)
// Returns {states, transitions, depth, complete, closed, counterexample}.
//   complete: every state reachable within maxDepth was visited (maxStates was not hit). Only then is
//             "no counterexample" a proof, and only for paths up to maxDepth.
//   closed:   complete, and no state was cut off by maxDepth, so the WHOLE reachable space was visited and the
//             result holds for paths of any length.
// The counterexample, when found, has the shortest action path that reaches it.
export async function explore({initial, actions, apply, invariant = () => true, key = JSON.stringify, maxDepth = Infinity, maxStates = 1_000_000}) {
  const seen = new Map(), frontier = [];
  let transitions = 0, deepest = 0, cut = false;
  const pathTo = k => { const path = []; for (let n = seen.get(k); n && n.parent !== null; n = seen.get(n.parent)) path.unshift(n.action); return path; };
  const visit = async (state, parent, action, depth) => {
    const k = key(state);
    if (seen.has(k)) return null;
    seen.set(k, {parent, action});
    const verdict = await invariant(state, {depth, get path() { return pathTo(k); }});
    if (verdict === false || typeof verdict === 'string') return {state, path: pathTo(k), reason: verdict === false ? 'invariant violated' : verdict, depth};
    frontier.push({state, k, depth});
    deepest = Math.max(deepest, depth);
    return null;
  };
  const result = (complete, counterexample) => ({states: seen.size, transitions, depth: deepest, complete, closed: complete && !cut, counterexample});
  for (const s of initial) { const bad = await visit(s, null, null, 0); if (bad) return result(false, bad); }
  for (let i = 0; i < frontier.length; i++) {
    const {state, k, depth} = frontier[i];
    if (depth >= maxDepth) { for (const _ of actions(state)) { cut = true; break; } continue; }
    for (const action of actions(state)) {
      const out = await apply(state, action);
      for (const next of Array.isArray(out) ? out : [out]) {
        transitions++;
        if (seen.size >= maxStates) return result(false, null);
        const bad = await visit(next, k, action, depth + 1);
        if (bad) return result(false, bad);
      }
    }
  }
  return result(true, null);
}

// The same exploration for a real stateful object that cannot be copied: every action path is replayed on a fresh
// instance, and instances that look the same (observe) are explored once.
//   make:    () => fresh instance (may be async);  dispose: instance => cleanup (optional, may be async)
//   perform: (instance, action) => apply one action to the real object (may be async)
//   observe: instance => plain data that fully describes the state that matters (may be async)
//   actions: observation => iterable of actions enabled in that state
//   invariant: (observation, {depth, path}) => as in explore
export async function exploreReplay({make, dispose = () => {}, perform, observe, actions, invariant = () => true, key = JSON.stringify, maxDepth = 6, maxStates = 100_000}) {
  const replay = async path => {
    const instance = await make();
    try { for (const a of path) await perform(instance, a); return await observe(instance); }
    finally { await dispose(instance); }
  };
  return explore({
    initial: [{path: [], seen: await replay([])}],
    actions: s => actions(s.seen),
    apply: async (s, action) => { const path = [...s.path, action]; return {path, seen: await replay(path)}; },
    invariant: (s, ctx) => invariant(s.seen, ctx),
    key: s => key(s.seen),
    maxDepth, maxStates
  });
}
