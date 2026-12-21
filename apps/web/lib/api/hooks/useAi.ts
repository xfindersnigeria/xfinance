import { useQuery } from "@tanstack/react-query";
import { apiClient } from "@/lib/api/client";

/** Whether AI-assisted import (column matching, PDF reading) is configured on the server */
export function useAiEnabled() {
  const { data } = useQuery({
    queryKey: ["ai", "status"],
    queryFn: () => apiClient<{ enabled: boolean }>("ai/status", { method: "GET" }),
    staleTime: 10 * 60 * 1000,
    retry: false,
  });
  return data?.enabled === true;
}
