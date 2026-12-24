# -*- coding: utf-8 -*-
"""
Homeroom Lighting Products Scraper for PriceTracker

This scraper collects lighting products from homeroom.se using their API.
It focuses specifically on products in the "belysning" (lighting) category.

STOCK TRACKING UPDATE (2025-06-25):
- Now extracts stock information from the API response
- Includes stock quantity, stock type, and availability status
- Provides structured stock data similar to other scrapers

IMPORTANT: Output one JSON object per product, per line (JSONL) to stdout.
This is required for compatibility with the PriceTracker worker and validation system.
"""

import json
import sys
import argparse
import traceback
import re
import math
import time
from typing import Dict, List, Any, Optional

# --- Logging Helper ---
def log_progress(message: str, phase: Optional[int] = None):
    """Prints a progress message to stderr."""
    if phase is not None:
        print(f"PROGRESS: Phase {phase}: {message}", file=sys.stderr, flush=True)
    else:
        print(f"PROGRESS: {message}", file=sys.stderr, flush=True)

def log_error(message: str, exc_info=False):
    """Prints an error message to stderr."""
    print(f"ERROR: {message}", file=sys.stderr, flush=True)
    if exc_info:
        print(traceback.format_exc(), file=sys.stderr, flush=True)

# --- Helper Functions ---
def listing_ean(value: Any) -> Optional[str]:
    """Mirror public.is_valid_ean. Homeroom SKU is a retailer ID, never a fallback."""
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        return None
    code = str(value).strip()
    if not re.fullmatch(r"[0-9]{8,13}", code):
        return None
    if len(code) in (8, 12, 13) and len(set(code)) == 1:
        return None
    return code


def fetch_all_pages_for_category(base_url: str, category: str = "belysning",
                                 max_pages: Optional[int] = None) -> List[Dict[str, Any]]:
    """pageupper is a result offset, not a page number. Never accept a truncated feed."""
    import requests
    from requests.adapters import HTTPAdapter
    from urllib3.util.retry import Retry

    articles = []
    position = 0
    page = 1
    with requests.Session() as session:
        retry = Retry(total=2, backoff_factor=1, status_forcelist=[500, 502, 503, 504],
                      allowed_methods=["GET"], respect_retry_after_header=False)
        session.mount("https://", HTTPAdapter(max_retries=retry))
        session.headers.update({"Accept": "application/json", "Accept-Language": "sv-SE",
                                "User-Agent": "PriceTracker/1.0 (Ljustema; price collection)"})
        while True:
            if page > 1:
                time.sleep(0.35)
            response = session.get(base_url, params={"category": category, "page": page}, timeout=30)
            response.raise_for_status()
            data = response.json()
            items = data.get("articles")
            count = data.get("count") or {}
            upper = int(count.get("pageupper", 0))
            total = int(count.get("total", 0))
            # The last page reports pagelower = total - page size even on
            # short pages. Check continuity by counting actual returned items.
            if (not isinstance(items, list) or not items or total <= 0 or upper <= position
                    or upper > total or upper - position != len(items)):
                raise ValueError(f"Incomplete Homeroom response on page {page}")
            articles.extend(items)
            position = upper
            log_progress(f"Fetched page {page}, position {position}/{total}", phase=1)
            if position >= total or (max_pages and page >= max_pages):
                return articles
            page += 1


# --- Core Scraper Functions ---
def get_metadata() -> Dict[str, Any]:
    """Returns metadata about the scraper."""
    metadata = {
        "name": "Homeroom Lighting Products Scraper",
        "version": "1.0.1",
        "description": "Collects lighting products from homeroom.se using their API",
        "target_url": "https://www.homeroom.se/belysning",
        "required_libraries": ["requests", "urllib3"],
        "collection_strategy": "api"
    }
    return metadata

def scrape(context: Dict[str, Any]):
    """Main scraping function that collects lighting products from Homeroom API."""
    log_progress("Scrape function started.")

    # --- Import required libraries ---
    try:
        import requests
    except ImportError as e:
        log_error(f"Failed to import required libraries: {e}. Ensure they are listed in get_metadata().")
        sys.exit(1)

    # --- Extract context variables ---
    is_test_run = context.get('is_test_run', False)
    is_validation = context.get('is_validation', False)
    limit_urls = context.get('limit_urls')
    filter_by_active_brands = context.get('filter_by_active_brands', False)
    active_brand_names = set(context.get('active_brand_names', [])) if filter_by_active_brands else None
    scrape_only_own_products = context.get('scrape_only_own_products', False)
    own_product_eans = set(context.get('own_product_eans', [])) if scrape_only_own_products else None

    # --- PHASE 1: API Data Collection ---
    base_url = "https://www.homeroom.se/api/es/articles/"
    log_progress(f"Starting API data collection from: {base_url}", phase=1)

    # For validation/test runs, limit the number of pages to fetch
    max_pages = None
    if is_validation or is_test_run:
        max_pages = limit_urls if limit_urls else 5  # Default to 5 pages for validation
        log_progress(f"Validation/test mode: limiting to {max_pages} pages", phase=1)

    # Collect lighting products from the API
    all_products = fetch_all_pages_for_category(base_url, "belysning", max_pages)

    log_progress(f"API collection completed. Raw products count: {len(all_products) if all_products else 0}", phase=1)

    if not all_products:
        log_error("No products found from API")
        sys.exit(1)

    log_progress(f"Found {len(all_products)} total products from API", phase=1)

    # Remove duplicates based on SKU
    unique_products = {}
    products_without_sku = []

    for product in all_products:
        sku = product.get('sku')
        if sku:
            if sku not in unique_products:
                unique_products[sku] = product
        else:
            # Keep products without SKU (they'll be identified by EAN)
            products_without_sku.append(product)

    product_list = list(unique_products.values()) + products_without_sku
    log_progress(f"After deduplication: {len(product_list)} unique products (with SKU: {len(unique_products)}, without SKU: {len(products_without_sku)})", phase=1)

    # --- PHASE 2: Product Processing ---
    log_progress("Starting Phase 2: Product Processing...", phase=2)
    log_progress(f"Products to process: {len(product_list)}", phase=2)

    if is_test_run:
        log_progress("Test run detected, limiting to 20 products.", phase=2)
        product_list = product_list[:20]
        log_progress(f"After test run limit: {len(product_list)} products", phase=2)

    product_count = 0
    missing_identifier = 0
    limit_products = context.get('limit_products')
    total_products = len(product_list)

    log_progress(f"Final product count to process: {total_products}, limit_products: {limit_products}", phase=2)

    for i, product in enumerate(product_list):
        # Apply limit only if it's explicitly set (not None)
        if limit_products is not None and product_count >= limit_products:
            log_progress(f"Reached product limit ({limit_products}), stopping.", phase=2)
            break

        try:
            # Report progress
            if (i + 1) % 100 == 0 or i + 1 == total_products:
                log_progress(f'Processing product {i+1}/{total_products}', phase=2)

            # Extract product data
            name = product.get('name', '')
            price = product.get('currentPrice')
            # Don't use Homeroom's internal SKU - let the system match by EAN instead
            # The API only provides Homeroom's internal product ID, not manufacturer SKU
            sku = None  # Will rely on EAN for product matching
            brand = product.get('subBrand') or product.get('brand', '')
            ean = listing_ean(product.get('ean'))
            if not ean:
                missing_identifier += 1
                continue
            url = product.get('url', '')

            # Extract image URL from imageFront object
            image_url = ''
            if 'imageFront' in product and isinstance(product['imageFront'], dict):
                # Use detail image for best quality, fallback to card, then thumb
                image_front = product['imageFront']
                if 'detail' in image_front:
                    image_url = image_front['detail'].replace('{size}', '800')  # Use 800px width
                elif 'card' in image_front:
                    image_url = image_front['card'].replace('{size}', '400')
                elif 'thumb' in image_front:
                    image_url = image_front['thumb'].replace('{size}', '200')

            # Extract stock information
            stock_quantity = product.get('stockQuantity')
            stock_type = product.get('stockType', 0)
            in_stock = product.get('inStock')
            is_available = in_stock is True and (stock_quantity is None or stock_quantity > 0)

            # Build stock data structure similar to Lampan scraper
            stock_data = {
                "quantity": stock_quantity if isinstance(stock_quantity, int) and stock_quantity >= 0 else None,
                "status": None if in_stock is None else ("I lager" if in_stock else "Slut i lager"),
                "availability_date": None,
                "total_stock": stock_quantity,
                "combinations_stock": None,  # Homeroom doesn't have product variants like Lampan
                "raw_data": {
                    "stockType": stock_type,
                    "inStock": in_stock,
                    "stockQuantity": stock_quantity,
                    "source": "homeroom_api"
                }
            }

            # Convert price to float if it's a string
            if isinstance(price, str):
                try:
                    price = float(price.replace(',', '.'))
                except (ValueError, AttributeError):
                    price = None

            # Skip products without essential data (name and price are required, SKU is optional)
            if (not isinstance(name, str) or not name.strip() or isinstance(price, bool)
                    or not isinstance(price, (float, int)) or not math.isfinite(price) or price <= 0
                    or (product.get('currencyCode') or product.get('currency') or 'SEK') != 'SEK'):
                log_progress(f"Skipping product due to missing essential data: name='{name}', price={price}")
                continue

            # Build the full URL if it's relative
            if url and not url.startswith('http'):
                url = f"https://www.homeroom.se{url}"

            product_data = {
                "name": name,
                "competitor_price": price,
                "currency_code": "SEK",
                "competitor_url": url,
                "image_url": image_url,
                "sku": sku,
                "brand": brand,
                "ean": ean,
                "is_available": is_available,
                "stock_data": stock_data,
                "raw_data": {
                    "eprelId": product.get('eprelId')
                }
            }

            # --- Filtering Logic ---
            # Filter by active brand
            if filter_by_active_brands and brand and brand not in active_brand_names:
                log_progress(f"Skipping product (inactive brand): {name} ({brand})")
                continue

            if scrape_only_own_products and ean not in own_product_eans:
                continue

            print(json.dumps(product_data, ensure_ascii=True, separators=(',', ':'), allow_nan=False), flush=True)
            product_count += 1
        except Exception as e:
            log_error(f"Unexpected error processing product {i+1}: {e}", exc_info=True)
            raise

    log_progress(f"Accepted {product_count} products; skipped {missing_identifier} without usable EAN.", phase=2)
    if product_count == 0:
        raise ValueError("No matching Homeroom products with valid prices and identifiers")


if __name__ == '__main__':
    try:
        parser = argparse.ArgumentParser(description='PriceTracker Homeroom Lighting Scraper')
        parser.add_argument('command', choices=['metadata', 'scrape'], help='Command to execute')
        parser.add_argument('--context', type=str, help='JSON string containing execution context for scrape command')
        parser.add_argument('--validate', action='store_true', help='Run in validation mode')
        parser.add_argument('--limit-urls', type=int, default=10, help='Limit number of URLs to process in validation mode')
        parser.add_argument('--limit-products', type=int, default=10, help='Limit number of products to return in validation mode')

        args = parser.parse_args()

        if args.command == 'metadata':
            try:
                metadata = get_metadata()
                print(json.dumps(metadata), flush=True)
            except Exception as e:
                log_error(f"Error generating metadata: {e}", exc_info=True)
                sys.exit(1)
        elif args.command == 'scrape':
            try:
                # Handle validation mode without context
                if args.validate and not args.context:
                    context_data = {
                        'is_validation': True,
                        'is_test_run': True,
                        'limit_urls': args.limit_urls,
                        'limit_products': args.limit_products,
                        'run_id': 'validation-run'
                    }
                elif args.context:
                    context_data = json.loads(args.context)
                    # Add validation flags if present
                    if args.validate:
                        context_data['is_validation'] = True
                        context_data['limit_urls'] = args.limit_urls
                        context_data['limit_products'] = args.limit_products
                else:
                    log_error("Missing --context argument for scrape command")
                    sys.exit(1)
                scrape(context_data)
            except json.JSONDecodeError as e:
                log_error(f"Failed to decode context JSON: {e}")
                sys.exit(1)
            except Exception as e:
                log_error(f"Unhandled error during scrape execution: {e}", exc_info=True)
                sys.exit(1)
    except Exception as main_exception:
        log_error(f"Unhandled top-level error in script: {main_exception}", exc_info=True)
        sys.exit(1)
