import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { SearchThread } from "./search-model.js";

export const entry = (overrides: Partial<SearchThread> = {}) => ({
  ...makeThreadResponse({ id: "t", projectId: "app" }),
  environmentStatus: null, environmentHostLifecycle: null, statusChangedAt: 0,
  environmentBranchName: null, environmentHostId: null, environmentName: null, environmentPath: null,
  environmentProviderId: null, environmentIsWorktree: null, environmentWorkspaceDisplayKind: "other" as const,
  hasPendingInteraction: false, activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
  runtime: { displayStatus: "idle" as const, failure: null }, queuedWork: "none" as const, pinSortKey: null,
  ...overrides,
});

export function uiPreferences(provider: string) {
  return { preferences: {
    "sidebar.organizationMode": { revision: 0, value: "project" as const },
    "sidebar.threadGrouping.environment": { revision: 0, value: "auto" as const },
    "sidebar.chronologicalSort": { revision: 0, value: "updated" as const },
    "sidebar.sortDirection": { revision: 0, value: "default" as const },
    "sidebar.sectionOrder": { revision: 0, value: [] },
    "sidebar.manualSectionOrder": { revision: 0, value: [] },
    "sidebar.machineSectionOrder": { revision: 0, value: [] },
    "sidebar.hiddenGroups": { revision: 0, value: [] },
    "sidebar.footerOrder": { revision: 0, value: [] },
    "sidebar.hiddenFooterItems": { revision: 0, value: [] },
    "sidebar.pluginPanelOrder": { revision: 0, value: [] },
    "sidebar.visiblePluginPanels": { revision: 0, value: null },
    "sidebar.navigationProvider": { revision: 0, value: "__automatic__" },
    "sidebar.threadListProvider": { revision: 0, value: provider },
    "sidebar.updates.providerCli": { revision: 0, value: true },
    "sidebar.updates.skipped": { revision: 0, value: [] },
    "diff.provider": { revision: 0, value: "__automatic__" },
    "sourceCode.provider": { revision: 0, value: "__automatic__" },
    "threadHeader.titleProvider": { revision: 0, value: "__automatic__" },
    "threadRail.outlineProvider": { revision: 0, value: "__automatic__" },
    "fileOpener.byExtension": { revision: 0, value: {} },
    "fileOpener.byFilename": { revision: 0, value: {} },
    "codeFence.byLanguage": { revision: 0, value: {} },
    "messageDirective.byName": { revision: 0, value: {} },
    "threadContextCard.collapsedSections": { revision: 0, value: [] },
    "composer.provider": { revision: 0, value: "__automatic__" },
    "infoPanel.collapsedSections": { revision: 0, value: [] },
    "threadContextCard.pinned": { revision: 0, value: false },
  } };
}
