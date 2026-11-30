/**
 * Extract the pay range a posting states, from its compensation field or description.
 * Handles "$45-$55/hour", "$120,000 - $150,000 per year", "$95K-$110K", "CA$8,000/month",
 * "40 USD per hour"... Returns null when no pay is stated.
 *
 * Currency comes from what the posting states (US$, CAD, €...) or, failing that, from
 * the posting's location. User minimums are in CAD; postings are converted to CAD with
 * the fixed rates below (overridable in .env).
 */
export type Currency = "CAD" | "USD" | "EUR" | "GBP";

/** CAD per 1 unit of each currency. Approximate; set FX_USD_CAD etc. in .env to adjust. */
export const FX_TO_CAD: Record<Currency, number> = {
  CAD: 1,
  USD: Number(process.env.FX_USD_CAD) || 1.38,
  EUR: Number(process.env.FX_EUR_CAD) || 1.55,
  GBP: Number(process.env.FX_GBP_CAD) || 1.8,
};
export type Pay = {
  min: number;
  max: number;
  period: "hour" | "year";
  /** Currency the posting states explicitly, if any (otherwise inferred from location). */
  statedCurrency: Currency | null;
};

const HOURS_PER_YEAR = 2080;

const NUM = String.raw`(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*([kK])?`;
const CUR = String.raw`((?:US|CA|C|A)?\$|USD\s*|CAD\s*|EUR\s*|GBP\s*|€|£)`;
const PERIOD = String.raw`(?:\s*(?:\/|per|an?|each)\s*(hour|hr|year|yr|annum|annually|month|mo|week|wk)\b|\s*(hourly|annually|yearly|monthly|weekly))`;
// "$45 - $55/hour", "$45-55 per hour", "$120,000 – $150,000", "$95K to $110K"
const RANGE = new RegExp(
  String.raw`${CUR}\s*${NUM}\s*(?:-|–|—|to)\s*(?:(?:US|CA|C|A)?\$|USD|CAD|€|£)?\s*${NUM}(?:\s*(USD|CAD|EUR|GBP))?${PERIOD}?`,
  "i",
);
// "$45/hour", "$120,000 per year"
const SINGLE = new RegExp(String.raw`${CUR}\s*${NUM}(?:\s*(USD|CAD|EUR|GBP))?${PERIOD}`, "i");

function currencyOf(...markers: (string | undefined)[]): Currency | null {
  for (const m of markers) {
    const t = (m ?? "").trim().toUpperCase();
    if (!t) continue;
    if (t.startsWith("CA") || t === "C$" || t.startsWith("CAD")) return "CAD";
    if (t.startsWith("US") || t.startsWith("USD")) return "USD";
    if (t === "€" || t.startsWith("EUR")) return "EUR";
    if (t === "£" || t.startsWith("GBP")) return "GBP";
  }
  return null; // plain "$": decided by location
}

function num(raw: string, k?: string) {
  const n = Number(raw.replace(/,/g, ""));
  return k ? n * 1000 : n;
}

function normalizePeriod(p: string | undefined, value: number): "hour" | "year" | "month" | "week" {
  const s = (p ?? "").toLowerCase();
  if (/^h/.test(s)) return "hour";
  if (/^(y|annu)/.test(s)) return "year";
  if (/^mo/.test(s)) return "month";
  if (/^w/.test(s)) return "week";
  // No period stated: infer from magnitude.
  return value < 300 ? "hour" : value < 20_000 ? "month" : "year";
}

function finish(min: number, max: number, period: string | undefined, statedCurrency: Currency | null): Pay | null {
  if (!(min > 0) || !(max >= min)) return null;
  let p = normalizePeriod(period, max);
  let lo = min;
  let hi = max;
  if (p === "month") {
    lo *= 12;
    hi *= 12;
    p = "year";
  } else if (p === "week") {
    lo *= 52;
    hi *= 52;
    p = "year";
  }
  // Sanity bounds: ignore numbers that clearly aren't pay (e.g. "$5M funding").
  if (p === "hour" && (hi < 7 || hi > 500)) return null;
  if (p === "year" && (hi < 10_000 || hi > 1_500_000)) return null;
  return { min: lo, max: hi, period: p as "hour" | "year", statedCurrency };
}

export function parsePay(...texts: (string | null | undefined)[]): Pay | null {
  for (const t of texts) {
    if (!t) continue;
    // groups: 1 currency, 2-3 low (+k), 4-5 high (+k), 6 trailing currency, 7-8 period
    const r = t.match(RANGE);
    if (r) {
      const pay = finish(num(r[2]!, r[3]), num(r[4]!, r[5] ?? r[3]), r[7] ?? r[8], currencyOf(r[6], r[1]));
      if (pay) return pay;
    }
    // groups: 1 currency, 2-3 amount (+k), 4 trailing currency, 5-6 period
    const s1 = t.match(SINGLE);
    if (s1) {
      const v = num(s1[2]!, s1[3]);
      const pay = finish(v, v, s1[5] ?? s1[6], currencyOf(s1[4], s1[1]));
      if (pay) return pay;
    }
  }
  return null;
}

const CA_PLACES =
  /\b(canada|ontario|quebec|qu[ée]bec|british columbia|alberta|manitoba|saskatchewan|nova scotia|new brunswick|toronto|vancouver|montr[ée]al|ottawa|waterloo|kitchener|calgary|edmonton|winnipeg|halifax|mississauga|markham|thornhill|burnaby|victoria, bc)\b|,\s*(on|bc|qc|ab|mb|sk|ns|nb)\b/i;
const US_PLACES =
  /\b(united states|usa|u\.s\.|us-remote|remote,? us|new york|nyc|san francisco|bay area|seattle|boston|austin|chicago|los angeles|denver|atlanta|washington,? d\.?c|miami|dallas|houston|palo alto|mountain view|sunnyvale|san jose|san mateo|menlo park|redmond|pittsburgh|philadelphia|portland|salt lake|phoenix|san diego|costa mesa|irvine)\b|,\s*(ca|ny|wa|ma|tx|il|co|ga|fl|va|nj|pa|or|nc|az|ut|mi|mn|oh|md)\b/i;
const UK_PLACES = /\b(united kingdom|england|scotland|wales|uk|london(?!,?\s*(on|ontario)))\b/i;
const EU_PLACES =
  /\b(germany|berlin|munich|france|paris|netherlands|amsterdam|ireland|dublin|spain|madrid|barcelona|italy|milan|portugal|lisbon|belgium|brussels|austria|vienna|finland|helsinki|denmark|aarhus|poland|warsaw|aalborg)\b/i;

/** Currency implied by a posting's location (null if it can't be told). */
export function currencyForLocation(location: string): Currency | null {
  const hasCa = CA_PLACES.test(location);
  // "CA" is both California and Canada: ignore a bare ", CA" when the place is Canadian.
  const usHits = location.match(new RegExp(US_PLACES.source, "gi")) ?? [];
  const hasUs = usHits.some((h) => !(hasCa && /^,\s*ca$/i.test(h.trim())));
  // Postings listing both US and Canadian locations almost always state US pay.
  if (hasUs) return "USD";
  if (hasCa) return "CAD";
  if (UK_PLACES.test(location)) return "GBP";
  if (EU_PLACES.test(location)) return "EUR";
  return null;
}

/** The posting's currency: stated, else from location, else USD. */
export function payCurrency(pay: Pay, location: string): Currency {
  return pay.statedCurrency ?? currencyForLocation(location) ?? "USD";
}

const SYMBOL: Record<Currency, string> = { CAD: "CA$", USD: "US$", EUR: "€", GBP: "£" };

/** Short display with currency, e.g. "US$45–55/hr", "CA$96k/yr". */
export function formatPay(pay: Pay, currency: Currency): string {
  const sym = SYMBOL[currency];
  const unit = pay.period === "hour" ? "hr" : "yr";
  const n = (v: number) => (pay.period === "hour" ? `${Math.round(v)}` : `${Math.round(v / 1000)}k`);
  return pay.min === pay.max ? `${sym}${n(pay.max)}/${unit}` : `${sym}${n(pay.min)}–${n(pay.max)}/${unit}`;
}

/**
 * Whether a posting's stated pay meets the user's minimums (both in CAD). Uses the top
 * of the range ("up to $X" still qualifies). Postings that don't state pay always pass.
 */
export function meetsMinimumPay(
  pay: Pay | null,
  location: string,
  minCad: { hourly: number | null; yearly: number | null },
): boolean {
  if (!pay) return true;
  const topCad = pay.max * FX_TO_CAD[payCurrency(pay, location)];
  if (pay.period === "hour") {
    const floor = minCad.hourly ?? (minCad.yearly != null ? minCad.yearly / HOURS_PER_YEAR : null);
    return floor == null || topCad >= floor;
  }
  const floor = minCad.yearly ?? (minCad.hourly != null ? minCad.hourly * HOURS_PER_YEAR : null);
  return floor == null || topCad >= floor;
}
