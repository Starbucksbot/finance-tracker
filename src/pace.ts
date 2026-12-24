// Home's "Pace" chart with no database or formatting: the month as running totals, day by day.
// Money in rises in steps on the days it arrives, money out climbs as a line, the budget is a
// dashed line (repeating bills on their dates, the rest spread evenly), and in the current month
// the rest of the month is drawn faint at today's pace. Drawn on the server as SVG path strings in
// a fixed 340 × 216 box (the SVG scales to the screen); app.js only moves the crosshair.

export const PACE_W = 340;
export const PACE_H = 216;
export const PACE_PAD = { top: 26, bottom: 26, left: 6, right: 40 } as const;

export interface PaceInput {
  /** Days in the month. */
  n: number;
  /** Today's day of the month in the current month, else null. */
  today: number | null;
  /** Days that have happened: n for a past month, today in this one, 0 for a month still to come. */
  known: number;
  /** Per day (index 0 = the 1st): income, spending less refunds, and repeating bills in that spending. */
  inDays: number[];
  outDays: number[];
  billOutDays: number[];
  /** The budget line: everyday money spread evenly, bills set aside per day. Null = no budgets. */
  plan: { everydayCents: number; billsByDay: number[] } | null;
  /** Current month: repeating income and bills still to come, per day (only days after today count). */
  futureIn: number[];
  futureOut: number[];
}

export interface PaceDay {
  day: number;
  x: number;
  inCents: number;
  outCents: number;
  planCents: number | null;
  /** After today in the current month: a guess at today's pace. */
  future: boolean;
  yIn: number;
  yOut: number;
  yPlan: number | null;
}

export interface PaceChart {
  n: number;
  known: number;
  today: number | null;
  ymax: number;
  /** One line per step, from the bottom (cents). */
  grid: Array<{ y: number; cents: number }>;
  base: number;
  ticks: Array<{ x: number; day: number; anchor: 'start' | 'middle' | 'end' }>;
  inLine: string;
  inArea: string;
  outLine: string;
  planLine: string | null;
  projIn: string | null;
  projOut: string | null;
  projEnd: { x: number; y: number } | null;
  todayX: number | null;
  end: { x: number; yIn: number; yOut: number } | null;
  days: PaceDay[];
  /** Width of one day's slot, for turning a tap into a day. */
  slotW: number;
}

const f = (v: number): string => (Math.round(v * 10) / 10).toString();

/** The smallest round step (in cents) that splits `top` into at most four lines. */
export function niceStep(top: number): number {
  for (let p = 1000; p <= 1e12; p *= 10) {
    for (const m of [1, 2, 2.5, 5]) {
      const step = p * m;
      if (Math.ceil(top / step) <= 4) return step;
    }
  }
  return 1e13;
}

const running = (days: number[], upTo: number): number[] => {
  const out = [0];
  for (let d = 1; d <= upTo; d++) out.push((out[d - 1] as number) + (days[d - 1] ?? 0));
  return out;
};

export function paceChart(p: PaceInput): PaceChart {
  const { n, known, today } = p;
  const cin = running(p.inDays, n);
  const cout = running(p.outDays, n);
  const bills = running(p.billOutDays, n);
  const futIn = running(p.futureIn, n);
  const futOut = running(p.futureOut, n);
  // Everyday spending per day so far: what the faint line keeps to for the rest of the month.
  const pace = today ? Math.max(0, (cout[today] as number) - (bills[today] as number)) / today : 0;
  const at = (arr: number[], d: number): number => arr[d] as number;
  const inAt = (d: number): number => {
    if (d <= known) return at(cin, d);
    return today ? at(cin, known) + at(futIn, d) - at(futIn, known) : at(cin, known);
  };
  const outAt = (d: number): number => {
    if (d <= known) return Math.max(0, at(cout, d));
    if (!today) return Math.max(0, at(cout, known));
    return Math.max(0, Math.round(at(cout, known) + pace * (d - known) + at(futOut, d) - at(futOut, known)));
  };
  const planBills = p.plan ? running(p.plan.billsByDay, n) : null;
  const planAt = (d: number): number | null =>
    p.plan && planBills ? Math.round((p.plan.everydayCents * d) / n) + at(planBills, d) : null;

  let top = 0;
  for (let d = 1; d <= n; d++) top = Math.max(top, inAt(d), outAt(d), planAt(d) ?? 0);
  const step = niceStep(Math.max(1, top * 1.08));
  const ymax = Math.max(step, Math.ceil((top * 1.08) / step) * step);

  const pw = PACE_W - PACE_PAD.left - PACE_PAD.right;
  const ph = PACE_H - PACE_PAD.top - PACE_PAD.bottom;
  const slotW = pw / n;
  const x0 = PACE_PAD.left;
  const cx = (d: number): number => PACE_PAD.left + (d - 0.5) * slotW;
  const y = (v: number): number => PACE_PAD.top + ph * (1 - v / ymax);
  const base = y(0);
  const line = (pts: Array<[number, number]>): string => pts.map(([px, py], i) => `${i ? 'L' : 'M'}${f(px)} ${f(py)}`).join('');

  const grid: PaceChart['grid'] = [];
  for (let v = step; v <= ymax; v += step) grid.push({ y: y(v), cents: v });
  const tickDays = [1, 8, 15, 22, n];
  const ticks = tickDays.map((day, i) => ({
    day,
    x: i === 0 ? x0 : i === tickDays.length - 1 ? PACE_PAD.left + pw : cx(day),
    anchor: (i === 0 ? 'start' : i === tickDays.length - 1 ? 'end' : 'middle') as 'start' | 'middle' | 'end',
  }));

  let inLine = `M${f(x0)} ${f(base)}`;
  for (let d = 1; d <= known; d++) inLine += `H${f(cx(d))}V${f(y(inAt(d)))}`;
  const inArea = known ? `${inLine}V${f(base)}H${f(x0)}Z` : '';
  const outPts: Array<[number, number]> = [[x0, base]];
  for (let d = 1; d <= known; d++) outPts.push([cx(d), y(outAt(d))]);

  let planLine: string | null = null;
  if (p.plan) {
    const pts: Array<[number, number]> = [[x0, base]];
    for (let d = 1; d <= n; d++) pts.push([cx(d), y(planAt(d) as number)]);
    planLine = line(pts);
  }

  let projIn: string | null = null;
  let projOut: string | null = null;
  let projEnd: PaceChart['projEnd'] = null;
  if (today && known < n) {
    let pin = `M${f(cx(known))} ${f(y(inAt(known)))}`;
    for (let d = known + 1; d <= n; d++) pin += `H${f(cx(d))}V${f(y(inAt(d)))}`;
    projIn = pin;
    const pts: Array<[number, number]> = [[cx(known), y(outAt(known))]];
    for (let d = known + 1; d <= n; d++) pts.push([cx(d), y(outAt(d))]);
    projOut = line(pts);
    projEnd = { x: cx(n), y: y(outAt(n)) };
  }

  const days: PaceDay[] = [];
  for (let d = 1; d <= n; d++) {
    const planCents = planAt(d);
    days.push({
      day: d,
      x: cx(d),
      inCents: inAt(d),
      outCents: outAt(d),
      planCents,
      future: !!today && d > known,
      yIn: y(inAt(d)),
      yOut: y(outAt(d)),
      yPlan: planCents === null ? null : y(planCents),
    });
  }

  return {
    n,
    known,
    today,
    ymax,
    grid,
    base,
    ticks,
    inLine,
    inArea,
    outLine: line(outPts),
    planLine,
    projIn,
    projOut,
    projEnd,
    todayX: today ? cx(today) : null,
    end: known ? { x: cx(known), yIn: y(inAt(known)), yOut: y(outAt(known)) } : null,
    days,
    slotW,
  };
}
