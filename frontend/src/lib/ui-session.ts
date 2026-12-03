// Presentation-only types. Not persisted domain entities or RPG commands.
export type WorkspaceView = "today" | "inbox" | "log" | "project";
export type ComposerMode = "task" | "ai";
export type ProjectKey = "work" | "personal" | "learning";

export const sessionProjects: Array<{ key: ProjectKey; title: string; marker: string }> = [
  { key: "work", title: "Работа", marker: "#C6855C" },
  { key: "personal", title: "Личное", marker: "#A1A1AA" },
  { key: "learning", title: "Обучение", marker: "#B8A16C" },
];

export type SessionTask = {
  key: string;
  title: string;
  tags: string[];
  project: ProjectKey | null;
  placement: "today" | "inbox";
  completed: boolean;
};

// Illustrative values explicitly requested in the visual brief, not rpg-v1 math.
export const previewReward = { xp: 25, gold: 10 } as const;

export function isEditingTarget(target: EventTarget | null) {
  return target instanceof HTMLElement && !!target.closest(
    'input, textarea, select, [contenteditable="true"], [role="combobox"], [role="listbox"], [role="tablist"], [role="dialog"], [role="checkbox"], [data-keyboard-scope="native"]',
  );
}
