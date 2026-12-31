/**
 * Optional features the server has turned on (environment settings).
 * Undefined until loaded.
 */

import { useQuery } from '@tanstack/react-query';
import { server } from '@/lib/api';

export function useFeatures() {
  const { data } = useQuery({
    queryKey: ['server-status'],
    queryFn: server.getStatus,
    staleTime: 5 * 60 * 1000,
  });
  return data?.features;
}
