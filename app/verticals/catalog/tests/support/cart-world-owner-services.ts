/**
 * Catalog's own tax category Read and tables, for a composed world that seeds a category and reads it back through the
 * owner. The Shell app may not import a vertical's private source, so the composed Cart world reaches them here.
 */
export { catalogRelations } from '../../src/database/schema.ts';
export { readCatalogTaxCategory } from '../../src/persistence/catalog-tax-category-read.ts';
