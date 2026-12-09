import { requestJson } from '@/api/client';
import { normalizePageLayout, type LayoutTargetKey, type PageLayoutConfig } from '@/lib/page-layout';
import useSWR, { mutate } from 'swr';

export const PANEL_LAYOUTS_KEY = '/api/admin/panel-layouts';

export interface PanelLayoutsResponse {
  layouts: Record<string, PageLayoutConfig>;
}

function parseLayoutsResponse(data: unknown): Record<string, PageLayoutConfig> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Invalid panel layouts response');
  }
  const layouts = (data as { layouts?: unknown }).layouts;
  if (!layouts || typeof layouts !== 'object' || Array.isArray(layouts)) {
    throw new Error('Invalid panel layouts payload');
  }
  return layouts as Record<string, PageLayoutConfig>;
}

export async function readPanelLayouts(): Promise<PanelLayoutsResponse> {
  const data = await requestJson<unknown>(PANEL_LAYOUTS_KEY);
  return { layouts: parseLayoutsResponse(data) };
}

export function usePanelLayouts() {
  return useSWR<PanelLayoutsResponse>(PANEL_LAYOUTS_KEY, readPanelLayouts, {
    revalidateOnFocus: false,
    shouldRetryOnError: false,
  });
}

export function usePanelLayout(panelKey: LayoutTargetKey): PageLayoutConfig {
  const { data } = usePanelLayouts();
  return normalizePageLayout(panelKey, data?.layouts?.[panelKey]);
}

export async function savePanelLayout(
  panelKey: string,
  layout: PageLayoutConfig,
): Promise<PanelLayoutsResponse> {
  const { layouts: latest } = await readPanelLayouts();
  const merged: Record<string, PageLayoutConfig> = { ...latest, [panelKey]: layout };
  const response = await requestJson<unknown>(PANEL_LAYOUTS_KEY, {
    method: 'PUT',
    body: JSON.stringify({ layouts: merged }),
  });
  const nextLayouts = parseLayoutsResponse(response);
  await mutate(PANEL_LAYOUTS_KEY, { layouts: nextLayouts }, false);
  return { layouts: nextLayouts };
}
