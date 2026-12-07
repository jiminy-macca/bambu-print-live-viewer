// Is a desiccant box losing the fight? — watching AMS humidity for a steady climb.
//
// A sealed AMS with live desiccant sits at a low humidity and stays there. Two things break
// that: a seal that is not sealing, and desiccant that has taken up all the water it can. Both
// show the same way, and neither announces itself — the humidity does not jump, it creeps, a
// fraction of a percent an hour, until weeks later the box is no drier than the room. That is
// invisible to anyone reading a number once a day, and obvious in a day's history, which is
// exactly what the sensor log already has.
//
// So this looks for a rise rather than a level. A level cannot tell the difference between a
// box that has always been damp and one that is going wrong, and it cannot warn before the
// damage is done; a rise can do both.
//
// Three things make the test survive real data:
//
//   One reading an hour. The sensor log writes a line when something moves, so a busy hour
//   during a print leaves far more lines than a quiet hour overnight. Fitting a line straight
//   to those would let one busy afternoon outvote the rest of the day. Each hour is reduced to
//   its median first, so every hour counts once and a stray reading counts for nothing.
//
//   A median slope, not a least-squares one. Theil-Sen takes the median of the slopes between
//   every pair of hours, so a single bad hour — a lid left open, a reading dropped — moves the
//   answer by almost nothing, where a least-squares fit would chase it.
//
//   Steadiness measured separately from size, and in two ways. The share of hour-pairs that
//   rise says whether the climb is a trend or a wobble that happens to end higher than it
//   started. On its own that share is fooled by a step: a lid left open at midday leaves two
//   flat plateaus at different levels, and three quarters of the pairs across the join do rise.
//   So the climb is also asked where it happened — a creep spreads its rise across the whole
//   window, where a step puts the lot into one hour. No single hour may carry more than half
//   of it. This is also what separates the two causes worth warning about from the handful of
//   ordinary things that move a humidity reading all at once.
//
// And a fourth thing, which a week of this printer's own history turned out to need: the climb
// has to arrive somewhere new. A heated box does not hold a steady humidity. It dips while it
// is warm — the same water in warmer air reads as a lower percentage — and climbs back as it
// cools, and on this machine the AMS HT wanders between 11% and 18% inside a day doing nothing
// but that. Every one of the seven times the first version of this would have cried wolf in a
// week was a recovery from one of those dips, a climb back to a level the box had sat at for
// days. So a rise is only reported when it takes the reading above where the unit has recently
// been living: moisture getting in makes a new high, while a dip filling back in does not.
// That is also what makes a level test unnecessary here — the baseline is the level test, and
// it is the unit's own rather than a number picked for all units everywhere.
//
// Converting to dew point instead was tried, since that is the textbook answer to humidity
// readings that move with temperature, and on this data it was worse: at the 1-4% the AMS 2 Pro
// reads, one percent of sensor resolution is about seven degrees of dew point, so it amplified
// the quantisation into a signal and fired more than twice as often as the raw reading did.
//
// And one thing the test has to be told to ignore: drying. A cycle drives the humidity down
// hard and it climbs back afterwards, which is the strongest "rise" this will ever see and
// means nothing at all. Any window containing a drying cycle is left alone, which is why
// trends.js records the drying flag alongside the readings.
//
// The numbers below were tuned against a week of this printer's history, at which point both
// units read quiet across every three-hourly check in that week. A week is not much to tune
// against, and they are the first thing to revisit if this ever says something surprising.

// The windows the question is asked over, longest first, each ending now.
//
// A day is the headline: slow enough to see a creep that no one reading the number once would
// notice, long enough that nothing short of a real trend survives it. The half-day is there for
// the onset. Requiring both halves of a window to be climbing means a creep that began at
// lunchtime shows nothing in a day-long window until the following lunchtime, which is a day of
// warning thrown away; in a half-day window the same creep is the whole window and reads
// straight away. The rise it has to clear is the same number in both, so the shorter window is
// the stricter rate test and only ever fires for a faster climb.
const WINDOWS = [24, 12];
const BUCKET = 3_600_000;
// How much of a window must actually have readings in it. Below this the window has holes — the
// server was down, the printer was off — and a trend drawn across them is a trend across
// guesses. The drying check always looks back over the longest window, whichever window the
// trend is measured in, so a cycle that ended yesterday cannot be dodged by a shorter one.
const MIN_COVERAGE = 0.75;
const DRY_LOOKBACK = Math.max(...WINDOWS);
// %RH the fitted slope must add up to across the window. Chosen so a box drifting a degree of
// humidity a week stays quiet and one gaining 3% in a day speaks up.
const MIN_RISE = 2.5;
// Share of hour-pairs that must rise, ties counted as half. 0.5 is a coin toss; this is well
// clear of it without demanding the monotonic climb that real sensor noise never gives.
const MIN_STEADY = 0.72;
// The most of the window's climb one hour may carry before it is a step rather than a trend.
const MAX_IN_ONE_HOUR = 0.5;
// Above this the climb is not just a trend any more, whatever is causing it.
const HIGH = 25;
// How far back to look for what this unit normally reads, and how far above that the reading
// has to end up. A drying cycle inside the baseline cannot drag it: at most half a day of a
// week, where a median needs half the window to shift it.
const BASELINE_DAYS = 7;
const MIN_ABOVE_BASELINE = 1.5;
// Hours of baseline needed before "normally" means anything. Without them there is nothing to
// be above, and a fresh install stays quiet for its first day rather than guessing.
const MIN_BASELINE_HOURS = 24;
// How often the question is worth re-asking. The answer moves over hours, so this is about
// keeping a page honest, not about catching anything quickly.
const REFRESH_EVERY = 10 * 60_000;
// How much history has to be read to answer it: the longest window, plus the baseline behind
// it. Read as one range, which is also the resolution these thresholds were tuned at — the log
// thins a long read to about one reading every twenty minutes, so asking for a week and a day
// is not the same test as asking for a day.
const HISTORY_HOURS = BASELINE_DAYS * 24 + Math.max(...WINDOWS);

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// One value an hour: the median of whatever was recorded in that hour, and nothing where the
// hour has no readings at all.
function hourly(points, from, to) {
  const count = Math.ceil((to - from) / BUCKET);
  const bins = Array.from({ length: count }, () => []);
  for (const [t, v] of points) {
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    const i = Math.floor((t - from) / BUCKET);
    if (i >= 0 && i < count) bins[i].push(v);
  }
  return bins.map((b, i) => (b.length ? { hour: i, value: median(b) } : null)).filter(Boolean);
}

// Where the climb happened: the fastest single hour's rise as a share of all the rising done
// across the window. A creep returns something near 1/n; a one-off jump returns nearly all of
// it. Rates rather than raw differences, so an hour missing from the log — which leaves one
// boundary spanning several hours — is not mistaken for a jump.
function concentration(hours) {
  let fastest = 0;
  let climb = 0;
  for (let i = 1; i < hours.length; i += 1) {
    const gap = hours[i].hour - hours[i - 1].hour;
    const d = hours[i].value - hours[i - 1].value;
    if (gap <= 0 || d <= 0) continue;
    climb += d;
    fastest = Math.max(fastest, d / gap);
  }
  // Nothing rose at all, so nothing can be concentrated. Reported as fully concentrated rather
  // than as a clean trend: a window with no climb in it must never pass a test for climbing.
  return climb > 0 ? fastest / climb : 1;
}

// The median of the slopes between every pair of hours, in %RH an hour, and the share of those
// pairs that rise. Both come off the same pass, since they are the same list of pairs.
function trend(hours) {
  const slopes = [];
  let up = 0;
  let pairs = 0;
  for (let i = 0; i < hours.length; i += 1) {
    for (let j = i + 1; j < hours.length; j += 1) {
      const dt = hours[j].hour - hours[i].hour;
      if (dt <= 0) continue;
      const dv = hours[j].value - hours[i].value;
      slopes.push(dv / dt);
      pairs += 1;
      if (dv > 0) up += 1;
      else if (dv === 0) up += 0.5;
    }
  }
  if (!pairs) return null;
  return { slope: median(slopes), steady: up / pairs, pairs };
}

// What the humidity has been doing across one window, and whether that leaves it above the
// level this unit has been sitting at for the past week.
function measure(points, start, end, windowHours) {
  const hours = hourly(points || [], start, end);
  if (hours.length < Math.ceil(windowHours * MIN_COVERAGE)) {
    return { ok: false, reason: 'short', hours: hours.length, window: windowHours };
  }

  // Everything before the window being judged, so the window cannot help set the level it is
  // being measured against.
  const before = hourly(points || [], start - BASELINE_DAYS * 24 * BUCKET, start);
  if (before.length < MIN_BASELINE_HOURS) {
    return { ok: false, reason: 'no baseline', hours: before.length, window: windowHours };
  }
  const baseline = median(before.map((h) => h.value));

  const t = trend(hours);
  if (!t) return { ok: false, reason: 'short', hours: hours.length };

  const spread = concentration(hours);
  const span = hours[hours.length - 1].hour - hours[0].hour;
  const rise = t.slope * span;
  const first = median(hours.slice(0, 3).map((h) => h.value));
  const last = median(hours.slice(-3).map((h) => h.value));

  return {
    ok: true,
    // Big enough to matter, steady across the pairs, spread across the window rather than
    // banked in one hour, and ending somewhere the unit has not been living. All four, never
    // any of them.
    rising: rise >= MIN_RISE
      && t.steady >= MIN_STEADY
      && spread <= MAX_IN_ONE_HOUR
      && last >= baseline + MIN_ABOVE_BASELINE,
    slope: t.slope,
    rise,
    steady: t.steady,
    spread,
    baseline,
    first,
    last,
    high: last != null && last >= HIGH,
    spanHours: span,
    hours: hours.length,
    window: windowHours,
  };
}

// What the humidity in one unit has been doing. `points` is [[ms, %RH], …] and `dryPoints` the
// matching drying flag, both as the sensor log returns them.
export function assess(points, dryPoints, { from, to } = {}) {
  const end = typeof to === 'number' ? to : Date.now();
  const start = typeof from === 'number' ? from : end - DRY_LOOKBACK * BUCKET;

  // A drying cycle anywhere in the lookback makes every window unreadable: the fall and the
  // climb back afterwards are both far larger than anything a failing seal does, and neither is
  // news. Checked before any trend is measured, and over the whole lookback rather than the
  // window being measured, so a cycle cannot fall out of a short window and be missed.
  const dryFrom = Math.min(start, end - DRY_LOOKBACK * BUCKET);
  for (const [t, v] of dryPoints || []) {
    if (v > 0 && t >= dryFrom && t <= end) return { ok: false, reason: 'dried' };
  }

  // The longest window that has something to say. Its verdict stands even when quiet, so the
  // reason a page is silent is the day's reason rather than the half-day's.
  let first = null;
  for (const hours of WINDOWS) {
    const verdict = measure(points, Math.max(start, end - hours * BUCKET), end, hours);
    if (verdict.ok && verdict.rising) return verdict;
    first = first || verdict;
  }
  return first;
}

// Asks the question of every AMS unit, every so often, and keeps the answer for the page.
export class HumidityWatch {
  #trends;
  #notices = [];
  #checkedAt = 0;
  #running = false;

  constructor({ trends }) {
    this.#trends = trends;
  }

  // Called as often as you like; re-reads the history on its own schedule.
  async refresh(status) {
    const now = Date.now();
    if (this.#running || now - this.#checkedAt < REFRESH_EVERY) return;
    if (!status?.online || !status.ams?.length) return;
    this.#running = true;
    this.#checkedAt = now;
    try {
      const { to, series } = await this.#trends.read(HISTORY_HOURS);
      // The window asked about is the last day of what was read; everything before it is there
      // to say what this unit normally reads.
      const from = to - Math.max(...WINDOWS) * BUCKET;
      const notices = [];
      for (const unit of status.ams) {
        const verdict = assess(series[`ams.${unit.id}.rh`], series[`ams.${unit.id}.dry`], { from, to });
        if (!verdict.ok || !verdict.rising) continue;
        notices.push({
          kind: 'humidity',
          level: verdict.high ? 'warn' : 'watch',
          unit: String(unit.id),
          name: unit.name || `Unit ${unit.id}`,
          from: Math.round(verdict.first),
          to: Math.round(verdict.last),
          perHour: Math.round(verdict.slope * 100) / 100,
          // The window the question was asked over, not the span between the first and last
          // hour that happened to have readings in it — "over 23h" would be an odd thing to
          // read, and the window is what was actually asked.
          hours: verdict.window,
        });
      }
      this.#notices = notices;
    } catch {
      // The history is a file on a disk; if it cannot be read, the last answer stands rather
      // than the page claiming all is well.
    } finally {
      this.#running = false;
    }
  }

  read() {
    return this.#notices;
  }
}
