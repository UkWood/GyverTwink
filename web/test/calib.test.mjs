// Тесты разбора видео калибровки на синтетических кадрах: node --test web/test
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const calib = require('../calib.js');

// ---------- синтетическая "съёмка" ----------
// Параметры серии как у прошивки (/api/vcalib)
const P = { n: 40, step: 120, flash: 600, gap: 500, dark: 1500, marker: 25, delay: 3 };
const W = 320;
const H = 180;
const FPS = 30;

function rng(seed) {   // детерминированный ГПСЧ
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

function blob(g, cx, cy, amp, sigma) {
  const R = Math.ceil(sigma * 3);
  for (let y = Math.max(0, Math.round(cy) - R); y <= Math.min(H - 1, Math.round(cy) + R); y++) {
    for (let x = Math.max(0, Math.round(cx) - R); x <= Math.min(W - 1, Math.round(cx) + R); x++) {
      g[y * W + x] += amp * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * sigma * sigma));
    }
  }
}

// положения светодиодов в кадре: волнистая линия вдоль кадра, часть за его пределами (как у настоящей гирлянды)
function truthPositions(n, outside = []) {
  return Array.from({ length: n }, (_, i) => ({
    x: 30 + (i / (n - 1)) * 260 + 6 * Math.sin(i / 3),
    y: 25 + (i / (n - 1)) * 130 + 12 * Math.cos(i / 4),
    visible: !outside.includes(i),
  }));
}

// видео: firmware стартует в момент t0 (с начала ролика); возвращает sample(t) как у перемотки видео (кадры по 1/FPS)
function makeVideo(opts) {
  const o = Object.assign({ t0: 1.3, noise: 2.5, drift: 0.0, distract: true, seed: 7, truth: truthPositions(P.n), markerVisible: true }, opts);
  const flashStart = o.t0 + P.delay + P.dark / 1000;
  const seqStart = flashStart + (P.flash + P.gap) / 1000;
  const total = seqStart + (P.n * P.step) / 1000 + 1.5;
  const markerIdx = Array.from({ length: Math.min(P.n, P.marker) }, (_, k) => Math.floor((k * P.n) / Math.min(P.n, P.marker)));
  const cache = new Map();
  const rand = rng(o.seed);
  const gauss = () => { let s = 0; for (let k = 0; k < 6; k++) s += rand(); return (s - 3) * 1.41; };
  function frameAt(tq) {
    const g = new Float32Array(W * H).fill(22);
    // «комната»: статичная лампа и движущееся тусклое пятно (человек), медленный дрейф экспозиции
    if (o.distract) {
      blob(g, 250, 40, 90, 6);
      blob(g, 60 + 12 * tq, 140 - 3 * tq, 35, 9);
    }
    const lit = [];
    if (tq >= flashStart && tq < flashStart + P.flash / 1000 && o.markerVisible) lit.push(...markerIdx);
    if (tq >= seqStart && tq < seqStart + (P.n * P.step) / 1000) lit.push(Math.floor((tq - seqStart) / (P.step / 1000)));
    for (const i of lit) if (o.truth[i].visible) blob(g, o.truth[i].x, o.truth[i].y, 150, 2.2);
    const gain = 1 + o.drift * Math.sin(tq / 4);
    for (let i = 0; i < g.length; i++) g[i] = Math.max(0, Math.min(255, g[i] * gain + o.noise * gauss()));
    return { w: W, h: H, g };
  }
  const sample = async (t) => {
    const tq = Math.floor(Math.max(0, Math.min(total, t)) * FPS) / FPS;   // перемотка попадает на кадр
    if (!cache.has(tq)) cache.set(tq, frameAt(tq));
    return cache.get(tq);
  };
  return { sample, duration: total, flashStart, seqStart, truth: o.truth };
}

const err = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// ---------- тесты ----------
test('locateLed: находит появившийся светодиод с точностью до долей пикселя и игнорирует погасший', () => {
  const g0 = new Float32Array(W * H).fill(20);
  const g1 = new Float32Array(W * H).fill(20);
  blob(g0, 100, 60, 150, 2.2);   // горел светодиод A (погас)
  blob(g1, 200.4, 90.7, 150, 2.2);   // загорелся B
  const loc = calib.locateLed({ w: W, h: H, g: g0 }, { w: W, h: H, g: g1 });
  assert.ok(Math.abs(loc.x - 200.4) < 0.7 && Math.abs(loc.y - 90.7) < 0.7, `(${loc.x.toFixed(2)}, ${loc.y.toFixed(2)})`);
  assert.ok(calib.ledFound(loc));
});

test('ledFound: пустая разность и шум - не светодиод', () => {
  const a = { w: W, h: H, g: new Float32Array(W * H).fill(30) };
  assert.ok(!calib.ledFound(calib.locateLed(a, a)));
  const r = rng(3);
  const noisy = { w: W, h: H, g: Float32Array.from({ length: W * H }, () => 30 + (r() - 0.5) * 10) };
  assert.ok(!calib.ledFound(calib.locateLed(a, noisy)));
});

test('fillMissing: оценка по соседям, края копируют ближайшую найденную', () => {
  const pts = [
    { x: 0, y: 0, found: false }, { x: 10, y: 10, found: true }, { x: 0, y: 0, found: false },
    { x: 0, y: 0, found: false }, { x: 40, y: 10, found: true }, { x: 0, y: 0, found: false },
  ];
  const f = calib.fillMissing(pts);
  assert.deepEqual([f[2].x, f[2].y, f[2].est], [20, 10, true]);
  assert.deepEqual([f[3].x, f[3].y], [30, 10]);
  assert.deepEqual([f[0].x, f[0].y, f[0].est], [10, 10, true]);
  assert.deepEqual([f[5].x, f[5].y], [40, 10]);
  assert.ok(!f[1].est && !f[4].est);
  assert.ok(calib.fillMissing([{ x: 1, y: 1, found: false }])[0].found === false);   // нечем оценивать - без изменений
});

test('toGridCoords: 60 клеток по ширине, как в приложении', () => {
  const g = calib.toGridCoords([{ x: 0, y: 0 }, { x: 319.9, y: 179 }, { x: 160, y: 90 }, { x: 5.34, y: 5.34 }], 320);
  assert.deepEqual(g, [{ x: 0, y: 0 }, { x: 59, y: 33 }, { x: 30, y: 16 }, { x: 1, y: 1 }]);
});

test('analyzeVideo: чистая съёмка - все светодиоды найдены, ошибка меньше 1,2 пикселя', async () => {
  const v = makeVideo({ noise: 0, distract: false });
  const r = await calib.analyzeVideo(v.sample, v.duration, P);
  assert.equal(r.found, P.n);
  assert.ok(Math.abs(r.seqStart - v.seqStart) < 0.06, `старт серии ${r.seqStart.toFixed(3)} против ${v.seqStart.toFixed(3)}`);
  let worst = 0;
  r.points.forEach((p, i) => { worst = Math.max(worst, err(p, v.truth[i])); });
  assert.ok(worst < 1.2, `худшая ошибка ${worst.toFixed(2)} px`);
});

test('analyzeVideo: шум, статичная лампа, движущееся пятно и дрейф экспозиции', async () => {
  for (const seed of [1, 2, 3, 4]) {
    const v = makeVideo({ seed, noise: 3, drift: 0.12, t0: 0.5 + seed * 0.9 });
    const r = await calib.analyzeVideo(v.sample, v.duration, P);
    assert.ok(r.found >= P.n - 1, `seed ${seed}: найдено ${r.found} из ${P.n}`);
    let worst = 0;
    r.points.forEach((p, i) => { worst = Math.max(worst, err(p, v.truth[i])); });
    assert.ok(worst < 2.0, `seed ${seed}: худшая ошибка ${worst.toFixed(2)} px`);
  }
});

test('analyzeVideo: светодиоды за кадром оцениваются и помечаются, найденные точны', async () => {
  const outside = [0, 1, 2, 17, 18, 38, 39];
  const v = makeVideo({ truth: truthPositions(P.n, outside) });
  const r = await calib.analyzeVideo(v.sample, v.duration, P);
  assert.equal(r.found, P.n - outside.length);
  for (const i of outside) assert.ok(r.points[i].est, `светодиод ${i} должен быть помечен как оценка`);
  const mid = [3, 10, 25, 37];
  for (const i of mid) assert.ok(!r.points[i].est && err(r.points[i], v.truth[i]) < 1.5, `светодиод ${i}`);
  // оценка внутри цепочки лежит между соседями
  assert.ok(err(r.points[17], v.truth[17]) < 12, 'оценка недалеко от настоящего положения');
});

test('analyzeVideo: ошибки понятны - нет вспышки, слишком короткое видео, мало найдено, прерывание', async () => {
  const noMarker = makeVideo({ markerVisible: false, distract: false, noise: 0.5, truth: truthPositions(P.n, Array.from({ length: P.n }, (_, i) => i)) });
  await assert.rejects(calib.analyzeVideo(noMarker.sample, noMarker.duration, P), (e) => e instanceof calib.CalibError && /маркер/i.test(e.message));
  const v = makeVideo({});
  await assert.rejects(calib.analyzeVideo(v.sample, 3, P), (e) => /слишком короткое/.test(e.message));
  const dark = makeVideo({ truth: truthPositions(P.n, Array.from({ length: P.n }, (_, i) => i)), markerVisible: true });
  await assert.rejects(calib.analyzeVideo(dark.sample, dark.duration, P), calib.CalibError);   // ничего не светится в кадре
  const abort = { aborted: false };
  const w = makeVideo({});
  await assert.rejects(calib.analyzeVideo(w.sample, w.duration, P, (stage, done) => { if (stage === 'leds' && done > 5) abort.aborted = true; }, abort), /Прервано/);
});

test('analyzeVideo: чёрные первые кадры ролика не принимаются за маркер', async () => {
  const v = makeVideo({ noise: 1.5 });
  const blackStart = async (t) => (t < 0.06 ? { w: W, h: H, g: new Float32Array(W * H) } : v.sample(t));   // кадр 0 ещё не декодирован
  const r = await calib.analyzeVideo(blackStart, v.duration, P);
  assert.ok(Math.abs(r.seqStart - v.seqStart) < 0.06, `старт серии ${r.seqStart.toFixed(3)} против ${v.seqStart.toFixed(3)}`);
  assert.equal(r.found, P.n);
});

test('analyzeVideo: ошибка синхронизации до 40 мс не ломает привязку светодиодов к слотам', async () => {
  const v = makeVideo({ noise: 1, distract: false });
  const shifted = async (t) => v.sample(t - 0.04);   // «часы видео» отстают на 40 мс
  const r = await calib.analyzeVideo(shifted, v.duration + 0.04, P);
  let worst = 0;
  r.points.forEach((p, i) => { worst = Math.max(worst, err(p, v.truth[i])); });
  assert.ok(worst < 1.5, `худшая ошибка ${worst.toFixed(2)} px`);
});

test('analyzeVideo: длинная гирлянда (500 светодиодов) укладывается в время и точна', async () => {
  const big = { n: 500, step: 100, flash: 600, gap: 500, dark: 1500, marker: 25, delay: 3 };
  const truth = Array.from({ length: 500 }, (_, i) => ({ x: 20 + ((i * 37) % 280), y: 15 + Math.floor(i / 500 * 140) + (i % 7) * 2, visible: true }));
  // 500 светодиодов с пересекающимися положениями: у соседних по ленте положения разные - этого достаточно
  const flashStart = 3 + 1.5 + 0.7;
  const seqStart = flashStart + 1.1;
  const total = seqStart + 50 + 1.5;
  const markerIdx = Array.from({ length: 25 }, (_, k) => Math.floor((k * 500) / 25));
  const sample = async (t) => {
    const tq = Math.floor(Math.max(0, Math.min(total, t)) * FPS) / FPS;
    const g = new Float32Array(W * H).fill(22);
    const lit = [];
    if (tq >= flashStart && tq < flashStart + 0.6) lit.push(...markerIdx);
    if (tq >= seqStart && tq < seqStart + 50) lit.push(Math.floor((tq - seqStart) / 0.1));
    for (const i of lit) blob(g, truth[i].x, truth[i].y, 150, 2.2);
    return { w: W, h: H, g };
  };
  const t = Date.now();
  const r = await calib.analyzeVideo(sample, total, big);
  assert.equal(r.found, 500);
  let worst = 0;
  r.points.forEach((p, i) => { worst = Math.max(worst, err(p, truth[i])); });
  assert.ok(worst < 1.5, `худшая ошибка ${worst.toFixed(2)} px`);
  assert.ok(Date.now() - t < 20000, 'вычисления без перемотки укладываются в 20 с');
});

// ===================== быстрая калибровка кодом =====================
// Синтетическая съёмка кодовой серии (как у прошивки, vcalib.ino mode 1): портретный кадр 240×320 (как живая камера),
// 100 светодиодов на конусе-«ёлке», часть закрыта стволом; засветка на стене и резкие отражения-«двойники» у части светодиодов;
// камера в руке дрожит.
const CW = 240;
const CH = 320;

function cblob(g, cx, cy, amp, sigma) {
  const R = Math.ceil(sigma * 3);
  for (let y = Math.max(0, Math.round(cy) - R); y <= Math.min(CH - 1, Math.round(cy) + R); y++) {
    for (let x = Math.max(0, Math.round(cx) - R); x <= Math.min(CW - 1, Math.round(cx) + R); x++) {
      g[y * CW + x] += amp * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * sigma * sigma));
    }
  }
}

function codeBits(n) { let b = 1; while ((1 << b) < n) b++; return b; }
function codeLit(i, j, n) {   // повтор vcCodeLit() из vcalib.ino
  if (j === 0) return true;
  if (j === 1) return false;
  const g = i ^ (i >> 1);
  const bits = codeBits(n);
  const b = (j - 2) >> 1;
  const inv = ((j - 2) & 1) === 1;
  let pc = 0;
  for (let v = g; v; v &= v - 1) pc++;
  const v = b < bits ? (g >> b) & 1 : pc & 1;
  return (v === 1) !== inv;
}

// светодиоды на проводе равномерно (по длине провода в пространстве), провод - спираль по конусу 6 витков
function treeLeds(n, seed) {
  const rand = rng(seed);
  const pos = (t) => {
    const r = 12 + 85 * (1 - t);
    const a = t * Math.PI * 2 * 6;
    return { x: 120 + r * Math.sin(a), y: 290 - t * 245, z: r * Math.cos(a) };
  };
  // таблица длины провода по параметру
  const M = 4000;
  const len = [0];
  let p0 = pos(0);
  for (let k = 1; k <= M; k++) {
    const p1 = pos(k / M);
    len.push(len[k - 1] + Math.hypot(p1.x - p0.x, p1.y - p0.y, p1.z - p0.z));
    p0 = p1;
  }
  const total = len[M];
  let k = 0;
  return Array.from({ length: n }, (_, i) => {
    const want = (i / Math.max(1, n - 1)) * total;
    while (k < M && len[k + 1] < want) k++;
    const p = pos(k / M);
    return { x: p.x + (rand() - 0.5) * 2, y: p.y + (rand() - 0.5) * 2, amp: 90 + rand() * 110, visible: true };
  });
}

function makeCodedVideo(opts) {
  const o = Object.assign({ n: 100, step: 200, t0: 1.1, noise: 2.5, shake: 4, seed: 11, hidden: [7, 33, 34, 60, 88], mirrors: [5, 20, 41, 66, 90], wallGlow: true, fps: 30 }, opts);
  const n = o.n;
  const bits = codeBits(n);
  const slots = 2 * bits + 4;
  const truth = treeLeds(n, o.seed);
  for (const i of o.hidden) truth[i].visible = false;
  const flashStart = o.t0 + P.delay + P.dark / 1000;
  const seqStart = flashStart + (P.flash + P.gap) / 1000;
  const total = seqStart + (slots * o.step) / 1000 + 1.5;
  const markerIdx = Array.from({ length: Math.min(n, P.marker) }, (_, k) => Math.floor((k * n) / Math.min(n, P.marker)));
  // дрожание руки: плавное, разное по осям, до o.shake пикселей
  const shake = (t) => ({ dx: o.shake * Math.sin(t * 1.9 + 0.3), dy: o.shake * 0.8 * Math.sin(t * 1.3 + 1.7) });
  const rand = rng(o.seed + 1);
  const gauss = () => { let s = 0; for (let k = 0; k < 6; k++) s += rand(); return (s - 3) * 1.41; };
  const cache = new Map();
  function frameAt(tq) {
    const g = new Float32Array(CW * CH).fill(14);
    const { dx, dy } = shake(tq);
    cblob(g, 30 + dx, 30 + dy, 80, 7);   // лампа в углу
    let lit = [];
    if (tq >= flashStart && tq < flashStart + P.flash / 1000) lit = markerIdx;
    else if (tq >= seqStart && tq < seqStart + (slots * o.step) / 1000) {
      const j = Math.floor((tq - seqStart) / (o.step / 1000));
      lit = truth.map((_, i) => i).filter((i) => codeLit(i, j, n));
    }
    for (const i of lit) {
      const L = truth[i];
      if (o.wallGlow) cblob(g, L.x * 1.05 + 4 + dx, L.y + 6 + dy, L.amp * 0.12, 11);   // засветка на стене за ёлкой
      if (o.mirrors.includes(i)) cblob(g, L.x + 38 + dx, L.y - 12 + dy, L.amp * 0.55, 2.4);   // резкий двойник на глянце
      if (L.visible) cblob(g, L.x + dx, L.y + dy, L.amp, 1.4);
    }
    for (let i = 0; i < g.length; i++) g[i] = Math.max(0, Math.min(255, g[i] + o.noise * gauss()));
    return { w: CW, h: CH, g };
  }
  const sample = async (t) => {
    const tq = Math.floor(Math.max(0, Math.min(total, t)) * o.fps) / o.fps;
    if (!cache.has(tq)) cache.set(tq, frameAt(tq));
    return cache.get(tq);
  };
  // положения в координатах опорного кадра «горят все» (страница меряет в нём): истинные + дрожание в момент этого кадра
  const tOn = seqStart + 0.55 * (o.step / 1000);
  const s0 = shake(tOn);
  const expect = truth.map((L) => ({ x: L.x + s0.dx, y: L.y + s0.dy, visible: L.visible }));
  return { sample, duration: total, params: { n, step: o.step, flash: P.flash, gap: P.gap, bits }, truth, expect, slots };
}

async function runCoded(opts) {
  const v = makeCodedVideo(opts);
  const res = await calib.analyzeCoded(v.sample, v.duration, v.params);
  const errs = [];
  let wrong = 0;
  res.points.forEach((p, i) => {
    if (!res.raw[i].found) return;
    const e = err(p, v.expect[i]);
    errs.push(e);
    if (e > (res.raw[i].merged ? 4.5 : 2)) wrong++;   // слитое пятно двух соседей - их общее место, до клетки от каждого
  });
  // различимые на снимке: соседнее видимое пятно дальше 4 пикселей (около трёх радиусов пятна; ближе пятна сливаются);
  // missed - различимые, но не найденные
  const missed = [];
  v.expect.forEach((e, i) => {
    if (!e.visible) return;
    let nn = Infinity;
    v.expect.forEach((q, j) => { if (j !== i && q.visible) nn = Math.min(nn, err(e, q)); });
    if (nn > 4 && !res.raw[i].found) missed.push(i);
  });
  return { v, res, errs, wrong, missed };
}

test('код Грея: номер восстанавливается для всех светодиодов до 1000', () => {
  for (let i = 0; i < 1000; i++) assert.equal(calib.grayDecode(i ^ (i >> 1)), i);
});

test('кодом: 100 светодиодов, дрожание руки, засветка и двойники на стене - всё на своих местах', async () => {
  const { v, res, errs, wrong, missed } = await runCoded({});
  const visible = v.expect.filter((p) => p.visible).length;
  assert.deepEqual(missed, [], 'все различимые светодиоды найдены');
  assert.ok(res.found >= visible - 5, `найдено ${res.found} из ${visible} видимых`);
  assert.equal(wrong, 0, 'ни один светодиод не встал на место отражения или соседа');
  errs.sort((a, b) => a - b);
  assert.ok(errs[Math.floor(errs.length / 2)] < 0.6, `медианная ошибка ${errs[Math.floor(errs.length / 2)].toFixed(2)} px`);
  // закрытые стволом не «нашлись» на месте двойника или засветки, а оценены по соседям
  for (const i of [7, 33, 34, 60, 88]) {
    assert.equal(res.raw[i].found, false, `закрытый светодиод ${i} не должен находиться`);
    assert.equal(res.points[i].est, true);
  }
  assert.ok(res.shiftMax >= 2, 'дрожание камеры замечено и учтено');
});

test('кодом: неподвижная камера - сдвиг не выдумывается', async () => {
  const still = await runCoded({ shake: 0 });
  assert.equal(still.wrong, 0);
  assert.deepEqual(still.missed, []);
  assert.ok(still.res.shiftMax <= 1, `сдвиг ${still.res.shiftMax}`);
});

test('кодом: сильное дрожание (до 8 px) и шумная матрица', async () => {
  const { res, wrong, missed } = await runCoded({ shake: 8, noise: 5, seed: 23 });
  assert.ok(missed.length <= 2, `не найдены различимые ${missed}`);
  assert.ok(res.found >= 85, `найдено ${res.found}`);
  // при такой тряске один светодиод может уступить место своему отражению (сам распознался неуверенно)
  assert.ok(wrong <= 1, `не на своих местах: ${wrong}`);
});

test('кодом: разное число светодиодов (5, 50, 300) и шаг 120 мс', async () => {
  for (const n of [5, 50, 300]) {
    const { v, res, wrong, missed } = await runCoded({ n, step: 120, hidden: [], mirrors: [], seed: 31 + n });
    // 300 светодиодов на 240 пикселях: соседи по проводу часто в 3-5 пикселях и сливаются в кадрах кода
    // (у соседних номеров код отличается одним битом) - такие оцениваются по соседям, но остаются в пределах клетки-двух
    assert.ok(missed.length <= Math.ceil(n * (n > 200 ? 0.08 : 0.02)), `n=${n}: не найдены различимые ${missed}`);
    assert.equal(wrong, 0, `n=${n}: ошибок положения нет`);
    const cell = CW / calib.VC_GRID_COLUMNS;
    const estErr = res.points.filter((p) => p.est).map((p) => err(p, v.expect[res.points.indexOf(p)]));
    if (estErr.length) assert.ok(calib.medianOf(estErr) < 1.5 * cell, `n=${n}: оценённые по соседям в среднем дальше 1,5 клетки`);
    assert.equal(res.total, n);
    assert.equal(v.slots, 2 * codeBits(n) + 4);
  }
});

test('кодом: гирлянды нет в кадре - понятная ошибка', async () => {
  const v = makeCodedVideo({ hidden: Array.from({ length: 100 }, (_, i) => i), mirrors: [], wallGlow: false });
  await assert.rejects(() => calib.analyzeCoded(v.sample, v.duration, v.params), (e) => e instanceof calib.CalibError);
});

test('кодом: прерывание разбора', async () => {
  const v = makeCodedVideo({});
  const abort = { aborted: true };
  await assert.rejects(() => calib.analyzeCoded(v.sample, v.duration, v.params, null, abort), /Прервано/);
});
