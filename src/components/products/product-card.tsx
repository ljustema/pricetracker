"use client";

import Link from "next/link";
import Image from "next/image";
import DeleteButton from "@/components/ui/delete-button";
import type { StockChange } from "@/lib/services/product-service"; // Import the shared type
import type { Competitor } from "@/lib/services/competitor-service"; // Import Competitor type
import { CompetitorPrice, getCompetitorPrice, type FormatPrice, type ListedProduct } from './competitor-price';
import { StockText } from "@/components/ui/stock-badge";

// Removed local CompetitorPrice and Product interfaces

interface ProductCardProps {
  product: ListedProduct;
  formatPrice: FormatPrice;
  competitors: Competitor[]; // Add competitors prop
  stockData?: Map<string, StockChange[]>; // Add stock data prop
  onDelete?: () => void;
}

export default function ProductCard({ product, competitors, stockData, onDelete, formatPrice }: ProductCardProps) {
  const offers = competitors.flatMap(competitor => {
    const price = getCompetitorPrice(product, competitor.id);
    return price === undefined ? [] : [{ competitor, price }];
  }).sort((a, b) => a.price - b.price);
  const stock = stockData?.get(product.id);
  const isLongName = product.name.length > 50;

  // The DeleteButton component already handles refreshing the router
  // This is just a pass-through for the parent component's onDelete callback
  const handleDelete = () => {
    if (onDelete) {
      onDelete();
    }
  };

  return (
    <div className="rounded-lg border border-gray-200 bg-white p-6 shadow-sm relative flex flex-col min-h-96">
      {/* Edit and Delete icons in top-right corner */}
      <div className="absolute top-2 right-2 flex space-x-1">
        <Link
          href={`/app-routes/products/${product.id}/edit`}
          className="rounded-md bg-gray-100 p-1 text-gray-600 hover:bg-gray-200 focus:outline-none focus:ring-2 focus:ring-gray-500 focus:ring-offset-2"
          aria-label="Edit"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="h-3 w-3"
            viewBox="0 0 20 20"
            fill="currentColor"
          >
            <path d="M13.586 3.586a2 2 0 112.828 2.828l-.793.793-2.828-2.828.793-.793zM11.379 5.793L3 14.172V17h2.828l8.38-8.379-2.83-2.828z" />
          </svg>
        </Link>
        <DeleteButton
          id={product.id}
          name={product.name}
          endpoint="/api/products"
          onDelete={handleDelete}
          size="sm"
        />
      </div>

      {/* Product name with full width and up to 3 lines */}
      <div className="mb-4">
        <h2
          className="text-lg font-semibold leading-5 break-words"
          style={{
            display: '-webkit-box',
            WebkitLineClamp: 3,
            WebkitBoxOrient: 'vertical' as const,
            overflow: 'hidden'
          }}
        >
          {product.name}
        </h2>
      </div>

      {/* Flexible content area that grows */}
      <div className="flex-grow">
        {product.image_url && (
          <div className="mb-4 w-full flex justify-center items-center rounded-md bg-white" style={{ height: isLongName ? '120px' : '160px' }}>
            <Image
              src={`/api/proxy-image?url=${encodeURIComponent(product.image_url)}`}
              alt={product.name}
              width={400}
              height={300}
              className="max-w-full max-h-full object-contain"
              unoptimized // Skip Next.js image optimization for external images
              onError={(e: React.SyntheticEvent<HTMLImageElement>) => {
                console.error(`Failed to load image via proxy: ${product.image_url}`);
                // Try direct image URL as fallback
                const imgElement = e.currentTarget;
                if (imgElement.src.includes('/api/proxy-image')) {
                  imgElement.src = product.image_url || '';
                } else {
                  console.error('Direct image load also failed, using placeholder');
                  // Fallback to a placeholder image
                  (e.target as HTMLImageElement).src = 'data:image/svg+xml;charset=UTF-8,%3Csvg%20width%3D%22400%22%20height%3D%22300%22%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2024%2024%22%20fill%3D%22%23ccc%22%3E%3Cpath%20d%3D%22M0%200h24v24H0V0z%22%20fill%3D%22none%22%2F%3E%3Cpath%20d%3D%22M19%205v14H5V5h14m0-2H5c-1.1%200-2%20.9-2%202v14c0%201.1.9%202%202%202h14c1.1%200%202-.9%202-2V5c0-1.1-.9-2-2-2zm-4.86%208.86l-3%203.87L9%2013.14%206%2017h12l-3.86-5.14z%22%2F%3E%3C%2Fsvg%3E';
                }
              }}
            />
          </div>
        )}
      </div>

      {/* Fixed position badges - always same distance from bottom */}
      <div className="mb-3 flex flex-wrap gap-2">
        {product.sku && (
          <span className="inline-flex items-center rounded-full bg-blue-100 px-2.5 py-0.5 text-xs font-medium text-blue-800 whitespace-nowrap">
            {product.sku}
          </span>
        )}
        {product.brand && (
          <span className="inline-flex items-center rounded-full bg-purple-100 px-2.5 py-0.5 text-xs font-medium text-purple-800 whitespace-nowrap">
            {product.brand}
          </span>
        )}

        <span
          className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ${
            product.is_active
              ? "bg-green-100 text-green-800"
              : "bg-red-100 text-red-800"
          }`}
        >
          {product.is_active ? "Active" : "Inactive"}
        </span>
      </div>

      <div className="mt-auto">
        <div className="flex justify-between items-center mb-2">
          <div>
            {product.our_retail_price ? (
              <span className="font-medium text-gray-900">
                Our Price: {formatPrice(product.our_retail_price)}
              </span>
            ) : (
              <span className="text-gray-500">No price set</span>
            )}
          </div>

          <Link
            href={`/app-routes/products/${product.id}`}
            className="rounded-md border border-indigo-300 bg-indigo-50 px-3 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2"
          >
            View Details
          </Link>
        </div>

        {offers.length > 0 && (
          <div className="mt-2 border-t border-gray-100 pt-2">
            <p className="text-xs font-medium text-gray-500">Competitor prices:</p>
            <ul className="mt-1 space-y-1">
              {offers.map(({ competitor, price }) => {
                const level = stock?.find(row => row.competitor_id === competitor.id);
                return (
                  <li key={competitor.id} className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="font-medium">{competitor.name}</span>
                      {level && (
                        <StockText
                          stockQuantity={level.current_stock_quantity ?? null}
                          stockStatus={level.current_stock_status ?? null}
                          availabilityDate={level.current_availability_date ?? null}
                          className="text-xs"
                        />
                      )}
                      {level?.current_stock_quantity != null && (
                        <span className="text-gray-500">({level.current_stock_quantity})</span>
                      )}
                    </div>
                    <CompetitorPrice
                      price={price}
                      ourPrice={product.our_retail_price}
                      verifiedAt={product.competitor_verified_at?.[competitor.id]}
                      formatPrice={formatPrice}
                    />
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
