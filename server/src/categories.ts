export interface Category {
  key: string;
  label: string;          // по-русски, для интерфейса бота
  googleQuery: string;    // поисковая фраза на латышском для Places Text Search
  osm: string[];          // условия Overpass, объединяются через ИЛИ
}

export const CATEGORIES: Category[] = [
  { key: 'cafe', label: 'Кафе', googleQuery: 'kafejnīca', osm: ['["amenity"="cafe"]'] },
  { key: 'restaurant', label: 'Рестораны', googleQuery: 'restorāns', osm: ['["amenity"="restaurant"]'] },
  { key: 'salon', label: 'Салоны красоты', googleQuery: 'skaistumkopšanas salons', osm: ['["shop"="hairdresser"]', '["shop"="beauty"]'] },
  { key: 'autoservice', label: 'Автосервисы', googleQuery: 'autoserviss', osm: ['["shop"="car_repair"]'] },
  { key: 'clinic', label: 'Клиники и стоматология', googleQuery: 'klīnika', osm: ['["amenity"="clinic"]', '["amenity"="dentist"]', '["amenity"="doctors"]'] },
  { key: 'gym', label: 'Спортзалы', googleQuery: 'sporta zāle', osm: ['["leisure"="fitness_centre"]'] },
  { key: 'hotel', label: 'Гостевые дома', googleQuery: 'viesu nams', osm: ['["tourism"="guest_house"]', '["tourism"="hostel"]', '["tourism"="hotel"]'] },
  { key: 'florist', label: 'Цветочные магазины', googleQuery: 'puķu veikals', osm: ['["shop"="florist"]'] },
  { key: 'lawyer', label: 'Юристы', googleQuery: 'juridiskie pakalpojumi', osm: ['["office"="lawyer"]'] },
  { key: 'photo', label: 'Фотографы', googleQuery: 'fotogrāfs', osm: ['["craft"="photographer"]', '["shop"="photo"]'] },
];

export const categoryByKey = (k: string) => CATEGORIES.find((c) => c.key === k);
