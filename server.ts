import { createExecutionProjectionStore } from "./execution/projection-store.js";
import { registerCatalogueFill } from "./execution/catalogue-fill.js";
export { createExecutionProjectionStore } from "./execution/projection-store.js";
import { executionProjectionSchema } from "./shared/execution-projection.js";
import { filterIconSchema, displayModeSchema, type FilterIcon, type FilterDisplayMode } from "./shared/filter-icons.js";
import {
  cliCommand,
  defineCli,
  defineRpcContract,
  PluginCliError,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  FILTER_DOCUMENT_KV_KEY,
  FILTERS_CHANGED_CHANNEL,
  defaultFilterDocument,
  filterMutationResultSchema,
  filterReadResultSchema,
  filterNameKey,
  normalizeFilterDefinition,
  parseFilterDocument,
  projectFilterRuleSchema,
  validateFilterDocumentSize,
  type FilterDocumentV1,
  type FilterMutationResult,
  type FilterReadResult,
  type PinnedMode,
  type ProjectFilterRule,
} from "./shared/filters.js";
import {
  PROJECT_SECTION_ASSIGNMENTS_CHANGED_CHANNEL,
  PROJECT_SECTION_ASSIGNMENT_PROJECT_KEY,
  PROJECT_SECTION_ASSIGNMENT_SECTION_KEY,
  projectSectionAssignmentResultSchema,
  projectSectionClearAssignmentResultSchema,
  projectSectionCreateThreadResultSchema,
  projectSectionMetadataReadResultSchema,
  projectSectionThreadRequestSchema,
  type ProjectSectionAssignmentResult,
  type ProjectSectionClearAssignmentResult,
  type ProjectSectionCreateThreadResult,
  type ProjectSectionMetadataReadResult,
} from "./shared/project-section-assignment.js";
import {
  defaultProjectSectionDocument,
  normalizeProjectSectionName,
  parseProjectSectionDocument,
  PROJECT_SECTION_MAX_PER_PROJECT,
  PROJECT_SECTIONS_CHANGED_CHANNEL,
  projectSectionMutationResultSchema,
  projectSectionReadResultSchema,
  validateProjectSectionDocumentSize,
  type ProjectSectionDocumentV1,
  type ProjectSectionMutationResult,
  type ProjectSectionReadResult,
} from "./shared/project-sections.js";
import {
  defaultPreferences,
  describePreference,
  getPreferenceDefault,
  isPreferenceKey,
  parsePreferenceValue,
  parseStoredPreferenceValue,
  PREFERENCE_KEYS,
  THREAD_LIST_PREFERENCE_KEYS,
  PREFERENCES_CHANGED_CHANNEL,
  preferenceDefinitions,
  type PreferenceKey,
  type PreferenceValue,
  type PreferenceValues,
} from "./shared/preferences.js";

const PREFERENCE_KV_PREFIX = "project-first-sidebar:preference:";
const IMPORT_KV_KEY = "project-first-sidebar:import:thread-list:v1";

const preferenceKeySchema = z.enum(
  PREFERENCE_KEYS as [PreferenceKey, ...PreferenceKey[]],
);

const preferenceValuesSchema = z.object(
  Object.fromEntries(
    PREFERENCE_KEYS.map((key) => [key, preferenceDefinitions[key].schema]),
  ) as { [Key in PreferenceKey]: (typeof preferenceDefinitions)[Key]["schema"] },
);

const optionalThreadListPreferences = {
  showEmptyProjects: preferenceDefinitions.showEmptyProjects.schema.optional(),
  showRowMetadata: preferenceDefinitions.showRowMetadata.schema.optional(),
};
const optionalThreadListKeys = Object.keys(optionalThreadListPreferences) as (keyof typeof optionalThreadListPreferences)[];

const threadListPreferencesResponseSchema = z.strictObject({
  preferences: z.object(
    Object.fromEntries(
      THREAD_LIST_PREFERENCE_KEYS.map((key) => [key, preferenceDefinitions[key].schema]),
    ) as Pick<typeof preferenceValuesSchema.shape, (typeof THREAD_LIST_PREFERENCE_KEYS)[number]>,
  ).extend(optionalThreadListPreferences),
});

const importResultSchema = z.object({
  state: z.enum(["imported", "absent", "failed"]),
  imported: z.array(preferenceKeySchema),
  message: z.string(),
}).strict();

export type ImportResult = z.infer<typeof importResultSchema>;

export const projectFirstSidebarRpcContract = defineRpcContract({
  getExecutionProjections: { input: z.object({ threadIds: z.array(z.string().min(1).max(1024)).max(500) }).strict(), output: z.object({ projections: z.array(executionProjectionSchema) }).strict() },
  getExecutionIndexStatus: { input: z.null(), output: z.object({ state: z.enum(["loading", "running", "done", "error"]), total: z.number().int().nonnegative(), done: z.number().int().nonnegative(), errors: z.number().int().nonnegative() }).strict() },
  getExecutionRebuildStatus: { input: z.null(), output: z.object({ state: z.enum(["loading", "running", "done", "error"]), kind: z.enum(["initial", "rebuild", "recovery"]), total: z.number().int().nonnegative(), done: z.number().int().nonnegative(), errors: z.number().int().nonnegative(), tooLarge: z.number().int().nonnegative(), active: z.boolean() }).strict() },
  startExecutionRebuild: { input: z.null(), output: z.object({ state: z.enum(["loading", "running", "done", "error"]), kind: z.enum(["initial", "rebuild", "recovery"]), total: z.number().int().nonnegative(), done: z.number().int().nonnegative(), errors: z.number().int().nonnegative(), tooLarge: z.number().int().nonnegative(), active: z.boolean() }).strict() },
  getImportStatus: { input: z.null(), output: importResultSchema },
  importPreferences: { input: z.null(), output: importResultSchema },
  listPreferences: {
    input: z.null(),
    output: z.object({ preferences: preferenceValuesSchema }).strict(),
  },
  setPreference: {
    input: z.object({ key: preferenceKeySchema, value: z.unknown() }).strict(),
    output: z
      .object({ key: preferenceKeySchema, value: z.unknown() })
      .strict(),
  },
  resetPreference: {
    input: z.object({ key: preferenceKeySchema }).strict(),
    output: z
      .object({ key: preferenceKeySchema, value: z.unknown() })
      .strict(),
  },
  listFilters: { input: z.null(), output: filterReadResultSchema },
  createFilter: {
    input: z.object({
      expectedRevision: z.number().int().nonnegative().safe(),
      name: z.string(),
      rule: projectFilterRuleSchema,
      icon: filterIconSchema.optional(),
    }).strict(),
    output: filterMutationResultSchema,
  },
  updateFilter: {
    input: z.object({
      expectedRevision: z.number().int().nonnegative().safe(),
      filterId: z.string().min(1),
      name: z.string(),
      rule: projectFilterRuleSchema,
      icon: filterIconSchema.optional(),
    }).strict(),
    output: filterMutationResultSchema,
  },
  deleteFilter: {
    input: z.object({
      expectedRevision: z.number().int().nonnegative().safe(),
      filterId: z.string().min(1),
    }).strict(),
    output: filterMutationResultSchema,
  },
  reorderFilters: {
    input: z.object({
      expectedRevision: z.number().int().nonnegative().safe(),
      filterIds: z.array(z.string().min(1)),
    }).strict(),
    output: filterMutationResultSchema,
  },
  setDisplayMode: {
    input: z.object({ expectedRevision: z.number().int().nonnegative().safe(), displayMode: displayModeSchema }).strict(),
    output: filterMutationResultSchema,
  },
  setPinnedMode: {
    input: z.object({
      expectedRevision: z.number().int().nonnegative().safe(),
      pinnedMode: z.enum(["filter", "always-show"]),
    }).strict(),
    output: filterMutationResultSchema,
  },
  listProjectSections: { input: z.null(), output: projectSectionReadResultSchema },
  createProjectSection: {
    input: z.object({
      expectedRevision: z.number().int().nonnegative().safe(),
      projectId: z.string().min(1),
      name: z.string(),
    }).strict(),
    output: projectSectionMutationResultSchema,
  },
  renameProjectSection: {
    input: z.object({
      expectedRevision: z.number().int().nonnegative().safe(),
      projectId: z.string().min(1),
      sectionId: z.string().min(1),
      name: z.string(),
    }).strict(),
    output: projectSectionMutationResultSchema,
  },
  deleteProjectSection: {
    input: z.object({
      expectedRevision: z.number().int().nonnegative().safe(),
      projectId: z.string().min(1),
      sectionId: z.string().min(1),
    }).strict(),
    output: projectSectionMutationResultSchema,
  },
  reorderProjectSections: {
    input: z.object({
      expectedRevision: z.number().int().nonnegative().safe(),
      projectId: z.string().min(1),
      sectionIds: z.array(z.string().min(1)),
    }).strict(),
    output: projectSectionMutationResultSchema,
  },
  assignProjectSection: {
    input: z.object({
      threadId: z.string().min(1),
      projectId: z.string().min(1),
      projectSectionId: z.string().min(1),
    }).strict(),
    output: projectSectionAssignmentResultSchema,
  },
  clearProjectSectionAssignment: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: projectSectionClearAssignmentResultSchema,
  },
  readProjectSectionMetadata: {
    input: z.object({ threadIds: z.array(z.string().min(1)) }).strict(),
    output: projectSectionMetadataReadResultSchema,
  },
  createProjectSectionThread: {
    input: z.object({
      projectSectionId: z.string().min(1),
      request: projectSectionThreadRequestSchema,
    }).strict(),
    output: projectSectionCreateThreadResultSchema,
  },
});

function kvKey(key: PreferenceKey): string {
  return `${PREFERENCE_KV_PREFIX}${key}`;
}

export function createPreferenceStore(bb: BbPluginApi) {
  async function read<Key extends PreferenceKey>(
    key: Key,
  ): Promise<PreferenceValue<Key>> {
    const stored = await bb.storage.kv.get<unknown>(kvKey(key));
    if (stored === undefined) return getPreferenceDefault(key);
    const parsed = parseStoredPreferenceValue(key, stored);
    if (parsed.success) return parsed.value;
    bb.log.warn(
      `stored preference ${key} is invalid (${parsed.message}); using the default`,
    );
    return getPreferenceDefault(key);
  }

  async function readAll(): Promise<PreferenceValues> {
    const values = defaultPreferences();
    await Promise.all(
      PREFERENCE_KEYS.map(async (key) => {
        (values as Record<PreferenceKey, unknown>)[key] = await read(key);
      }),
    );
    return values;
  }

  async function write<Key extends PreferenceKey>(
    key: Key,
    value: unknown,
  ): Promise<PreferenceValue<Key>> {
    const parsed = parsePreferenceValue(key, value);
    if (!parsed.success) {
      throw new PreferenceValidationError(key, parsed.message);
    }
    await bb.storage.kv.set(kvKey(key), parsed.value);
    bb.realtime.publish(PREFERENCES_CHANGED_CHANNEL, {
      key,
      value: parsed.value,
    });
    return parsed.value;
  }

  async function reset<Key extends PreferenceKey>(
    key: Key,
  ): Promise<PreferenceValue<Key>> {
    await bb.storage.kv.delete(kvKey(key));
    const value = getPreferenceDefault(key);
    bb.realtime.publish(PREFERENCES_CHANGED_CHANNEL, { key, value });
    return value;
  }

  return { read, readAll, write, reset };
}

export class PreferenceValidationError extends Error {
  constructor(
    readonly key: PreferenceKey,
    readonly detail: string,
  ) {
    super(`Invalid value for ${key}: ${detail}`);
    this.name = "PreferenceValidationError";
  }
}

type SerializeMutation = <T>(operation: () => Promise<T>) => Promise<T>;

type ProjectSectionChange = (
  document: ProjectSectionDocumentV1,
) => ProjectSectionDocumentV1 | ProjectSectionMutationResult;

export function createProjectSectionStore(bb: BbPluginApi) {
  function storageError(message: string) {
    return {
      status: "error" as const,
      code: "storage" as const,
      issues: [{ path: [] as Array<string | number>, message }],
    };
  }

  const db = bb.storage.database();
  db.exec(`CREATE TABLE IF NOT EXISTS project_section_document (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    document TEXT NOT NULL
  )`);

  function interpret(stored: string | undefined): ProjectSectionReadResult {
    if (stored === undefined) {
      return { status: "success", document: defaultProjectSectionDocument() };
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(stored) as unknown;
    } catch {
      return {
        status: "error",
        code: "document_invalid",
        issues: [{ path: [], message: "project section document is not valid JSON" }],
      };
    }
    const parsed = parseProjectSectionDocument(parsedJson);
    if (!parsed.success) {
      return { status: "error", code: "document_invalid", issues: parsed.issues };
    }
    const sized = validateProjectSectionDocumentSize(parsed.value);
    if (!sized.success) {
      return { status: "error", code: "document_invalid", issues: sized.issues };
    }
    return { status: "success", document: sized.value };
  }

  function read(): Promise<ProjectSectionReadResult> {
    try {
      const row = db.prepare(
        "SELECT document FROM project_section_document WHERE id = 1",
      ).get() as { document: string } | undefined;
      return Promise.resolve(interpret(row?.document));
    } catch {
      return Promise.resolve(storageError("project section storage could not be read"));
    }
  }

  function validationError(issues: Array<{ path: Array<string | number>; message: string }>): ProjectSectionMutationResult {
    return { status: "error", code: "validation", issues };
  }

  function mutate(
    expectedRevision: number,
    change: ProjectSectionChange,
  ): Promise<ProjectSectionMutationResult> {
    let result: ProjectSectionMutationResult;
    try {
      const select = db.prepare(
        "SELECT document FROM project_section_document WHERE id = 1",
      );
      const upsert = db.prepare(
        `INSERT INTO project_section_document (id, document) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET document = excluded.document`,
      );
      result = db.transaction((): ProjectSectionMutationResult => {
        const row = select.get() as { document: string } | undefined;
        const current = interpret(row?.document);
        if (current.status === "error") return current;
        if (current.document.revision !== expectedRevision) {
          return { status: "conflict", currentRevision: current.document.revision };
        }
        if (!Number.isSafeInteger(current.document.revision + 1)) {
          return validationError([{ path: ["revision"], message: "revision cannot increase past the safe integer range" }]);
        }
        const changed = change(current.document);
        if ("status" in changed) return changed;
        const next = { ...changed, revision: current.document.revision + 1 };
        const valid = parseProjectSectionDocument(next);
        if (!valid.success) return { status: "error", code: "validation", issues: valid.issues };
        const sized = validateProjectSectionDocumentSize(valid.value);
        if (!sized.success) return { status: "error", code: "too_large", issues: sized.issues };
        upsert.run(JSON.stringify(sized.value));
        return { status: "success", document: sized.value };
      })();
    } catch {
      return Promise.resolve(storageError("project section storage could not be written"));
    }
    if (result.status === "success") {
      bb.realtime.publish(PROJECT_SECTIONS_CHANGED_CHANNEL, { revision: result.document.revision });
    }
    return Promise.resolve(result);
  }

  function locate(document: ProjectSectionDocumentV1, projectId: string, sectionId: string): ProjectSectionMutationResult | number {
    const index = document.sections.findIndex((section) => section.id === sectionId);
    if (index < 0) {
      return { status: "error", code: "not_found", issues: [{ path: ["sectionId"], message: "project section was not found" }] };
    }
    if (document.sections[index]!.projectId !== projectId) {
      return { status: "error", code: "ownership", issues: [{ path: ["projectId"], message: "project section belongs to another project" }] };
    }
    return index;
  }

  function duplicateName(document: ProjectSectionDocumentV1, projectId: string, name: string, exceptId?: string) {
    const key = filterNameKey(name);
    const duplicate = document.sections.some(
      (section) => section.projectId === projectId && section.id !== exceptId && filterNameKey(section.name) === key,
    );
    return duplicate
      ? validationError([{ path: ["name"], message: "section names must be unique within a project" }])
      : null;
  }

  return {
    read,
    create(expectedRevision: number, projectId: string, name: string): Promise<ProjectSectionMutationResult> {
      return mutate(expectedRevision, (document) => {
        const normalized = normalizeProjectSectionName(name);
        if (!normalized.success) return { status: "error", code: "validation", issues: normalized.issues };
        const duplicate = duplicateName(document, projectId, normalized.value);
        if (duplicate !== null) return duplicate;
        const count = document.sections.filter((section) => section.projectId === projectId).length;
        if (count >= PROJECT_SECTION_MAX_PER_PROJECT) {
          return validationError([{ path: ["projectId"], message: `a project can have at most ${PROJECT_SECTION_MAX_PER_PROJECT} sections` }]);
        }
        const id = randomUUID();
        const sections = [...document.sections, { id, projectId, name: normalized.value }];
        const order = document.order.map((entry) => entry.projectId === projectId
          ? { ...entry, sectionIds: [...entry.sectionIds, id] }
          : entry);
        if (!order.some((entry) => entry.projectId === projectId)) {
          order.push({ projectId, sectionIds: [id] });
        }
        return { ...document, sections, order };
      });
    },
    rename(expectedRevision: number, projectId: string, sectionId: string, name: string): Promise<ProjectSectionMutationResult> {
      return mutate(expectedRevision, (document) => {
        const located = locate(document, projectId, sectionId);
        if (typeof located !== "number") return located;
        const normalized = normalizeProjectSectionName(name);
        if (!normalized.success) return { status: "error", code: "validation", issues: normalized.issues };
        const duplicate = duplicateName(document, projectId, normalized.value, sectionId);
        if (duplicate !== null) return duplicate;
        const sections = document.sections.slice();
        sections[located] = { ...sections[located]!, name: normalized.value };
        return { ...document, sections };
      });
    },
    delete(expectedRevision: number, projectId: string, sectionId: string): Promise<ProjectSectionMutationResult> {
      return mutate(expectedRevision, (document) => {
        const located = locate(document, projectId, sectionId);
        if (typeof located !== "number") return located;
        const sections = document.sections.filter((section) => section.id !== sectionId);
        const order = document.order.flatMap((entry) => {
          if (entry.projectId !== projectId) return [entry];
          const sectionIds = entry.sectionIds.filter((id) => id !== sectionId);
          return sectionIds.length === 0 ? [] : [{ ...entry, sectionIds }];
        });
        return { ...document, sections, order };
      });
    },
    reorder(expectedRevision: number, projectId: string, sectionIds: readonly string[]): Promise<ProjectSectionMutationResult> {
      return mutate(expectedRevision, (document) => {
        const current = document.sections.filter((section) => section.projectId === projectId).map((section) => section.id);
        const seen = new Set<string>();
        const foreign = sectionIds.some((id) => {
          if (seen.has(id)) return true;
          seen.add(id);
          return !current.includes(id);
        });
        if (current.length === 0 || sectionIds.length === 0 || sectionIds.length !== current.length || foreign || seen.size !== current.length) {
          return validationError([{ path: ["sectionIds"], message: "order must list every section of the project once" }]);
        }
        const order = document.order.map((entry) => entry.projectId === projectId
          ? { projectId, sectionIds: [...sectionIds] }
          : entry);
        return { ...document, order };
      });
    },
  };
}

export function createFilterStore(bb: BbPluginApi, serialize: SerializeMutation) {
  async function read(): Promise<FilterReadResult> {
    const stored = await bb.storage.kv.get<unknown>(FILTER_DOCUMENT_KV_KEY);
    if (stored === undefined) {
      return { status: "success", document: defaultFilterDocument() };
    }
    const parsed = parseFilterDocument(stored);
    if (!parsed.success) {
      return { status: "error", code: parsed.code, issues: parsed.issues };
    }
    const sized = validateFilterDocumentSize(parsed.value);
    if (!sized.success) {
      return { status: "error", code: sized.code, issues: sized.issues };
    }
    return { status: "success", document: sized.value };
  }

  function validationError(issues: Array<{ path: Array<string | number>; message: string }>): FilterMutationResult {
    return { status: "error", code: "filter_validation_failed", issues };
  }

  async function mutate(
    expectedRevision: number,
    change: (document: FilterDocumentV1) => FilterDocumentV1 | FilterMutationResult,
  ): Promise<FilterMutationResult> {
    return serialize(async () => {
      const current = await read();
      if (current.status === "error") return current;
      if (current.document.revision !== expectedRevision) {
        return { status: "conflict", currentRevision: current.document.revision };
      }
      const changed = change(current.document);
      if ("status" in changed) return changed;
      const next = { ...changed, revision: current.document.revision + 1 };
      const valid = parseFilterDocument(next);
      if (!valid.success) {
        return { status: "error", code: valid.code, issues: valid.issues };
      }
      const sized = validateFilterDocumentSize(valid.value);
      if (!sized.success) {
        return { status: "error", code: sized.code, issues: sized.issues };
      }
      await bb.storage.kv.set(FILTER_DOCUMENT_KV_KEY, sized.value);
      bb.realtime.publish(FILTERS_CHANGED_CHANNEL, { revision: sized.value.revision });
      return { status: "success", document: sized.value };
    });
  }

  function definitionInput(id: string, name: string, rule: ProjectFilterRule, icon?: FilterIcon) {
    return normalizeFilterDefinition({ id, name, rule, ...(icon === undefined ? {} : { icon }) });
  }

  function duplicateNameIssue(document: FilterDocumentV1, name: string, exceptId?: string) {
    const duplicate = document.filters.some(
      (filter) => filter.id !== exceptId && filterNameKey(filter.name) === filterNameKey(name),
    );
    return duplicate
      ? validationError([{ path: ["name"], message: "filter names must be unique" }])
      : null;
  }

  return {
    read,
    create(expectedRevision: number, name: string, rule: ProjectFilterRule, icon?: FilterIcon): Promise<FilterMutationResult> {
      return mutate(expectedRevision, (document) => {
        const normalized = definitionInput(randomUUID(), name, rule, icon);
        if (!normalized.success) return { status: "error", code: normalized.code, issues: normalized.issues };
        const duplicate = duplicateNameIssue(document, normalized.value.name);
        if (duplicate !== null) return duplicate;
        return { ...document, filters: [...document.filters, normalized.value] };
      });
    },
    update(expectedRevision: number, filterId: string, name: string, rule: ProjectFilterRule, icon?: FilterIcon): Promise<FilterMutationResult> {
      return mutate(expectedRevision, (document) => {
        const index = document.filters.findIndex((filter) => filter.id === filterId);
        if (index < 0) {
          return { status: "error", code: "filter_not_found", issues: [{ path: ["filterId"], message: "filter was not found" }] };
        }
        const normalized = definitionInput(filterId, name, rule, icon ?? document.filters[index]!.icon);
        if (!normalized.success) return { status: "error", code: normalized.code, issues: normalized.issues };
        const duplicate = duplicateNameIssue(document, normalized.value.name, filterId);
        if (duplicate !== null) return duplicate;
        const filters = document.filters.slice();
        filters[index] = normalized.value;
        return { ...document, filters };
      });
    },
    delete(expectedRevision: number, filterId: string): Promise<FilterMutationResult> {
      return mutate(expectedRevision, (document) => {
        if (!document.filters.some((filter) => filter.id === filterId)) {
          return { status: "error", code: "filter_not_found", issues: [{ path: ["filterId"], message: "filter was not found" }] };
        }
        return { ...document, filters: document.filters.filter((filter) => filter.id !== filterId) };
      });
    },
    reorder(expectedRevision: number, filterIds: string[]): Promise<FilterMutationResult> {
      return mutate(expectedRevision, (document) => {
        const currentIds = document.filters.map((filter) => filter.id);
        const uniqueIds = new Set(filterIds);
        if (
          uniqueIds.size !== filterIds.length
          || filterIds.length !== currentIds.length
          || currentIds.some((id) => !uniqueIds.has(id))
        ) {
          return validationError([{ path: ["filterIds"], message: "reorder requires every existing filter id exactly once" }]);
        }
        const byId = new Map(document.filters.map((filter) => [filter.id, filter]));
        return { ...document, filters: filterIds.map((id) => byId.get(id)!) };
      });
    },
    setDisplayMode(expectedRevision: number, displayMode: FilterDisplayMode): Promise<FilterMutationResult> {
      return mutate(expectedRevision, (document) => {
        const { displayMode: _previousMode, ...rest } = document;
        return displayMode === "text" ? rest : { ...rest, displayMode };
      });
    },
    setPinnedMode(expectedRevision: number, pinnedMode: PinnedMode): Promise<FilterMutationResult> {
      return mutate(expectedRevision, (document) => ({ ...document, pinnedMode }));
    },
  };
}

export async function importThreadListPreferences(bb: BbPluginApi): Promise<ImportResult> {
  const imported: PreferenceKey[] = [];
  try {
    if (await bb.storage.kv.get<unknown>(IMPORT_KV_KEY) === true) {
      return { state: "imported", imported, message: "Thread-list preferences were already imported." };
    }
    const { plugins } = await bb.sdk.plugins.list();
    const source = plugins.find((candidate) => candidate.id === "thread-list");
    if (source === undefined) {
      return { state: "absent", imported, message: "Thread-list is not installed. Using own preferences and defaults. Install and enable it before retrying an import." };
    }
    if (!source.enabled) throw new Error("Enable Thread-list before importing its preferences.");
    const response = await bb.sdk.plugins.callRpc({
      pluginId: "thread-list",
      method: "listPreferences",
      input: null,
      outputSchema: threadListPreferencesResponseSchema,
    });
    const { preferences } = threadListPreferencesResponseSchema.parse(response);
    const store = createPreferenceStore(bb);
    for (const key of [...THREAD_LIST_PREFERENCE_KEYS, ...optionalThreadListKeys]) {
      const value = preferences[key];
      if (value === undefined || await bb.storage.kv.get<unknown>(kvKey(key)) !== undefined) continue;
      await store.write(key, value);
      imported.push(key);
    }
    await bb.storage.kv.set(IMPORT_KV_KEY, true);
    return { state: "imported", imported, message: "Thread-list preferences imported. Existing own values were preserved." };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    bb.log.warn(`Thread-list preferences import failed: ${message}`);
    return { state: "failed", imported, message: `Import failed: ${message} Retry while Thread-list is enabled; existing own values will be preserved.` };
  }
}

function parseCliValue(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function requireCliPreferenceKey(raw: string): PreferenceKey {
  if (isPreferenceKey(raw)) return raw;
  throw new PluginCliError(`Unknown preference: ${raw}`, {
    code: "unknown_preference",
    hint: `Known preferences: ${PREFERENCE_KEYS.join(", ")}.`,
  });
}

const JSON_OPTION = {
  type: "boolean",
  description: "Emit machine-readable JSON",
} as const;

const EXPECTED_REVISION_OPTION = {
  type: "integer",
  min: 0,
  max: Number.MAX_SAFE_INTEGER,
  required: true,
  description: "Current filter document revision for optimistic concurrency",
} as const;

const FILTER_RULE_OPTIONS = {
  "project-ids-json": {
    type: "string",
    description: "JSON array of project ids; [] is an explicit empty static filter",
  },
  "globs-json": {
    type: "string",
    description: "JSON array of name glob lines; exactly empty lines are ignored",
  },
} as const;

function parseCliStringArray(raw: string, option: string): string[] {
  try {
    const value = JSON.parse(raw) as unknown;
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value;
  } catch {
    // Report one stable boundary error below.
  }
  throw new PluginCliError(`--${option} must be a JSON array of strings`, {
    code: "invalid_filter_rule_json",
    hint: option === "project-ids-json"
      ? `Use --project-ids-json '["proj_..."]' or --project-ids-json '[]'.`
      : `Use --globs-json '["work-*"]'.`,
  });
}

function parseCliRule(options: {
  "project-ids-json": string | undefined;
  "globs-json": string | undefined;
}): ProjectFilterRule {
  if (options["project-ids-json"] !== undefined) {
    return {
      kind: "projectIds",
      projectIds: parseCliStringArray(options["project-ids-json"], "project-ids-json"),
    };
  }
  return {
    kind: "nameGlobs",
    globs: parseCliStringArray(options["globs-json"]!, "globs-json"),
  };
}

function readableFilterDocument(document: FilterDocumentV1): string {
  const lines = [
    `Filter document revision ${document.revision}`,
    `Display mode: ${document.displayMode ?? "text"}`,
    `Pinned mode: ${document.pinnedMode}`,
  ];
  if (document.filters.length === 0) lines.push("No user filters.");
  for (const filter of document.filters) {
    lines.push(`${filter.id}\t${filter.name}\t${JSON.stringify(filter.rule)}`);
  }
  return lines.join("\n");
}

function filterErrorMessage(code: Extract<FilterMutationResult, { status: "error" }>["code"]): string {
  switch (code) {
    case "filter_document_invalid": return "Stored filter document is invalid.";
    case "filter_document_too_large": return "Filter document exceeds the storage limit.";
    case "filter_not_found": return "Filter was not found.";
    case "filter_validation_failed": return "Filter validation failed.";
  }
}

function formatFilterIssueHint(issues: Array<{ path: Array<string | number>; message: string }>): string {
  return issues
    .map((issue) => `${issue.path.join(".") || "document"}: ${issue.message}`)
    .join("; ");
}

function requireFilterSuccess(result: FilterMutationResult): FilterDocumentV1 {
  if (result.status === "success") return result.document;
  if (result.status === "conflict") {
    throw new PluginCliError(
      `Filter document revision conflict; current revision is ${result.currentRevision}.`,
      {
        code: "filter_revision_conflict",
        hint: `Read the current document and retry with --expected-revision ${result.currentRevision}.`,
      },
    );
  }
  throw new PluginCliError(filterErrorMessage(result.code), {
    code: result.code,
    hint: formatFilterIssueHint(result.issues),
  });
}

function requireFilterReadSuccess(result: FilterReadResult): FilterDocumentV1 {
  if (result.status === "success") return result.document;
  throw new PluginCliError(filterErrorMessage(result.code), {
    code: result.code,
    hint: formatFilterIssueHint(result.issues),
  });
}

export default async function projectFirstSidebarPlugin(bb: BbPluginApi) {
  const projections = createExecutionProjectionStore(bb);
  projections.markUnverified();
  projections.prepareStartup();
  const catalogue = registerCatalogueFill(bb, projections);
  const store = createPreferenceStore(bb);
  let writes: Promise<unknown> = Promise.resolve();
  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = writes.then(operation);
    writes = result.catch(() => undefined);
    return result;
  }
  let importStatus = await serialize(() => importThreadListPreferences(bb));
  const filters = createFilterStore(bb, serialize);
  const projectSections = createProjectSectionStore(bb);

  function assignmentStorageError(message: string) {
    return {
      status: "error" as const,
      code: "storage" as const,
      issues: [{ path: [] as string[], message }],
    };
  }

  async function assignProjectSection(input: {
    threadId: string;
    projectId: string;
    projectSectionId: string;
  }): Promise<ProjectSectionAssignmentResult> {
    const current = await projectSections.read();
    if (current.status !== "success") {
      return assignmentStorageError("project section document could not be read");
    }
    const definition = current.document.sections.find((section) => section.id === input.projectSectionId);
    if (definition === undefined) {
      return {
        status: "error",
        code: "section_unavailable",
        issues: [{ path: ["projectSectionId"], message: "project section was not found" }],
      };
    }
    if (definition.projectId !== input.projectId) {
      return {
        status: "error",
        code: "ownership",
        issues: [{ path: ["projectId"], message: "project section belongs to another project" }],
      };
    }
    try {
      await bb.sdk.threads.updatePluginMetadata({
        threadId: input.threadId,
        set: {
          [PROJECT_SECTION_ASSIGNMENT_PROJECT_KEY]: input.projectId,
          [PROJECT_SECTION_ASSIGNMENT_SECTION_KEY]: input.projectSectionId,
        },
      });
    } catch {
      return assignmentStorageError("project section assignment could not be written");
    }
    bb.realtime.publish(PROJECT_SECTION_ASSIGNMENTS_CHANGED_CHANNEL, { threadIds: [input.threadId] });
    return { status: "success" };
  }

  async function clearProjectSectionAssignment(input: {
    threadId: string;
  }): Promise<ProjectSectionClearAssignmentResult> {
    try {
      await bb.sdk.threads.updatePluginMetadata({
        threadId: input.threadId,
        remove: [PROJECT_SECTION_ASSIGNMENT_PROJECT_KEY, PROJECT_SECTION_ASSIGNMENT_SECTION_KEY],
      });
    } catch {
      return assignmentStorageError("project section assignment could not be cleared");
    }
    bb.realtime.publish(PROJECT_SECTION_ASSIGNMENTS_CHANGED_CHANNEL, { threadIds: [input.threadId] });
    return { status: "success" };
  }

  function threadCreateError(
    code: "section_unavailable" | "project_mismatch" | "spawn_failed" | "storage",
    path: string[],
    message: string,
  ): ProjectSectionCreateThreadResult {
    return { status: "error", code, issues: [{ path, message }] };
  }

  async function createProjectSectionThread(input: {
    projectSectionId: string;
    request: { projectId: string };
  }): Promise<ProjectSectionCreateThreadResult> {
    const current = await projectSections.read();
    if (current.status !== "success") {
      return threadCreateError("storage", [], "project section document could not be read");
    }
    const definition = current.document.sections.find((section) => section.id === input.projectSectionId);
    if (definition === undefined) {
      return threadCreateError("section_unavailable", ["projectSectionId"], "project section was not found");
    }
    if (definition.projectId !== input.request.projectId) {
      return threadCreateError("project_mismatch", ["request", "projectId"], "request projectId does not match the project section");
    }
    const forwarded = { ...input.request } as Record<string, unknown>;
    delete forwarded.sectionId;
    let thread: { id?: string };
    try {
      thread = await bb.sdk.threads.spawn({
        ...forwarded,
        pluginMetadata: {
          [PROJECT_SECTION_ASSIGNMENT_PROJECT_KEY]: input.request.projectId,
          [PROJECT_SECTION_ASSIGNMENT_SECTION_KEY]: input.projectSectionId,
        },
      } as unknown as Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]);
    } catch {
      return threadCreateError("spawn_failed", [], "thread spawn failed");
    }
    if (typeof thread.id !== "string" || thread.id.length === 0) {
      return threadCreateError("spawn_failed", [], "thread spawn failed");
    }
    bb.realtime.publish(PROJECT_SECTION_ASSIGNMENTS_CHANGED_CHANNEL, { threadIds: [thread.id] });
    return {
      status: "success",
      threadId: thread.id,
      assignment: {
        projectId: input.request.projectId,
        projectSectionId: input.projectSectionId,
      },
    };
  }

  async function readProjectSectionMetadata(input: {
    threadIds: string[];
  }): Promise<ProjectSectionMetadataReadResult> {
    const threadIds = [...new Set(input.threadIds)];
    if (threadIds.length === 0) return { status: "success", threads: [] };
    try {
      const listed = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds });
      const byId = new Map(listed.threads.map((thread) => [thread.threadId, thread.metadata]));
      return {
        status: "success",
        threads: threadIds.map((threadId) => ({
          threadId,
          metadata: byId.get(threadId) ?? {},
        })),
      };
    } catch {
      return assignmentStorageError("project section assignments could not be read");
    }
  }

  async function importPreferences(): Promise<ImportResult> {
    return serialize(async () => {
      importStatus = await importThreadListPreferences(bb);
      return importStatus;
    });
  }

  bb.rpc.register(projectFirstSidebarRpcContract, {
    async getExecutionProjections({ threadIds }) { return { projections: projections.read(threadIds) }; },
    async getExecutionIndexStatus() { return projections.status(); },
    async getExecutionRebuildStatus() { return catalogue.status(); },
    async startExecutionRebuild() { return catalogue.startRebuild(); },
    async getImportStatus() { return importStatus; },
    importPreferences,
    async listPreferences() {
      return { preferences: await store.readAll() };
    },
    async setPreference({ key, value }) {
      return { key, value: await serialize(() => store.write(key, value)) };
    },
    async resetPreference({ key }) {
      return { key, value: await serialize(() => store.reset(key)) };
    },
    listFilters() { return filters.read(); },
    createFilter({ expectedRevision, name, rule, icon }) {
      return filters.create(expectedRevision, name, rule, icon);
    },
    updateFilter({ expectedRevision, filterId, name, rule, icon }) {
      return filters.update(expectedRevision, filterId, name, rule, icon);
    },
    deleteFilter({ expectedRevision, filterId }) {
      return filters.delete(expectedRevision, filterId);
    },
    reorderFilters({ expectedRevision, filterIds }) {
      return filters.reorder(expectedRevision, filterIds);
    },
    setDisplayMode({ expectedRevision, displayMode }) {
      return filters.setDisplayMode(expectedRevision, displayMode);
    },
    setPinnedMode({ expectedRevision, pinnedMode }) {
      return filters.setPinnedMode(expectedRevision, pinnedMode);
    },
    listProjectSections() { return projectSections.read(); },
    createProjectSection({ expectedRevision, projectId, name }) {
      return projectSections.create(expectedRevision, projectId, name);
    },
    renameProjectSection({ expectedRevision, projectId, sectionId, name }) {
      return projectSections.rename(expectedRevision, projectId, sectionId, name);
    },
    deleteProjectSection({ expectedRevision, projectId, sectionId }) {
      return projectSections.delete(expectedRevision, projectId, sectionId);
    },
    reorderProjectSections({ expectedRevision, projectId, sectionIds }) {
      return projectSections.reorder(expectedRevision, projectId, sectionIds);
    },
    assignProjectSection,
    clearProjectSectionAssignment,
    readProjectSectionMetadata,
    createProjectSectionThread,
  });

  bb.cli.register(
    defineCli({
      name: bb.pluginId,
      summary: "Inspect and change the sidebar thread list's layout preferences",
      description:
        "Organization mode, sort, section order, hidden groups, and collapsed groups for bb's sidebar thread list. Values are JSON; a bare word is read as a string.",
      commands: {
        "filters list": cliCommand({
          summary: "List the versioned project filter document",
          options: { json: JSON_OPTION },
          async run(input) {
            const document = requireFilterReadSuccess(await filters.read());
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(document) : readableFilterDocument(document),
            };
          },
        }),
        "filters create": cliCommand({
          summary: "Create a project filter with one static-id or name-glob rule",
          options: {
            name: { type: "string", required: true, description: "Filter display name" },
            ...FILTER_RULE_OPTIONS,
            "expected-revision": EXPECTED_REVISION_OPTION,
            json: JSON_OPTION,
          },
          constraints: [{ kind: "exactly-one", options: ["project-ids-json", "globs-json"] }],
          async run(input) {
            const document = requireFilterSuccess(await filters.create(
              input.options["expected-revision"],
              input.options.name,
              parseCliRule(input.options),
            ));
            return { exitCode: 0, stdout: input.options.json ? JSON.stringify(document) : readableFilterDocument(document) };
          },
        }),
        "filters update": cliCommand({
          summary: "Replace one filter's name and complete rule",
          positionals: [{ name: "filterId", description: "Opaque user filter id", required: true }],
          options: {
            name: { type: "string", required: true, description: "Filter display name" },
            ...FILTER_RULE_OPTIONS,
            "expected-revision": EXPECTED_REVISION_OPTION,
            json: JSON_OPTION,
          },
          constraints: [{ kind: "exactly-one", options: ["project-ids-json", "globs-json"] }],
          async run(input) {
            const document = requireFilterSuccess(await filters.update(
              input.options["expected-revision"],
              input.positionals.filterId,
              input.options.name,
              parseCliRule(input.options),
            ));
            return { exitCode: 0, stdout: input.options.json ? JSON.stringify(document) : readableFilterDocument(document) };
          },
        }),
        "filters delete": cliCommand({
          summary: "Delete one user filter",
          positionals: [{ name: "filterId", description: "Opaque user filter id", required: true }],
          options: { "expected-revision": EXPECTED_REVISION_OPTION, json: JSON_OPTION },
          async run(input) {
            const document = requireFilterSuccess(await filters.delete(
              input.options["expected-revision"],
              input.positionals.filterId,
            ));
            return { exitCode: 0, stdout: input.options.json ? JSON.stringify(document) : readableFilterDocument(document) };
          },
        }),
        "filters reorder": cliCommand({
          summary: "Replace user filter order using every existing id exactly once",
          positionals: [{ name: "filterIds", description: "All opaque user filter ids in the new order", required: true, variadic: true }],
          options: { "expected-revision": EXPECTED_REVISION_OPTION, json: JSON_OPTION },
          async run(input) {
            const document = requireFilterSuccess(await filters.reorder(
              input.options["expected-revision"],
              input.positionals.filterIds,
            ));
            return { exitCode: 0, stdout: input.options.json ? JSON.stringify(document) : readableFilterDocument(document) };
          },
        }),
        "filters pinned-mode": cliCommand({
          summary: "Set whether project filtering applies to pinned subtrees",
          positionals: [{ name: "mode", description: "filter or always-show", required: true }],
          options: { "expected-revision": EXPECTED_REVISION_OPTION, json: JSON_OPTION },
          async run(input) {
            if (input.positionals.mode !== "filter" && input.positionals.mode !== "always-show") {
              throw new PluginCliError("Pinned mode must be filter or always-show", {
                code: "invalid_pinned_mode",
                hint: "Use `filter` or `always-show`.",
              });
            }
            const document = requireFilterSuccess(await filters.setPinnedMode(
              input.options["expected-revision"],
              input.positionals.mode,
            ));
            return { exitCode: 0, stdout: input.options.json ? JSON.stringify(document) : readableFilterDocument(document) };
          },
        }),
        "prefs import": cliCommand({
          summary: "Import Thread-list preferences once; retry a failed snapshot without overwriting own values",
          options: { json: JSON_OPTION },
          async run(input) {
            const result = await importPreferences();
            return { exitCode: result.state === "failed" ? 1 : 0, stdout: input.options.json ? JSON.stringify(result) : result.message };
          },
        }),
        "prefs import-status": cliCommand({
          summary: "Show the latest Thread-list import result",
          options: { json: JSON_OPTION },
          async run(input) {
            return { exitCode: 0, stdout: input.options.json ? JSON.stringify(importStatus) : importStatus.message };
          },
        }),
        "prefs list": cliCommand({
          summary: "List every preference and its current value",
          options: { json: JSON_OPTION },
          async run(input) {
            const values = await store.readAll();
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(values) };
            }
            return {
              exitCode: 0,
              stdout: PREFERENCE_KEYS.map(
                (key) =>
                  `${key}\t${JSON.stringify(values[key])}\t${describePreference(key)}`,
              ).join("\n"),
            };
          },
        }),
        "prefs get": cliCommand({
          summary: "Print one preference",
          positionals: [
            { name: "key", description: "Preference name", required: true },
          ],
          options: { json: JSON_OPTION },
          async run(input) {
            const key = requireCliPreferenceKey(input.positionals.key);
            const value = await store.read(key);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({ key, value })
                : JSON.stringify(value),
            };
          },
        }),
        "prefs set": cliCommand({
          summary: "Set one preference",
          positionals: [
            { name: "key", description: "Preference name", required: true },
            {
              name: "value",
              description: 'JSON value, e.g. \'"machine"\' or \'["pinned","threads"]\'',
              required: true,
            },
          ],
          options: { json: JSON_OPTION },
          async run(input) {
            const key = requireCliPreferenceKey(input.positionals.key);
            try {
              const value = await serialize(() => store.write(
                key,
                parseCliValue(input.positionals.value),
              ));
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? JSON.stringify({ key, value })
                  : `${key} = ${JSON.stringify(value)}`,
              };
            } catch (error) {
              if (error instanceof PreferenceValidationError) {
                throw new PluginCliError(error.message, {
                  code: "invalid_preference_value",
                  hint: describePreference(key),
                });
              }
              throw error;
            }
          },
        }),
        "prefs reset": cliCommand({
          summary: "Restore one preference to its default",
          positionals: [
            { name: "key", description: "Preference name", required: true },
          ],
          options: { json: JSON_OPTION },
          async run(input) {
            const key = requireCliPreferenceKey(input.positionals.key);
            const value = await serialize(() => store.reset(key));
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({ key, value })
                : `${key} = ${JSON.stringify(value)}`,
            };
          },
        }),
      },
    }),
  );

}
