/**
 * Script metadata queries.
 * The records are PocketBase-shaped but come from the catalog file that the
 * build-catalog workflow publishes, because the PocketBase API of the
 * community website no longer answers anonymous requests.
 */
import { env } from "~/env.js";
import type {
  ScriptAppVar,
  ScriptArchitecture,
  ScriptPlatform,
} from "~/types/script";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PBCategory {
  id: string;
  name: string;
  description: string;
  icon: string;
  sort_order?: number;
}

export interface PBScriptType {
  id: string;
  type: string; // "ct", "vm", "pve", "addon", "turnkey"
}

export interface PBInstallMethod {
  type: string; // "default", "alpine", etc.
  script?: string; // e.g. "ct/adguard.sh" – present in local JSON scripts, absent in PocketBase records
  resources: {
    cpu: number;
    ram: number;
    hdd: number;
    os: string;
    version: string;
  };
  config_path?: string;
}

export interface PBNote {
  text: string;
  type: string; // "info", "warning", "danger"
}

/** Lightweight card for listing – no install methods / notes. */
export interface PBScriptCard {
  id: string;
  name: string;
  slug: string;
  description: string;
  logo: string | null;
  /** Type slug resolved from the expanded type relation. */
  type: string;
  updateable: boolean;
  privileged: boolean;
  port: number | null;
  website: string | null;
  documentation: string | null;
  is_dev: boolean;
  architectures: ScriptArchitecture[];
  platforms: ScriptPlatform[];
  is_disabled: boolean;
  is_deleted: boolean;
  script_created: string;
  script_updated: string;
  categories: PBCategory[];
}

/** Full script record including install methods and notes. */
export interface PBScript extends PBScriptCard {
  default_user: string | null;
  default_passwd: string | null;
  install_methods: PBInstallMethod[];
  notes: PBNote[];
  version: string | null;
  repository: string | null;
  app_vars: ScriptAppVar[];
  execute_in: string[];
  github_data: Record<string, unknown> | null;
  deleted_message: string | null;
  disable_message: string | null;
  last_update_commit: string | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Extract the type slug from the expand.type object or fall back to the raw field. */
function resolveTypeSlug(record: Record<string, unknown>): string {
  const expand = record.expand as Record<string, unknown> | undefined;
  const expandedType = expand?.type as Record<string, unknown> | undefined;
  if (expandedType?.type && typeof expandedType.type === "string") {
    return expandedType.type;
  }
  // Raw field may be a relation ID string – treat as unknown type
  return typeof record.type === "string" ? record.type : "ct";
}

function resolveCategories(record: Record<string, unknown>): PBCategory[] {
  const expand = record.expand as Record<string, unknown> | undefined;
  const cats = expand?.categories;
  if (Array.isArray(cats)) {
    return cats as PBCategory[];
  }
  return [];
}

function parseJsonField<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function toCard(record: Record<string, unknown>): PBScriptCard {
  const architectures = parseJsonField<ScriptArchitecture>(
    record.architectures,
  ).filter(
    (architecture) => architecture === "amd64" || architecture === "arm64",
  );
  const platforms = parseJsonField<ScriptPlatform>(record.platforms).filter(
    (platform) => platform === "pve" || platform === "incus",
  );

  return {
    id: record.id as string,
    name: (record.name as string) ?? "",
    slug: (record.slug as string) ?? "",
    description: (record.description as string) ?? "",
    logo: (record.logo as string | null) ?? null,
    type: resolveTypeSlug(record),
    updateable: Boolean(record.updateable),
    privileged: Boolean(record.privileged),
    port: (record.port as number | null) ?? null,
    website: (record.website as string | null) ?? null,
    documentation: (record.documentation as string | null) ?? null,
    is_dev: Boolean(record.is_dev),
    architectures,
    platforms,
    is_disabled: Boolean(record.is_disabled),
    is_deleted: Boolean(record.is_deleted),
    script_created: (record.script_created as string) ?? "",
    script_updated: (record.script_updated as string) ?? "",
    categories: resolveCategories(record),
  };
}

function toScript(record: Record<string, unknown>): PBScript {
  const installMethods = parseJsonField<PBInstallMethod>(
    record.install_methods,
  );
  const repositoryValue = record.repository;
  const repository =
    typeof repositoryValue === "string" && repositoryValue.trim()
      ? repositoryValue
      : null;

  return {
    ...toCard(record),
    default_user: (record.default_user as string | null) ?? null,
    default_passwd: (record.default_passwd as string | null) ?? null,
    install_methods: installMethods,
    notes: parseJsonField<PBNote>(record.notes),
    app_vars: parseJsonField<ScriptAppVar>(record.app_vars),
    github_data: (record.github_data as Record<string, unknown> | null) ?? null,
    deleted_message: (record.deleted_message as string | null) ?? null,
    disable_message: (record.disable_message as string | null) ?? null,
    last_update_commit: (record.last_update_commit as string | null) ?? null,
    version: (record.version as string | null) ?? null,
    repository,
    execute_in: parseJsonField<string>(record.execute_in),
  };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Server-side in-memory cache (PB data rarely changes, only on resync)
// ---------------------------------------------------------------------------
const CACHE_TTL = 10 * 60 * 1000; // 10 minutes

interface CacheEntry<T> {
  data: T;
  ts: number;
}

const _cache: Record<string, CacheEntry<unknown>> = {};

function getCached<T>(key: string): T | null {
  const entry = _cache[key] as CacheEntry<T> | undefined;
  if (entry && Date.now() - entry.ts < CACHE_TTL) return entry.data;
  return null;
}

function setCache<T>(key: string, data: T): void {
  _cache[key] = { data, ts: Date.now() };
}

/** Invalidate all cached PB data (call after resync). */
export function invalidatePbCache(): void {
  for (const key of Object.keys(_cache)) delete _cache[key];
}

interface Catalog {
  scripts: Record<string, unknown>[];
  categories: PBCategory[];
  types: PBScriptType[];
}

async function loadCatalog(): Promise<Catalog> {
  const cached = getCached<Catalog>("catalog");
  if (cached) return cached;

  const res = await fetch(env.CATALOG_URL, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(
      `Catalog request failed: HTTP ${res.status} (${env.CATALOG_URL})`,
    );
  }
  const catalog = (await res.json()) as Catalog;
  setCache("catalog", catalog);
  return catalog;
}

/**
 * Fetch all script cards (lightweight, no install methods / notes).
 * Suitable for the script listing UI.
 */
export async function getScriptCards(): Promise<PBScriptCard[]> {
  const { scripts } = await loadCatalog();
  return scripts
    .map(toCard)
    .filter((card) => card.platforms.includes("pve"))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Fetch all categories, sorted.
 */
export async function getCategories(): Promise<PBCategory[]> {
  return (await loadCatalog()).categories;
}

/**
 * Fetch all script types.
 */
export async function getScriptTypes(): Promise<PBScriptType[]> {
  return (await loadCatalog()).types;
}

/**
 * Fetch a single full script by slug.
 * Returns null when not found.
 */
export async function getScriptBySlug(slug: string): Promise<PBScript | null> {
  try {
    const { scripts } = await loadCatalog();
    const record = scripts.find((s) => s.slug === slug);
    if (!record) return null;
    const script = toScript(record);
    return script.platforms.includes("pve") ? script : null;
  } catch {
    return null;
  }
}

/**
 * Fetch all full scripts (with install methods and notes).
 */
export async function getAllScripts(): Promise<PBScript[]> {
  const { scripts } = await loadCatalog();
  return scripts
    .map(toScript)
    .filter((script) => script.platforms.includes("pve"))
    .sort((a, b) => a.name.localeCompare(b.name));
}


/**
 * Metadata bundle used by the UI for filtering (categories + types).
 */
export async function getMetadata(): Promise<{
  categories: PBCategory[];
  scriptTypes: PBScriptType[];
}> {
  const [categories, scriptTypes] = await Promise.all([
    getCategories(),
    getScriptTypes(),
  ]);
  return { categories, scriptTypes };
}
