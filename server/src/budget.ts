import type { Db } from './db.js';
import type { AppSettings } from './settings.js';

export class BudgetExceeded extends Error {
  constructor(public reason: string) { super(reason); this.name = 'BudgetExceeded'; }
}

export type Provider = 'google_places' | 'osm';

/** Цены Google Places (New), USD за 1000 запросов, первый ценовой уровень. Проверено 2026-12-13 по прайсу Google. */
export const SKUS = {
  places_text_enterprise: { provider: 'google_places' as Provider, freeMonthly: 1000, usdPer1000: 35 },
  /** Только id, название и статус: Pro-уровень, 5000 бесплатных запросов в месяц. */
  places_text_pro: { provider: 'google_places' as Provider, freeMonthly: 5000, usdPer1000: 32 },
  places_details_enterprise: { provider: 'google_places' as Provider, freeMonthly: 1000, usdPer1000: 20 },
  osm_overpass: { provider: 'osm' as Provider, freeMonthly: Infinity, usdPer1000: 0 },
} as const;
export type Sku = keyof typeof SKUS;

/** Запас от бесплатного лимита: месяц биллинга Google может не совпасть с UTC-месяцем. */
const FREE_SAFETY_MARGIN = 50;

const monthStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
const dayStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();

export class BudgetGuard {
  constructor(private db: Db, private settings: () => AppSettings, private now: () => Date = () => new Date()) {}

  private sum(col: 'units' | 'cost_eur', where: string, ...args: unknown[]): number {
    const r = this.db.prepare(`SELECT COALESCE(SUM(${col}),0) AS v FROM usage_ledger WHERE ${where}`).get(...args) as { v: number };
    return r.v;
  }

  unitsThisMonth(sku: Sku): number { return this.sum('units', 'sku = ? AND ts >= ?', sku, monthStart(this.now())); }
  unitsToday(sku: Sku): number { return this.sum('units', 'sku = ? AND ts >= ?', sku, dayStart(this.now())); }
  costThisMonth(provider: Provider): number { return this.sum('cost_eur', 'provider = ? AND ts >= ?', provider, monthStart(this.now())); }
  costToday(provider: Provider): number { return this.sum('cost_eur', 'provider = ? AND ts >= ?', provider, dayStart(this.now())); }

  /**
   * Проверяет лимиты и записывает расход ДО запроса к API (если запрос упадёт, расход всё равно учтён: безопаснее).
   * Бросает BudgetExceeded, если запрос нельзя делать.
   */
  reserve(sku: Sku, units = 1): { costEur: number } {
    const def = SKUS[sku];
    const s = this.settings();

    if (sku === 'osm_overpass') {
      if (this.unitsToday(sku) + units > s.search.osmDailyQueries) throw new BudgetExceeded('Дневной лимит запросов к OpenStreetMap исчерпан');
    } else {
      const dailyCap = s.search.googleDailyRequests;
      const todayUnits = this.sum('units', 'provider = ? AND ts >= ?', def.provider, dayStart(this.now()));
      if (todayUnits + units > dailyCap) throw new BudgetExceeded(`Дневной лимит запросов Google (${dailyCap}) исчерпан`);
    }

    const usedMonth = this.unitsThisMonth(sku);
    const freeLeft = Math.max(0, def.freeMonthly - FREE_SAFETY_MARGIN - usedMonth);
    const paidUnits = Math.max(0, units - freeLeft);
    let costEur = 0;
    if (paidUnits > 0) {
      if (!s.search.googleAllowPaid) {
        throw new BudgetExceeded('Бесплатный месячный лимит Google исчерпан, платные запросы выключены');
      }
      costEur = ((paidUnits * def.usdPer1000) / 1000) * s.budget.eurPerUsd;
      const googleShare = s.budget.monthlyEurCap * s.budget.placesShareOfMonthly;
      if (this.costThisMonth(def.provider) + costEur > googleShare) throw new BudgetExceeded('Месячный бюджет Google исчерпан');
      if (this.costToday(def.provider) + costEur > s.budget.dailyEurCap) throw new BudgetExceeded('Дневной бюджет исчерпан');
    }

    this.db
      .prepare('INSERT INTO usage_ledger (ts, provider, sku, units, cost_eur) VALUES (?,?,?,?,?)')
      .run(this.now().toISOString(), def.provider, sku, units, costEur);
    return { costEur };
  }

  summary() {
    const s = this.settings();
    const textUsed = this.unitsThisMonth('places_text_enterprise');
    return {
      googleTextMonth: textUsed,
      googleTextFree: SKUS.places_text_enterprise.freeMonthly - FREE_SAFETY_MARGIN,
      googleToday: this.sum('units', 'provider = ? AND ts >= ?', 'google_places', dayStart(this.now())),
      googleDailyCap: s.search.googleDailyRequests,
      googleCostMonthEur: this.costThisMonth('google_places'),
      osmToday: this.unitsToday('osm_overpass'),
      osmDailyCap: s.search.osmDailyQueries,
    };
  }
}
