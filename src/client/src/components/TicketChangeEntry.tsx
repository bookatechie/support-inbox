/**
 * TicketChangeEntry - Shows a ticket change inline in the messages timeline
 * Displays as a system message showing what changed and who changed it
 */

import React from 'react';
import type { TicketHistoryEntry } from '@/types';
import { Settings, User as UserIcon, Clock } from 'lucide-react';
import { STATUS_LABELS, PRIORITY_LABELS } from '@/lib/constants';
import { formatLongDay, formatMessageDate } from '@/lib/formatters';

interface Props {
  entry: TicketHistoryEntry;
  users: Record<number, string>;
}

// Human-readable field names
const FIELD_LABELS: Record<string, string> = {
  status: 'status',
  priority: 'priority',
  assignee_id: 'assignee',
  customer_email: 'customer email',
  customer_name: 'customer name',
  follow_up_at: 'follow-up',
  tag: 'tag',
};

export function TicketChangeEntry({ entry, users }: Props) {
  const formatValue = (fieldName: string, value: string | null): string => {
    if (value === null || value === 'null') return 'None';

    if (fieldName === 'status') {
      return STATUS_LABELS[value as keyof typeof STATUS_LABELS] || value;
    }
    if (fieldName === 'priority') {
      return PRIORITY_LABELS[value as keyof typeof PRIORITY_LABELS] || value;
    }
    if (fieldName === 'follow_up_at') {
      const date = new Date(value);
      // A calendar day stored as midnight UTC: noon keeps it on that day in local time
      return isNaN(date.getTime()) ? value : formatLongDay(`${date.toISOString().slice(0, 10)}T12:00:00`);
    }
    if (fieldName === 'assignee_id') {
      return users[Number(value)] || `User #${value}`;
    }
    return value;
  };


  // An AI agent's work is marked with its name (notes: "via <agent>")
  const via = entry.change_source === 'api' && entry.notes?.startsWith('via ') ? ` ${entry.notes}` : '';
  const fieldLabel = FIELD_LABELS[entry.field_name] || entry.field_name;
  const oldValue = formatValue(entry.field_name, entry.old_value);
  const newValue = formatValue(entry.field_name, entry.new_value);

  return (
    <div className="flex items-center justify-center my-6">
      <div className="flex items-center gap-2 px-4 py-2 bg-muted/50 border border-border rounded-full text-sm text-muted-foreground">
        <Settings className="w-3.5 h-3.5" />
        <span>
          <span className="font-medium">{entry.changed_by_name || entry.changed_by_email}</span>
          {via}
          {entry.field_name === 'reply' ? (
            ' sent a reply'
          ) : (
            <>
              {' changed '}
              <span className="font-medium">{fieldLabel}</span>
              {' from '}
              <span className="font-mono text-xs px-1.5 py-0.5 bg-background rounded">{oldValue}</span>
              {' to '}
              <span className="font-mono text-xs px-1.5 py-0.5 bg-background rounded font-semibold">{newValue}</span>
            </>
          )}
        </span>
        <span className="text-xs opacity-70">•</span>
        <Clock className="w-3 h-3" />
        <span className="text-xs">{formatMessageDate(entry.changed_at)}</span>
      </div>
    </div>
  );
}
