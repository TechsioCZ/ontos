ALTER TABLE "symmy_integration"."job_routes" DROP CONSTRAINT "symmy_job_routes_selector_ck", ADD CONSTRAINT "symmy_job_routes_selector_ck" CHECK ((
        "route_key" = 'customerGroupCustomersBatch'
        and "route_code" is not null and char_length("route_code") between 1 and 300
      ) or (
        "route_key" in ('customersBatch', 'priceListsBatchUpsert', 'productsBatch', 'customerGroupsBatch', 'inventoryStockBatch', 'priceListCustomersBatch', 'invoicesBatch', 'adminCustomers', 'adminOrders', 'adminProducts', 'adminRegions', 'priceLists', 'assortmentRulesFixtureBatch', 'sellerVatDeclarationsFixtureBatch') and "route_code" is null
      ) or (
        "route_key" = 'priceListPricesBatch'
        and ("route_code" is null or (not "active" and char_length("route_code") between 1 and 300))
      ));--> statement-breakpoint
ALTER TABLE "symmy_integration"."sync_admissions" DROP CONSTRAINT "symmy_sync_admissions_route_key_ck", ADD CONSTRAINT "symmy_sync_admissions_route_key_ck" CHECK ("route_key" in ('customerGroupsBatch', 'inventoryStockBatch', 'invoicesBatch', 'priceListCustomersBatch'));