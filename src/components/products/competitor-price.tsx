import type { Product } from '@/lib/services/product-service';

export type ListedProduct = Product & { competitor_verified_at?: Record<string, string> };
export type FormatPrice = (price: number | string | null | undefined) => string;

export function priceAge(timestamp: string | undefined, now = Date.now()) {
  const age = timestamp ? now - Date.parse(timestamp) : NaN;
  if (!Number.isFinite(age) || age < 0) return 'unverified';
  return age > 72 * 60 * 60 * 1000 ? 'stale' : 'fresh';
}

export function getCompetitorPrice(product: ListedProduct, id: string) {
  const price = Number(product.competitor_prices?.[id]);
  return Number.isFinite(price) && price > 0 ? price : undefined;
}

export function CompetitorPrice({
  price, ourPrice, verifiedAt, formatPrice,
}: { price: number; ourPrice: number | null; verifiedAt?: string; formatPrice: FormatPrice }) {
  const age = priceAge(verifiedAt);
  const color = age !== 'fresh' || !ourPrice || price === ourPrice
    ? 'text-gray-600' : price < ourPrice ? 'text-red-600' : 'text-green-600';
  return (
    <span className={`text-right font-medium ${color}`}
      title={verifiedAt ? `Verified ${new Date(verifiedAt).toLocaleString()}` : 'No matching price observation'}>
      {formatPrice(price)}
      {age !== 'fresh' && (
        <span className="block text-xs text-amber-700">{age === 'stale' ? 'Over 72 h old' : 'Unverified'}</span>
      )}
    </span>
  );
}
