import { Badge } from "@/components/ui/badge";
import { Column } from "@/components/local/custom/custom-table";
import { Check, Eye } from "lucide-react";
import { Button } from "@/components/ui/button";

/** What the entry moves: the total of its debit side (equal to its credit side) */
export const journalAmount = (row: any): number =>
  Math.round(((row?.lines as any[]) ?? []).reduce((s, l) => s + (Number(l?.debit) || 0), 0) * 100) / 100;

export const getManualJournalColumns = (
  onPostClick?: (journalId: string) => void,
  onViewClick?: (journalId: string) => void,
  formatAmount: (n: number) => string = (n) => String(n),
): Column<any>[] => [
  {
    key: "reference",
    title: "Entry #",
    className: "text-xs font-medium",
    render: (value) => (
      <span className="text-gray-900 font-semibold">{value || "-"}</span>
    ),
  },
  {
    key: "date",
    title: "Date",
    className: "text-xs",
    render: (value) => {
      if (!value) return <span>-</span>;
      try {
        return <span className="text-gray-700">{new Date(value).toLocaleDateString()}</span>;
      } catch {
        return <span className="text-gray-700">{value}</span>;
      }
    },
  },
  {
    key: "createdAt",
    title: "Posted on",
    className: "text-xs",
    render: (value) => {
      if (!value) return <span>-</span>;
      const d = new Date(value);
      return (
        <span className="text-gray-700">
          {isNaN(d.getTime()) ? "-" : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
        </span>
      );
    },
  },
  {
    key: "description",
    title: "Description",
    className: "text-xs",
    render: (value) => (
      <span className="text-gray-700 line-clamp-2">{value || "-"}</span>
    ),
  },
  {
    key: "lines",
    title: "Amount",
    className: "text-xs text-right whitespace-nowrap font-medium",
    searchable: false,
    render: (_, row) => <span className="text-gray-900">{formatAmount(journalAmount(row))}</span>,
  },
  {
    key: "status",
    title: "Status",
    className: "text-xs",
    render: (value) => {
      if (value === "Active" || value === "Posted") {
        return (
          <Badge className="bg-green-100 text-green-700 px-3 py-1 rounded-full font-medium">
            Posted
          </Badge>
        );
      }
      if (value === "Reversed") {
        return (
          <Badge className="bg-orange-100 text-orange-700 px-3 py-1 rounded-full font-medium">
            Reversed
          </Badge>
        );
      }
      if (value === "Draft") {
        return (
          <Badge className="bg-yellow-100 text-yellow-700 px-3 py-1 rounded-full font-medium">
            Draft
          </Badge>
        );
      }
      return (
        <Badge className="bg-gray-100 text-gray-700 px-3 py-1 rounded-full font-medium">
          {value}
        </Badge>
      );
    },
  },
  {
    key: "actions",
    title: "Actions",
    className: "w-24 text-xs",
    render: (_, row) => (
      <div className="flex gap-2 items-center">
        <Button
          variant="ghost"
          size="icon"
          onClick={() => onViewClick?.(row.id)}
          title="View legs"
        >
          <Eye className="w-4 h-4" />
        </Button>
        {row.status === "Draft" ? (
          <Button
            variant="ghost"
            size="icon"
            className="hover:bg-green-100 text-green-600"
            onClick={() => onPostClick?.(row.id)}
            title="Post Journal"
          >
            <Check className="w-4 h-4" />
          </Button>
        ):null}
      </div>
    ),
    searchable: false,
  },
];

export const manualJournalColumns = getManualJournalColumns();