// Калибровка по видео: гирлянда сама проигрывает последовательность, телефон снимает её на камеру,
// страница разбирает видео (web/app.js) и находит положение каждого светодиода.
//
// Время идёт от t0 (команда старт):
//   [0, delay)            ожидание: ничего не горит, пользователь включает запись видео
//   тёмная пауза          VC_DARK_MS: опорные кадры без света
//   маркер                VC_FLASH_MS: горит до VC_MARKER_LEDS светодиодов, равномерно по ленте (ток мал)
//   пауза                 VC_GAP_MS
//   серия                 режим «по одному» (mode 0): светодиод i горит один, шаг step мс, подряд без промежутков;
//                         режим «кодом» (mode 1): кадры кода по step мс (см. ниже), всего vcSlots() кадров
//   конец                 VC_END_MS темноты, потом эффекты возвращаются
// Страница находит на видео маркер, от него по известным интервалам вычисляет момент, когда горел каждый светодиод.
// Время считается по millis() от t0 (не накапливается), поэтому не уплывает.
//
// Режим «кодом» (быстрая калибровка): все светодиоды горят одновременно, каждый показывает свой номер двоичным кодом.
// Номер i кодируется кодом Грея g = i ^ (i >> 1) из B = vcBits(n) бит (у соседних номеров код отличается одним битом:
// ошибка в бите чаще даёт соседа, а он и на гирлянде рядом). Кадры серии:
//   0 - горят все, 1 - не горит ни один (опорные: где светодиоды и какой фон);
//   2 + 2b - горят те, у кого бит b кода = 1; 3 + 2b - наоборот (b = 0..B-1);
//   2 + 2B, 3 + 2B - то же для контрольного бита (чётность числа единиц в g).
// Бит решается сравнением яркости одного и того же пятна в паре «кадр - обратный кадр», а не порогом:
// так не мешают ни разная яркость светодиодов, ни фон, ни отражения. Сумма пары кадров - это «горят все»,
// по ней страница находит и вычитает сдвиг камеры. Всего 2B + 4 кадра: 100 светодиодов - 18, 1000 - 24.

#define VC_DARK_MS 1500
#define VC_FLASH_MS 600
#define VC_GAP_MS 500
#define VC_END_MS 1500
#define VC_MARKER_LEDS 25
#define VC_STEP_DEFAULT 120
#define VC_DELAY_DEFAULT 12
#define VC_MODE_SINGLE 0          // по одному светодиоду
#define VC_MODE_CODE 1            // все сразу, двоичным кодом
#define VC_CODE_STEP_DEFAULT 200  // мс на кадр кода

bool vcRun = false;
uint32_t vcT0 = 0;
uint16_t vcDelay = VC_DELAY_DEFAULT;   // секунд до начала
uint16_t vcStep = VC_STEP_DEFAULT;     // мс на светодиод
uint16_t vcCount = 0;                  // сколько светодиодов в серии
byte vcMode = VC_MODE_SINGLE;          // режим серии
int vcFrame = -1;                      // что показано сейчас: 0 темно, 1 маркер, 2 пауза/конец, 3+i - светодиод i

// число бит кода для номеров 0..n-1 (не меньше 1)
byte vcBits(uint16_t n) {
  byte b = 1;
  while ((1u << b) < n) b++;
  return b;
}

// кадров в серии: светодиодов (по одному) или 2B + 4 (кодом)
uint16_t vcSlotsFor(byte mode, uint16_t n) {
  return mode == VC_MODE_CODE ? 2 * vcBits(n) + 4 : n;
}
static uint16_t vcSlots() { return vcSlotsFor(vcMode, vcCount); }

// горит ли светодиод i в кадре j кодовой серии из n светодиодов
bool vcCodeLit(uint16_t i, uint16_t j, uint16_t n) {
  if (j == 0) return true;
  if (j == 1) return false;
  uint16_t g = i ^ (i >> 1);
  byte bits = vcBits(n);
  byte b = (j - 2) / 2;
  bool inv = (j - 2) & 1;
  bool v = b < bits ? (g >> b) & 1 : __builtin_popcount(g) & 1;
  return v != inv;
}

// моменты (мс от t0)
static uint32_t vcFlashStart() { return vcDelay * 1000UL + VC_DARK_MS; }
static uint32_t vcSeqStart() { return vcFlashStart() + VC_FLASH_MS + VC_GAP_MS; }
static uint32_t vcTotal() { return vcSeqStart() + (uint32_t)vcSlots() * vcStep + VC_END_MS; }

static int vcFrameAt(uint32_t e) {
  if (e < vcFlashStart()) return 0;
  if (e < vcFlashStart() + VC_FLASH_MS) return 1;
  if (e < vcSeqStart()) return 2;
  uint32_t k = (e - vcSeqStart()) / vcStep;
  if (k < vcSlots()) return 3 + k;
  return 2;
}

void vcalibStart(uint16_t delaySec, uint16_t stepMs, byte mode) {
  hlTmr.stop();
  vcMode = mode == VC_MODE_CODE ? VC_MODE_CODE : VC_MODE_SINGLE;
  vcDelay = delaySec;
  vcStep = stepMs;
  vcCount = cfg.ledAm;
  vcT0 = millis();
  vcFrame = -1;
  vcRun = true;
  calibF = true;   // эффекты на время серии отключены
  strip->clearLedData();
  ledsShow(0);
}

void vcalibStop() {
  if (!vcRun) return;
  vcRun = false;
  vcFrame = -1;
  calibF = false;
  strip->clearLedData();
  ledsShow(0);
}

static void vcRender(int frame) {
  strip->clearLedData();
  if (frame == 1) {
    int m = min((int)vcCount, VC_MARKER_LEDS);
    for (int k = 0; k < m; k++) leds[k * vcCount / m] = CRGB::White;
    ledsShow(limitedBright(255));   // лимит тока действует и здесь
  } else if (frame >= 3 && vcMode == VC_MODE_CODE) {
    for (uint16_t i = 0; i < vcCount; i++) {
      if (vcCodeLit(i, frame - 3, vcCount)) leds[i] = CRGB::White;
    }
    ledsShow(limitedBright(255));   // горит около половины ленты: лимит тока особенно важен
  } else if (frame >= 3) {
    leds[frame - 3] = CRGB::White;
    ledsShow(limitedBright(255));
  } else {
    ledsShow(0);
  }
}

// вызывать из loop()
void vcalibTick() {
  if (!vcRun) return;
  uint32_t e = millis() - vcT0;
  if (e >= vcTotal()) {
    vcalibStop();
    return;
  }
  int f = vcFrameAt(e);
  if (f != vcFrame) {   // перерисовка только при смене кадра
    vcFrame = f;
    vcRender(f);
  }
}

// описание для страницы: текущее состояние и параметры серии (последней или следующей)
const char* vcPhaseName(uint32_t e) {
  if (e < vcDelay * 1000UL) return "wait";
  if (e < vcFlashStart()) return "dark";
  if (e < vcFlashStart() + VC_FLASH_MS) return "flash";
  if (e < vcSeqStart()) return "gap";
  if (e < vcSeqStart() + (uint32_t)vcSlots() * vcStep) return "seq";
  return "end";
}
