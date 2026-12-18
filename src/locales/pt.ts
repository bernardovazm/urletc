import type { Catalog } from '../core/i18n'

// One JSON file per area of the source (src/locales/pt/<area>.json), merged into one catalog;
// scripts/i18n-check.mjs keeps them complete and free of conflicts. Loaded only when the page's
// language is this one (initI18n).
const areas = import.meta.glob<Catalog>('./pt/*.json', { eager: true, import: 'default' })
const catalog: Catalog = Object.assign({}, ...Object.values(areas))
export default catalog
