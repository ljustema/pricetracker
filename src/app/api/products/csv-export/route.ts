import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth/options";
import { createSupabaseAdminClient } from "@/lib/supabase/server";
import { ensureUUID } from "@/lib/utils/uuid";

interface ProductForExport {
  id: string;
  name: string;
  sku: string;
  ean: string;
  brand: string;
  brand_name?: string; // Add brand_name property from database
  image_url: string;
  our_retail_price: number | null;
  our_wholesale_price: number | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  source_prices?: Record<string, { price: number }>;
}

export async function POST(request: NextRequest) {
  try {
    // Get the current user from the session
    const session = await getServerSession(authOptions);

    // Check if the user is authenticated
    if (!session?.user?.id) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401 }
      );
    }

    // Parse the request body to get filter parameters
    const body = await request.json();

    // Get the user ID
    const userId = ensureUUID(session.user.id);

    // Create a Supabase client
    const supabase = createSupabaseAdminClient();

    // Prepare parameters for the RPC call, converting types as needed
    const rpcParams = {
      p_user_id: userId,
      p_page: 1, // Start from first page
      p_page_size: 1000, // Get a large number of products
      p_sort_by: body.sortBy || "created_at",
      p_sort_order: body.sortOrder || "desc",
      p_brand: body.brand || null,
      p_category: body.category || null,
      p_search: body.search || null,
      p_is_active: body.isActive === true ? true : (body.isActive === false ? false : null),
      p_competitor_ids: (() => {
        // Handle multiple competitor IDs - now using array parameter
        const competitorIds = body.sourceId;
        if (Array.isArray(competitorIds)) {
          return competitorIds.length > 0 ? competitorIds : null;
        }
        return competitorIds ? [competitorIds] : null;
      })(),
      p_has_price: (() => {
        // Handle price filter logic to match database function expectations
        if (body.notOurProducts === true) {
          return null; // When filtering for "not our products", p_has_price should be null
        }
        if (body.hasPrice === true) {
          return true; // When filtering for "our products", p_has_price should be true
        }
        return null; // Default case - no price filter
      })(),
      p_not_our_products: (() => {
        // Handle not our products filter logic
        if (body.hasPrice === true) {
          return null; // When filtering for "our products", p_not_our_products should be null
        }
        if (body.notOurProducts === true) {
          return true; // When filtering for "not our products", p_not_our_products should be true
        }
        return null; // Default case - no filter
      })(),
      p_price_lower_than_competitors: body.price_lower_than_competitors || null,
      p_price_higher_than_competitors: body.price_higher_than_competitors || null,
      p_in_stock_only: body.in_stock_only === true ? true : null, // Add missing parameter
      p_our_products_with_competitor_prices: body.our_products_with_competitor_prices === true ? true : null,
      p_our_products_with_supplier_prices: body.our_products_with_supplier_prices === true ? true : null,
      p_supplier_ids: (() => {
        const supplierIds = body.supplierId;
        if (Array.isArray(supplierIds)) {
          return supplierIds.length > 0 ? supplierIds : null;
        }
        return supplierIds ? [supplierIds] : null;
      })(),
    };

    // Fetch all products using pagination
    const allProducts: ProductForExport[] = [];
    const seen = new Set<string>();
    let currentPage = 1;
    let totalPages = 1;
    const pageSize = 1000; // Maximum page size

    do {
      // Update page number in parameters
      rpcParams.p_page = currentPage;
      rpcParams.p_page_size = pageSize;

      // Call the RPC function to get filtered products for this page
      const { data: rpcResult, error } = await supabase.rpc(
        'get_products_filtered',
        rpcParams
      );

      if (error) {
        return NextResponse.json(
          { error: `Failed to fetch products: ${error.message}` },
          { status: 500 }
        );
      }

      const pageData: ProductForExport[] = rpcResult?.data ?? [];
      const totalCount = Number(rpcResult?.totalCount);
      if (!Number.isSafeInteger(totalCount) || totalCount < 0 || !Array.isArray(pageData) ||
          pageData.length !== Math.min(pageSize, totalCount - allProducts.length)) {
        throw new Error('Incomplete product list. Please retry the export.');
      }
      for (const product of pageData) {
        if (!product.id || seen.has(product.id)) {
          throw new Error('Product list changed during export. Please try again.');
        }
        seen.add(product.id);
        allProducts.push(product);
      }

      // Calculate total pages
      totalPages = Math.ceil(totalCount / pageSize);

      // Move to next page
      currentPage++;

    } while (currentPage <= totalPages);

    // Use all collected products for the CSV and map brand_name to brand
    const data = allProducts.map(product => ({
      ...product,
      // Map brand_name from database to brand for CSV compatibility
      brand: product.brand_name || product.brand || null
    }));

    // Note: our_wholesale_price is now included in get_products_filtered RPC function

    const productIds = data.map(product => product.id);
    const customFieldMap = new Map<string, Map<string, string>>();
    const sourceTypes: string[] = [];
    if (body.includeCompetitorFields) sourceTypes.push('competitor');
    if (body.includeSupplierFields) sourceTypes.push('supplier');

    // Product IDs are scoped by get_products_filtered. Skip this entire query
    // when the user requested the default export without custom fields.
    for (let i = 0; sourceTypes.length && i < productIds.length; i += 100) {
      for (let offset = 0; ; offset += 1000) {
        const { data: fields, error } = await supabase
          .from('product_custom_field_values')
          .select('product_id, value, product_custom_fields(field_name)')
          .in('product_id', productIds.slice(i, i + 100))
          .in('source_type', sourceTypes)
          .not('value', 'is', null)
          .neq('value', '')
          .order('id')
          .range(offset, offset + 999);
        if (error || !fields) throw new Error('Failed to export custom fields.');
        for (const field of fields) {
          const definition = field.product_custom_fields as unknown as { field_name: string } | null;
          if (!definition?.field_name || !field.value?.trim()) continue;
          const values = customFieldMap.get(field.product_id) || new Map<string, string>();
          values.set(definition.field_name, field.value);
          customFieldMap.set(field.product_id, values);
        }
        if (fields.length < 1000) break;
      }
    }

    interface SourceRow {
      product_id: string;
      supplier_id?: string;
      competitor_id?: string;
      integration_id?: string;
      source_type?: string;
      source_name?: string;
      supplier_name?: string;
      new_competitor_price?: number;
      new_supplier_price?: number;
      new_supplier_recommended_price?: number;
      current_stock_quantity?: number;
      new_stock_quantity?: number;
    }
    const columns = new Map<string, Map<string, string>>();
    const columnSources = new Map<string, string>();

    function addColumnValue(prefix: string, row: SourceRow, value: string) {
      const supplier = prefix.startsWith('supplier_');
      const id = supplier ? row.supplier_id : row.competitor_id;
      const selection = supplier ? rpcParams.p_supplier_ids : rpcParams.p_competitor_ids;
      if (!id || row.integration_id || row.source_type === 'integration' ||
          (selection && !selection.includes(id))) return;
      const name = row.supplier_name || row.source_name || (supplier ? 'Unknown_Supplier' : 'Unknown_Competitor');
      const base = prefix + name.replace(/[^a-zA-Z0-9]/g, '_');
      // Distinct stores may normalize to identical column names. Do not mix prices.
      const key = columnSources.has(base) && columnSources.get(base) !== id ? base + '_' + id : base;
      columnSources.set(key, id);
      const values = columns.get(key) || new Map<string, string>();
      values.set(row.product_id, value);
      columns.set(key, values);
    }

    async function readBatch(name: string, ids: string[], add: (row: SourceRow) => void): Promise<void> {
      const { data: rows, error, count } = await supabase.rpc(name, {
        p_user_id: userId,
        p_product_ids: ids,
        ...(name.endsWith('_filtered') && { p_competitor_ids: rpcParams.p_competitor_ids }),
      }, { count: 'exact' });
      if (error || !Array.isArray(rows)) throw new Error('Failed to export prices or stock.');
      // One product can have many prices. Split any batch truncated by PostgREST
      // before writing it, including when the server omits a total count.
      if ((count != null && count > rows.length) || (count == null && rows.length === 1000)) {
        if (ids.length === 1) throw new Error('Too many prices or stock levels for a single product.');
        const midpoint = Math.floor(ids.length / 2);
        await readBatch(name, ids.slice(0, midpoint), add);
        await readBatch(name, ids.slice(midpoint), add);
        return;
      }
      rows.forEach(add);
    }

    async function readBatches(name: string, add: (row: SourceRow) => void) {
      for (let i = 0; i < productIds.length; i += 500) {
        await readBatch(name, productIds.slice(i, i + 500), add);
      }
    }

    if (body.includeCompetitorPrices) {
      const name = rpcParams.p_competitor_ids
        ? 'get_latest_competitor_prices_batch_filtered'
        : 'get_latest_competitor_prices_batch';
      await readBatches(name, row => {
        // A missing competitor price must never fall back to our own retail price.
        addColumnValue('competitor_price_', row, money(row.new_competitor_price));
      });
    }
    if (body.includeSupplierPrices) {
      await readBatches('get_latest_supplier_prices_batch', row => {
        addColumnValue('supplier_price_', row, money(row.new_supplier_price));
        addColumnValue('supplier_recommended_price_', row, money(row.new_supplier_recommended_price));
      });
    }
    if (body.includeCompetitorStock) {
      for (const productId of productIds) {
        const { data: stock, error } = await supabase.rpc('get_latest_competitor_stock', {
          p_user_id: userId,
          p_product_id: productId,
        });
        if (error || !Array.isArray(stock)) throw new Error('Failed to export competitor stock.');
        for (const row of stock) {
          if (row.current_stock_quantity != null) {
            addColumnValue('competitor_stock_', { ...row, product_id: productId }, String(row.current_stock_quantity));
          }
        }
      }
    }
    if (body.includeSupplierStock) {
      await readBatches('get_latest_supplier_stock_batch', row => {
        if (row.new_stock_quantity != null) {
          addColumnValue('supplier_stock_', row, String(row.new_stock_quantity));
        }
      });
    }

    // Define CSV headers - removed id, category, description as requested
    const headers = [
      "name",
      "sku",
      "ean",
      "brand",
      "image_url",
      "our_retail_price",
      "our_wholesale_price",
      "is_active",
      "created_at",
      "updated_at"
    ];

    const fieldNames = new Set<string>();
    for (const fields of customFieldMap.values()) {
      for (const name of fields.keys()) fieldNames.add(name);
    }
    const customFieldHeaders = [...fieldNames].sort();
    const allHeaders = [...headers, ...columns.keys(), ...customFieldHeaders];
    let csvContent = allHeaders.map(escapeCsvValue).join(',') + '\n';

    // Add product rows
    data.forEach(product => {
      const row = [
        escapeCsvValue(product.name),
        escapeCsvValue(product.sku),
        escapeCsvValue(product.ean),
        escapeCsvValue(product.brand),
        escapeCsvValue(product.image_url),
        money(product.our_retail_price),
        money(product.our_wholesale_price),
        product.is_active,
        product.created_at,
        product.updated_at,
      ];

      for (const values of columns.values()) row.push(values.get(product.id) ?? '');
      // Add custom field values
      customFieldHeaders.forEach(fieldName => {
        const productCustomFields = customFieldMap.get(product.id);
        const value = productCustomFields ? productCustomFields.get(fieldName) : '';
        row.push(escapeCsvValue(value));
      });

      csvContent += row.join(",") + "\n";
    });

    // Set the response headers for a CSV file download
    const headers_response = new Headers();
    headers_response.set("Content-Type", "text/csv; charset=utf-8");

    // Create a simple filename with the date
    const today = new Date().toISOString().split("T")[0];
    headers_response.set("Content-Disposition", `attachment; filename=products_${today}.csv`);

    return new NextResponse(csvContent, {
      status: 200,
      headers: headers_response
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Unknown error" },
      { status: 500 }
    );
  }
}

function money(value: number | null | undefined) {
  return value == null ? '' : '"' + String(value).replace('.', ',') + '"';
}

// Helper function to escape CSV values
function escapeCsvValue(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) {
    return '';
  }

  const stringValue = String(value);

  // If the value contains commas, quotes, or newlines, wrap it in quotes
  if (stringValue.includes(',') || stringValue.includes('"') || stringValue.includes('\n') || stringValue.includes('\r')) {
    // Double up any quotes within the value
    return `"${stringValue.replace(/"/g, '""')}"`;
  }

  return stringValue;
}
