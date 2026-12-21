"use client";

import * as React from "react";
import { startTransition } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Entity } from "@/lib/types";
import { useSessionStore } from "@/lib/store/session";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";
import {
  useImpersonateEntity,
  useRefreshWhoami,
} from "@/lib/api/hooks/useAuth";
import { toast } from "sonner";
import { Check, ChevronsUpDown, Loader2 } from "lucide-react";

interface EntitySwitcherProps {
  entities: Array<Pick<Entity, "id" | "name">>;
  isLoading: boolean;
}

export function EntitySwitcher({ entities, isLoading }: EntitySwitcherProps) {
  const router = useRouter();
  const queryClient = useQueryClient();

  // Use whoami.context.entityId as the source of truth — it is always set to the
  // effective entity (own or impersonated), unlike state.entity which is null
  // until the first explicit entity switch in a session.
  const currentEntityId = useSessionStore(
    (state) => state.whoami?.context?.entityId,
  );
  const setImpersonatedEntity = useSessionStore(
    (state) => state.setImpersonatedEntity,
  );
  const refreshWhoami = useRefreshWhoami();

  // isSwitching covers the full async window: API call + refreshWhoami + cache bust
  const [isSwitching, setIsSwitching] = React.useState(false);
  const [open, setOpen] = React.useState(false);
  const currentEntity = entities.find((e) => e.id === currentEntityId);

  const { mutate: impersonateEntity } = useImpersonateEntity({
    onSuccess: async (data, variables) => {
      setImpersonatedEntity(data?.entityId || variables.entityId);
      try {
        await refreshWhoami();
        await queryClient.invalidateQueries();
        startTransition(() => {
          router.replace("/dashboard");
        });
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : "Failed to refresh session context.",
        );
      } finally {
        setIsSwitching(false);
      }
    },
    onError: (error) => {
      setIsSwitching(false);
      toast.error(error.message || "Failed to switch entity view.");
    },
  });

  const handleValueChange = (entityId: string) => {
    const entity = entities.find((e) => e.id === entityId);
    if (entity && entity.id !== currentEntityId) {
      setIsSwitching(true);
      impersonateEntity({ entityId: entity.id, entityName: entity.name });
    }
  };

  if (isLoading) {
    return (
      <div className="px-2 py-1">
        <div className="h-9 w-full animate-pulse rounded-md bg-gray-200" />
      </div>
    );
  }

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton size="lg" className="w-full">
          <div className="w-full px-0 relative">
            <Popover open={open} onOpenChange={setOpen}>
              <PopoverTrigger asChild>
                <Button
                  variant="outline"
                  role="combobox"
                  aria-expanded={open}
                  disabled={isSwitching || entities.length === 0}
                  className="w-full justify-between font-normal"
                >
                  <span className="truncate">
                    {currentEntity?.name ?? "Select an entity..."}
                  </span>
                  <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                </Button>
              </PopoverTrigger>
              <PopoverContent
                align="start"
                className="w-[--radix-popover-trigger-width] min-w-64 p-0"
              >
                <Command>
                  <CommandInput placeholder="Search entities..." />
                  <CommandList className="max-h-72 overflow-y-auto">
                    <CommandEmpty>No entity found.</CommandEmpty>
                    <CommandGroup>
                      {entities.map((entity) => (
                        <CommandItem
                          key={entity.id}
                          // id keeps the cmdk value unique when two entities share a name
                          value={`${entity.name} ${entity.id}`}
                          onSelect={() => {
                            setOpen(false);
                            handleValueChange(entity.id);
                          }}
                        >
                          <span className="truncate">{entity.name}</span>
                          {entity.id === currentEntityId && (
                            <Check className="ml-auto h-4 w-4 shrink-0" />
                          )}
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  </CommandList>
                </Command>
              </PopoverContent>
            </Popover>

            {isSwitching && (
              <div className="absolute inset-0 flex items-center justify-center rounded-md bg-background/60 backdrop-blur-[1px]">
                <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
              </div>
            )}
          </div>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
