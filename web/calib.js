'use strict';
// Калибровка по видео: разбор ролика, снятого во время серии (см. vcalib.ino).
// Здесь только вычисления без DOM: кадр - {w, h, g}, где g - яркость пикселей 0..255 (массив длиной w*h);
// источник кадров - функция sample(t) (секунды -> Promise кадра). В браузере это видео с перемоткой,
// в тестах - синтетические кадры (web/test/calib.test.mjs).

const VC_GRID_COLUMNS = 60;   // как в приложении: карта - 60 клеток по ширине кадра

function medianOf(arr) {
  if (!arr.length) return 0;
  const s = Array.from(arr).sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function percentileOf(arr, q) {
  if (!arr.length) return 0;
  const s = Array.from(arr).sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * q))];
}

// средние положительные и отрицательные изменения яркости между кадрами (для поиска вспышки: вверх на её начале, вниз на конце).
// Мёртвая зона dead отбрасывает шум матрицы: считается только то, что выше неё.
const DEAD_ZONE = 8;
function meanChange(prev, cur) {
  const n = cur.g.length;
  let up = 0;
  let down = 0;
  for (let i = 0; i < n; i++) {
    const d = cur.g[i] - prev.g[i];
    if (d > DEAD_ZONE) up += d - DEAD_ZONE;
    else if (d < -DEAD_ZONE) down += -d - DEAD_ZONE;
  }
  return { up: up / n, down: down / n };
}

function meanBrightness(f) {
  let s = 0;
  for (let i = 0; i < f.g.length; i++) s += f.g[i];
  return s / f.g.length;
}

// размытие окном (2r+1) x (2r+1): гасит шум и склеивает пятно светодиода
function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  const k = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    let acc = 0;
    for (let x = -r; x <= r; x++) acc += src[y * w + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) {
      tmp[y * w + x] = acc / k;
      acc += src[y * w + Math.min(w - 1, x + r + 1)] - src[y * w + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc / k;
      acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
    }
  }
  return out;
}

// положение светодиода, который загорелся между кадрами prev и cur: самое яркое пятно среди ПОЯВИВШИХСЯ
// (погасший соседний светодиод даёт отрицательную разность и игнорируется)
function locateLed(prev, cur) {
  const { w, h } = cur;
  const diff = new Float32Array(w * h);
  for (let i = 0; i < diff.length; i++) diff[i] = Math.max(0, cur.g[i] - prev.g[i]);
  const bl = boxBlur(diff, w, h, 2);
  let pi = 0;
  for (let i = 1; i < bl.length; i++) if (bl[i] > bl[pi]) pi = i;
  const peak = bl[pi];
  const px = pi % w;
  const py = (pi / w) | 0;
  // уровень шума: 95-й процентиль размытой разности (пятно занимает ничтожную долю кадра)
  const noise = percentileOf(bl, 0.95);
  // центр тяжести пятна в окне вокруг пика, веса - разность выше трети максимума в окне
  const R = 5;
  let wmax = 0;
  for (let y = Math.max(0, py - R); y <= Math.min(h - 1, py + R); y++) {
    for (let x = Math.max(0, px - R); x <= Math.min(w - 1, px + R); x++) wmax = Math.max(wmax, diff[y * w + x]);
  }
  let sw = 0;
  let sx = 0;
  let sy = 0;
  for (let y = Math.max(0, py - R); y <= Math.min(h - 1, py + R); y++) {
    for (let x = Math.max(0, px - R); x <= Math.min(w - 1, px + R); x++) {
      const v = diff[y * w + x] - wmax / 3;
      if (v > 0) { sw += v; sx += v * x; sy += v * y; }
    }
  }
  return { x: sw > 0 ? sx / sw : px, y: sw > 0 ? sy / sw : py, peak, snr: peak / Math.max(noise, 0.5) };
}

// найден ли светодиод: пятно заметно и выделяется на фоне шума
function ledFound(loc) {
  return loc.peak >= 8 && loc.snr >= 3;
}

// светодиоды, которых не нашли, получают положение по соседям (линейно по номеру); возвращает признак "оценено"
function fillMissing(pts) {
  const n = pts.length;
  const out = pts.map((p) => ({ x: p.x, y: p.y, found: p.found, est: false }));
  const idx = [];
  for (let i = 0; i < n; i++) if (pts[i].found) idx.push(i);
  if (!idx.length) return out;
  for (let i = 0; i < n; i++) {
    if (pts[i].found) continue;
    let a = -1;
    let b = -1;
    for (let j = i - 1; j >= 0; j--) if (pts[j].found) { a = j; break; }
    for (let j = i + 1; j < n; j++) if (pts[j].found) { b = j; break; }
    let x;
    let y;
    if (a >= 0 && b >= 0) {
      const t = (i - a) / (b - a);
      x = pts[a].x + (pts[b].x - pts[a].x) * t;
      y = pts[a].y + (pts[b].y - pts[a].y) * t;
    } else {
      const s = a >= 0 ? pts[a] : pts[b];
      x = s.x;
      y = s.y;
    }
    out[i].x = x;
    out[i].y = y;
    out[i].est = true;
  }
  return out;
}

// пиксели кадра -> карта прошивки: 60 клеток по ширине, y в тех же клетках (как в приложении)
function toGridCoords(pts, frameW) {
  const cell = frameW / VC_GRID_COLUMNS;
  const c = (v) => Math.max(0, Math.min(255, Math.floor(v / cell)));
  return pts.map((p) => ({ x: c(p.x), y: c(p.y) }));
}

class CalibError extends Error {}

// Поиск вспышки-маркера: момент начала серии (с) и уверенность. params: {flash, gap} (мс), seq - длина серии (с).
// Общая для обоих режимов серии: маркер и паузы у них одинаковые.
// extra - дополнительные ожидаемые фронты после начала маркера: [{t (с от начала маркера), up}] (кодовая серия:
// после паузы загораются все, через шаг гаснут все; это самые сильные фронты ролика и надёжная подпись).
async function findSequence(sample, duration, params, seq, note, stop, extra = []) {
  const flash = params.flash / 1000;
  const gap = params.gap / 1000;
  const need = flash + gap + seq;
  if (!(duration > need + 0.5)) throw new CalibError('Видео слишком короткое: нужно хотя бы ' + (need + 0.5).toFixed(0) + ' с, а в ролике ' + duration.toFixed(0) + ' с');

  // 1. маркер: ищем начало и конец вспышки грубым шагом 0.1 с
  const dt = 0.1;
  const fk = Math.round(flash / dt);
  const tMax = duration - need + 0.3;
  const K = Math.floor((tMax + flash) / dt) + 2;
  const P = new Float32Array(K);
  const N = new Float32Array(K);
  // первые 0,2 с пропускаем: у многих роликов самые первые кадры (ещё не декодированные, чёрные) дают ложный «скачок яркости»
  const k0 = 2;
  let prev = await sample(k0 * dt);
  for (let k = k0 + 1; k < K; k++) {
    stop();
    const cur = await sample(k * dt);
    const c = meanChange(prev, cur);
    P[k] = c.up;
    N[k] = c.down;
    prev = cur;
    if (k % 5 === 0) note('marker', k, K);
  }
  let best = -1;
  let bestScore = 0;
  const scores = new Float32Array(K);
  // перед маркером - тёмная пауза: вычитаем самое сильное изменение за секунду до фронта. Иначе в кодовой серии
  // (горят сразу многие светодиоды) пара кадров «все горят → погасли» оказывалась ярче маркера
  const pre = Math.round(1.0 / dt);
  for (let k = k0 + 1; k + fk < K; k++) {
    let quiet = 0;
    for (let q = Math.max(k0 + 1, k - pre); q < k; q++) quiet = Math.max(quiet, P[q] + N[q]);
    let sc = P[k] + N[k + fk] - quiet;
    for (const x of extra) {   // фронт с допуском ±1 отсчёт (сетка 0,1 с грубее шага серии)
      const c = k + Math.round(x.t / dt);
      let m = 0;
      for (let q = c - 1; q <= c + 1; q++) if (q > k0 && q < K) m = Math.max(m, x.up ? P[q] : N[q]);
      sc += m;
    }
    scores[k] = sc;
    if (k * dt <= tMax && scores[k] > bestScore) { bestScore = scores[k]; best = k; }
  }
  if (best < 0) throw new CalibError('Не найдена вспышка-маркер. Убедись, что запись началась до старта серии и гирлянда в кадре.');
  // "выразительность": превышение лучшей пары над фоном (медианой) к превышению второй по силе пары вне окна ±1 с
  const floor = medianOf(scores.subarray(k0 + 1, K - fk));
  let second = floor;
  // соперники - вне ±1 с от маркера и не внутри самой серии (в кодовой серии фронты сильные, но это не другой маркер)
  const seqEnd = best + Math.ceil(need / dt);
  for (let k = k0 + 1; k + fk < K; k++) if (Math.abs(k - best) * dt > 1.0 && !(k > best && k <= seqEnd)) second = Math.max(second, scores[k]);
  const markerConf = (bestScore - floor) / Math.max(second - floor, 0.02);
  if (bestScore - floor < 0.05 || markerConf < 3) throw new CalibError('Вспышка-маркер неразличима на видео (уверенность ' + markerConf.toFixed(1) + '). В кадре должна быть заметная часть гирлянды, в комнате темно, камера неподвижна.');

  // 2. уточняем фронты шагом 20 мс: начало и конец вспышки по яркости кадра
  async function edge(tc, rising) {
    const ts = [];
    const bs = [];
    for (let t = Math.max(0, tc - 0.2); t <= tc + 0.2 + 1e-9; t += 0.02) {
      stop();
      ts.push(t);
      bs.push(meanBrightness(await sample(t)));
    }
    let bi = 1;
    let bd = 0;
    for (let j = 1; j < bs.length; j++) {
      const d = rising ? bs[j] - bs[j - 1] : bs[j - 1] - bs[j];
      if (d > bd) { bd = d; bi = j; }
    }
    return ts[bi];
  }
  const tOn = await edge(best * dt - dt / 2, true);
  const tOff = await edge((best + fk) * dt - dt / 2, false);
  const center = (tOn + tOff) / 2;
  const seqStart = center + flash / 2 + gap;
  if (seqStart + seq > duration + 0.05) throw new CalibError('После маркера видео обрывается раньше конца серии: запись остановлена слишком рано.');
  return { seqStart, markerConf };

}

// Поиск маркера и вычисление положений. params: {n, step, flash, gap} (мс; как в ответе /api/vcalib),
// duration - длина видео в секундах; onProgress(этап, сделано, всего); abort.aborted - прервать.
async function analyzeVideo(sample, duration, params, onProgress, abort) {
  const note = onProgress || (() => {});
  const stop = () => { if (abort && abort.aborted) throw new CalibError('Прервано'); };
  const seq = (params.n * params.step) / 1000;
  const { seqStart, markerConf } = await findSequence(sample, duration, params, seq, note, stop);

  // 3. светодиоды: кадр в середине слота i против кадра предыдущего слота (для первого - кадр паузы)
  const raw = [];
  let before = await sample(seqStart - 0.04);   // кадр в самом конце паузы: между ним и первым светодиодом почти ничего не успевает измениться
  let w = before.w;
  for (let i = 0; i < params.n; i++) {
    stop();
    const cur = await sample(seqStart + (i + 0.5) * (params.step / 1000));
    const loc = locateLed(before, cur);
    raw.push({ x: loc.x, y: loc.y, snr: loc.snr, peak: loc.peak, found: false });
    before = cur;
    if (i % 5 === 0) note('leds', i, params.n);
  }
  note('leds', params.n, params.n);
  // «найден» - пятно заметно само по себе и по сравнению с типичным светодиодом этого ролика
  // (медленное движение людей и дрейф экспозиции дают намного более слабые пятна)
  const ref = percentileOf(raw.map((p) => p.peak), 0.75);
  for (const p of raw) p.found = p.peak >= Math.max(10, 0.25 * ref) && p.snr >= 3;
  const found = raw.filter((p) => p.found).length;
  if (found < Math.max(1, 0.3 * params.n)) throw new CalibError('Найдено только ' + found + ' светодиодов из ' + params.n + ': проверь, что гирлянда в кадре, в комнате темно, а камера неподвижна.');
  const filled = fillMissing(raw);
  return {
    w,
    points: filled,
    found,
    total: params.n,
    markerConf,
    medianSnr: medianOf(raw.filter((p) => p.found).map((p) => p.snr)),
    seqStart,
    raw,   // сырые измерения по светодиодам (положение, пик, snr, found) - для диагностики
  };
}

// ===================== быстрая калибровка кодом (режим серии mode = 1, vcalib.ino) =====================
// Все светодиоды горят сразу, номер каждого передаётся кодом Грея по парам кадров «бит - обратный бит»
// (кадры: 0 - горят все, 1 - ни один, 2+2b / 3+2b - бит b, последняя пара - контрольный бит чётности).

// кадров в серии (как vcSlotsFor() в vcalib.ino): mode 1 - 2B + 4, где B - бит на номер; mode 0 - по светодиоду
function vcCodeBits(n) {
  let b = 1;
  while ((1 << b) < n) b++;
  return b;
}
function vcSlotsFor(mode, n) {
  return Number(mode) === 1 ? 2 * vcCodeBits(n) + 4 : n;
}

// номер по коду Грея
function grayDecode(g) {
  let i = 0;
  for (; g; g >>= 1) i ^= g;
  return i;
}

function popcount(v) {
  let c = 0;
  for (; v; v &= v - 1) c++;
  return c;
}

// средняя яркость окна (2r+1)^2 вокруг точки (x + dx, y + dy), с долями пикселя (билинейно); за краем - ближайший пиксель
function winMean(f, x, y, dx, dy, r) {
  const { w, h, g } = f;
  const px = x + dx;
  const py = y + dy;
  const x0 = Math.floor(px);
  const y0 = Math.floor(py);
  const fx = px - x0;
  const fy = py - y0;
  const at = (xx, yy) => g[Math.min(h - 1, Math.max(0, yy)) * w + Math.min(w - 1, Math.max(0, xx))];
  let s = 0;
  for (let yy = y0 - r; yy <= y0 + r; yy++) {
    for (let xx = x0 - r; xx <= x0 + r; xx++) {
      s += (at(xx, yy) * (1 - fx) + at(xx + 1, yy) * fx) * (1 - fy) + (at(xx, yy + 1) * (1 - fx) + at(xx + 1, yy + 1) * fx) * fy;
    }
  }
  return s / ((2 * r + 1) * (2 * r + 1));
}

// Поиск светодиодов на разности «горят все - не горит ни один»: острые локальные пики.
// Сглаживание убирает шум матрицы; вычитание широкого размытия (top-hat) гасит плавные пятна - засветку и отражения
// на стене, у которых нет острого пика. Возвращает пики по убыванию силы: {x, y, peak} (центр тяжести, доли пикселя).
function findPeaks(on, off, maxCount) {
  const { w, h } = on;
  const d = new Float32Array(w * h);
  for (let i = 0; i < d.length; i++) d[i] = Math.max(0, on.g[i] - off.g[i]);
  const ds = boxBlur(d, w, h, 1);
  const rb = Math.max(4, Math.round(w / 40));
  const bg = boxBlur(ds, w, h, rb);
  const t = new Float32Array(w * h);
  for (let i = 0; i < t.length; i++) t[i] = ds[i] - bg[i];
  // порог: выше шума top-hat (его оценка - 99-й процентиль на случайной выборке почти тёмного кадра мала) и не меньше 4
  const sampleVals = [];
  for (let i = 0; i < t.length; i += 7) sampleVals.push(Math.abs(t[i]));
  const thr = Math.max(4, 3 * percentileOf(sampleVals, 0.9));
  const R = 2;
  const peaks = [];
  for (let y = R; y < h - R; y++) {
    for (let x = R; x < w - R; x++) {
      const i = y * w + x;
      const v = t[i];
      if (v < thr) continue;
      let isMax = true;
      for (let yy = -R; yy <= R && isMax; yy++) {
        for (let xx = -R; xx <= R; xx++) {
          if (!xx && !yy) continue;
          const u = t[i + yy * w + xx];
          // при равенстве побеждает пиксель с меньшим индексом: ровно один пик на плато
          if (u > v || (u === v && yy * w + xx < 0)) { isMax = false; break; }
        }
      }
      if (!isMax) continue;
      let sw = 0;
      let sx = 0;
      let sy = 0;
      for (let yy = -R; yy <= R; yy++) {
        for (let xx = -R; xx <= R; xx++) {
          const q = t[i + yy * w + xx] - v / 3;
          if (q > 0) { sw += q; sx += q * (x + xx); sy += q * (y + yy); }
        }
      }
      peaks.push({ x: sw > 0 ? sx / sw : x, y: sw > 0 ? sy / sw : y, peak: v });
    }
  }
  peaks.sort((a, b) => b.peak - a.peak);
  return { peaks: peaks.slice(0, maxCount), thr };
}

// Сдвиг камеры для пары кадров: сумма пары - это картинка «горят все», сравниваем её с опорной (on + off)
// в окнах вокруг сильнейших пиков. Перебор целых сдвигов вокруг сдвига предыдущей пары (камера в руке уплывает плавно).
function pairShift(ref, a, b, peaks, around, M) {
  const K = Math.min(peaks.length, 200);
  const refv = peaks.slice(0, K).map((p) => winMean(ref, p.x, p.y, 0, 0, 1));
  const cost = (dx, dy, limit) => {
    let e = 0;
    for (let k = 0; k < K; k++) {
      const p = peaks[k];
      const d = winMean(a, p.x, p.y, dx, dy, 1) + winMean(b, p.x, p.y, dx, dy, 1) - refv[k];
      e += d * d;
      if (e >= limit) break;
    }
    return e;
  };
  let best = { dx: around.dx, dy: around.dy, e: Infinity };
  const x0 = Math.round(around.dx);
  const y0 = Math.round(around.dy);
  for (let dy = y0 - M; dy <= y0 + M; dy++) {
    for (let dx = x0 - M; dx <= x0 + M; dx++) {
      const e = cost(dx, dy, best.e);
      if (e < best.e) best = { dx, dy, e };
    }
  }
  // доли пикселя: парабола по соседним сдвигам с каждой стороны
  const para = (em, ep) => {
    const den = em - 2 * best.e + ep;
    return den > 0 ? Math.max(-0.5, Math.min(0.5, (em - ep) / (2 * den))) : 0;
  };
  const fx = para(cost(best.dx - 1, best.dy, Infinity), cost(best.dx + 1, best.dy, Infinity));
  const fy = para(cost(best.dx, best.dy - 1, Infinity), cost(best.dx, best.dy + 1, Infinity));
  return { dx: best.dx + fx, dy: best.dy + fy };
}

// Разбор кодовой серии. params: {n, step, flash, gap, bits} (как в ответе /api/vcalib при mode = 1).
// Результат в том же виде, что у analyzeVideo: точки по номерам светодиодов, ненайденные оценены по соседям.
async function analyzeCoded(sample, duration, params, onProgress, abort) {
  const note = onProgress || (() => {});
  const stop = () => { if (abort && abort.aborted) throw new CalibError('Прервано'); };
  const n = params.n;
  const bits = params.bits;
  const slots = 2 * bits + 4;
  const step = params.step / 1000;
  const seq = slots * step;
  const fg = (params.flash + params.gap) / 1000;
  const { seqStart, markerConf } = await findSequence(sample, duration, params, seq, note, stop, [{ t: fg, up: true }, { t: fg + step, up: false }]);

  // кадр слота: один момент на 55% слота - подальше от смены кадра на гирлянде и в камере
  // (среднее двух моментов давало двоящуюся картинку, когда камера в руке движется)
  const frames = [];
  for (let j = 0; j < slots; j++) {
    stop();
    frames.push(await sample(seqStart + (j + 0.55) * step));
    note('frames', j + 1, slots);
  }
  const on = frames[0];
  const off = frames[1];
  const { w, h } = on;
  const ref = { w, h, g: new Float32Array(w * h) };
  for (let i = 0; i < ref.g.length; i++) ref.g[i] = on.g[i] + off.g[i];

  // 1. кандидаты - острые пики на «горят все»; с запасом (отражения и блики отсеются при разборе кода)
  const { peaks } = findPeaks(on, off, Math.max(4 * n, 50));
  if (!peaks.length) throw new CalibError('На кадре «горят все» не видно ни одного светодиода: проверь, что гирлянда в кадре, а запись началась до вспышки.');

  // 2. сдвиг камеры для каждой пары (бит b = 0..bits, последняя - контрольная)
  const M = Math.max(6, Math.round(w / 30));   // за 2 шага серии камера в руке смещается на несколько пикселей
  const shifts = [];
  let around = { dx: 0, dy: 0 };
  for (let b = 0; b <= bits; b++) {
    stop();
    around = pairShift(ref, frames[2 + 2 * b], frames[3 + 2 * b], peaks, around, M);
    shifts.push(around);
  }
  // сдвиг пары - это сдвиг её середины; камера движется и между двумя кадрами пары, поэтому сдвиг каждого кадра
  // уточняем по соседним парам (линейно, полшага в каждую сторону); у крайних пар - по ближайшей соседней
  const frameShift = (b, second) => {
    const pv = shifts[Math.max(0, b - 1)];
    const nx = shifts[Math.min(bits, b + 1)];
    const span = Math.min(bits, b + 1) - Math.max(0, b - 1);
    const k = span ? (second ? 0.25 : -0.25) / span : 0;   // кадр отстоит от середины пары на четверть периода пар
    return { dx: shifts[b].dx + (nx.dx - pv.dx) * k, dy: shifts[b].dy + (nx.dy - pv.dy) * k };
  };
  // 2б. сливающиеся пятна. Светодиоды, которые на снимке почти накладываются (передний и задний на ёлке), на кадре
  // «горят все» дают одно пятно. Но в кадрах кода они почти всегда горят порознь: ищем пики и там (с поправкой
  // на сдвиг камеры) и добавляем те, что дальше 1,5 пикселя от уже известных
  const cand = peaks.slice();
  for (let j = 2; j < slots; j++) {
    stop();
    const b = (j - 2) >> 1;
    const sh = frameShift(b, (j & 1) === 1);
    for (const q of findPeaks(frames[j], off, 4 * n).peaks) {
      const x = q.x - sh.dx;
      const y = q.y - sh.dy;
      if (x < 0 || y < 0 || x > w - 1 || y > h - 1) continue;
      if (cand.some((c) => Math.abs(c.x - x) < 2 && Math.abs(c.y - y) < 2)) continue;
      cand.push({ x, y, peak: q.peak, late: true });
    }
  }
  note('decode', 0, 1);

  const WR = 1;   // окно 3×3: шире - мешают соседние светодиоды (проверено на синтетике)
  // 3. код каждого кандидата: бит - какой кадр пары ярче в этом пятне; запас - разница к яркости пятна
  const cands = [];
  for (const p of cand) {
    const amp = Math.max(1, winMean(on, p.x, p.y, 0, 0, WR) - winMean(off, p.x, p.y, 0, 0, WR));
    const bitv = [];
    const marg = [];
    for (let b = 0; b <= bits; b++) {
      const sa = frameShift(b, false);
      const sb = frameShift(b, true);
      const dlt = winMean(frames[2 + 2 * b], p.x, p.y, sa.dx, sa.dy, WR) - winMean(frames[3 + 2 * b], p.x, p.y, sb.dx, sb.dy, WR);
      bitv.push(dlt > 0 ? 1 : 0);
      marg.push(Math.abs(dlt) / amp);
    }
    // два светодиода, слившиеся в одно пятно. Чаще всего это соседи по проводу: их коды отличаются одним битом,
    // и в этом бите (и в контрольном) пятно горит в обоих кадрах пары вполсилы. Тогда пятно - место обоих номеров;
    // засчитывается, только если у номера нет своего отдельного пятна (низкий вес)
    const weak = [];
    for (let b = 0; b <= bits; b++) if (marg[b] < 0.3) weak.push(b);
    if (weak.length === 2 && weak[1] === bits) {
      const strong = Math.min(...marg.filter((m, b) => !weak.includes(b)), 1);
      if (strong >= 0.3) {
        let g0 = 0;
        for (let b = 0; b < bits; b++) if (b !== weak[0]) g0 |= bitv[b] << b;
        const pair = [grayDecode(g0), grayDecode(g0 | (1 << weak[0]))];
        // только соседи по проводу: у далёких номеров с кодами через бит это чаще шум, чем настоящее слияние
        if (Math.abs(pair[0] - pair[1]) === 1) for (let k = 0; k < 2; k++) {
          if (pair[k] < n) cands.push({ idx: pair[k], partner: pair[1 - k], x: p.x, y: p.y, peak: p.peak, conf: strong, fixed: true, merged: true, score: p.peak * strong * 0.2 });
        }
        continue;
      }
    }
    // контрольный бит не сошёлся: переворачиваем самый неуверенный бит (одна ошибка исправляется)
    let fixed = false;
    let g = 0;
    for (let b = 0; b < bits; b++) g |= bitv[b] << b;
    if ((popcount(g) & 1) !== bitv[bits]) {
      let wb = 0;
      for (let b = 1; b <= bits; b++) if (marg[b] < marg[wb]) wb = b;
      if (marg[wb] > 0.35) continue;   // все биты уверенные, а чётность не сходится: это не светодиод
      bitv[wb] ^= 1;
      marg[wb] = 1;
      fixed = true;
      g = 0;
      for (let b = 0; b < bits; b++) g |= bitv[b] << b;
    }
    const conf = Math.min(...marg);
    const idx = grayDecode(g);
    if (idx >= n || conf < (fixed ? 0.25 : 0.12)) continue;   // с исправленным битом - только при уверенных остальных
    // пятна, найденные только в кадрах кода, измерены с поправкой на сдвиг камеры (менее точно): при равенстве уступают
    cands.push({ idx, x: p.x, y: p.y, peak: p.peak, conf, fixed, score: p.peak * conf * (fixed ? 0.5 : 1) * (p.late ? 0.6 : 1) });
  }

  // 4. по номеру - лучший кандидат; остальные с тем же номером - отражения и блики этого же светодиода
  cands.sort((a, b) => b.score - a.score);
  const byIdx = Array.from({ length: n }, () => []);
  for (const c of cands) byIdx[c.idx].push(c);
  const raw = byIdx.map((l) => (l.length
    ? { x: l[0].x, y: l[0].y, peak: l[0].peak, snr: l[0].conf, found: true, fixed: l[0].fixed, merged: !!l[0].merged, partner: l[0].partner, dup: l.length - 1 }
    : { x: 0, y: 0, peak: 0, snr: 0, found: false, fixed: false, merged: false, dup: 0 }));
  // слитое пятно «i или k»: если k распознан уверенно (своё пятно - здесь же или в другом месте), то пятно принадлежит k,
  // а неуверенные биты - от шума или соседей; i тогда не засчитываем
  for (const r of raw) {
    if (r.merged && r.partner < n && raw[r.partner].found && !raw[r.partner].merged) r.found = false;
  }
  // 5. проверка по соседям: на проводе соседние светодиоды рядом, а отражение на стене - далеко от них.
  // D - типичное расстояние между соседями; точка дальше 3D от обоих найденных соседей заменяется другим
  // кандидатом того же номера, который рядом с соседями, а если такого нет - считается ненайденной
  const adj = [];
  for (let i = 1; i < n; i++) if (raw[i].found && raw[i - 1].found) adj.push(Math.hypot(raw[i].x - raw[i - 1].x, raw[i].y - raw[i - 1].y));
  if (adj.length >= 5) {
    const lim = 3 * Math.max(medianOf(adj), 2);
    const near = (i, c) => {
      let has = false;
      for (const j of [i - 1, i + 1]) {
        if (j < 0 || j >= n || !raw[j].found) continue;
        has = true;
        if (Math.hypot(c.x - raw[j].x, c.y - raw[j].y) <= lim) return true;
      }
      return !has;   // соседей не нашли - проверить не по чему
    };
    for (let i = 0; i < n; i++) {
      if (!raw[i].found || near(i, raw[i])) continue;
      const alt = byIdx[i].find((c) => near(i, c));
      if (alt) Object.assign(raw[i], { x: alt.x, y: alt.y, peak: alt.peak, snr: alt.conf, fixed: alt.fixed, merged: !!alt.merged });
      else raw[i].found = false;
    }
  }
  const found = raw.filter((p) => p.found).length;
  note('decode', 1, 1);
  if (found < Math.max(1, 0.3 * n)) throw new CalibError('Распознано только ' + found + ' светодиодов из ' + n + ': проверь, что гирлянда в кадре целиком, камера почти неподвижна, а в комнате темно.');
  const shiftMax = Math.max(...shifts.map((s) => Math.hypot(s.dx, s.dy)));
  return {
    w,
    points: fillMissing(raw),
    found,
    total: n,
    markerConf,
    medianSnr: medianOf(raw.filter((p) => p.found).map((p) => p.snr)),
    seqStart,
    shiftMax,
    candidates: cand.length,
    raw,
  };
}

if (typeof module !== 'undefined') {
  module.exports = { analyzeVideo, analyzeCoded, vcSlotsFor, vcCodeBits, findPeaks, pairShift, grayDecode, findSequence, locateLed, ledFound, fillMissing, toGridCoords, boxBlur, meanChange, medianOf, percentileOf, CalibError, VC_GRID_COLUMNS };
}
