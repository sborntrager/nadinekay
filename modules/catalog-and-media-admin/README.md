# Catalog and media admin

Catalog foundation for product- or service-led sites. It relies on the shared
magic-link auth tables, D1, and a public R2 media domain.

## Implemented

- Vendors, categories, products, product status, and flexible metadata schema.
- Public published-products endpoint.
- Protected product list/create/update/publish/hide APIs.
- Protected category add/hide/show/delete APIs. Hidden categories and their
  products are left out of the public lists; only empty categories can be
  deleted. The `description` and `hidden` columns are added at runtime to
  databases created before they existed.
- R2 product-image upload and ordered product assets.

## Before use

1. Apply auth migration, then this migration, to the shared D1 database.
2. Configure the R2 bucket and its public custom domain.
3. Add vendor CRUD in a later pass.
4. Keep checkout, payments, and inventory fulfillment as separate modules.
