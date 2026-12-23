"use client";

interface PaginationSizeSelectorProps {
  currentSize: number;
  onSizeChange: (newSize: number) => void;
}

export default function PaginationSizeSelector({ currentSize, onSizeChange }: PaginationSizeSelectorProps) {
  const sizeOptions = [16, 32, 64];

  return (
    <div className="flex items-center space-x-2">
      <span className="text-sm text-gray-700">Show:</span>
      <select
        value={currentSize}
        onChange={(e) => onSizeChange(Number(e.target.value))}
        className="rounded-md border-gray-300 py-1 pl-2 pr-8 text-sm focus:border-indigo-500 focus:outline-none focus:ring-indigo-500"
      >
        {sizeOptions.map((size) => (
          <option key={size} value={size}>
            {size}
          </option>
        ))}
      </select>
      <span className="text-sm text-gray-700">per page</span>
    </div>
  );
}
