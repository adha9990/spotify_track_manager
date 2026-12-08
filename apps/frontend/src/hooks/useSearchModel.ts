import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SearchModelId } from "@stm/shared";
import { getSearchModelStatus, installSearchModel } from "../api/client";

export function useSearchModel(id: SearchModelId, enabled = true) {
  const client = useQueryClient();
  const modelKey = ["search-model", id] as const;
  const installKey = ["install-search-model", id] as const;
  const status = useQuery({
    queryKey: modelKey,
    queryFn: ({ signal }) => getSearchModelStatus(id, signal),
    enabled, staleTime: 10_000, retry: false,
    refetchInterval: ({ state }) => state.data?.state === "installing" ? 750 : false,
  });
  const install = useMutation({
    mutationKey: installKey, mutationFn: () => installSearchModel(id), retry: false, networkMode: "always",
    onSuccess: async (next) => {
      await client.cancelQueries({ queryKey: modelKey });
      client.setQueryData(modelKey, next);
    },
    // A lost reply can still mean the server accepted the installation. Check with GET.
    onError: () => client.invalidateQueries({ queryKey: modelKey }),
  });
  const submitting = useIsMutating({ mutationKey: installKey }) > 0;
  function requestInstall() {
    if (status.isError || (status.data?.state !== "absent" && status.data?.state !== "error")) return;
    if (client.isMutating({ mutationKey: installKey }) === 0) install.mutate();
  }
  return { id, status, ready: status.isSuccess && status.data.state === "installed",
    submitting, installError: install.isError, requestInstall };
}
