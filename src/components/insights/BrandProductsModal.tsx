'use client';

import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { StockReport } from './BrandStockModal';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  brandName: string;
  filters: { competitorId: string; startDate: string; endDate: string };
}
export default function BrandProductsModal({ isOpen, onClose, brandName, filters }: Props) {
  const query = new URLSearchParams({
    competitor_id: filters.competitorId,
    start_date: filters.startDate,
    end_date: filters.endDate,
  }).toString();
  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] !max-w-[95vw] overflow-y-auto lg:!max-w-6xl">
        <DialogHeader>
          <DialogTitle>{brandName} · Estimated sales</DialogTitle>
          <p className="text-sm text-muted-foreground">
            {filters.startDate} – {filters.endDate} · Each competitor listing has a separate row. Product
            counts are unique.
          </p>
        </DialogHeader>
        {isOpen && (
          <StockReport
            key={brandName + query}
            view="sales-detail"
            path={'brands/' + encodeURIComponent(brandName) + '/products'}
            query={query}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
