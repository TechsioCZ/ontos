-- Add only the company-required read route; existing selectors and rows are unchanged.
ALTER TABLE symmy_integration.job_routes DROP CONSTRAINT symmy_job_routes_selector_ck, ADD CONSTRAINT symmy_job_routes_selector_ck CHECK (
  (
    route_key = 'customerGroupCustomersBatch'
    AND route_code IS NOT NULL AND char_length(route_code) BETWEEN 1 AND 300
  ) OR (
    route_key IN ('customersBatch', 'priceListsBatchUpsert', 'productsBatch', 'customerGroupsBatch', 'inventoryStockBatch', 'adminCustomers', 'adminProducts', 'adminRegions', 'priceLists', 'assortmentRulesFixtureBatch', 'sellerVatDeclarationsFixtureBatch')
    AND route_code IS NULL
  ) OR (
    route_key = 'adminCustomerExport'
    AND route_code IS NULL AND legal_entity_id IS NOT NULL
  ) OR (
    route_key = 'priceListPricesBatch'
    AND (route_code IS NULL OR (NOT active AND char_length(route_code) BETWEEN 1 AND 300))
  )
);
