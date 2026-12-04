import {
  DEFAULT_HYDRODYNAMICS,
  normalizeHydrodynamics,
  type Position,
  type WaterHydrodynamics,
} from "./sample-surface";

export const WATER_REGIONS_KEY = "microdroplet.water-regions.v1";

export interface SavedWaterRegion {
  id: string;
  name: string;
  polygon: Position[];
  hydrodynamics: WaterHydrodynamics;
  updatedAt: string;
}

export interface WaterRegionState {
  version: 1;
  activeId: string | null;
  regions: SavedWaterRegion[];
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

const EMPTY_STATE: WaterRegionState = { version: 1, activeId: null, regions: [] };

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function validPosition(value: unknown): value is Position {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Position;
  return typeof candidate.lat === "number" && Number.isFinite(candidate.lat)
    && Math.abs(candidate.lat) <= 90
    && typeof candidate.lng === "number" && Number.isFinite(candidate.lng)
    && Math.abs(candidate.lng) <= 180;
}

function sanitizeRegion(value: unknown): SavedWaterRegion | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<SavedWaterRegion>;
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  if (typeof raw.name !== "string" || !raw.name.trim()) return null;
  if (!Array.isArray(raw.polygon)) return null;
  const polygon = raw.polygon.filter(validPosition).map(p => ({ lat: p.lat, lng: p.lng }));
  if (polygon.length < 3) return null;
  return {
    id: raw.id,
    name: raw.name.trim(),
    polygon,
    hydrodynamics: normalizeHydrodynamics(raw.hydrodynamics),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
  };
}

export function loadWaterRegions(storage: StorageLike | null = defaultStorage()): WaterRegionState {
  if (!storage) return { ...EMPTY_STATE, regions: [] };
  try {
    const raw = storage.getItem(WATER_REGIONS_KEY);
    if (!raw) return { ...EMPTY_STATE, regions: [] };
    const parsed = JSON.parse(raw) as Partial<WaterRegionState>;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.regions)) {
      return { ...EMPTY_STATE, regions: [] };
    }
    const regions = parsed.regions.flatMap(item => {
      const region = sanitizeRegion(item);
      return region ? [region] : [];
    });
    const activeId = typeof parsed.activeId === "string" && regions.some(r => r.id === parsed.activeId)
      ? parsed.activeId
      : regions[0]?.id ?? null;
    return { version: 1, activeId, regions };
  } catch {
    return { ...EMPTY_STATE, regions: [] };
  }
}

export function saveWaterRegions(state: WaterRegionState, storage: StorageLike | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(WATER_REGIONS_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

function nextRegionName(regions: SavedWaterRegion[]): string {
  const existing = new Set(regions.map(r => r.name));
  let index = regions.length + 1;
  while (existing.has(`水域 ${index}`)) index += 1;
  return `水域 ${index}`;
}

export function createWaterRegion(
  state: WaterRegionState,
  input: { name?: string; polygon: Position[]; hydrodynamics?: Partial<WaterHydrodynamics> },
): WaterRegionState {
  const name = input.name?.trim() || nextRegionName(state.regions);
  const region: SavedWaterRegion = {
    id: crypto.randomUUID(),
    name,
    polygon: input.polygon.map(p => ({ lat: p.lat, lng: p.lng })),
    hydrodynamics: normalizeHydrodynamics({ ...DEFAULT_HYDRODYNAMICS, ...input.hydrodynamics }),
    updatedAt: new Date().toISOString(),
  };
  return {
    version: 1,
    activeId: region.id,
    regions: [...state.regions, region],
  };
}

export function updateWaterRegion(
  state: WaterRegionState,
  id: string,
  patch: { name?: string; polygon?: Position[]; hydrodynamics?: Partial<WaterHydrodynamics> },
): WaterRegionState {
  let changed = false;
  const regions = state.regions.map(region => {
    if (region.id !== id) return region;
    changed = true;
    return {
      ...region,
      name: patch.name !== undefined ? (patch.name.trim() || region.name) : region.name,
      polygon: patch.polygon !== undefined ? patch.polygon.map(p => ({ lat: p.lat, lng: p.lng })) : region.polygon,
      hydrodynamics: patch.hydrodynamics !== undefined
        ? normalizeHydrodynamics({ ...region.hydrodynamics, ...patch.hydrodynamics })
        : region.hydrodynamics,
      updatedAt: new Date().toISOString(),
    };
  });
  return changed ? { ...state, regions } : state;
}

export function removeWaterRegion(state: WaterRegionState, id: string): WaterRegionState {
  const regions = state.regions.filter(region => region.id !== id);
  const activeId = state.activeId === id ? (regions[0]?.id ?? null) : state.activeId;
  return { version: 1, activeId, regions };
}

export function selectWaterRegion(state: WaterRegionState, id: string | null): WaterRegionState {
  if (id === null) return { ...state, activeId: null };
  if (!state.regions.some(region => region.id === id)) return state;
  return { ...state, activeId: id };
}
