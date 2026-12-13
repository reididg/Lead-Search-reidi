import type { Db } from './db.js';
import type { AppSettings } from './settings.js';
import { categoryByKey } from './categories.js';

/** Приводит таблицу целей поиска в соответствие с выбранными городами и категориями (города × категории). */
export function syncTargets(db: Db, sel: AppSettings['selection']): number {
  const want = new Set<string>();
  for (const city of sel.cities) for (const cat of sel.categories) if (categoryByKey(cat)) want.add(`${city}\u0000${cat}`);
  db.transaction(() => {
    const ins = db.prepare('INSERT INTO search_targets (city, category, enabled) VALUES (?,?,1) ON CONFLICT(city, category) DO UPDATE SET enabled = 1');
    for (const k of want) { const [city, cat] = k.split('\u0000') as [string, string]; ins.run(city, cat); }
    const all = db.prepare('SELECT id, city, category FROM search_targets').all() as { id: number; city: string; category: string }[];
    const off = db.prepare('UPDATE search_targets SET enabled = 0 WHERE id = ?');
    for (const t of all) if (!want.has(`${t.city}\u0000${t.category}`)) off.run(t.id);
  })();
  return want.size;
}

export function cleanCity(raw: string): string | null {
  const c = raw.replace(/[\u0000-\u001f<>"\\]/g, '').replace(/\s+/g, ' ').trim();
  return c.length >= 2 && c.length <= 60 ? c : null;
}
