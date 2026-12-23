export interface MarginProduct {
  id: string;
  name: string;
  brand: string | null;
  sku: string | null;
  ean: string | null;
  price: number;
  cost: number;
  lowest: number | null;
  imported: string | null;
  supplier: string | null;
  quote_date: string | null;
}

export interface MarginReport {
  total: number;
  currency: string;
  products: MarginProduct[];
}

// Both price columns include VAT. Costs exclude VAT. The target price
// rounds up to the nearest whole unit to match Ljustema's retail precision.
export function calculateMargin(price: number, cost: number, vat: number, target: number) {
  if (![price, cost, vat, target].every(Number.isFinite) || price <= 0 || cost <= 0 ||
    vat < 0 || vat > 100 || target < 0 || target >= 100) return null;
  const net = price * 100 / (100 + vat);
  const grossProfit = net - cost;
  const margin = 100 * grossProfit / net;
  const minimum = Math.ceil(cost * (100 + vat) / (100 - target) - 1e-9);
  return { grossProfit, margin, minimum, below: margin + 1e-9 < target };
}
