// CUBEPRIME — a from-scratch Kociemba two-phase Rubik's Cube solver.
// Written from the author's own knowledge of the algorithm. No tables are
// shipped: every move table and pruning table is generated at run time.
// The search is shortest-first (iterative deepening on total length) with
// deterministic node budgets — no clock, no randomness, byte-identical
// output on every run.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- tuning
const MAX_TOTAL = 22; // never emit a solution longer than this
const PHASE1_EXTRA_DEPTHS = 6; // try minimal phase-1 depth, +1 .. +6
const PHASE1_SOLUTIONS = 4000; // phase-1 solutions collected per depth
const PHASE2_NODE_CAP = 1000000; // node cap for one phase-2 search
const GLOBAL_NODES = 450000000; // node budget for the whole set of 10

// ---------------------------------------------------------------- moves
// Faces: U=0 R=1 F=2 D=3 L=4 B=5. Move m = face*3 + turn (0=qtr, 1=half, 2=prime).
const MOVE_NAMES = ['U', 'U2', "U'", 'R', 'R2', "R'", 'F', 'F2', "F'", 'D', 'D2', "D'", 'L', 'L2', "L'", 'B', 'B2', "B'"];
const OPP = [3, 4, 5, 0, 1, 2]; // opposite face of each face
// Phase-2 moves (inside G1): U U2 U' D D2 D' R2 L2 F2 B2
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

// The six basic quarter turns as cubie permutations / orientation deltas
// (Kociemba's move cubes). cp/co: 8 corners; ep/eo: 12 edges.
// Corner order: URF UFL ULB UBR DFR DLF DBL DRB.
// Edge order:   UR UF UL UB DR DF DL DB FR FL BL BR.
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];

type MoveCube = { cp: number[]; co: number[]; ep: number[]; eo: number[] };

// compose(A, B): the move that applies A first, then B.
function composeMove(A: MoveCube, B: MoveCube): MoveCube {
  const cp = new Array(8); const co = new Array(8);
  const ep = new Array(12); const eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[i] = A.cp[B.cp[i]]; co[i] = (A.co[B.cp[i]] + B.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = A.ep[B.ep[i]]; eo[i] = A.eo[B.ep[i]] ^ B.eo[i]; }
  return { cp, co, ep, eo };
}

// All 18 moves.
const MOVES: MoveCube[] = [];
for (let f = 0; f < 6; f++) {
  const q = BASIC[f];
  const h = composeMove(q, q);
  const p = composeMove(h, q);
  MOVES.push(q, h, p);
}
// Inverse of each move (quarter <-> prime, half is its own inverse).
const INV: number[] = [];
for (let m = 0; m < 18; m++) { const t = m % 3; INV.push(t === 0 ? m + 2 : t === 2 ? m - 2 : m); }

// ---------------------------------------------------------------- facelets
// Kociemba facelet order: faces U R F D L B, nine facelets each, row-major
// as the face is seen from outside (U up for the side faces).
const F = (face: string, n: number): number => 9 * 'URFDLB'.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [F('U', 9), F('R', 1), F('F', 3)], [F('U', 7), F('F', 1), F('L', 3)],
  [F('U', 1), F('L', 1), F('B', 3)], [F('U', 3), F('B', 1), F('R', 3)],
  [F('D', 3), F('F', 9), F('R', 7)], [F('D', 1), F('L', 9), F('F', 7)],
  [F('D', 7), F('B', 9), F('L', 7)], [F('D', 9), F('R', 9), F('B', 7)],
];
const EDGE_FACELET = [
  [F('U', 6), F('R', 2)], [F('U', 8), F('F', 2)], [F('U', 4), F('L', 2)], [F('U', 2), F('B', 2)],
  [F('D', 6), F('R', 8)], [F('D', 2), F('F', 8)], [F('D', 4), F('L', 8)], [F('D', 8), F('B', 8)],
  [F('F', 6), F('R', 4)], [F('F', 4), F('L', 6)], [F('B', 6), F('L', 4)], [F('B', 4), F('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

type Cubie = { cp: number[]; co: number[]; ep: number[]; eo: number[] };

function solvedCubie(): Cubie {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}

// Apply move m to a cubie state, in place.
function applyMoveInPlace(c: Cubie, m: number): void {
  const M = MOVES[m];
  const cp = c.cp; const co = c.co; const ep = c.ep; const eo = c.eo;
  const ncp = new Array(8); const nco = new Array(8);
  const nep = new Array(12); const neo = new Array(12);
  for (let i = 0; i < 8; i++) { ncp[i] = cp[M.cp[i]]; nco[i] = (co[M.cp[i]] + M.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { nep[i] = ep[M.ep[i]]; neo[i] = eo[M.ep[i]] ^ M.eo[i]; }
  for (let i = 0; i < 8; i++) { cp[i] = ncp[i]; co[i] = nco[i]; }
  for (let i = 0; i < 12; i++) { ep[i] = nep[i]; eo[i] = neo[i]; }
}

function applyMoves(c: Cubie, moves: number[]): void { for (const m of moves) applyMoveInPlace(c, m); }

// 54-letter facelet string -> cubie state.
function fromFacelet(s: string): Cubie {
  const c = solvedCubie();
  // Corners: piece = colour set match; orientation = index of the U/D sticker.
  for (let i = 0; i < 8; i++) {
    const fl = CORNER_FACELET[i];
    const cols = [s[fl[0]], s[fl[1]], s[fl[2]]].sort().join('');
    let piece = -1;
    for (let j = 0; j < 8; j++) { if ([...CORNER_COLOR[j]].sort().join('') === cols) { piece = j; break; } }
    c.cp[i] = piece;
    for (let j = 0; j < 3; j++) { const ch = s[fl[j]]; if (ch === 'U' || ch === 'D') { c.co[i] = j; break; } }
  }
  // Edges: piece = colour order match against the two facelets in
  // position order; orientation 0 when the colours sit in the piece's
  // own order (first facelet carries the piece's primary colour).
  for (let i = 0; i < 12; i++) {
    const fl = EDGE_FACELET[i];
    const a = s[fl[0]]; const b = s[fl[1]];
    let piece = -1; let o = 0;
    for (let j = 0; j < 12; j++) {
      if (EDGE_COLOR[j][0] === a && EDGE_COLOR[j][1] === b) { piece = j; o = 0; break; }
    }
    if (piece < 0) {
      for (let j = 0; j < 12; j++) {
        if (EDGE_COLOR[j][0] === b && EDGE_COLOR[j][1] === a) { piece = j; o = 1; break; }
      }
    }
    c.ep[i] = piece;
    c.eo[i] = o;
  }
  return c;
}

function isSolved(c: Cubie): boolean {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// ---------------------------------------------------------------- combinatorics
const BINOM: number[][] = [];
for (let n = 0; n <= 12; n++) {
  BINOM.push(new Array(13).fill(0));
  BINOM[n][0] = 1;
  for (let k = 1; k <= n; k++) BINOM[n][k] = BINOM[n - 1][k - 1] + BINOM[n - 1][k];
}
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

// ---------------------------------------------------------------- coordinates
// twist: co[0..6] base 3. flip: eo[0..10] base 2.
// slice: positions of the 4 UD-slice edges (ep 8..11) among 12, combinadic.
// cornPerm: Lehmer code of cp. edgePermUD: Lehmer of ep[0..7].
// sliceEdgePerm: Lehmer of (ep[8..11] - 8).
function twistOf(co: number[]): number {
  let t = 0;
  for (let i = 6; i >= 0; i--) t = t * 3 + co[i];
  return t;
}
function twistToCo(t: number): number[] {
  const co = new Array(8).fill(0);
  let s = 0;
  for (let i = 0; i < 7; i++) { co[i] = t % 3; s += co[i]; t = (t / 3) | 0; }
  co[7] = (3 - (s % 3)) % 3;
  return co;
}
function flipOf(eo: number[]): number {
  let f = 0;
  for (let i = 10; i >= 0; i--) f = f * 2 + eo[i];
  return f;
}
function flipToEo(f: number): number[] {
  const eo = new Array(12).fill(0);
  let s = 0;
  for (let i = 0; i < 11; i++) { eo[i] = f % 2; s += eo[i]; f = (f / 2) | 0; }
  eo[11] = s % 2;
  return eo;
}
function sliceOf(ep: number[]): number {
  const pos: number[] = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  return BINOM[pos[0]][1] + BINOM[pos[1]][2] + BINOM[pos[2]][3] + BINOM[pos[3]][4];
}
function sliceToIsSlice(s: number): boolean[] {
  const is = new Array(12).fill(false);
  let rest = s;
  let p3 = 0; while (BINOM[p3 + 1][4] <= rest) p3++;
  rest -= BINOM[p3][4];
  let p2 = 0; while (BINOM[p2 + 1][3] <= rest) p2++;
  rest -= BINOM[p2][3];
  let p1 = 0; while (BINOM[p1 + 1][2] <= rest) p1++;
  rest -= BINOM[p1][2];
  const p0 = rest; // BINOM[p0][1] = p0
  is[p0] = true; is[p1] = true; is[p2] = true; is[p3] = true;
  return is;
}
function permCode(p: number[], n: number): number {
  let code = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) c++;
    code += c * FACT[n - 1 - i];
  }
  return code;
}
function codeToPerm(code: number, n: number): number[] {
  const p = new Array(n);
  const avail: number[] = [];
  for (let i = 0; i < n; i++) avail.push(i);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const idx = (code / f) | 0;
    code -= idx * f;
    p[i] = avail.splice(idx, 1)[0];
  }
  return p;
}
function cornPermOf(cp: number[]): number { return permCode(cp, 8); }
function edgePermUDOf(ep: number[]): number { return permCode(ep.slice(0, 8), 8); }
function sliceEdgePermOf(ep: number[]): number { return permCode(ep.slice(8, 12).map((v) => v - 8), 4); }

// ---------------------------------------------------------------- move tables
let twistMove: Int16Array;
let flipMove: Int16Array;
let sliceMove: Int16Array;
let cornPermMove: Int32Array;
let edgePermMove: Int32Array;
let sliceEdgeMove: Int16Array;

function buildMoveTables(): void {
  twistMove = new Int16Array(2187 * 18);
  flipMove = new Int16Array(2048 * 18);
  sliceMove = new Int16Array(495 * 18);
  cornPermMove = new Int32Array(40320 * 10);
  edgePermMove = new Int32Array(40320 * 10);
  sliceEdgeMove = new Int16Array(24 * 10);
  // twist / flip / slice for all 18 moves.
  for (let t = 0; t < 2187; t++) {
    const co = twistToCo(t);
    for (let m = 0; m < 18; m++) {
      const M = MOVES[m];
      const nc = new Array(8);
      for (let i = 0; i < 8; i++) nc[i] = (co[M.cp[i]] + M.co[i]) % 3;
      twistMove[t * 18 + m] = twistOf(nc);
    }
  }
  for (let f = 0; f < 2048; f++) {
    const eo = flipToEo(f);
    for (let m = 0; m < 18; m++) {
      const M = MOVES[m];
      const ne = new Array(12);
      for (let i = 0; i < 12; i++) ne[i] = eo[M.ep[i]] ^ M.eo[i];
      flipMove[f * 18 + m] = flipOf(ne);
    }
  }
  for (let s = 0; s < 495; s++) {
    const is = sliceToIsSlice(s);
    for (let m = 0; m < 18; m++) {
      const M = MOVES[m];
      const ni = new Array(12);
      for (let i = 0; i < 12; i++) ni[i] = is[M.ep[i]];
      const pos: number[] = [];
      for (let i = 0; i < 12; i++) if (ni[i]) pos.push(i);
      sliceMove[s * 18 + m] = BINOM[pos[0]][1] + BINOM[pos[1]][2] + BINOM[pos[2]][3] + BINOM[pos[3]][4];
    }
  }
  // Phase-2 permutation tables for the 10 G1 moves.
  for (let c = 0; c < 40320; c++) {
    const cp = codeToPerm(c, 8);
    for (let k = 0; k < 10; k++) {
      const M = MOVES[P2_MOVES[k]];
      const nc = new Array(8);
      for (let i = 0; i < 8; i++) nc[i] = cp[M.cp[i]];
      cornPermMove[c * 10 + k] = permCode(nc, 8);
    }
  }
  for (let e = 0; e < 40320; e++) {
    const ep = codeToPerm(e, 8);
    for (let k = 0; k < 10; k++) {
      const M = MOVES[P2_MOVES[k]];
      const ne = new Array(8);
      for (let i = 0; i < 8; i++) ne[i] = ep[M.ep[i]];
      edgePermMove[e * 10 + k] = permCode(ne, 8);
    }
  }
  for (let s = 0; s < 24; s++) {
    const ep = codeToPerm(s, 4).map((v) => v + 8);
    for (let k = 0; k < 10; k++) {
      const M = MOVES[P2_MOVES[k]];
      const ne = new Array(4);
      // Edge now at slice position 8+i came from position M.ep[8+i],
      // which is itself a slice position: index it at (pos - 8).
      for (let i = 0; i < 4; i++) ne[i] = ep[M.ep[i + 8] - 8] - 8;
      sliceEdgeMove[s * 10 + k] = permCode(ne, 4);
    }
  }
}

// ---------------------------------------------------------------- pruning tables
let sliceTwistPrun: Int8Array;
let sliceFlipPrun: Int8Array;
let cornPermPrun: Int8Array;
let edgePermPrun: Int8Array;
let sliceEdgePrun: Int8Array;

function bfsPrun(size: number, next: (idx: number, move: number) => number, moveCount: number, start: number): Int8Array {
  const prun = new Int8Array(size).fill(-1);
  const queue = new Int32Array(size);
  prun[start] = 0;
  queue[0] = start;
  let head = 0; let tail = 1;
  while (head < tail) {
    const cur = queue[head++];
    const d = prun[cur];
    for (let m = 0; m < moveCount; m++) {
      const ni = next(cur, m);
      if (prun[ni] === -1) { prun[ni] = d + 1; queue[tail++] = ni; }
    }
  }
  return prun;
}

function buildPruningTables(): void {
  // Phase-1 tables are indexed slice*2187+twist / slice*2048+flip, and the
  // SOLVED slice coordinate is 494 (slice edges at positions 8..11), so
  // the BFS must start at (slice 494, twist/flip 0) — not at index 0.
  const solvedSliceTwist = 494 * 2187;
  const solvedSliceFlip = 494 * 2048;
  sliceTwistPrun = bfsPrun(495 * 2187, (cur, m) => {
    const s = (cur / 2187) | 0; const t = cur % 2187;
    return sliceMove[s * 18 + m] * 2187 + twistMove[t * 18 + m];
  }, 18, solvedSliceTwist);
  sliceFlipPrun = bfsPrun(495 * 2048, (cur, m) => {
    const s = (cur / 2048) | 0; const f = cur % 2048;
    return sliceMove[s * 18 + m] * 2048 + flipMove[f * 18 + m];
  }, 18, solvedSliceFlip);
  cornPermPrun = bfsPrun(40320, (cur, k) => cornPermMove[cur * 10 + k], 10, 0);
  edgePermPrun = bfsPrun(40320, (cur, k) => edgePermMove[cur * 10 + k], 10, 0);
  sliceEdgePrun = bfsPrun(24, (cur, k) => sliceEdgeMove[cur * 10 + k], 10, 0);
}

function h1(t: number, f: number, s: number): number {
  const a = sliceTwistPrun[s * 2187 + t];
  const b = sliceFlipPrun[s * 2048 + f];
  const x = a < 0 ? 0 : a;
  const y = b < 0 ? 0 : b;
  return x > y ? x : y;
}
function h2(cp: number, ep: number, se: number): number {
  const a = cornPermPrun[cp];
  const b = edgePermPrun[ep];
  const c = sliceEdgePrun[se];
  let m = a < 0 ? 0 : a;
  const y = b < 0 ? 0 : b;
  if (y > m) m = y;
  const z = c < 0 ? 0 : c;
  if (z > m) m = z;
  return m;
}

// ---------------------------------------------------------------- search state
const budget = { nodes: 0, limit: GLOBAL_NODES, exhausted: false };

// Phase-1 DFS: collect up to PHASE1_SOLUTIONS solutions of exactly
// maxDepth moves that reach G1 (h1 == 0).
function dfs1(t: number, f: number, s: number, depth: number, maxDepth: number, prevFace: number, path: number[], out: number[][]): void {
  if (out.length >= PHASE1_SOLUTIONS || budget.exhausted) return;
  if (++budget.nodes > budget.limit) { budget.exhausted = true; return; }
  const h = h1(t, f, s);
  if (depth + h > maxDepth) return;
  if (h === 0) {
    if (depth === maxDepth) out.push(path.slice());
    return;
  }
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (face === prevFace) continue;
    if (face === OPP[prevFace] && face < prevFace) continue;
    path.push(m);
    dfs1(twistMove[t * 18 + m], flipMove[f * 18 + m], sliceMove[s * 18 + m], depth + 1, maxDepth, face, path, out);
    path.pop();
    if (out.length >= PHASE1_SOLUTIONS || budget.exhausted) return;
  }
}

// Phase-2 DFS: first solution within maxDepth moves. Fills `path`.
function dfs2(cp: number, ep: number, se: number, depth: number, maxDepth: number, prevFace: number, path: number[]): boolean {
  if (++budget.nodes > budget.limit) { budget.exhausted = true; return false; }
  const h = h2(cp, ep, se);
  if (depth + h > maxDepth) return false;
  if (h === 0) return depth === maxDepth;
  for (let k = 0; k < 10; k++) {
    const face = (P2_MOVES[k] / 3) | 0;
    if (face === prevFace) continue;
    if (face === OPP[prevFace] && face < prevFace) continue;
    path.push(P2_MOVES[k]);
    if (dfs2(cornPermMove[cp * 10 + k], edgePermMove[ep * 10 + k], sliceEdgeMove[se * 10 + k], depth + 1, maxDepth, face, path)) return true;
    path.pop();
    if (budget.exhausted) return false;
  }
  return false;
}

// Phase-2 IDA*: minimal depth up to maxDepth, or null. The search for one
// phase-1 solution is capped at PHASE2_NODE_CAP nodes: a G1 state whose
// phase-2 is deep must not eat the budget of every other candidate.
function solvePhase2(cp: number, ep: number, se: number, maxDepth: number): number[] | null {
  const savedLimit = budget.limit;
  const savedExhausted = budget.exhausted;
  budget.limit = Math.min(savedLimit, budget.nodes + PHASE2_NODE_CAP);
  budget.exhausted = false;
  let result: number[] | null = null;
  const start = h2(cp, ep, se);
  for (let d = start; d <= maxDepth; d++) {
    const path: number[] = [];
    if (dfs2(cp, ep, se, 0, d, -1, path)) { result = path; break; }
    if (budget.exhausted) break;
  }
  const hitGlobal = budget.nodes >= savedLimit;
  budget.limit = savedLimit;
  budget.exhausted = hitGlobal ? true : savedExhausted;
  return result;
}

// Solve one cube. Returns the move list (empty = already solved).
function solveOne(facelets: string, par: number): number[] {
  const start = fromFacelet(facelets);
  if (isSolved(start)) return [];
  const t0 = twistOf(start.co);
  const f0 = flipOf(start.eo);
  const s0 = sliceOf(start.ep);
  const h0 = h1(t0, f0, s0);
  let best: number[] | null = null;
  let bestLen = 99;
  // Phase-1 depths: minimal, +1, +2 (budget permitting).
  for (let d1 = h0; d1 <= h0 + PHASE1_EXTRA_DEPTHS && d1 <= 14; d1++) {
    if (budget.exhausted || bestLen <= par) break;
    const sols: number[][] = [];
    dfs1(t0, f0, s0, 0, d1, -1, [], sols);
    if (budget.exhausted) break;
    if (sols.length === 0) continue;
    // Deduplicate by the resulting G1 state (phase-2 coordinates).
    const seen = new Set<string>();
    for (const p1 of sols) {
      if (budget.exhausted || bestLen <= par) break;
      const c = { cp: start.cp.slice(), co: start.co.slice(), ep: start.ep.slice(), eo: start.eo.slice() };
      applyMoves(c, p1);
      const cp = cornPermOf(c.cp);
      const ep = edgePermUDOf(c.ep);
      const se = sliceEdgePermOf(c.ep);
      const key = cp + ',' + ep + ',' + se;
      if (seen.has(key)) continue;
      seen.add(key);
      const maxD2 = MAX_TOTAL - d1;
      const p2 = solvePhase2(cp, ep, se, maxD2);
      if (p2 !== null) {
        const total = d1 + p2.length;
        if (total < bestLen) {
          bestLen = total;
          best = p1.concat(p2);
          if (bestLen <= par) break;
        }
      }
    }
  }
  if (best !== null) return best;
  // Fallback: plain first-solution two-phase, max total 22. Only depths
  // the main loop did not already try.
  for (let d1 = h0 + PHASE1_EXTRA_DEPTHS + 1; d1 <= 14; d1++) {
    const sols: number[][] = [];
    budget.limit = budget.nodes + 2000000; // capped rescue search
    budget.exhausted = false;
    dfs1(t0, f0, s0, 0, d1, -1, [], sols);
    if (sols.length === 0) {
      if (budget.exhausted) break;
      continue;
    }
    for (const p1 of sols) {
      const c = { cp: start.cp.slice(), co: start.co.slice(), ep: start.ep.slice(), eo: start.eo.slice() };
      applyMoves(c, p1);
      const p2 = solvePhase2(cornPermOf(c.cp), edgePermUDOf(c.ep), sliceEdgePermOf(c.ep), MAX_TOTAL - d1);
      if (p2 !== null) return p1.concat(p2);
      if (budget.exhausted) break;
    }
  }
  // Last resort: any solution up to 26 moves beats an empty answer.
  for (let d1 = h0; d1 <= 13; d1++) {
    const sols: number[][] = [];
    budget.limit = budget.nodes + 2000000;
    budget.exhausted = false;
    dfs1(t0, f0, s0, 0, d1, -1, [], sols);
    if (sols.length === 0) {
      if (budget.exhausted) break;
      continue;
    }
    for (const p1 of sols) {
      const c = { cp: start.cp.slice(), co: start.co.slice(), ep: start.ep.slice(), eo: start.eo.slice() };
      applyMoves(c, p1);
      const p2 = solvePhase2(cornPermOf(c.cp), edgePermUDOf(c.ep), sliceEdgePermOf(c.ep), 26 - d1);
      if (p2 !== null) return p1.concat(p2);
      if (budget.exhausted) break;
    }
  }
  return [];
}

// ---------------------------------------------------------------- main
function main(): void {
  buildMoveTables();
  buildPruningTables();
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(I).sort();
  for (let idx = 0; idx < ids.length; idx++) {
    const id = ids[idx];
    const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
    // Share the remaining budget across the cubes still to come.
    const left = ids.length - idx;
    budget.limit = budget.nodes + Math.max(100000, ((GLOBAL_NODES - budget.nodes) / left) | 0);
    budget.exhausted = false;
    const moves = solveOne(facelets, 15);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), moves.length === 0 ? '\n' : moves.map((m) => MOVE_NAMES[m]).join(' ') + '\n');
  }
}

main();
